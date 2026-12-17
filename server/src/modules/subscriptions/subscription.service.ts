import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Prisma, UserType } from '@prisma/client';
import { prisma } from '../../db';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { tradeProfile } from '../auth/auth-response';
import { canonicalSubscriptionPayment, CheckoutInput, readRazorpayNotes, razorpaySubscriptionCharge,
  razorpayWebhookSchema, SubscriptionPayment, webhookSchema } from './subscription.validation';
import { activeOffer, prepareOfferQuote } from './subscription-offers';

const DAY = 86_400_000;
const TRIAL_DAYS = 60;
const ACTIVE = 'active';
const basic = 'retailer_basic';
const full = 'retailer_full_pos';
const pro = 'wholesaler_pro';
const common = { b2bOrdering: true, khataLedger: true, returnBucket: true, commissionRatePct: 0 };
const premium = { posUnlimited: true, monthlyPosBillLimit: null, reportsAndCaPack: true, autoDraftLowStock: true, staffSubAccounts: true };
const planDefinitions = Object.freeze({
  [basic]: {
    displayName: { en: 'Retailer Basic', gu: 'રિટેલર બેઝિક', hi: 'रिटेलर बेसिक' },
    description: { en: '15 POS bills a month, B2B ordering, Khata and returns.', gu: 'દર મહિને 15 બિલ, ઓર્ડર, ખાતું અને રિટર્ન.', hi: 'हर महीने 15 बिल, ऑर्डर, खाता और रिटर्न।' },
    priceMonthly: 0, sortOrder: 1,
    features: { ...common, posUnlimited: false, monthlyPosBillLimit: 15, reportsAndCaPack: false, autoDraftLowStock: false, staffSubAccounts: false },
  },
  [full]: {
    displayName: { en: 'Full Retailer POS', gu: 'ફુલ રિટેલર POS', hi: 'फुल रिटेलर POS' },
    description: { en: 'Unlimited bills, reports, automatic reorder drafts and staff accounts.', gu: 'અમર્યાદિત બિલ, રિપોર્ટ અને સ્ટાફ એકાઉન્ટ.', hi: 'असीमित बिल, रिपोर्ट और स्टाफ खाते।' },
    priceMonthly: 499, sortOrder: 2, features: { ...common, ...premium },
  },
  [pro]: {
    displayName: { en: 'Wholesaler Pro', gu: 'હોલસેલર પ્રો', hi: 'होलसेलर प्रो' },
    description: { en: 'B2B selling, product schemes, reporting and staff accounts.', gu: 'B2B વેચાણ, સ્કીમ, રિપોર્ટ અને સ્ટાફ એકાઉન્ટ.', hi: 'B2B बिक्री, स्कीम, रिपोर्ट और स्टाफ खाते।' },
    priceMonthly: 799, sortOrder: 3, features: { ...common, ...premium, b2bSelling: true, schemesEngine: true },
  },
});

type PlanCode = keyof typeof planDefinitions;
type Subscription = Prisma.UserSubscriptionGetPayload<{ include: { package: true } }>;
type Entitlements = typeof common & {
  posUnlimited: boolean; monthlyPosBillLimit: number | null; reportsAndCaPack: boolean; autoDraftLowStock: boolean;
  staffSubAccounts: boolean; b2bSelling: boolean; schemesEngine: boolean;
};
export type Entitlement = 'pos_sale' | 'reports_ca_pack' | 'auto_draft' | 'staff_sub_accounts' | 'seller_write';
type Tenant = Awaited<ReturnType<typeof loadTenant>>;
type Database = Prisma.TransactionClient | typeof prisma;
const withPackage = { package: true } as const;
const monthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
let packagesPromise: Promise<Map<string, string>> | undefined;

async function loadTenant(db: Database, tenantId: string) {
  const user = await db.user.findUnique({
    where: { id: tenantId }, select: { id: true, isActive: true, userType: true, businessTier: true, canBuy: true, canSell: true,
      fullName: true, phoneNumber: true, email: true },
  });
  if (!user?.isActive || user.userType === 'driver') throw new AppError(AppErrorCode.FORBIDDEN, 'An active business account is required', 403);
  return { ...user, ...tradeProfile(user) };
}

async function lock(tx: Prisma.TransactionClient, key: string, shared = false) {
  if (shared) await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
  else await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

function checkPaidPlan(tenant: Tenant, code: CheckoutInput['packageCode']) {
  if (code === pro ? !tenant.canSell : tenant.businessTier !== 'retailer' || tenant.canSell) {
    throw new AppError(AppErrorCode.FORBIDDEN, 'This plan is not available for your business tier', 403);
  }
}

function planAmount(code: CheckoutInput['packageCode'], months: CheckoutInput['billingMonths']) {
  return new Prisma.Decimal(planDefinitions[code].priceMonthly).mul(months).mul(months === 12 ? '0.9' : '1').toDecimalPlaces(2);
}

function effectiveStatus(sub: Subscription, now: Date) {
  if (sub.status === 'cancelled') return 'cancelled';
  return sub.package.packageCode !== basic && sub.expiresAt && sub.expiresAt <= now ? 'expired' : sub.status;
}

function entitlements(sub: Subscription, now: Date): Entitlements {
  const stored = sub.package.features;
  const values = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const status = effectiveStatus(sub, now);
  const paid = status === 'trial' || status === ACTIVE;
  return {
    ...common,
    posUnlimited: paid && values.posUnlimited === true,
    monthlyPosBillLimit: sub.package.packageCode === basic && status === ACTIVE ? 15 : null,
    reportsAndCaPack: paid && values.reportsAndCaPack === true, autoDraftLowStock: paid && values.autoDraftLowStock === true,
    staffSubAccounts: paid && values.staffSubAccounts === true, b2bSelling: paid && values.b2bSelling === true,
    schemesEngine: paid && values.schemesEngine === true,
  };
}

function upgradeRequired(feature: Entitlement, packageCode: string, canSell: boolean, bills?: number, limit?: number | null) {
  const messages = {
    pos_sale: limit === 15 ? 'You used all 15 Basic POS bills for this month.' : 'An active plan is required to make a new POS bill.',
    reports_ca_pack: 'Profit reports and CA Pack downloads require a paid plan or an active trial.',
    auto_draft: 'Automatic low-stock drafts require a paid plan or an active trial.',
    staff_sub_accounts: 'Adding staff accounts requires a paid plan or an active trial.',
    seller_write: 'Renew Wholesaler Pro to create a scheme.',
  };
  return new AppError(AppErrorCode.FORBIDDEN, messages[feature], 402, {
    code: feature === 'seller_write' ? 'SUBSCRIPTION_REQUIRED' : 'PLAN_UPGRADE_REQUIRED',
    feature, currentPlan: packageCode, requiredPlan: canSell || feature === 'seller_write' ? pro : full,
    currentMonthPosBills: bills, monthlyPosBillLimit: limit, upgradeUrl: '/billing',
  });
}

export function assertSimulatedPaymentAllowed(environment = process.env.NODE_ENV) {
  if (environment === 'production') throw new AppError(AppErrorCode.FORBIDDEN, 'Simulated payments are disabled in production', 403);
}

export class SubscriptionService {
  static ensureDefaultPackages() {
    if (!packagesPromise) {
      packagesPromise = prisma.$transaction(Object.entries(planDefinitions).map(([packageCode, definition]) =>
        prisma.featurePackage.upsert({
          where: { packageCode },
          create: { ...definition, packageCode, packageName: definition.displayName.en },
          update: { ...definition, packageName: definition.displayName.en, isActive: true },
          select: { id: true, packageCode: true },
        }),
      )).then((rows) => new Map(rows.map((row) => [row.packageCode, row.id]))).catch((error: unknown) => {
        packagesPromise = undefined;
        throw error;
      });
    }
    return packagesPromise;
  }

  static trialData(packageId: string, now: Date) {
    return { packageId, status: 'trial' as const, isTrial: true, trialDaysRemaining: TRIAL_DAYS,
      startedAt: now, expiresAt: new Date(now.getTime() + TRIAL_DAYS * DAY) };
  }

  static async trialPackageId(canSell: boolean) {
    return (await this.ensureDefaultPackages()).get(canSell ? pro : full)!;
  }

  static async getOrProvisionSubscription(tenantId: string, now = new Date()) {
    const current = await prisma.userSubscription.findUnique({ where: { userId: tenantId }, include: withPackage });
    if (current) return current;
    const tenant = await loadTenant(prisma, tenantId);
    const packageId = await this.trialPackageId(tenant.canSell);
    await prisma.userSubscription.createMany({ data: { userId: tenantId, ...this.trialData(packageId, now) }, skipDuplicates: true });
    return prisma.userSubscription.findUniqueOrThrow({ where: { userId: tenantId }, include: withPackage });
  }

  static async plans(tenantId: string) {
    const [tenant, , offer] = await Promise.all([loadTenant(prisma, tenantId), this.ensureDefaultPackages(), activeOffer(prisma, tenantId)]);
    return {
      plans: Object.entries(planDefinitions).map(([packageCode, definition]) => ({
        ...definition, packageCode, available: packageCode === pro ? tenant.canSell : tenant.businessTier === 'retailer' && !tenant.canSell,
      })),
      recommendedPlan: tenant.canSell ? pro : full,
      offer: offer ? { kind: offer.kind, percent: offer.percent, expiresAt: offer.expiresAt } : null,
    };
  }

  static async getSubscriptionSummary(tenantId: string) {
    const now = new Date();
    const [, currentMonthPosBills] = await Promise.all([
      this.ensureDefaultPackages(),
      prisma.retailerSales.count({ where: { retailerId: tenantId, saleDate: { gte: monthStart(now) } } }),
    ]);
    let sub = await this.getOrProvisionSubscription(tenantId, now);
    if (sub.package.packageCode !== basic && sub.expiresAt && sub.expiresAt <= now && sub.status !== 'expired') {
      await prisma.userSubscription.updateMany({
        where: { id: sub.id, packageId: sub.packageId, expiresAt: { lte: now }, status: { not: 'expired' } },
        data: { status: 'expired', trialDaysRemaining: 0 },
      });
      sub = await prisma.userSubscription.findUniqueOrThrow({ where: { id: sub.id }, include: withPackage });
    }
    const features = entitlements(sub, now);
    return {
      packageCode: sub.package.packageCode, packageName: sub.package.packageName, displayName: sub.package.displayName,
      status: sub.status, effectiveStatus: effectiveStatus(sub, now), isTrial: sub.isTrial,
      startedAt: sub.startedAt, expiresAt: sub.expiresAt, nextBillingDate: sub.nextBillingDate,
      lastPaymentDate: sub.lastPaymentDate, amountPaid: Number(sub.amountPaid),
      daysRemaining: sub.expiresAt ? Math.max(0, Math.ceil((sub.expiresAt.getTime() - now.getTime()) / DAY)) : 0,
      currentMonthPosBills, monthlyPosBillLimit: features.monthlyPosBillLimit,
      entitlements: features, commissionRatePct: 0,
    };
  }

  static assertEntitlement(feature: Entitlement, summary: SubscriptionSummary, canSell: boolean) {
    const features = summary.entitlements;
    const allowed = {
      pos_sale: features.posUnlimited || (summary.packageCode === basic && features.monthlyPosBillLimit === 15 && summary.currentMonthPosBills < 15),
      reports_ca_pack: features.reportsAndCaPack,
      auto_draft: features.autoDraftLowStock,
      staff_sub_accounts: features.staffSubAccounts,
      seller_write: !canSell || summary.effectiveStatus !== 'expired',
    };
    if (!allowed[feature]) throw upgradeRequired(feature, summary.packageCode, canSell, summary.currentMonthPosBills, features.monthlyPosBillLimit);
  }

  static async assertPosSaleInTransaction(tx: Prisma.TransactionClient, tenantId: string) {
    await lock(tx, `subscription:tenant:${tenantId}`, true);
    const sub = await tx.userSubscription.findUniqueOrThrow({ where: { userId: tenantId }, include: withPackage });
    // Paid lanes can write concurrently. Basic lanes share a quota and serialize the count and sale.
    if (sub.package.packageCode === basic) await lock(tx, `subscription:pos-quota:${tenantId}`);
    const now = new Date();
    const features = entitlements(sub, now);
    if (features.posUnlimited) return now;
    const bills = await tx.retailerSales.count({ where: { retailerId: tenantId, saleDate: { gte: monthStart(now) } } });
    if (features.monthlyPosBillLimit === 15 && bills < 15) return now;
    throw upgradeRequired('pos_sale', sub.package.packageCode, sub.package.packageCode === pro, bills, features.monthlyPosBillLimit);
  }

  static async selectFreeBasic(tenantId: string) {
    const packageId = (await this.ensureDefaultPackages()).get(basic)!;
    await prisma.$transaction(async (tx) => {
      await lock(tx, `subscription:tenant:${tenantId}`);
      const tenant = await loadTenant(tx, tenantId);
      if (tenant.businessTier !== 'retailer') throw new AppError(AppErrorCode.FORBIDDEN, 'Retailer Basic is available to retailer owners', 403);
      const data = { packageId, status: 'active' as const, isTrial: false, amountPaid: 0,
        trialDaysRemaining: 0, expiresAt: null, nextBillingDate: null };
      await tx.userSubscription.upsert({ where: { userId: tenantId }, create: { userId: tenantId, ...data }, update: data });
    });
    return this.getSubscriptionSummary(tenantId);
  }

  static async checkout(tenantId: string, input: CheckoutInput) {
    if (input.simulatePayment) assertSimulatedPaymentAllowed();
    const [tenant] = await Promise.all([loadTenant(prisma, tenantId), this.ensureDefaultPackages()]);
    checkPaidPlan(tenant, input.packageCode);
    const baseAmount = planAmount(input.packageCode, input.billingMonths);
    if (!input.simulatePayment && (!process.env.RAZORPAY_KEY_ID?.trim() || !process.env.RAZORPAY_KEY_SECRET?.trim())) {
      const offer = await activeOffer(prisma, tenantId);
      if (!offer || offer.percent !== 100) return { checkoutOrderId: randomUUID(), packageCode: input.packageCode,
        billingMonths: input.billingMonths, amountInr: baseAmount.mul(100 - (offer?.percent ?? 0)).div(100).toDecimalPlaces(2).toNumber(),
        currency: 'INR' as const, paymentStatus: 'pending' as const };
    }
    const quote = await prepareOfferQuote(tenantId, input.packageCode, input.billingMonths, baseAmount);
    const checkoutOrderId = quote?.id ?? randomUUID();
    const amountInr = quote?.amount.toNumber() ?? baseAmount.toNumber();
    if (quote && amountInr === 0) {
      await this.activatePaidSubscription({ ...input, tenantId, eventId: `offer:${quote.id}`,
        paymentReference: `offer:${quote.id}`, amountPaid: 0 }, 'offer', false, quote.id);
      return { activated: true as const, subscription: await this.getSubscriptionSummary(tenantId) };
    }
    if (input.simulatePayment) {
      await this.activatePaidSubscription({
        ...input, tenantId, eventId: `simulation:${checkoutOrderId}`, paymentReference: `simulation:${checkoutOrderId}`, amountPaid: amountInr,
      }, 'simulation', false, quote?.id);
      return { activated: true as const, subscription: await this.getSubscriptionSummary(tenantId) };
    }
    const intent = { checkoutOrderId, packageCode: input.packageCode, billingMonths: input.billingMonths,
      amountInr, currency: 'INR' as const, paymentStatus: 'pending' as const };
    if (quote?.paymentUrl && quote.paymentLinkId) {
      return { ...intent, provider: 'razorpay' as const, paymentLinkId: quote.paymentLinkId, paymentUrl: quote.paymentUrl };
    }
    const keyId = process.env.RAZORPAY_KEY_ID?.trim();
    const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
    if (!keyId || !keySecret) return intent;

    try {
      const callback = new URL('/billing', process.env.FRONTEND_URL?.trim() || 'http://localhost:5173');
      callback.searchParams.set('payment', 'returned');
      callback.searchParams.set('ref', checkoutOrderId);
      const response = await fetch('https://api.razorpay.com/v1/payment_links', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json',
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}` },
        body: JSON.stringify({
          amount: Math.round(amountInr * 100), currency: 'INR', accept_partial: false,
          ...(quote && { expire_by: Math.floor(quote.expiresAt.getTime() / 1000) }),
          reference_id: checkoutOrderId,
          description: `SharVin ${planDefinitions[input.packageCode].displayName.en} (${input.billingMonths} mo) — 0% Commission`,
          customer: { name: tenant.fullName, contact: tenant.phoneNumber ? `+91${tenant.phoneNumber}` : undefined,
            email: tenant.email || undefined },
          notes: { tenantId, packageCode: input.packageCode, billingMonths: String(input.billingMonths),
            expectedAmountInr: String(amountInr), ...(quote && { quoteId: quote.id }) },
          callback_url: callback.toString(), callback_method: 'get',
        }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Provider rejected checkout');
      }
      const result: { id?: unknown; short_url?: unknown } = await response.json();
      if (typeof result.id !== 'string' || !/^plink_[a-z\d]+$/i.test(result.id) ||
          typeof result.short_url !== 'string') throw new Error('Invalid payment link');
      const url = new URL(result.short_url);
      if (url.protocol !== 'https:' || url.username || url.password ||
          !(url.hostname === 'rzp.io' || url.hostname === 'razorpay.com' || url.hostname.endsWith('.razorpay.com'))) {
        throw new Error('Invalid payment link origin');
      }
      if (quote) await prisma.subscriptionCheckoutQuote.update({ where: { id: quote.id }, data: { paymentUrl: url.href, paymentLinkId: result.id } });
      return { ...intent, provider: 'razorpay' as const, paymentLinkId: result.id, paymentUrl: url.href };
    } catch {
      throw new AppError(AppErrorCode.INTERNAL_SERVER_ERROR, 'Could not create a Razorpay payment link. Please try again.', 502);
    }
  }

  static async verifyPaymentWebhook(body: unknown, header?: string) {
    const secret = process.env.SUBSCRIPTION_WEBHOOK_SECRET?.trim();
    if (!secret) throw new AppError(AppErrorCode.INTERNAL_SERVER_ERROR, 'Subscription webhook is not configured', 503);
    const signature = header?.replace(/^sha256=/, '');
    const invalid = () => new AppError(AppErrorCode.UNAUTHORIZED, 'Invalid subscription webhook signature', 401);
    if (!signature || !/^[a-f\d]{64}$/i.test(signature)) throw invalid();
    const result = webhookSchema.safeParse(body);
    if (!result.success) throw invalid();
    const expected = createHmac('sha256', secret).update(canonicalSubscriptionPayment(result.data)).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw invalid();
    return this.activatePaidSubscription(result.data, 'webhook');
  }

  static async verifyRazorpayWebhook(body: unknown, rawBody: Buffer | undefined, signature: string, eventId?: string) {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim() || process.env.SUBSCRIPTION_WEBHOOK_SECRET?.trim();
    if (!secret) throw new AppError(AppErrorCode.INTERNAL_SERVER_ERROR, 'Subscription webhook is not configured', 503);
    if (!rawBody || !/^[a-f\d]{64}$/i.test(signature) ||
        !timingSafeEqual(createHmac('sha256', secret).update(rawBody).digest(), Buffer.from(signature, 'hex'))) {
      throw new AppError(AppErrorCode.UNAUTHORIZED, 'Invalid subscription webhook signature', 401);
    }
    const event = body && typeof body === 'object' && 'event' in body ? body.event : undefined;
    if (event !== 'payment_link.paid' && event !== 'payment.captured') return { ignored: true };
    const invalid = () => new AppError(AppErrorCode.BAD_REQUEST, 'Invalid Razorpay subscription payment', 400);
    const result = razorpayWebhookSchema.safeParse(body);
    if (!result.success) throw invalid();
    const notes = readRazorpayNotes(result.data);
    if (!notes.success) {
      if (event === 'payment.captured') return { ignored: true };
      throw invalid();
    }
    const charge = razorpaySubscriptionCharge.safeParse(result.data.payload.payment.entity);
    if (!charge.success) throw invalid();
    const payment = charge.data;
    const normalized = webhookSchema.safeParse({
      eventId: eventId || payment.id, paymentReference: payment.id, tenantId: notes.data.tenantId,
      packageCode: notes.data.packageCode, billingMonths: Number(notes.data.billingMonths ?? 1), amountPaid: payment.amount / 100,
    });
    if (!normalized.success) throw invalid();
    if (!notes.data.quoteId && !planAmount(normalized.data.packageCode, normalized.data.billingMonths).eq(normalized.data.amountPaid)) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Payment amount does not match the plan price', 400);
    }
    return this.activatePaidSubscription(normalized.data, 'webhook', true, notes.data.quoteId);
  }

  private static async activatePaidSubscription(payment: SubscriptionPayment, source: 'webhook' | 'simulation' | 'offer', razorpay = false, quoteId?: string) {
    if (source === 'simulation') assertSimulatedPaymentAllowed();
    const packageId = (await this.ensureDefaultPackages()).get(payment.packageCode)!;
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const eventKey = `subscription:${source}:event:${hash(razorpay ? `razorpay:${payment.eventId}` : payment.eventId)}`;
    const referenceKey = `subscription:${source}:payment:${hash(payment.paymentReference)}`;
    // Razorpay may report the same payment under multiple event IDs or event types.
    const fingerprint = `subscription:${source}:payload:${hash(canonicalSubscriptionPayment(
      razorpay ? { ...payment, eventId: `razorpay:${payment.paymentReference}` } : payment
    ))}`;
    return prisma.$transaction(async (tx) => {
      for (const key of [eventKey, referenceKey].sort()) await lock(tx, key);
      await lock(tx, `subscription:tenant:${payment.tenantId}`);
      const seen = await tx.featureUsageLog.findMany({ where: { featureCode: { in: [eventKey, referenceKey] } } });
      if (seen.length) {
        if (seen.some((row) => row.userId !== payment.tenantId) || !await tx.featureUsageLog.findFirst({
          where: { userId: payment.tenantId, featureCode: fingerprint }, select: { id: true },
        })) throw new AppError(AppErrorCode.CONFLICT, 'This payment event or reference was already used', 409);
        return { duplicate: true };
      }
      const tenant = await loadTenant(tx, payment.tenantId);
      checkPaidPlan(tenant, payment.packageCode);
      const baseAmount = planAmount(payment.packageCode, payment.billingMonths);
      const quote = quoteId ? await tx.subscriptionCheckoutQuote.findUnique({ where: { id: quoteId }, include: { offer: true } }) : null;
      if (quoteId && (!quote || quote.userId !== payment.tenantId || quote.packageCode !== payment.packageCode ||
          quote.billingMonths !== payment.billingMonths || quote.consumedAt || quote.releasedAt)) {
        throw new AppError(AppErrorCode.CONFLICT, 'The subscription quote is invalid or already used', 409);
      }
      const amount = quote?.amount ?? baseAmount;
      if (!amount.eq(payment.amountPaid)) throw new AppError(AppErrorCode.BAD_REQUEST, 'Payment amount does not match the plan price', 400);
      const now = new Date();
      if (quote) {
        if (quote.offer.kind === 'NEXT_BILL') {
          const redeemed = await tx.adminSubscriptionOffer.updateMany({ where: { id: quote.offerId, redeemedAt: null }, data: { redeemedAt: now } });
          if (!redeemed.count) throw new AppError(AppErrorCode.CONFLICT, 'This offer was already used', 409);
        }
        await tx.subscriptionCheckoutQuote.update({ where: { id: quote.id }, data: { consumedAt: now, paymentReference: payment.paymentReference } });
      }
      const prior = await tx.userSubscription.findUnique({ where: { userId: payment.tenantId } });
      const base = Math.max(now.getTime(), prior?.expiresAt?.getTime() ?? 0);
      const expiresAt = new Date(base + payment.billingMonths * 30 * DAY);
      const data = { packageId, status: 'active' as const, isTrial: false, trialDaysRemaining: 0,
        expiresAt, nextBillingDate: expiresAt, amountPaid: amount, lastPaymentDate: now };
      await tx.userSubscription.upsert({ where: { userId: payment.tenantId }, create: { userId: payment.tenantId, ...data }, update: data });
      await tx.subscriptionPaymentRecord.create({ data: { userId: payment.tenantId, packageCode: payment.packageCode,
        billingMonths: payment.billingMonths, amount, baseAmount: quote?.baseAmount ?? baseAmount,
        paymentReference: payment.paymentReference, source } });
      await tx.featureUsageLog.createMany({ data: [eventKey, referenceKey, fingerprint].map((featureCode) => ({ userId: payment.tenantId, featureCode })) });
      return { duplicate: false };
    });
  }
}

export type SubscriptionSummary = Awaited<ReturnType<typeof SubscriptionService.getSubscriptionSummary>>;
