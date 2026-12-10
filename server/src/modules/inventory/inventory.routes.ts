import { NextFunction, Response, Router } from 'express';
import { z } from 'zod';
import { authenticate, authorizeRoles, authorizePermissions, authorizeOwner, authorizeTradeBuyer } from '../../middleware/auth.middleware';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { InventoryController } from './inventory.controller';
import { UnitBatchService } from './unit-batch.service';
import { barcodeSchema, productIdSchema, stockBatchSchema, unitTiersSchema } from './unit-batch.validation';
import { prisma } from '../../db';
import { buildAutoSearchAliases } from '../../utils/phonetic-search';

const router = Router();
const unitBatchRouter = Router();
const tierIdSchema = z.string().uuid();

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new AppError(AppErrorCode.BAD_REQUEST, result.error.issues[0].message, 400);
  return result.data;
}

function inventoryAccess(...permissions: string[]) {
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
    const granted = req.user!.permissions ?? [];
    if (granted.includes('*') || permissions.some((permission) => granted.includes(permission))) return next();
    return next(new AppError(AppErrorCode.FORBIDDEN, 'Inventory access is required', 403));
  };
}

const readUnits = inventoryAccess('inventory.read', 'catalog.read', 'inventory.manage', 'catalog.manage');
const manageUnits = inventoryAccess('inventory.manage', 'catalog.manage');

unitBatchRouter.patch('/products/:productId/aliases', authenticate, manageUnits, async (req: AuthenticatedRequest, res, next) => {
  try {
    const productId = parse(productIdSchema, req.params.productId);
    const { searchAliases } = parse(z.object({ searchAliases: z.string().trim().max(500) }), req.body);
    const tenantId = req.user!.tenantId;
    // Product metadata is shared with partner catalogs. Only its creator can change global aliases.
    const where = { id: productId, createdByUserId: tenantId };
    const product = await prisma.product.findUnique({ where, select: { productName: true, brandName: true } });
    if (!product) throw new AppError(AppErrorCode.NOT_FOUND, 'Product not found', 404);
    const data = await prisma.product.update({
      where,
      data: { searchAliases: buildAutoSearchAliases(product.productName, product.brandName, searchAliases) },
      select: { id: true, searchAliases: true },
    });
    res.json({ success: true, data });
  } catch (error) { next(error); }
});

unitBatchRouter.get('/products/:productId/unit-tiers', authenticate, readUnits, async (req: AuthenticatedRequest, res, next) => {
  try {
    const data = await UnitBatchService.getProductUnitTiers(req.user!.tenantId, parse(productIdSchema, req.params.productId));
    res.json({ success: true, data });
  } catch (error) { next(error); }
});
unitBatchRouter.put('/products/:productId/unit-tiers', authenticate, manageUnits, async (req: AuthenticatedRequest, res, next) => {
  try {
    const data = await UnitBatchService.upsertProductUnitTiers(
      req.user!.tenantId, parse(productIdSchema, req.params.productId), parse(unitTiersSchema, req.body?.tiers ?? req.body),
    );
    res.json({ success: true, data });
  } catch (error) { next(error); }
});
unitBatchRouter.patch('/unit-tiers/:tierId/barcode', authenticate, manageUnits, async (req: AuthenticatedRequest, res, next) => {
  try {
    const data = await UnitBatchService.attachUnitTierBarcode(
      req.user!.tenantId, parse(tierIdSchema, req.params.tierId), parse(barcodeSchema, req.body?.barcode),
    );
    res.json({ success: true, data });
  } catch (error) { next(error); }
});
unitBatchRouter.get('/barcode-lookup/:barcode', authenticate, inventoryAccess('inventory.read', 'catalog.read', 'pos.read', 'pos.sell'), async (req: AuthenticatedRequest, res, next) => {
  try {
    const data = await UnitBatchService.resolveBarcodeWithUnit(req.user!.tenantId, parse(barcodeSchema, req.params.barcode));
    res.json({ success: true, data });
  } catch (error) { next(error); }
});
unitBatchRouter.get('/products/:productId/batches', authenticate, readUnits, async (req: AuthenticatedRequest, res, next) => {
  try {
    const data = await UnitBatchService.listProductBatches(req.user!.tenantId, parse(productIdSchema, req.params.productId));
    res.json({ success: true, data });
  } catch (error) { next(error); }
});
unitBatchRouter.post('/products/:productId/batches', authenticate, manageUnits, async (req: AuthenticatedRequest, res, next) => {
  try {
    const input = parse(stockBatchSchema, { ...req.body, productId: req.params.productId });
    const data = await UnitBatchService.addStockBatch(req.user!.tenantId, req.user!.userType, input);
    res.status(201).json({ success: true, data });
  } catch (error) { next(error); }
});

router.use(unitBatchRouter);

// Protect all retailer inventory endpoints
router.use(authenticate);
router.patch('/products/:productId/preferred-supplier', authorizeTradeBuyer, authorizePermissions('inventory.manage'), InventoryController.setPreferredSupplier);
router.get('/reorder-predictions', authorizeTradeBuyer, authorizePermissions('inventory.read'), InventoryController.getReorderPredictions);
router.use(authorizeRoles('retailer'));

router.get('/stock', authorizePermissions('inventory.read'), InventoryController.getStock);
router.get('/low-stock', authorizePermissions('inventory.read'), InventoryController.getLowStock);
router.get('/alerts', authorizePermissions('inventory.read'), InventoryController.getAlerts);
router.post('/simulate-velocity', authorizeOwner, InventoryController.simulateVelocity);
router.patch('/threshold', authorizePermissions('inventory.manage'), InventoryController.updateThreshold);
router.post('/restock/quick-add', authorizePermissions('inventory.manage'), InventoryController.quickRestock);
router.post('/restock/batch', authorizePermissions('inventory.manage'), InventoryController.batchRestock);
router.post('/alerts/:alertId/dismiss', authorizePermissions('inventory.manage'), InventoryController.dismissAlert);

export { router as inventoryRouter, unitBatchRouter };
