import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../db';
import { AuthenticatedRequest } from '../../types/auth.types';
import { audit } from './admin-operations';

const dayMs = 86_400_000;
const utcDay = (date: Date) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
const shift = (date: Date, days: number) => new Date(date.getTime() + days * dayMs);
const pageSchema = z.coerce.number().int().min(1).max(100_000).default(1);
const actor = (req: unknown) => (req as AuthenticatedRequest).user!.userId;
const csv = (value: unknown) => {
  let text = value == null ? '' : value instanceof Date ? value.toISOString() : String(value);
  if (/^[\s]*[=+\-@\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
};
async function writeLine(res: import('express').Response, row: unknown[]) {
  if (res.destroyed) return;
  if (!res.write(row.map(csv).join(',') + '\r\n')) {
    await new Promise<void>((resolve) => {
      const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
      res.once('drain', done); res.once('close', done);
    });
  }
}

export function registerAdminReports(router: Router) {
  router.get('/reports', async (_req, res, next) => {
    try {
      const today = utcDay(new Date());
      const tracking = await prisma.adminActivityDay.findFirst({ orderBy: { day: 'asc' }, select: { day: true } });
      const periods = await Promise.all([7, 30, 90].map(async (days) => {
        const since = shift(today, 1 - days);
        const active = await prisma.user.count({ where: { approvalStatus: 'APPROVED', activityDays: { some: { day: { gte: since } } } } });
        // Cohorts include only signups after activity tracking began and old enough to reach the target day.
        const eligible = tracking ? await prisma.user.count({ where: {
          createdAt: { gte: tracking.day, lt: shift(today, -days) }, approvalStatus: 'APPROVED',
        } }) : 0;
        const retained = tracking ? await prisma.$queryRaw<Array<{ count: bigint }>>`
          SELECT COUNT(*) AS count FROM users u
          JOIN admin_activity_days a ON a.user_id = u.user_id AND a.day = u.created_at::date + ${days}::int
          WHERE u.approval_status = 'APPROVED' AND u.created_at >= ${tracking.day} AND u.created_at < ${shift(today, -days)}
        ` : [];
        return { days, active, eligible, retained: Number(retained[0]?.count ?? 0) };
      }));
      const [users, pending, newUsers] = await Promise.all([
        prisma.user.count(), prisma.user.count({ where: { approvalStatus: 'PENDING' } }),
        prisma.user.count({ where: { createdAt: { gte: shift(today, -6) } } }),
      ]);
      res.json({ success: true, data: { users, pending, newUsers, trackingSince: tracking?.day ?? null, periods } });
    } catch (error) { next(error); }
  });
  router.get('/inactive', async (req, res, next) => {
    try {
      const { page, days } = z.object({ page: pageSchema, days: z.coerce.number().int().refine((n) => [7, 30, 90].includes(n)).default(30) }).parse(req.query);
      const cutoff = shift(utcDay(new Date()), 1 - days);
      const rows = await prisma.user.findMany({ where: { approvalStatus: 'APPROVED', isActive: true, createdAt: { lt: cutoff },
        OR: [{ lastLoginAt: null }, { lastLoginAt: { lt: cutoff } }], activityDays: { none: { day: { gte: cutoff } } } },
      select: { id: true, fullName: true, businessName: true, lastLoginAt: true, createdAt: true,
        activityDays: { orderBy: { day: 'desc' }, take: 1, select: { day: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 51 });
      res.json({ success: true, data: { users: rows.slice(0, 50), hasMore: rows.length > 50 } });
    } catch (error) { next(error); }
  });
  router.get('/export', async (req, res, next) => {
    try {
      const kind = z.enum(['users', 'subscription', 'b2b', 'balances']).parse(req.query.kind);
      await audit(prisma, actor(req), 'CSV_EXPORTED', kind);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="sharvin-' + kind + '.csv"');
      let cursor: string | undefined;
      const headers = {
        users: ['ID', 'Name', 'Business', 'Email', 'Phone', 'Approval', 'Active', 'Created'],
        subscription: ['ID', 'User ID', 'Plan', 'Months', 'Amount', 'Base amount', 'Date'],
        b2b: ['ID', 'Retailer ID', 'Wholesaler ID', 'Amount', 'Status', 'Date'],
        balances: ['ID', 'Retailer ID', 'Wholesaler ID', 'Balance', 'Last transaction'],
      };
      await writeLine(res, headers[kind]);
      while (!res.destroyed) {
        const options = { orderBy: { id: 'asc' as const }, take: 250, ...(cursor && { cursor: { id: cursor }, skip: 1 }) };
        if (kind === 'users') {
          const rows = await prisma.user.findMany({ ...options, select: { id: true, fullName: true, businessName: true, email: true, phoneNumber: true, approvalStatus: true, isActive: true, createdAt: true } });
          for (const r of rows) await writeLine(res, [r.id, r.fullName, r.businessName, r.email, r.phoneNumber, r.approvalStatus, r.isActive, r.createdAt]);
          cursor = rows.at(-1)?.id;
        } else if (kind === 'subscription') {
          const rows = await prisma.subscriptionPaymentRecord.findMany(options);
          for (const r of rows) await writeLine(res, [r.id, r.userId, r.packageCode, r.billingMonths, r.amount, r.baseAmount, r.createdAt]);
          cursor = rows.at(-1)?.id;
        } else if (kind === 'b2b') {
          const rows = await prisma.paymentRecord.findMany({ ...options, select: { id: true, retailerId: true, wholesalerId: true, amount: true, paymentStatus: true, paymentDate: true } });
          for (const r of rows) await writeLine(res, [r.id, r.retailerId, r.wholesalerId, r.amount, r.paymentStatus, r.paymentDate]);
          cursor = rows.at(-1)?.id;
        } else {
          const rows = await prisma.ledgerAccount.findMany({ ...options, select: { id: true, retailerId: true, wholesalerId: true, currentBalance: true, lastTransactionAt: true } });
          for (const r of rows) await writeLine(res, [r.id, r.retailerId, r.wholesalerId, r.currentBalance, r.lastTransactionAt]);
          cursor = rows.at(-1)?.id;
        }
        if (!cursor) break;
      }
      res.end();
    } catch (error) { if (res.headersSent) res.destroy(); else next(error); }
  });
}
