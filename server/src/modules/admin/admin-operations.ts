import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { EmailService } from '../../services/email.service';
import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { isPlatformAdmin } from '../../middleware/platform-admin.middleware';
import { JwtAuthPayload } from '../../types/auth.types';

type Db = Prisma.TransactionClient | typeof prisma;

export function adminUserIds(): string[] {
  return [...new Set((process.env.SHARVIN_ADMIN_USER_IDS || '').split(',').map((id) => id.trim()).filter(Boolean))];
}

function notificationEmails(value: string): string[] {
  return [...new Set(value.split(',').map((email) => email.trim().toLowerCase())
    .filter((email) => /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email)))];
}

async function configuredAdmins(db: Db) {
  return db.user.findMany({
    where: { id: { in: adminUserIds() }, isActive: true, isEmailVerified: true, approvalStatus: 'APPROVED', userType: { not: 'driver' } },
    select: { id: true, email: true },
  });
}

function adminRecipients(admins: { email: string | null }[]): string[] {
  return notificationEmails([
    ...admins.flatMap((admin) => admin.email ? [admin.email] : []),
    process.env.ADMIN_NOTIFICATION_EMAILS || '', process.env.ADMIN_NOTIFICATION_EMAIL || '',
  ].join(','));
}

export async function enqueueAdminSignup(tx: Prisma.TransactionClient, user: {
  id: string; fullName: string; businessName: string | null; businessTier: string | null;
}): Promise<void> {
  const admins = await configuredAdmins(tx);
  const url = '/admin/users?status=PENDING';
  if (admins.length) await tx.notification.createMany({ data: admins.map((admin) => ({
    userId: admin.id, notificationType: 'admin_signup_pending', category: 'GENERAL',
    title: 'New signup needs approval', message: `${user.businessName || user.fullName} is awaiting approval.`,
    targetUrl: url, actionUrl: url, entityId: user.id,
  })) });
  const present = admins.length ? await tx.userSession.count({
    where: { userId: { in: admins.map((admin) => admin.id) }, isActive: true, expiresAt: { gt: new Date() } },
  }) : 0;
  if (present) return;
  const recipients = adminRecipients(admins);
  // Keep an unconfigured job pending so it can be delivered after configuration.
  await tx.adminMailOutbox.create({ data: { userId: user.id, ...(recipients.length ? { pendingRecipients: recipients } : {}) } });
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function trackAdminSession(token: string, previousToken?: string): Promise<void> {
  const claims = jwt.decode(token) as JwtAuthPayload | null;
  if (!claims?.exp || !isPlatformAdmin(claims)) return;
  const sessionToken = tokenHash(token);
  await prisma.$transaction(async (tx) => {
    if (previousToken && previousToken !== token) {
      await tx.userSession.updateMany({ where: { sessionToken: tokenHash(previousToken), userId: claims.userId }, data: { isActive: false } });
    }
    await tx.userSession.upsert({
      where: { sessionToken },
      create: { userId: claims.userId, sessionToken, expiresAt: new Date(claims.exp! * 1000) },
      update: { isActive: true, lastActivityAt: new Date() },
    });
  });
}

export async function endAdminSession(token: string): Promise<void> {
  await prisma.userSession.updateMany({ where: { sessionToken: tokenHash(token) }, data: { isActive: false } });
}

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
  if (mailWorkerRunning) return;
  mailWorkerRunning = true;
  try {
    const now = new Date();
    const rows = await prisma.adminMailOutbox.findMany({ where: {
      sentAt: null, nextAttemptAt: { lte: now }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
    }, take: 25, orderBy: { nextAttemptAt: 'asc' }, select: { id: true, attempts: true, pendingRecipients: true, user: { select: { fullName: true, businessName: true, businessTier: true } } } });
    for (const row of rows) {
      const claimed = await prisma.adminMailOutbox.updateMany({ where: { id: row.id, sentAt: null,
        nextAttemptAt: { lte: now }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
        data: { leaseUntil: new Date(Date.now() + 60_000), attempts: { increment: 1 } } });
      if (!claimed.count) continue;
      try {
        let recipients = Array.isArray(row.pendingRecipients)
          ? notificationEmails(row.pendingRecipients.filter((value): value is string => typeof value === 'string').join(','))
          : adminRecipients(await configuredAdmins(prisma));
        if (!recipients.length && row.pendingRecipients === null) throw new Error('Admin email recipients not configured');
        await prisma.adminMailOutbox.update({ where: { id: row.id }, data: { pendingRecipients: recipients } });
        const url = new URL('/admin/users?status=PENDING', process.env.FRONTEND_URL || 'http://localhost:5173');
        while (recipients.length) {
          await EmailService.sendSupportReply(recipients[0], 'SharVin Admin', 'New SharVin signup needs approval',
            `A new account is awaiting approval.\nBusiness: ${row.user.businessName || row.user.fullName}\nTier: ${row.user.businessTier || 'Not specified'}\nReview: ${url}`);
          recipients = recipients.slice(1);
          await prisma.adminMailOutbox.update({ where: { id: row.id }, data: { pendingRecipients: recipients } });
        }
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
