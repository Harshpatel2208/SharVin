import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../db';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { audit } from './admin-operations';

const actions = ['ACCOUNT_APPROVED', 'ACCOUNT_REJECTED', 'ACCOUNT_REACTIVATED', 'ACCOUNT_SUSPENDED', 'BUSINESS_REVIEWED'];

export function registerAdminAccountActivity(router: Router) {
  router.get('/users/:id/activity', async (req, res, next) => {
    try {
      const id = z.string().min(1).max(160).parse(req.params.id);
      const user = await prisma.user.findUnique({ where: { id }, select: { createdAt: true, lastLoginAt: true,
        approvalReviewedAt: true, approvalStatus: true, businessReviewedAt: true,
        activityDays: { orderBy: { day: 'desc' }, take: 30, select: { day: true } } } });
      if (!user) throw new AppError(AppErrorCode.NOT_FOUND, 'Account not found', 404);
      const changes = await prisma.adminAuditEvent.findMany({ where: { targetId: id, action: { in: actions } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 30, select: { action: true, createdAt: true } });
      const events: { kind: string; at: Date; dateOnly?: boolean }[] = [{ kind: 'ACCOUNT_CREATED', at: user.createdAt }];
      if (user.lastLoginAt) events.push({ kind: 'LAST_LOGIN', at: user.lastLoginAt });
      if (user.approvalReviewedAt && ['APPROVED', 'REJECTED'].includes(user.approvalStatus) &&
        !changes.some((c) => c.action === 'ACCOUNT_' + user.approvalStatus)) {
        events.push({ kind: 'ACCOUNT_' + user.approvalStatus, at: user.approvalReviewedAt });
      }
      if (user.businessReviewedAt && !changes.some((c) => c.action === 'BUSINESS_REVIEWED')) events.push({ kind: 'BUSINESS_REVIEWED', at: user.businessReviewedAt });
      for (const change of changes) events.push({ kind: change.action, at: change.createdAt });
      for (const day of user.activityDays) events.push({ kind: 'ACTIVE_DAY', at: day.day, dateOnly: true });
      events.sort((a, b) => b.at.getTime() - a.at.getTime());
      await audit(prisma, (req as AuthenticatedRequest).user!.userId, 'USER_ACTIVITY_VIEWED', id);
      res.json({ success: true, data: { events } });
    } catch (error) { next(error); }
  });
}
