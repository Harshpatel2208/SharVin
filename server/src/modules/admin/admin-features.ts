import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../db';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { lockOfferTenant } from '../subscriptions/subscription-offers';
import { audit } from './admin-operations';
import { registerAdminReports } from './admin-reports';

const actor = (req: unknown) => (req as AuthenticatedRequest).user!.userId;
const id = z.string().min(1).max(160);
const page = z.coerce.number().int().min(1).max(100_000).default(1);
export const siteContentInput = z.object({
  enabled: z.boolean(),
  title: z.string().trim().max(120),
  body: z.string().trim().max(3000),
});
const contentKey = z.enum(['banner', 'releaseNotes']);
export const emptySiteContent = { enabled: false, title: '', body: '' };

export function subscriptionMonthRange(now = new Date()) {
  const offset = 330 * 60_000;
  const india = new Date(now.getTime() + offset);
  return {
    start: new Date(Date.UTC(india.getUTCFullYear(), india.getUTCMonth(), 1) - offset),
    end: new Date(Date.UTC(india.getUTCFullYear(), india.getUTCMonth() + 1, 1) - offset),
  };
}

export const publicSiteRouter = Router();
publicSiteRouter.get('/content', async (_req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const rows = await prisma.adminSiteContent.findMany({ where: { key: { in: ['banner', 'releaseNotes'] } } });
    const read = (key: string) => {
      const parsed = siteContentInput.safeParse(rows.find((row) => row.key === key)?.value);
      return parsed.success && parsed.data.enabled ? parsed.data : emptySiteContent;
    };
    res.json({ success: true, data: { banner: read('banner'), releaseNotes: read('releaseNotes') } });
  } catch (error) { next(error); }
});

export function registerAdminFeatures(router: Router) {
  router.get('/subscription-status', async (req, res, next) => {
    try {
      const current = page.parse(req.query.page);
      const rows = await prisma.userSubscription.findMany({ orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: (current - 1) * 50, take: 51, select: {
          id: true, status: true, isTrial: true, expiresAt: true, lastPaymentDate: true, amountPaid: true,
          user: { select: { id: true, fullName: true, businessName: true } },
          package: { select: { packageCode: true, packageName: true, priceMonthly: true } },
        } });
      const { start, end } = subscriptionMonthRange();
      // Only verified payment webhooks represent money received. Offers and simulations do not.
      const where = { source: 'webhook', createdAt: { gte: start, lt: end } };
      const visible = rows.slice(0, 50);
      const [total, byUser] = await Promise.all([
        prisma.subscriptionPaymentRecord.aggregate({ where, _sum: { amount: true } }),
        prisma.subscriptionPaymentRecord.groupBy({ by: ['userId'], where: {
          ...where, userId: { in: visible.map((row) => row.user.id) },
        }, _sum: { amount: true } }),
      ]);
      const received = new Map(byUser.map((row) => [row.userId, row._sum.amount]));
      res.json({ success: true, data: {
        subscriptions: visible.map((row) => ({ ...row, receivedThisMonth: received.get(row.user.id) ?? 0 })),
        month: { start, end, received: total._sum.amount ?? 0 }, hasMore: rows.length > 50,
      } });
    } catch (error) { next(error); }
  });
  router.get('/offers', async (req, res, next) => {
    try {
      const input = z.object({ userId: id.optional(), page }).parse(req.query);
      const rows = await prisma.adminSubscriptionOffer.findMany({
        where: input.userId ? { userId: input.userId } : {},
        include: { user: { select: { fullName: true, businessName: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (input.page - 1) * 50, take: 51,
      });
      res.json({ success: true, data: { offers: rows.slice(0, 50), hasMore: rows.length > 50 } });
    } catch (error) { next(error); }
  });
  router.post('/offers', async (req, res, next) => {
    try {
      const input = z.object({ userId: id, kind: z.enum(['NEXT_BILL', 'LIFETIME']), percent: z.number().int().min(1).max(100),
        expiresAt: z.string().datetime().nullable().optional() }).parse(req.body);
      if (input.expiresAt && new Date(input.expiresAt) <= new Date()) throw new AppError(AppErrorCode.BAD_REQUEST, 'Expiry must be in the future', 400);
      if (input.kind === 'LIFETIME' && input.expiresAt) throw new AppError(AppErrorCode.BAD_REQUEST, 'Lifetime offers do not have an expiry', 400);
      const result = await prisma.$transaction(async (tx) => {
        await lockOfferTenant(tx, input.userId);
        const user = await tx.user.findUnique({ where: { id: input.userId }, select: { id: true } });
        if (!user) throw new AppError(AppErrorCode.NOT_FOUND, 'Account not found', 404);
        await tx.adminSubscriptionOffer.updateMany({ where: { userId: input.userId, revokedAt: null, redeemedAt: null }, data: { revokedAt: new Date() } });
        const offer = await tx.adminSubscriptionOffer.create({ data: { ...input, expiresAt: input.expiresAt ? new Date(input.expiresAt) : null, createdBy: actor(req) } });
        await audit(tx, actor(req), 'OFFER_CREATED', offer.id, { userId: input.userId, kind: input.kind, percent: input.percent });
        return offer;
      });
      res.status(201).json({ success: true, data: result });
    } catch (error) { next(error); }
  });
  router.patch('/offers/:id/revoke', async (req, res, next) => {
    try {
      const offerId = id.parse(req.params.id);
      const result = await prisma.$transaction(async (tx) => {
        const offer = await tx.adminSubscriptionOffer.findUnique({ where: { id: offerId } });
        if (!offer) throw new AppError(AppErrorCode.NOT_FOUND, 'Offer not found', 404);
        await lockOfferTenant(tx, offer.userId);
        const updated = await tx.adminSubscriptionOffer.update({ where: { id: offerId }, data: { revokedAt: new Date() } });
        await audit(tx, actor(req), 'OFFER_REVOKED', offerId);
        return updated;
      });
      res.json({ success: true, data: result });
    } catch (error) { next(error); }
  });
  router.get('/website', async (_req, res, next) => {
    try {
      const rows = await prisma.adminSiteContent.findMany({ where: { key: { in: ['banner', 'releaseNotes'] } } });
      const read = (key: string) => siteContentInput.parse(rows.find((row) => row.key === key)?.value ?? emptySiteContent);
      res.json({ success: true, data: { banner: read('banner'), releaseNotes: read('releaseNotes') } });
    } catch (error) { next(error); }
  });
  router.put('/website/:key', async (req, res, next) => {
    try {
      const key = contentKey.parse(req.params.key);
      const value = siteContentInput.parse(req.body);
      if (value.enabled && (!value.title || !value.body)) throw new AppError(AppErrorCode.BAD_REQUEST, 'Title and text are required to publish', 400);
      await prisma.$transaction(async (tx) => {
        await tx.adminSiteContent.upsert({ where: { key }, create: { key, value, updatedBy: actor(req) }, update: { value, updatedBy: actor(req) } });
        await audit(tx, actor(req), 'WEBSITE_CONTENT_UPDATED', key);
      });
      res.json({ success: true, data: value });
    } catch (error) { next(error); }
  });
  router.get('/feedback', async (req, res, next) => {
    try {
      const { page: current, kind } = z.object({ page, kind: z.enum(['FEATURE', 'FEEDBACK', 'CHURN']).optional() }).parse(req.query);
      const rows = await prisma.productFeedback.findMany({ where: kind ? { kind } : {}, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (current - 1) * 50, take: 51, include: { user: { select: { businessName: true, fullName: true } }, _count: { select: { votes: true } } } });
      res.json({ success: true, data: { feedback: rows.slice(0, 50), hasMore: rows.length > 50 } });
    } catch (error) { next(error); }
  });
  router.patch('/feedback/:id', async (req, res, next) => {
    try {
      const feedbackId = id.parse(req.params.id);
      const { status } = z.object({ status: z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED']) }).parse(req.body);
      const result = await prisma.$transaction(async (tx) => {
        // Serialize status changes so retries and simultaneous admins do not send duplicate notices.
        await tx.$queryRaw`SELECT feedback_id FROM product_feedback WHERE feedback_id = ${feedbackId} FOR UPDATE`;
        const previous = await tx.productFeedback.findUnique({ where: { id: feedbackId } });
        if (!previous) throw new AppError(AppErrorCode.NOT_FOUND, 'Feedback not found', 404);
        if (previous.status === status) return previous;
        const row = await tx.productFeedback.update({ where: { id: feedbackId }, data: { status } });
        if (row.kind === 'FEATURE') {
          const label = status === 'IN_PROGRESS' ? 'In progress' : status === 'RESOLVED' ? 'Resolved' : 'Open';
          await tx.notification.create({ data: { userId: row.userId, notificationType: 'feature_status_updated',
            category: 'GENERAL', targetUrl: '/help?feedbackId=' + encodeURIComponent(row.id), entityId: row.id,
            title: 'Feature request updated', message: row.title + ' · ' + label } });
        }
        await audit(tx, actor(req), 'FEEDBACK_STATUS_UPDATED', feedbackId, { status });
        return row;
      });
      res.json({ success: true, data: result });
    } catch (error) { next(error); }
  });
  registerAdminReports(router);
}
