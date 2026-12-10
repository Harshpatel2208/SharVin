import { Router } from 'express';
import { z } from 'zod';
import { authenticate, authorizePermissions, authorizeTradeBuyer } from '../../middleware/auth.middleware';
import { otpVerificationLimiter } from '../../middleware/rate-limiter.middleware';
import { AuthenticatedRequest } from '../../types/auth.types';
import { prisma } from '../../db';
import { LedgerService } from '../ledger/ledger.service';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { NetworkService } from './network.service';
import { WholesalerController } from './wholesaler.controller';
import { pairByCodeSchema, requestByPhoneSchema } from './wholesaler.validation';

const router = Router();
router.use(authenticate);
const requireSellerManager = (req: AuthenticatedRequest) => {
  if (!req.user?.canSell || !['owner', 'wholesaler_manager'].includes(req.user.roleName ?? '')) {
    throw new AppError(AppErrorCode.FORBIDDEN, 'Only a seller owner or manager can manage buyer connections', 403);
  }
  return req.user.tenantId;
};

router.post('/pairing-code', authorizePermissions('orders.accept'), async (req: AuthenticatedRequest, res, next) => {
  try {
    const tenantId = requireSellerManager(req);
    res.set('Cache-Control', 'no-store');
    res.status(201).json({ success: true, data: await NetworkService.generatePairingCode(tenantId) });
  } catch (error) { next(error); }
});

router.post('/pair-by-code', authorizeTradeBuyer, authorizePermissions('orders.manage'), otpVerificationLimiter,
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = pairByCodeSchema.safeParse(req.body);
      if (!parsed.success) throw new AppError(AppErrorCode.BAD_REQUEST, parsed.error.issues[0].message, 400);
      const { sellerPhone, pairingCode } = parsed.data;
      res.json({ success: true, data: await NetworkService.pairByCode(req.user!.tenantId, sellerPhone, pairingCode) });
    } catch (error) { next(error); }
  },
);

router.post('/request-by-phone', authorizeTradeBuyer, authorizePermissions('orders.manage'), async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = requestByPhoneSchema.safeParse(req.body);
    if (!parsed.success) throw new AppError(AppErrorCode.BAD_REQUEST, parsed.error.issues[0].message, 400);
    const { created, ...data } = await NetworkService.requestByPhone(req.user!.tenantId, parsed.data.sellerPhone);
    res.status(created ? 201 : 200).json({ success: true, data });
  } catch (error) { next(error); }
});

router.get('/partners', authorizePermissions('orders.read'), async (req: AuthenticatedRequest, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: await NetworkService.getPartners(req.user!.tenantId) });
  } catch (error) { next(error); }
});

const catalogQuery = z.object({
  search: z.string().trim().max(100).default(''),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  limit: z.coerce.number().int().min(1).max(60).default(24),
});
router.get('/suppliers/:supplierId/catalog', authorizeTradeBuyer, async (req: AuthenticatedRequest, res, next) => {
  try {
    const permissions = req.user!.permissions ?? [];
    if (!['*', 'orders.read', 'catalog.read'].some((permission) => permissions.includes(permission))) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Catalog access is required', 403);
    }
    const parsed = catalogQuery.safeParse(req.query);
    if (!parsed.success) throw new AppError(AppErrorCode.BAD_REQUEST, 'Invalid catalog search or page', 400);
    const { search, page, limit } = parsed.data;
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, data: await NetworkService.getPairedCatalog(req.user!.tenantId, String(req.params.supplierId), search, page, limit) });
  } catch (error) { next(error); }
});

router.get('/suppliers/:wholesalerId/credit-profile', authorizeTradeBuyer, authorizePermissions('ledger.read'),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const cartTotal = z.coerce.number().finite().nonnegative().optional().parse(req.query.cartTotal);
      const buyerId = req.user!.tenantId;
      const connection = await prisma.retailerWholesalerConnection.findFirst({
        where: { retailerId: buyerId, wholesalerId: String(req.params.wholesalerId), connectionStatus: 'active' },
        select: { id: true },
      });
      if (!connection) throw new AppError(AppErrorCode.NOT_FOUND, 'Active supplier connection not found', 404);
      res.json({ success: true, data: await LedgerService.getCreditProfile(connection.id, buyerId, 'retailer', { cartTotal }) });
    } catch (error) { next(error); }
  },
);

const termsSchema = z.union([
  z.object({ action: z.literal('reject') }),
  z.object({ creditLimit: z.number().min(0).max(9999999999999.99), paymentTermDays: z.number().int().min(1).max(365) }),
]);
router.patch('/requests/:id', authorizePermissions('orders.accept'), (req: AuthenticatedRequest, res, next) => {
  try {
    requireSellerManager(req);
    const parsed = termsSchema.safeParse(req.body);
    if (!parsed.success) throw new AppError(AppErrorCode.BAD_REQUEST, 'Enter valid credit terms', 400);
    req.body = parsed.data;
    return WholesalerController.acceptConnectionRequest(req, res, next);
  } catch (error) { next(error); }
});

export default router;
