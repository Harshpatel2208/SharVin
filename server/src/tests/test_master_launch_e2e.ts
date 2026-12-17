import 'dotenv/config';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { validateProductionEnvironment } from '../config/env';
import { prisma } from '../db';
import { approveFixtureSignup } from './approval-fixture';
import { startServer } from '../index';
import { EmailService } from '../services/email.service';

const day = 86_400_000;

test('launch chain links phone-first trade, fulfillment, POS, Khata, reports and verified payments', { timeout: 75_000 }, async (t) => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL ?? '').hostname),
    'Use local PostgreSQL for this fixture.');
  const secrets = () => randomBytes(32).toString('hex');
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1', publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const env = { NODE_ENV: 'production', DATABASE_URL: 'postgresql://localhost/test', JWT_SECRET: secrets(),
    FRONTEND_URL: 'https://app.example.test', OTP_SALT: secrets(), SUBSCRIPTION_WEBHOOK_SECRET: secrets(),
    INVOICE_PRIVATE_KEY: keys.privateKey.replace(/\n/g, '\\n'), INVOICE_PUBLIC_KEY: keys.publicKey };
  assert.throws(() => validateProductionEnvironment({ ...env, OTP_SALT: undefined, INVOICE_PUBLIC_KEY: undefined }),
    /OTP_SALT[\s\S]+INVOICE_PUBLIC_KEY/);
  assert.doesNotThrow(() => validateProductionEnvironment(env));

  const secret = secrets();
  const settingNames = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'SENTRY_DSN'] as const;
  const savedSettings = settingNames.map((name) => process.env[name]);
  process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture';
  process.env.RAZORPAY_KEY_SECRET = 'fixture-only';
  process.env.RAZORPAY_WEBHOOK_SECRET = secret;
  delete process.env.SENTRY_DSN;
  let paymentRequest: Record<string, any> | undefined;
  let providerAvailable = true;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== 'https://api.razorpay.com/v1/payment_links') return realFetch(input, init);
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Basic ' + Buffer.from('rzp_test_fixture:fixture-only').toString('base64'));
    assert.ok(init?.signal instanceof AbortSignal);
    paymentRequest = JSON.parse(String(init?.body));
    return providerAvailable ? Response.json({ id: 'plink_FixtureTest', short_url: 'https://rzp.io/rzp/FixtureTest' })
      : Response.json({ error: 'fixture provider failure' }, { status: 503 });
  });
  let emailCode = '';
  t.mock.method(EmailService, 'assertEmailDomainHasMx', async () => {});
  t.mock.method(EmailService, 'assertConfigured', () => {});
  t.mock.method(EmailService, 'sendVerificationOtpEmail', async (_email: string, _name: string,
    _business: string, _role: string, otp: string) => { emailCode = otp; });

  const tenants: string[] = [];
  let productId: string | undefined;
  const service = await startServer(0, '127.0.0.1');
  try {
    const address = service.server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}/api/v1`;
    // Each test principal represents a separate counter or driver behind the local proxy.
    const clients = new Map<string, string>();
    const clientAddress = (cookie: string) => {
      if (!clients.has(cookie)) clients.set(cookie, `192.0.2.${clients.size + 10}`);
      return clients.get(cookie)!;
    };
    const request = (path: string, cookie?: string, method = 'GET', payload?: object | string, extra?: Record<string, string>) =>
      fetch(base + path, { method, headers: { Origin: service.frontendOrigin, ...(cookie && { Cookie: cookie }),
        'X-Forwarded-For': clientAddress(cookie ?? (path.startsWith('/deliveries/driver-portal/') ? 'driver' : 'public')),
        ...(payload !== undefined && { 'Content-Type': 'application/json' }), ...extra },
      body: typeof payload === 'string' ? payload : payload && JSON.stringify(payload) });
    const call = async (path: string, cookie?: string, method = 'GET', payload?: object | string, status = 200,
      headers?: Record<string, string>) => {
      const response = await request(path, cookie, method, payload, headers);
      const json = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(json)}`);
      return json.data;
    };
    assert.equal((await call('/health')).status, 'healthy');
    assert.equal((await call('/health/ready')).db, 'connected');

    async function signup(tier: 'distributor' | 'wholesaler' | 'retailer') {
      const phone = String(randomInt(7_000_000_000, 10_000_000_000));
      const response = await request('/auth/signup', undefined, 'POST', { businessTier: tier, phoneNumber: phone,
        password: 'FixtureLaunch2026', fullName: 'Launch Fixture Owner', businessName: `Launch ${tier} ${randomUUID()}` });
      const body = await response.json();
      assert.equal(response.status, 202, JSON.stringify(body));
      assert.equal(body.data.status, 'PENDING_APPROVAL');
      const id = await approveFixtureSignup(phone); tenants.push(id);
      const login = await request('/auth/login', undefined, 'POST', { identifier: phone, password: 'FixtureLaunch2026' });
      assert.equal(login.status, 200);
      const session = await login.json();
      assert.equal(session.data.user.businessTier, tier);
      assert.equal(session.data.user.email, null);
      const cookie = login.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie?.startsWith('token='));
      const plan = await call('/subscriptions/me', cookie);
      assert.deepEqual([plan.isTrial, plan.daysRemaining, plan.commissionRatePct], [true, 60, 0]);
      return { id, phone, cookie };
    }
    const distributor = await signup('distributor');
    const seller = await signup('wholesaler');
    const buyer = await signup('retailer');
    const email = `${randomUUID()}@fixture.example`;
    const sent = await call('/auth/email/request-change', buyer.cookie, 'POST', { email: email.toUpperCase() }, 202);
    assert.deepEqual([sent.status, sent.pendingEmail], ['OTP_SENT', email]);
    assert.match(emailCode, /^\d{6}$/);
    assert.equal((await call('/auth/profile', buyer.cookie)).email, null);
    await call('/auth/email/verify-change', buyer.cookie, 'POST', { email, otp: emailCode === '000000' ? '999999' : '000000' }, 400);
    const verifiedEmail = await call('/auth/email/verify-change', buyer.cookie, 'POST', { email, otp: emailCode });
    assert.deepEqual(verifiedEmail, { email, isEmailVerified: true });
    await call('/auth/email/request-change', seller.cookie, 'POST', { email }, 409);

    for (const [upstream, downstream] of [[distributor, seller], [seller, buyer]]) {
      const code = await call('/network/pairing-code', upstream.cookie, 'POST', undefined, 201);
      assert.match(code.pairingCode, /^\d{6}$/);
      const paired = await call('/network/pair-by-code', downstream.cookie, 'POST', { sellerPhone: upstream.phone, pairingCode: code.pairingCode });
      assert.equal(paired.connectionStatus, 'active');
    }
    const pair = { retailerId: buyer.id, wholesalerId: seller.id };
    await call(`/ledger/credit-terms/${buyer.id}`, seller.cookie, 'PATCH', { creditLimit: 50_000, paymentTermDays: 15 });

    const offer = await call('/wholesalers/catalog', seller.cookie, 'POST', {
      productName: 'Fortune Sunlite Sunflower Oil 1L', basePrice: 80, marginFloorPrice: 60, stockQuantity: 0, minimumOrderQuantity: 12,
    }, 201);
    productId = offer.productId as string;
    const stockPath = `/inventory/products/${productId}`;
    const tiers = await call(stockPath + '/unit-tiers', seller.cookie, 'PUT', { tiers: [
      { tierName: 'Piece', tierLevel: 0, conversionFactor: 1, isBaseUnit: true },
      { tierName: 'Peti', tierLevel: 1, conversionFactor: 12, isBaseUnit: false },
      { tierName: 'Box', tierLevel: 2, conversionFactor: 48, isBaseUnit: false, barcode: `BOX-${randomUUID()}` },
    ] });
    const piece = tiers.find((tier: { tierName: string }) => tier.tierName === 'Piece');
    const box = tiers.find((tier: { tierName: string }) => tier.tierName === 'Box');
    for (const [batchNumber, quantity, days] of [['LAUNCH-EARLY', 30, 15], ['LAUNCH-LATE', 60, 180]] as const) {
      await call(stockPath + '/batches', seller.cookie, 'POST', {
        batchNumber, quantity, expiryDate: new Date(Date.now() + days * day).toISOString().slice(0, 10),
        unitTierId: piece.id, costPrice: 55, mrp: 120,
      }, 201);
    }
    const schemes = [
      { title: 'Buy 24 get two', schemeType: 'quantity_free', productId, minQuantity: 24, freeQuantity: 2 },
      { title: 'Five percent', schemeType: 'percentage_discount', discountPercent: 5 },
      { title: 'Seven day CD', schemeType: 'cash_discount', discountPercent: 2, earlyPayDays: 7 },
    ];
    for (const scheme of schemes) await call('/schemes', seller.cookie, 'POST', scheme, 201);
    await call('/schemes/toggle', seller.cookie, 'PATCH', { enabled: true });
    const cart = await call('/cart/items', buyer.cookie, 'POST', { wholesalerId: seller.id, productId, unitTierId: box.id, quantity: 1 }, 201);
    assert.equal(cart.baseUnitQuantity, 48);
    await call(`/cart/wholesaler/${seller.id}/submit`, buyer.cookie, 'POST', { deliveryMethod: 'local_driver' });
    const order = `/orders/${cart.orderId}`;
    const quote = await call(order + '/negotiation-status', buyer.cookie);
    const proposal = await call(order + '/propose-rate', seller.cookie, 'POST', {
      clientVersion: quote.version, items: [{ orderItemId: cart.orderItemId, proposedUnitPrice: 3840 }],
    }, 201);
    const sellerConfirm = await call(order + '/confirm-rate', seller.cookie, 'POST', { clientVersion: proposal.version });
    assert.equal(sellerConfirm.isDealLocked, false);
    const lock = await call(order + '/confirm-rate', buyer.cookie, 'POST', { clientVersion: sellerConfirm.version });
    assert.equal(lock.isDealLocked, true);
    assert.equal(lock.finalPrice, 3648);
    assert.equal(lock.schemeSummary.totalSchemeDiscount, 192);
    assert.equal(lock.schemeSummary.eligibleCashDiscount.percent, 2);
    assert.equal(lock.schemeSummary.totalFreeBonusBaseUnits, 4, 'One 48-piece box qualifies twice for Buy 24 Get 2.');

    await call(order + '/handover-code', buyer.cookie, 'GET', undefined, 404);
    await call(order + '/tempo-loaded', seller.cookie, 'POST', {});
    await call(order + '/cancel', buyer.cookie, 'POST', {}, 409);
    const dispatch = await call(order + '/dispatch', seller.cookie, 'POST', { driverName: 'Fixture Driver',
      driverPhone: String(randomInt(7_000_000_000, 10_000_000_000)), dispatchedItems: [{ orderItemId: cart.orderItemId, dispatchQuantity: 1 }],
    }, 201);
    const handover = await call(order + '/handover-code', buyer.cookie);
    assert.match(handover.handoverCode, /^\d{6}$/);
    const delivered = await call(`/deliveries/driver-portal/${dispatch.driverAccessToken}/verify-otp`, undefined, 'POST', { otpCode: handover.handoverCode });
    assert.equal(delivered.inventoryRebalanced[0].quantityAdded, 52);
    assert.equal(delivered.inventoryRebalanced[0].freeBonusUnitsAdded, 4);
    const lots = await prisma.inventoryBatch.findMany({ where: { ownerId: buyer.id, productId, sourceOrderId: cart.orderId } });
    const early = lots.find((lot) => lot.batchNumber === 'LAUNCH-EARLY')!;
    assert.equal(early.receivedBaseQty, 30);
    assert.equal(lots.find((lot) => lot.batchNumber === 'LAUNCH-LATE' && Number(lot.costPrice) > 0)?.receivedBaseQty, 18);
    assert.equal(lots.filter((lot) => Number(lot.costPrice) === 0).reduce((total, lot) => total + lot.receivedBaseQty, 0), 4);
    const inherited = await call(stockPath + '/unit-tiers', buyer.cookie);
    assert.deepEqual(inherited.map((tier: { conversionFactor: number }) => tier.conversionFactor), [1, 12, 48]);
    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { orderId: cart.orderId } });
    assert.equal(invoice.keyVersion, 'ecdsa-p256-v2');
    assert.equal((await call(`/invoices/verify/${invoice.id}`)).authentic, true);

    const peti = inherited.find((tier: { tierName: string }) => tier.tierName === 'Peti');
    const receipt = await call('/pos/sales', buyer.cookie, 'POST', { clientEventId: randomUUID(), paymentMethod: 'cash',
      items: [{ productId, quantity: 1, unitTierId: peti.id, unitPrice: 1200 }] }, 201);
    assert.equal(receipt.retailerWhatsappNumber, buyer.phone);
    const publicBill = await call(`/pos/public-bill/${receipt.publicBillToken}`);
    assert.equal(publicBill.shop.whatsappNumber, buyer.phone);
    assert.doesNotMatch(JSON.stringify(publicBill), /"(?:\w*cost\w*|\w*margin\w*)":/i);
    const countStock = async () => (await prisma.retailerInventory.findUniqueOrThrow({
      where: { retailerId_productId: { retailerId: buyer.id, productId: productId! } },
    })).currentStock;
    assert.equal(await countStock(), 40);
    const now = Date.now();
    const sale = { clientEventId: randomUUID(), eventType: 'pos_sale', clientTimestamp: new Date(now - 1000).toISOString(),
      payload: { items: [{ productId, quantity: 3, unitPrice: 100 }] } };
    const adjust = { clientEventId: randomUUID(), eventType: 'stock_adjust', clientTimestamp: new Date(now - 2000).toISOString(),
      payload: { productId, deltaBaseUnits: 5 } };
    const batch = { deviceId: 'launch-fixture', events: [sale, adjust] };
    const applied = await call('/sync/batch', buyer.cookie, 'POST', batch);
    assert.deepEqual(applied.results.map((entry: { clientEventId: string }) => entry.clientEventId), [adjust.clientEventId, sale.clientEventId]);
    assert.equal(applied.appliedCount, 2);
    assert.equal((await call('/sync/batch', buyer.cookie, 'POST', batch)).duplicateCount, 2);
    assert.equal(await countStock(), 42);

    const returns = await call('/returns/items', buyer.cookie, 'POST', { wholesalerId: seller.id, productId, batchId: early.id,
      quantityBaseUnits: 2, unitPrice: 70, reason: 'near_expiry' }, 201);
    const itemIds = [returns.id];
    for (const status of ['pickup_scheduled', 'picked_up']) {
      await call('/returns/bucket/status', seller.cookie, 'PATCH', { itemIds, status });
    }
    const balance = async () => Number((await prisma.ledgerAccount.findFirstOrThrow({ where: pair })).currentBalance);
    const beforeReturn = await balance();
    const settle = { retailerId: buyer.id, itemIds, idempotencyKey: randomUUID() };
    await call('/returns/bucket/settle', seller.cookie, 'POST', settle);
    await call('/returns/bucket/settle', seller.cookie, 'POST', settle, 409);
    assert.equal(await balance(), beforeReturn - 140);
    const cash = await call('/ledger/payments/offline-initiate', buyer.cookie, 'POST', {
      partnerId: seller.id, amount: 100, paymentMethod: 'cash', windowHours: 48, idempotencyKey: randomUUID(),
    }, 201);
    assert.equal(cash.windowHours, 48);
    const voucher = await call(`/ledger/payments/${cash.paymentId}/verify-otp`, seller.cookie, 'POST', { otp: cash.confirmationOtp });
    assert.ok(voucher.voucher.voucherId);
    assert.equal(await balance(), beforeReturn - 240);

    const reports = await call('/reports/overview?billMode=all', buyer.cookie);
    const expectedCost = 15 * Number(early.costPrice);
    assert.deepEqual([reports.sales.billCount, reports.netProfit.totalRevenueExTax, reports.netProfit.totalCost,
      reports.netProfit.netProfit, reports.netProfit.missingCostLinesCount], [2, 1500, expectedCost, 1500 - expectedCost, 0]);
    for (const [format, magic] of [['xlsx', 'PK'], ['pdf', '%PDF-']]) {
      const file = await request(`/reports/ca-pack/export?format=${format}`, buyer.cookie);
      assert.equal(file.status, 200);
      assert.equal(Buffer.from(await file.arrayBuffer()).subarray(0, magic.length).toString(), magic);
    }
    const staffPhone = String(randomInt(7_000_000_000, 10_000_000_000));
    const staffPassword = 'FixtureCashier2026';
    await call('/auth/sub-accounts', buyer.cookie, 'POST', { roleName: 'cashier', phoneNumber: staffPhone,
      fullName: 'Launch Cashier', password: staffPassword }, 201);
    const staffLogin = await request('/auth/login', undefined, 'POST', { identifier: staffPhone, password: staffPassword });
    assert.equal(staffLogin.status, 200);
    const staffCookie = staffLogin.headers.get('set-cookie')?.split(';')[0];
    assert.ok(staffCookie);
    await call('/reports/overview', staffCookie, 'GET', undefined, 403);
    await call('/auth/email/request-change', staffCookie, 'POST', { email: 'staff@fixture.example' }, 403);

    const checkoutInput = { packageCode: 'retailer_full_pos', billingMonths: 1 };
    providerAvailable = false;
    await call('/subscriptions/checkout', buyer.cookie, 'POST', checkoutInput, 502);
    providerAvailable = true;
    const intent = await call('/subscriptions/checkout', buyer.cookie, 'POST', checkoutInput);
    assert.deepEqual([intent.provider, intent.paymentLinkId, intent.paymentUrl], ['razorpay', 'plink_FixtureTest', 'https://rzp.io/rzp/FixtureTest']);
    assert.equal(paymentRequest?.reference_id, intent.checkoutOrderId);
    assert.equal(paymentRequest?.customer.email, email);
    assert.equal(paymentRequest?.amount, 49_900);
    assert.equal(new URL(paymentRequest?.callback_url).searchParams.get('ref'), intent.checkoutOrderId);
    const payment = { id: `pay_${randomUUID()}`, amount: 49_900, currency: 'INR', captured: true, notes: [] };
    const payload = { event: 'payment_link.paid', payload: { payment: { entity: payment },
      payment_link: { entity: { notes: paymentRequest?.notes, status: 'paid' } } } };
    const raw = JSON.stringify(payload, null, 2) + '\n';
    const signature = (body: string) => createHmac('sha256', secret).update(body).digest('hex');
    const webhook = (body: string, signatureHeader = signature(body), eventId = 'fixture:' + payment.id, expected = 200) =>
      call('/subscriptions/webhook', undefined, 'POST', body, expected, { 'x-razorpay-signature': signatureHeader, 'x-razorpay-event-id': eventId });
    await webhook(raw, signature(JSON.stringify(payload)), undefined, 401);
    const underpaid = JSON.stringify({ ...payload, payload: { ...payload.payload, payment: { entity: { ...payment, amount: 49_899 } } } });
    await webhook(underpaid, signature(underpaid), undefined, 400);
    assert.equal((await webhook(raw)).duplicate, false);
    const paid = await call('/subscriptions/me', buyer.cookie);
    assert.deepEqual([paid.effectiveStatus, paid.packageCode, paid.amountPaid], ['active', 'retailer_full_pos', 499]);
    assert.equal((await webhook(raw)).duplicate, true);
    const capture = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { ...payment, notes: paymentRequest?.notes } } } });
    assert.equal((await webhook(capture, signature(capture), 'capture:' + payment.id)).duplicate, true);
    assert.equal((await call('/subscriptions/me', buyer.cookie)).expiresAt, paid.expiresAt);
    assert.equal((await call('/auth/language', buyer.cookie, 'PATCH', { language: 'gu' })).preferredLanguage, 'gu');
    const matches = await call('/pos/products?search=singtel', buyer.cookie);
    assert.deepEqual(matches.map((entry: { productId: string }) => entry.productId), [productId]);
  } finally {
    await new Promise<void>((resolve) => { void service.io.close(() => resolve()); });
    settingNames.forEach((name, index) => {
      if (savedSettings[index] === undefined) delete process.env[name];
      else process.env[name] = savedSettings[index];
    });
    if (tenants.length) {
      const scope = { in: tenants };
      const relationships = { retailerId: scope, wholesalerId: scope };
      const order = relationships;
      await prisma.$transaction(async (tx) => {
        await tx.returnBucketItem.deleteMany({ where: relationships });
        await tx.khataSettlementVoucher.deleteMany({ where: relationships });
        await tx.ledgerEntry.deleteMany({ where: { transaction: { ledger: relationships } } });
        await tx.ledgerTransaction.deleteMany({ where: { ledger: relationships } });
        await tx.paymentRecord.deleteMany({ where: relationships });
        await tx.deliveryDispute.deleteMany({ where: { order } });
        await tx.creditNote.deleteMany({ where: { order } });
        await tx.invoice.deleteMany({ where: relationships });
        await tx.deliveryRebalance.deleteMany({ where: { order } });
        await tx.delivery.deleteMany({ where: { order } });
        await tx.orderEvent.deleteMany({ where: { order } });
        await tx.ledgerCreditReservation.deleteMany({ where: { order } });
        await tx.wholesalerStockReservation.deleteMany({ where: { order } });
        await tx.chatMessage.deleteMany({ where: { order } });
        await tx.inventoryBatch.deleteMany({ where: { ownerId: scope } });
        await tx.order.deleteMany({ where: order });
        await tx.retailerSales.deleteMany({ where: { retailerId: scope } });
        await tx.ledgerAccount.deleteMany({ where: relationships });
        await tx.retailerWholesalerConnection.deleteMany({ where: relationships });
        await tx.user.deleteMany({ where: { id: scope } });
        if (productId) await tx.product.deleteMany({ where: { id: productId } });
      }, { timeout: 15_000 });
    }
    await prisma.$disconnect();
  }
});
