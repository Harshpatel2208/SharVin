import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../db';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { audit } from './admin-operations';

const inputSchema = z.object({ requestId: z.string().uuid(), title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(3000), recipientIds: z.array(z.string().uuid()).min(1).max(100) })
  .refine((v) => new Set(v.recipientIds).size === v.recipientIds.length, 'Duplicate recipients are not allowed.');
const conflict = () => new AppError(AppErrorCode.CONFLICT, 'This request ID was already used for a different announcement.', 409);
const publicFields = { id: true, title: true, body: true, recipientCount: true, createdAt: true } as const;

export function registerAdminAnnouncements(router: Router) {
  router.get('/announcements', async (req, res, next) => {
    try {
      const page = z.coerce.number().int().min(1).max(100_000).default(1).parse(req.query.page);
      const rows = await prisma.adminAnnouncement.findMany({ select: publicFields, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * 50, take: 51 });
      res.json({ success: true, data: { announcements: rows.slice(0, 50), hasMore: rows.length > 50 } });
    } catch (error) { next(error); }
  });

  router.get('/announcements/:id/recipients', async (req, res, next) => {
    try {
      const announcementId = z.string().uuid().parse(req.params.id);
      const page = z.coerce.number().int().min(1).max(100_000).default(1).parse(req.query.page);
      const announcement = await prisma.adminAnnouncement.findUnique({ where: { id: announcementId }, select: { recipientCount: true } });
      if (!announcement) throw new AppError(AppErrorCode.NOT_FOUND, 'Announcement not found', 404);
      const where = { notificationType: 'admin_announcement', entityId: announcementId };
      const [read, unread, rows] = await prisma.$transaction([
        prisma.notification.count({ where: { ...where, isRead: true } }),
        prisma.notification.count({ where: { ...where, isRead: false } }),
        prisma.notification.findMany({ where, orderBy: [{ userId: 'asc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 51,
          select: { userId: true, isRead: true, readAt: true, user: { select: { fullName: true, businessName: true } } } }),
      ]);
      res.json({ success: true, data: { sent: announcement.recipientCount, read, unread,
        unavailable: Math.max(0, announcement.recipientCount - read - unread), recipients: rows.slice(0, 50), hasMore: rows.length > 50 } });
    } catch (error) { next(error); }
  });

  router.post('/announcements', async (req, res, next) => {
    try {
      const { requestId, title, body, recipientIds } = inputSchema.parse(req.body);
      const actorId = (req as AuthenticatedRequest).user!.userId;
      const ids = [...recipientIds].sort();
      const requestHash = createHash('sha256').update(JSON.stringify({ title, body, ids })).digest('hex');
      const replay = (row: { createdBy: string; requestHash: string }) => {
        if (row.createdBy !== actorId || row.requestHash !== requestHash) throw conflict();
      };
      let result;
      try {
        result = await prisma.$transaction(async (tx) => {
          const existing = await tx.adminAnnouncement.findUnique({ where: { id: requestId } });
          if (existing) { replay(existing); return existing; }
          const count = await tx.user.count({ where: { id: { in: ids }, approvalStatus: 'APPROVED', isActive: true } });
          if (count !== ids.length) throw new AppError(AppErrorCode.BAD_REQUEST, 'Every recipient must be an active approved account.', 400);
          const announcement = await tx.adminAnnouncement.create({ data: { id: requestId, title, body,
            recipientCount: ids.length, requestHash, createdBy: actorId } });
          await tx.notification.createMany({ data: ids.map((userId) => ({ userId, notificationType: 'admin_announcement', category: 'GENERAL',
            entityId: requestId, targetUrl: '/help?announcementId=' + requestId, title, message: body })) });
          await audit(tx, actorId, 'ANNOUNCEMENT_SENT', requestId, { recipientCount: ids.length });
          return announcement;
        });
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
        const existing = await prisma.adminAnnouncement.findUnique({ where: { id: requestId } });
        if (!existing) throw error;
        replay(existing); result = existing;
      }
      res.status(201).json({ success: true, data: { id: result.id, recipientCount: result.recipientCount } });
    } catch (error) { next(error); }
  });
}
