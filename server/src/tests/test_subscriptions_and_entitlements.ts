import 'dotenv/config';
import assert from 'node:assert/strict';
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { prisma } from '../db';
import { errorHandler } from '../middleware/error.middleware';
import authRouter from '../modules/auth/auth.routes';
import { AuthService } from '../modules/auth/auth.service';
import cartRouter from '../modules/cart/cart.routes';
import ledgerRouter from '../modules/ledger/ledger.routes';
import posRouter from '../modules/pos/pos.routes';
import reportsRouter from '../modules/reports/reports.routes';
import schemeRouter from '../modules/schemes/scheme.routes';
import subscriptionRouter, { subscriptionWebhookRouter } from '../modules/subscriptions/subscription.routes';
import { assertSimulatedPaymentAllowed } from '../modules/subscriptions/subscription.service';
import { canonicalSubscriptionPayment, SubscriptionPayment } from '../modules/subscriptions/subscription.validation';
import { approveFixtureSignup } from './approval-fixture';

test('subscription trials, Basic quota and signed activation work through the live API', async () => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL ?? '').hostname), 'Use local PostgreSQL for this fixture.');
  assert.throws(() => assertSimulatedPaymentAllowed('production'), { statusCode: 403 });
  assert.doesNotThrow(() => assertSimulatedPaymentAllowed('test'));
  const previousSecret = process.env.SUBSCRIPTION_WEBHOOK_SECRET;
  const secret = randomUUID();
  const phones = Array.from({ length: 2 }, () => String(randomInt(6_000_000_000, 9_999_999_999)));
  const tenantIds: string[] = [];
  const productId = randomUUID();
  const app = express();
  app.use('/api/v1/subscriptions', subscriptionWebhookRouter);
  app.use('/api/v1', (req, res, next) => {
    if (req.get('origin') && req.get('origin') !== 'https://app.example.invalid') { res.sendStatus(403); return; }
    next();
  });
  app.use(express.json());
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/cart', cartRouter);
  app.use('/api/v1/ledger', ledgerRouter);
  app.use('/api/v1/pos', posRouter);
  app.use('/api/v1/reports', reportsRouter);
  app.use('/api/v1/schemes', schemeRouter);
  app.use('/api/v1/subscriptions', subscriptionRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { port } = address;
    const call = (path: string, token?: string, data?: object, headers?: Record<string, string>) => fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method: data ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
      body: data && JSON.stringify(data),
    });
    const api = async (path: string, token?: string, data?: object, status = 200, headers?: Record<string, string>) => {
      const result = await call(path, token, data, headers);
      const body = await result.json();
      assert.equal(result.status, status, JSON.stringify(body));
      return body;
    };

    const signup = async (index: number, businessTier: 'retailer' | 'wholesaler') => {
      const body = await api('/auth/signup', undefined, {
        fullName: 'Subscription Fixture', businessName: 'Trial Fixture Shop', phoneNumber: phones[index],
        password: 'Fixture!1234', businessTier,
      }, 202);
      assert.equal(body.data.status, 'PENDING_APPROVAL');
      const { id } = await prisma.user.findUniqueOrThrow({ where: { phoneNumber: phones[index] } });
      tenantIds.push(id);
      assert.equal(await approveFixtureSignup(phones[index]), id);
      const trial = await prisma.userSubscription.findUniqueOrThrow({ where: { userId: id }, include: { package: true } });
      assert.equal(trial.status, 'trial');
      assert.equal(trial.trialDaysRemaining, 60);
      assert.equal(trial.package.packageCode, businessTier === 'retailer' ? 'retailer_full_pos' : 'wholesaler_pro');
      return { id, token: AuthService.generateToken({ userId: id, tenantId: id, userType: businessTier }) };
    };
    const buyer = await signup(0, 'retailer');
    const seller = await signup(1, 'wholesaler');
    const buyerMe = (await api('/auth/me', buyer.token)).data.subscriptionSummary;
    assert.equal(buyerMe.isTrial, true);
    assert.ok(buyerMe.daysRemaining >= 59);
    assert.equal(buyerMe.commissionRatePct, 0);
    assert.equal(buyerMe.entitlements.posUnlimited, true);
    const planList = (await api('/subscriptions/plans', seller.token)).data;
    assert.equal(planList.recommendedPlan, 'wholesaler_pro');
    assert.deepEqual(planList.plans.map((plan: { priceMonthly: number }) => plan.priceMonthly), [0, 499, 799]);
    assert.equal((await api('/subscriptions/checkout', buyer.token, { packageCode: 'retailer_full_pos', billingMonths: 12 })).data.amountInr, 5389.20);
    await api('/subscriptions/checkout', buyer.token, { packageCode: 'wholesaler_pro' }, 403);
    await api('/subscriptions/select-free-basic', seller.token, {}, 403);

    const basic = (await api('/subscriptions/select-free-basic', buyer.token, {})).data;
    assert.deepEqual([basic.packageCode, basic.status, basic.expiresAt, basic.amountPaid], ['retailer_basic', 'active', null, 0]);
    for (const [path, body] of [
      ['/reports/ca-pack/export', undefined], ['/reports/profit-sales', undefined], ['/cart/auto-draft-low-stock', {}], ['/auth/sub-accounts', {}],
    ] as const) {
      assert.equal((await api(path, buyer.token, body, 402)).error.details.code, 'PLAN_UPGRADE_REQUIRED');
    }
    await api('/cart', buyer.token);
    await api('/ledger/accounts', buyer.token);

    await prisma.product.create({ data: { id: productId, productName: 'Quota fixture item' } });
    await prisma.retailerInventory.create({ data: { retailerId: buyer.id, productId, currentStock: 30, costPrice: 12, sellingPrice: 20 } });
    await prisma.retailerSales.createMany({ data: Array.from({ length: 13 }, () => ({
      retailerId: buyer.id, billNumber: `QUOTA-${randomUUID()}`, totalAmount: 20, netAmount: 20,
    })) });
    const bill = () => ({ clientEventId: randomUUID(), items: [{ productId, quantity: 1, unitPrice: 20 }] });
    await api('/pos/sales', buyer.token, bill(), 201);
    const attempts = [bill(), bill()];
    const concurrent = await Promise.all(attempts.map((candidate) => call('/pos/sales', buyer.token, candidate)));
    assert.deepEqual(concurrent.map((response) => response.status).sort(), [201, 402]);
    const rejection = await concurrent.find((response) => response.status === 402)!.json();
    assert.deepEqual([rejection.error.details.code, rejection.error.details.currentMonthPosBills,
      rejection.error.details.monthlyPosBillLimit], ['PLAN_UPGRADE_REQUIRED', 15, 15]);
    const winningIndex = concurrent.findIndex((response) => response.status === 201);
    const receipt = (await concurrent[winningIndex].json()).data;
    const replay = (await api('/pos/sales', buyer.token, attempts[winningIndex], 201)).data;
    assert.equal(replay.saleId, receipt.saleId);
    assert.equal((await api('/subscriptions/me', buyer.token)).data.currentMonthPosBills, 15);

    const payment: SubscriptionPayment = {
      eventId: randomUUID(), tenantId: buyer.id, packageCode: 'retailer_full_pos', billingMonths: 1, amountPaid: 499,
      paymentReference: randomUUID(),
    };
    const signed = (input: SubscriptionPayment) => ({
      origin: 'https://payments.example.invalid',
      'x-sharvin-signature': createHmac('sha256', secret).update(canonicalSubscriptionPayment(input)).digest('hex'),
    });
    const webhook = '/subscriptions/webhook';
    delete process.env.SUBSCRIPTION_WEBHOOK_SECRET;
    await api(webhook, undefined, payment, 503, signed(payment));
    process.env.SUBSCRIPTION_WEBHOOK_SECRET = secret;
    await api(webhook, undefined, payment, 401);
    await api(webhook, undefined, { ...payment, amountPaid: 500 }, 401, signed(payment));
    const wrongPrice = { ...payment, amountPaid: 1 };
    await api(webhook, undefined, wrongPrice, 400, signed(wrongPrice));
    const accepted = await Promise.all([api(webhook, undefined, payment, 200, signed(payment)), api(webhook, undefined, payment, 200, signed(payment))]);
    assert.deepEqual(accepted.map((result) => result.data.duplicate).sort(), [false, true]);
    const active = (await api('/subscriptions/me', buyer.token)).data;
    assert.deepEqual([active.packageCode, active.status, active.isTrial, active.amountPaid], ['retailer_full_pos', 'active', false, 499]);
    assert.ok(active.daysRemaining >= 29 && active.daysRemaining <= 30);
    const duplicateReference = { ...payment, eventId: randomUUID() };
    await api(webhook, undefined, duplicateReference, 409, signed(duplicateReference));
    await api(webhook, undefined, payment, 200, signed(payment));
    assert.equal((await api('/subscriptions/me', buyer.token)).data.expiresAt, active.expiresAt);
    await api('/pos/sales', buyer.token, bill(), 201);
    const exportResponse = await call('/reports/ca-pack/export', buyer.token);
    assert.equal(exportResponse.status, 200);
    assert.equal(Buffer.from(await exportResponse.arrayBuffer()).subarray(0, 2).toString(), 'PK');

    await prisma.userSubscription.update({ where: { userId: seller.id }, data: { expiresAt: new Date(Date.now() - 1_000) } });
    const expired = (await api('/subscriptions/me', seller.token)).data;
    assert.equal(expired.effectiveStatus, 'expired');
    assert.equal(expired.entitlements.khataLedger, true);
    assert.equal(expired.entitlements.reportsAndCaPack, false);
    assert.equal((await api('/schemes', seller.token, {}, 402)).error.details.code, 'SUBSCRIPTION_REQUIRED');
    await api('/ledger/accounts', seller.token);
    await api('/reports/overview', seller.token);
    await api('/reports/khata-and-team', seller.token);
  } finally {
    if (previousSecret === undefined) delete process.env.SUBSCRIPTION_WEBHOOK_SECRET;
    else process.env.SUBSCRIPTION_WEBHOOK_SECRET = previousSecret;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$transaction(async (tx) => {
      await tx.retailerSales.deleteMany({ where: { retailerId: { in: tenantIds } } });
      await tx.user.deleteMany({ where: { id: { in: tenantIds } } });
      await tx.product.deleteMany({ where: { id: productId } });
    });
  }
});
