import { Prisma } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../db';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { audit } from './admin-operations';

const userIdSchema = z.string().min(1).max(160);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, 'Enter a valid date.');
const inputSchema = z.object({
  status: z.enum(['OPEN', 'CONTACTED', 'DONE']),
  note: z.string().trim().max(2000),
  dueDate: dateSchema.nullable(),
  expectedVersion: z.number().int().positive().nullable(),
});
const includeUser = { user: { select: { id: true, fullName: true, businessName: true } } } as const;
const conflict = () => new AppError(AppErrorCode.CONFLICT, 'This follow-up changed. Reload it and try again.', 409);

export function registerAdminFollowUps(router: Router) {
  router.get('/follow-ups', async (req, res, next) => {
    try {
      const { page, due } = z.object({ page: z.coerce.number().int().min(1).max(100_000).default(1),
        due: z.enum(['all', 'overdue', 'today', 'upcoming', 'unscheduled']).default('all') }).parse(req.query);
      const now = new Date();
      const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      const tomorrow = new Date(today.getTime() + 86_400_000);
      const open = { status: { in: ['OPEN', 'CONTACTED'] } };
      const filters = {
        overdue: { ...open, dueDate: { lt: today } },
        today: { ...open, dueDate: today },
        upcoming: { ...open, dueDate: { gte: tomorrow } },
        unscheduled: { ...open, dueDate: null },
      };
      const [rows, overdue, dueToday, upcoming, unscheduled] = await Promise.all([
        prisma.adminFollowUp.findMany({ where: due === 'all' ? {} : filters[due], include: includeUser,
          orderBy: due === 'all' ? [{ updatedAt: 'desc' }, { userId: 'asc' }] : [{ dueDate: 'asc' }, { updatedAt: 'desc' }, { userId: 'asc' }],
          skip: (page - 1) * 50, take: 51 }),
        prisma.adminFollowUp.count({ where: filters.overdue }), prisma.adminFollowUp.count({ where: filters.today }),
        prisma.adminFollowUp.count({ where: filters.upcoming }), prisma.adminFollowUp.count({ where: filters.unscheduled }),
      ]);
      res.json({ success: true, data: { followUps: rows.slice(0, 50), hasMore: rows.length > 50,
        counts: { overdue, today: dueToday, upcoming, unscheduled } } });
    } catch (error) { next(error); }
  });

  router.get('/follow-ups/:userId', async (req, res, next) => {
    try {
      const userId = userIdSchema.parse(req.params.userId);
      const user = await prisma.user.findFirst({ where: { id: userId, approvalStatus: 'APPROVED' },
        select: { id: true, fullName: true, businessName: true } });
      if (!user) throw new AppError(AppErrorCode.NOT_FOUND, 'Approved account not found', 404);
      const followUp = await prisma.adminFollowUp.findUnique({ where: { userId } });
      res.json({ success: true, data: { user, followUp } });
    } catch (error) { next(error); }
  });

  router.put('/follow-ups/:userId', async (req, res, next) => {
    try {
      const userId = userIdSchema.parse(req.params.userId);
      const { status, note, dueDate, expectedVersion } = inputSchema.parse(req.body);
      const actorId = (req as AuthenticatedRequest).user!.userId;
      const data = { status, note, dueDate: dueDate ? new Date(dueDate + 'T00:00:00.000Z') : null, updatedBy: actorId };
      const result = await prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({ where: { id: userId }, select: { approvalStatus: true } });
        if (!user || user.approvalStatus !== 'APPROVED') throw new AppError(AppErrorCode.NOT_FOUND, 'Approved account not found', 404);
        if (expectedVersion === null) {
          try { await tx.adminFollowUp.create({ data: { userId, ...data } }); }
          catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw conflict();
            throw error;
          }
        } else {
          const changed = await tx.adminFollowUp.updateMany({ where: { userId, version: expectedVersion },
            data: { ...data, version: { increment: 1 } } });
          if (changed.count !== 1) throw conflict();
        }
        await audit(tx, actorId, 'FOLLOW_UP_SAVED', userId, { status });
        return tx.adminFollowUp.findUniqueOrThrow({ where: { userId }, include: includeUser });
      });
      res.json({ success: true, data: result });
    } catch (error) { next(error); }
  });
}
