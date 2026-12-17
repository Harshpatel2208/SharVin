import assert from 'node:assert/strict';
import { prisma } from '../db';

// Tests outside the approval flow explicitly approve their own newly created fixture.
export async function approveFixtureSignup(phoneNumber: string) {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Use local PostgreSQL for this fixture.');
  const user = await prisma.user.findUniqueOrThrow({ where: { phoneNumber }, select: { id: true, approvalStatus: true } });
  assert.equal(user.approvalStatus, 'PENDING');
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { approvalStatus: 'APPROVED', approvalReviewedAt: now } });
    await tx.userSubscription.updateMany({ where: { userId: user.id, isTrial: true }, data: {
      startedAt: now, expiresAt: new Date(now.getTime() + 60 * 86_400_000), trialDaysRemaining: 60,
    } });
  });
  return user.id;
}
