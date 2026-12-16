import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { EmailService } from '../../services/email.service';

type Db = Prisma.TransactionClient | typeof prisma;

export function audit(db: Db, actorId: string, action: string, targetId?: string, details?: Prisma.InputJsonValue) {
  return db.adminAuditEvent.create({ data: { actorId, action, targetId, details } });
}

export async function recordActivity(userId: string): Promise<void> {
  const now = new Date();
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  try {
    await prisma.adminActivityDay.upsert({ where: { userId_day: { userId, day } }, create: { userId, day }, update: {} });
  } catch { console.error('[SharVin] Could not record activity day.'); }
}

let mailWorkerRunning = false;
async function deliverAdminMail(): Promise<void> {
  const recipient = process.env.ADMIN_NOTIFICATION_EMAIL?.trim();
  if (!recipient || mailWorkerRunning) return;
  mailWorkerRunning = true;
  try {
    const now = new Date();
    const rows = await prisma.adminMailOutbox.findMany({ where: {
      sentAt: null, nextAttemptAt: { lte: now }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
    }, take: 25, orderBy: { nextAttemptAt: 'asc' }, select: { id: true, attempts: true, user: { select: { fullName: true, businessName: true, businessTier: true } } } });
    for (const row of rows) {
      const claimed = await prisma.adminMailOutbox.updateMany({ where: { id: row.id, sentAt: null,
        nextAttemptAt: { lte: now }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
        data: { leaseUntil: new Date(Date.now() + 60_000), attempts: { increment: 1 } } });
      if (!claimed.count) continue;
      try {
        const url = new URL('/admin/users?status=PENDING', process.env.FRONTEND_URL || 'http://localhost:5173');
        await EmailService.sendSupportReply(recipient, 'SharVin Admin', 'New SharVin signup needs approval',
          `A new account is awaiting approval.\nBusiness: ${row.user.businessName || row.user.fullName}\nTier: ${row.user.businessTier || 'Not specified'}\nReview: ${url}`);
        await prisma.adminMailOutbox.update({ where: { id: row.id }, data: { sentAt: new Date(), leaseUntil: null } });
      } catch {
        const delay = Math.min(60, 2 ** Math.min(row.attempts + 1, 6)) * 60_000;
        await prisma.adminMailOutbox.update({ where: { id: row.id }, data: { leaseUntil: null, nextAttemptAt: new Date(Date.now() + delay) } });
      }
    }
  } catch { console.error('[SharVin] Admin email queue could not be processed.'); }
  finally { mailWorkerRunning = false; }
}

export function startAdminMailWorker(): void {
  void deliverAdminMail();
  const timer = setInterval(() => void deliverAdminMail(), 60_000);
  timer.unref();
}
