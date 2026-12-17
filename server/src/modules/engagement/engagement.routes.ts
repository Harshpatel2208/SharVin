import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { prisma } from '../../db';
import { authenticate } from '../../middleware/auth.middleware';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { getOnboardingProgress } from './onboarding.service';

export const engagementRouter = Router();
engagementRouter.use(authenticate, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const tenant = (req: unknown) => (req as AuthenticatedRequest).user!.tenantId;
const limiter = rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false });
const id = z.string().uuid();

engagementRouter.get('/announcements', async (req, res, next) => {
  try {
    const page = z.coerce.number().int().min(1).max(100_000).default(1).parse(req.query.page);
    const rows = await prisma.notification.findMany({ where: { userId: tenant(req), notificationType: 'admin_announcement',
      isDeleted: false, entityId: { not: null } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * 20, take: 21, select: { entityId: true, title: true, message: true, createdAt: true } });
    res.json({ success: true, data: { announcements: rows.slice(0, 20).map((r) => ({ id: r.entityId,
      title: r.title, body: r.message, createdAt: r.createdAt })), hasMore: rows.length > 20 } });
  } catch (error) { next(error); }
});

engagementRouter.get('/announcements/:id', async (req, res, next) => {
  try {
    const announcementId = id.parse(req.params.id);
    const recipient = await prisma.notification.findFirst({ where: { userId: tenant(req), entityId: announcementId,
      notificationType: 'admin_announcement', isDeleted: false }, select: { id: true } });
    const announcement = recipient && await prisma.adminAnnouncement.findUnique({ where: { id: announcementId },
      select: { id: true, title: true, body: true, createdAt: true } });
    if (!announcement) throw new AppError(AppErrorCode.NOT_FOUND, 'Announcement not found', 404);
    res.json({ success: true, data: announcement });
  } catch (error) { next(error); }
});

engagementRouter.get('/onboarding', async (req, res, next) => {
  try {
    res.json({ success: true, data: await getOnboardingProgress(tenant(req)) });
  } catch (error) { next(error); }
});
engagementRouter.get('/features', async (req, res, next) => {
  try {
    const page = z.coerce.number().int().min(1).max(100_000).default(1).parse(req.query.page);
    const userId = tenant(req);
    const rows = await prisma.productFeedback.findMany({ where: { kind: 'FEATURE' }, orderBy: [{ votes: { _count: 'desc' } }, { createdAt: 'desc' }],
      skip: (page - 1) * 50, take: 51, select: { id: true, title: true, body: true, status: true, createdAt: true,
        _count: { select: { votes: true } }, votes: { where: { userId }, select: { userId: true } } } });
    res.json({ success: true, data: { features: rows.slice(0, 50).map(({ votes, ...row }) => ({ ...row, voted: votes.length > 0 })), hasMore: rows.length > 50 } });
  } catch (error) { next(error); }
});
engagementRouter.get('/features/:id', async (req, res, next) => {
  try {
    const feedbackId = id.parse(req.params.id);
    const row = await prisma.productFeedback.findFirst({ where: { id: feedbackId, kind: 'FEATURE' },
      select: { id: true, title: true, body: true, status: true, _count: { select: { votes: true } },
        votes: { where: { userId: tenant(req) }, select: { userId: true } } } });
    if (!row) throw new AppError(AppErrorCode.NOT_FOUND, 'Feature request not found', 404);
    const { votes, ...feature } = row;
    res.json({ success: true, data: { ...feature, voted: votes.length > 0 } });
  } catch (error) { next(error); }
});
engagementRouter.post('/feedback', limiter, async (req, res, next) => {
  try {
    const input = z.object({ kind: z.enum(['FEATURE', 'FEEDBACK', 'CHURN']), title: z.string().trim().min(1).max(120),
      body: z.string().trim().min(1).max(3000) }).parse(req.body);
    const result = await prisma.productFeedback.create({ data: { ...input, userId: tenant(req) }, select: { id: true } });
    res.status(201).json({ success: true, data: result });
  } catch (error) { next(error); }
});
engagementRouter.put('/features/:id/vote', async (req, res, next) => {
  try {
    const feedbackId = id.parse(req.params.id);
    const userId = tenant(req);
    const { voted } = z.object({ voted: z.boolean() }).parse(req.body);
    const feature = await prisma.productFeedback.findFirst({ where: { id: feedbackId, kind: 'FEATURE' }, select: { id: true } });
    if (!feature) throw new AppError(AppErrorCode.NOT_FOUND, 'Feature request not found', 404);
    if (voted) await prisma.feedbackVote.upsert({ where: { feedbackId_userId: { feedbackId, userId } }, create: { feedbackId, userId }, update: {} });
    else await prisma.feedbackVote.deleteMany({ where: { feedbackId, userId } });
    res.json({ success: true, data: { voted } });
  } catch (error) { next(error); }
});
