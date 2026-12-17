import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../db';
import { authenticate, authorizeOwner } from '../../middleware/auth.middleware';
import { authorizePlatformAdmin } from '../../middleware/platform-admin.middleware';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { audit } from './admin-operations';
import { registerAdminFeatures } from './admin-features';
import { registerAdminFollowUps } from './admin-follow-ups';
import { registerAdminAnnouncements } from './admin-announcements';
import { getOnboardingProgress } from '../engagement/onboarding.service';
import { registerAdminAccountActivity } from './admin-account-activity';

export const adminRouter = Router();
adminRouter.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
adminRouter.use(authenticate, authorizeOwner, authorizePlatformAdmin);
const idSchema = z.string().min(1).max(160);
const pageSchema = z.coerce.number().int().min(1).max(100_000).default(1);
const actor = (req: unknown) => (req as AuthenticatedRequest).user!.userId;
const missing = () => new AppError(AppErrorCode.NOT_FOUND, 'Record not found', 404);
const userFields = { id: true, fullName: true, businessName: true, phoneNumber: true, email: true,
  userType: true, businessTier: true, isActive: true, isEmailVerified: true, approvalStatus: true,
  approvalReviewedAt: true, businessReviewedAt: true, createdAt: true, lastLoginAt: true } as const;

adminRouter.get('/users', async (req, res, next) => {
  try {
    const { page, status, search } = z.object({ page: pageSchema, status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
      search: z.string().trim().max(120).optional() }).parse(req.query);
    const where = { ...(status && { approvalStatus: status }), ...(search && { OR: [
      { fullName: { contains: search, mode: 'insensitive' as const } }, { businessName: { contains: search, mode: 'insensitive' as const } },
      { email: { contains: search, mode: 'insensitive' as const } }, { phoneNumber: { contains: search } },
    ] }) };
    const rows = await prisma.user.findMany({ where, select: userFields, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * 50, take: 51 });
    res.json({ success: true, data: { users: rows.slice(0, 50), hasMore: rows.length > 50 } });
  } catch (error) { next(error); }
});

adminRouter.get('/users/:id', async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const user = await prisma.user.findUnique({ where: { id }, select: { ...userFields,
      retailerProfile: { select: { businessCategory: true, storeSize: true, gstNumber: true } },
      wholesalerProfile: { select: { businessCategory: true, gstNumber: true, description: true } } } });
    if (!user) throw missing();
    await audit(prisma, actor(req), 'USER_VIEWED', id);
    res.json({ success: true, data: user });
  } catch (error) { next(error); }
});

adminRouter.get('/users/:id/catalog', async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const { page, search } = z.object({ page: pageSchema, search: z.string().trim().max(120).optional() }).parse(req.query);
    if (!await prisma.user.findUnique({ where: { id }, select: { id: true } })) throw missing();
    const rows = await prisma.product.findMany({ where: { AND: [{ OR: [
      { wholesalerProducts: { some: { wholesalerId: id } } }, { retailerInventory: { some: { retailerId: id } } },
    ] }, ...(search ? [{ OR: [
      { productName: { contains: search, mode: 'insensitive' as const } },
      { brandName: { contains: search, mode: 'insensitive' as const } },
    ] }] : [])] }, select: { id: true, productName: true, brandName: true, category: { select: { categoryName: true } } },
    orderBy: [{ productName: 'asc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 51 });
    await audit(prisma, actor(req), 'USER_CATALOG_VIEWED', id);
    res.json({ success: true, data: { products: rows.slice(0, 50), hasMore: rows.length > 50 } });
  } catch (error) { next(error); }
});

adminRouter.get('/users/:id/onboarding', async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const user = await prisma.user.findUnique({ where: { id }, select: { userType: true } });
    if (!user || user.userType === 'driver') throw missing();
    const progress = await getOnboardingProgress(id);
    await audit(prisma, actor(req), 'USER_ONBOARDING_VIEWED', id);
    res.json({ success: true, data: progress });
  } catch (error) { next(error); }
});

adminRouter.patch('/users/:id/approval', async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const { status } = z.object({ status: z.enum(['APPROVED', 'REJECTED']) }).parse(req.body);
    const result = await prisma.$transaction(async (tx) => {
      const changed = await tx.user.updateMany({ where: { id, approvalStatus: { in: ['PENDING', 'REJECTED'] } },
        data: { approvalStatus: status, approvalReviewedAt: new Date(), approvalReviewedBy: actor(req) } });
      if (!changed.count) throw new AppError(AppErrorCode.CONFLICT, 'This account is no longer pending review', 409);
      if (status === 'APPROVED') {
        const now = new Date();
        await tx.userSubscription.updateMany({ where: { userId: id, isTrial: true, status: 'trial' }, data: {
          startedAt: now, expiresAt: new Date(now.getTime() + 60 * 86_400_000), trialDaysRemaining: 60,
        } });
      }
      await audit(tx, actor(req), 'ACCOUNT_' + status, id);
      return tx.user.findUniqueOrThrow({ where: { id }, select: userFields });
    });
    res.json({ success: true, data: result });
  } catch (error) { next(error); }
});

adminRouter.patch('/users/:id/access', async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const { active, reason } = z.object({ active: z.boolean(), reason: z.string().trim().min(1).max(500) }).parse(req.body);
    if (id === actor(req)) throw new AppError(AppErrorCode.FORBIDDEN, 'You cannot suspend your own account', 403);
    const user = await prisma.$transaction(async (tx) => {
      const result = await tx.user.update({ where: { id }, data: { isActive: active }, select: userFields });
      await audit(tx, actor(req), active ? 'ACCOUNT_REACTIVATED' : 'ACCOUNT_SUSPENDED', id, { reason });
      return result;
    });
    res.json({ success: true, data: user });
  } catch (error) { next(error); }
});

adminRouter.patch('/users/:id/review', async (req, res, next) => {
  try {
    const id = idSchema.parse(req.params.id);
    const user = await prisma.$transaction(async (tx) => {
      const result = await tx.user.update({ where: { id }, data: { businessReviewedAt: new Date() }, select: userFields });
      await audit(tx, actor(req), 'BUSINESS_REVIEWED', id);
      return result;
    });
    res.json({ success: true, data: user });
  } catch (error) { next(error); }
});

adminRouter.get('/payments', async (req, res, next) => {
  try {
    const { kind, page } = z.object({ kind: z.enum(['subscription', 'b2b']).default('subscription'), page: pageSchema }).parse(req.query);
    if (kind === 'subscription') {
      const rows = await prisma.subscriptionPaymentRecord.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * 50, take: 51, include: { user: { select: { fullName: true, businessName: true } } } });
      res.json({ success: true, data: { payments: rows.slice(0, 50), hasMore: rows.length > 50 } });
    } else {
      const rows = await prisma.paymentRecord.findMany({ orderBy: [{ paymentDate: 'desc' }, { id: 'desc' }], skip: (page - 1) * 50, take: 51,
        select: { id: true, amount: true, paymentStatus: true, paymentDate: true, paymentMethod: true,
          retailer: { select: { businessName: true, fullName: true } }, wholesaler: { select: { businessName: true, fullName: true } } } });
      res.json({ success: true, data: { payments: rows.slice(0, 50), hasMore: rows.length > 50 } });
    }
  } catch (error) { next(error); }
});

adminRouter.get('/balances', async (req, res, next) => {
  try {
    const page = pageSchema.parse(req.query.page);
    const rows = await prisma.ledgerAccount.findMany({ where: { currentBalance: { gt: 0 } },
      orderBy: [{ currentBalance: 'desc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 51,
      select: { id: true, currentBalance: true, lastTransactionAt: true,
        retailer: { select: { businessName: true, fullName: true } }, wholesaler: { select: { businessName: true, fullName: true } } } });
    res.json({ success: true, data: { balances: rows.slice(0, 50), hasMore: rows.length > 50 } });
  } catch (error) { next(error); }
});

adminRouter.get('/payment-notes/:kind/:id', async (req, res, next) => {
  try {
    const kind = z.enum(['subscription', 'b2b']).parse(req.params.kind);
    const id = idSchema.parse(req.params.id);
    const notes = await prisma.adminPaymentNote.findMany({ where: { targetType: kind, targetId: id }, orderBy: { createdAt: 'desc' }, take: 100 });
    res.json({ success: true, data: notes });
  } catch (error) { next(error); }
});

adminRouter.post('/payment-notes/:kind/:id', async (req, res, next) => {
  try {
    const kind = z.enum(['subscription', 'b2b']).parse(req.params.kind);
    const id = idSchema.parse(req.params.id);
    const { body } = z.object({ body: z.string().trim().min(1).max(2000) }).parse(req.body);
    const exists = kind === 'subscription' ? await prisma.subscriptionPaymentRecord.findUnique({ where: { id }, select: { id: true } })
      : await prisma.paymentRecord.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw missing();
    const note = await prisma.$transaction(async (tx) => {
      const created = await tx.adminPaymentNote.create({ data: { targetType: kind, targetId: id, body, authorId: actor(req) } });
      await audit(tx, actor(req), 'PAYMENT_NOTE_ADDED', id, { kind });
      return created;
    });
    res.status(201).json({ success: true, data: note });
  } catch (error) { next(error); }
});

adminRouter.get('/audit', async (req, res, next) => {
  try {
    const page = pageSchema.parse(req.query.page);
    const rows = await prisma.adminAuditEvent.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * 50, take: 51 });
    res.json({ success: true, data: { events: rows.slice(0, 50), hasMore: rows.length > 50 } });
  } catch (error) { next(error); }
});

registerAdminFeatures(adminRouter);
registerAdminFollowUps(adminRouter);
registerAdminAnnouncements(adminRouter);
registerAdminAccountActivity(adminRouter);
