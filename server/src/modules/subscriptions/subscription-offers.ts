import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { AppError, AppErrorCode } from '../../utils/app-error';

type Db = Prisma.TransactionClient | typeof prisma;
export async function lockOfferTenant(tx: Prisma.TransactionClient, userId: string) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${`subscription:tenant:${userId}`}, 0))`;
}

export function activeOffer(db: Db, userId: string, now = new Date()) {
  return db.adminSubscriptionOffer.findFirst({ where: { userId, revokedAt: null, redeemedAt: null,
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, orderBy: { createdAt: 'desc' } });
}

async function releaseExpiredQuote(userId: string) {
  const quote = await prisma.subscriptionCheckoutQuote.findFirst({ where: { userId, consumedAt: null, releasedAt: null,
    expiresAt: { lte: new Date() } }, orderBy: { createdAt: 'asc' } });
  if (!quote) return;
  if (quote.paymentLinkId) {
    const key = process.env.RAZORPAY_KEY_ID?.trim();
    const secret = process.env.RAZORPAY_KEY_SECRET?.trim();
    if (!key || !secret) throw new AppError(AppErrorCode.CONFLICT, 'The previous payment link needs reconciliation', 409);
    let status: unknown;
    try {
      const response = await fetch(`https://api.razorpay.com/v1/payment_links/${encodeURIComponent(quote.paymentLinkId)}`, {
        headers: { Authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}` }, signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error();
      status = (await response.json() as { status?: unknown }).status;
    } catch { throw new AppError(AppErrorCode.CONFLICT, 'Could not confirm the previous payment link status', 409); }
    if (status !== 'expired' && status !== 'cancelled') {
      throw new AppError(AppErrorCode.CONFLICT, 'The previous payment link is awaiting confirmation', 409);
    }
  }
  await prisma.subscriptionCheckoutQuote.updateMany({ where: { id: quote.id, consumedAt: null, releasedAt: null }, data: { releasedAt: new Date() } });
}

export async function prepareOfferQuote(userId: string, packageCode: string, billingMonths: number, base: Prisma.Decimal) {
  if (!await activeOffer(prisma, userId)) return null;
  await releaseExpiredQuote(userId);
  return prisma.$transaction(async (tx) => {
    await lockOfferTenant(tx, userId);
    const offer = await activeOffer(tx, userId);
    if (!offer) return null;
    if (offer.percent === 100 && offer.kind === 'LIFETIME') {
      const current = await tx.userSubscription.findUnique({ where: { userId }, include: { package: true } });
      if (current?.lastPaymentDate && current.package.packageCode === packageCode && current.expiresAt && current.expiresAt > new Date()) {
        throw new AppError(AppErrorCode.CONFLICT, 'Your current plan is already active. Claim the offer when it is due for renewal.', 409);
      }
    }
    const pending = await tx.subscriptionCheckoutQuote.findFirst({ where: { userId, consumedAt: null, releasedAt: null }, orderBy: { createdAt: 'desc' } });
    if (pending) {
      if (pending.offerId === offer.id && pending.packageCode === packageCode && pending.billingMonths === billingMonths && pending.paymentUrl && pending.expiresAt > new Date()) return pending;
      throw new AppError(AppErrorCode.CONFLICT, 'A previous offer checkout is still pending. Complete it or wait for its payment link to expire.', 409);
    }
    const amount = base.mul(100 - offer.percent).div(100).toDecimalPlaces(2);
    return tx.subscriptionCheckoutQuote.create({ data: { userId, offerId: offer.id, packageCode, billingMonths,
      baseAmount: base, amount, expiresAt: new Date(Date.now() + 30 * 60_000) } });
  });
}
