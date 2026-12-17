import 'dotenv/config';
import { Prisma } from '@prisma/client';
import { prisma } from '../db';

async function main() {
  const args = process.argv.slice(2);
  const emails = [...new Set(args.filter((arg) => !arg.startsWith('--')).map((email) => email.trim().toLowerCase()))];
  if (emails.length !== 2 || emails.some((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new Error('Provide exactly two distinct admin email addresses.');
  }
  const source = new URL(process.env.DATABASE_URL || '');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname);
  if (args.includes('--apply') && !local && !args.includes('--allow-remote')) {
    throw new Error('Remote changes require the explicit --allow-remote flag.');
  }
  const inspect = async (db: typeof prisma | Prisma.TransactionClient) => {
    const users = await db.user.findMany({ where: { email: { in: emails, mode: 'insensitive' } },
      select: { id: true, email: true, userType: true, isActive: true, isEmailVerified: true, approvalStatus: true } });
    if (users.length !== 2 || users.some((user) => !user.isActive || !user.isEmailVerified ||
      user.userType === 'driver' || !['PENDING', 'APPROVED'].includes(user.approvalStatus))) {
      throw new Error('Both accounts must exist, be active, email-verified business owners, and be pending or approved.');
    }
    return users;
  };
  if (!args.includes('--apply')) {
    console.log(JSON.stringify({ mode: 'dry-run', accounts: await inspect(prisma) }, null, 2));
    return;
  }
  const users = await prisma.$transaction(async (tx) => {
    const accounts = await inspect(tx);
    const now = new Date();
    for (const account of accounts) {
      if (account.approvalStatus === 'APPROVED') continue;
      const changed = await tx.user.updateMany({ where: { id: account.id, isActive: true, isEmailVerified: true, approvalStatus: 'PENDING' },
        data: { approvalStatus: 'APPROVED', approvalReviewedAt: now, approvalReviewedBy: 'operator-bootstrap' } });
      if (changed.count !== 1) throw new Error('Account changed during approval.');
      await tx.userSubscription.updateMany({ where: { userId: account.id, isTrial: true, status: 'trial' },
        data: { startedAt: now, expiresAt: new Date(now.getTime() + 60 * 86_400_000), trialDaysRemaining: 60 } });
      await tx.adminAuditEvent.create({ data: { actorId: 'operator-bootstrap', action: 'admin.bootstrap_approved', targetId: account.id } });
    }
    return accounts;
  });
  console.log(JSON.stringify({ mode: 'applied', accounts: users.map(({ id, email }) => ({ id, email })) }, null, 2));
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Bootstrap failed.');
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
