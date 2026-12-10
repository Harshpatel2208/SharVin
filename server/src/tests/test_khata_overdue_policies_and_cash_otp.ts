import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { prisma } from '../db';
import { errorHandler } from '../middleware/error.middleware';
import { AuthService } from '../modules/auth/auth.service';
import cartRouter from '../modules/cart/cart.routes';
import chatRouter from '../modules/chat/chat.routes';
import ledgerRouter from '../modules/ledger/ledger.routes';

test('Khata policies gate live ordering and offline OTP posts only on counterparty confirmation', async () => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL ?? '').hostname), 'Use local PostgreSQL for this fixture.');
  const [buyer, seller, outsider, productId, historicalOrder] = Array.from({ length: 5 }, () => randomUUID());
  const actors = [buyer, seller, outsider];
  const app = express();
  app.use(express.json());
  app.use('/api/v1/ledger', ledgerRouter);
  app.use('/api/v1/cart', cartRouter);
  app.use('/api/v1', chatRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { port } = address;
    async function api(path: string, actor: string, method = 'GET', input?: object, expected = 200) {
      const token = AuthService.generateToken({ userId: actor, tenantId: actor, userType: actor === seller ? 'wholesaler' : 'retailer' });
      const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: input === undefined ? undefined : JSON.stringify(input),
      });
      const body = await response.json();
      assert.equal(response.status, expected, JSON.stringify(body));
      return body.data;
    }
    await prisma.user.createMany({ data: actors.map((id) => ({
      id, userType: id === seller ? 'wholesaler' : 'retailer', fullName: 'Khata fixture',
      isActive: true, isVerified: true, isEmailVerified: true,
    })) });
    const pair = { retailerId: buyer, wholesalerId: seller };
    const connection = await prisma.retailerWholesalerConnection.create({ data: {
      ...pair, connectionStatus: 'active', creditLimit: 50_000, paymentTermDays: 15,
    } });
    const account = await prisma.ledgerAccount.create({ data: { ...pair, connectionId: connection.id, currentBalance: 10_000 } });
    const orderNumber = `HISTORY-${historicalOrder}`;
    await prisma.order.create({ data: { ...pair, id: historicalOrder, connectionId: connection.id, orderNumber, orderStatus: 'delivered' } });
    await prisma.invoice.create({ data: {
      ...pair, orderId: historicalOrder, orderNumber, invoiceNumber: `INV-${historicalOrder}`,
      wholesalerName: 'Khata Supplier', wholesalerAddress: 'Fixture address', wholesalerGstin: '07BBBBB1111B2Z6',
      retailerName: 'Khata Buyer', retailerAddress: 'Fixture address', retailerGstin: '07AAAAA0000A1Z5',
      taxableAmount: 10_000, totalTaxAmount: 0, totalInvoiceAmount: 10_000, itemsSnapshot: [],
      signatureHash: 'a'.repeat(64), qrCodeData: 'test-qr', status: 'issued',
      issuedAt: new Date(Date.now() - 21 * 86_400_000),
    } });
    await prisma.product.create({ data: { id: productId, productName: 'Khata test product' } });
    await prisma.wholesalerProduct.create({ data: { wholesalerId: seller, productId, basePrice: 100, stockQuantity: 100, minimumOrderQuantity: 1 } });
    await api('/cart/items', buyer, 'POST', { wholesalerId: seller, productId, quantity: 1 }, 201);
    const submitPath = `/cart/wholesaler/${seller}/submit`;
    const termsPath = `/ledger/credit-terms/${buyer}`;
    const profilePath = `/ledger/credit-profile/${connection.id}`;
    const updatePolicy = (overduePolicy: string) => api(termsPath, seller, 'PATCH', {
      creditLimit: 50_000, paymentTermDays: 15, overduePolicy, cashDiscountPercent: 2.5, cashDiscountDays: 7,
    });
    const checks = [
      ['auto_block', false, false, 'blocked'],
      ['soft_warning_approval', true, true, 'requires_approval'],
      ['reminder_only', true, false, 'reminder_only'],
    ] as const;
    for (const [policy, canOrder, warning, action] of checks) {
      await updatePolicy(policy);
      const profile = await api(`${profilePath}?cartTotal=100`, buyer);
      assert.deepEqual(
        [profile.overduePolicy, profile.canOrder, profile.canSubmitWithWarning, profile.overdueAction, profile.cashDiscountPercent, profile.cashDiscountDays],
        [policy, canOrder, warning, action, 2.5, 7],
      );
      assert.equal(profile.isOverdue, true);
      if (policy === 'auto_block') {
        await api(submitPath, buyer, 'POST', {}, 409);
      } else if (policy === 'soft_warning_approval') {
        assert.equal(profile.requiresWholesalerApproval, true);
        const submitted = await api(submitPath, buyer, 'POST', {});
        const confirm = `/orders/${submitted.orderId}/confirm-rate`;
        const first = await api(confirm, seller, 'POST', { clientVersion: 1 });
        assert.equal(first.isDealLocked, false);
        await api(confirm, buyer, 'POST', { clientVersion: 2 }, 409);
        await api(`/ledger/orders/${submitted.orderId}/credit-override`, seller, 'POST', { reason: 'Approve this overdue order' });
        const locked = await api(confirm, buyer, 'POST', { clientVersion: 2 });
        assert.equal(locked.isDealLocked, true);
      } else {
        await api('/cart/items', buyer, 'POST', { wholesalerId: seller, productId, quantity: 1 }, 201);
        const submitted = await api(submitPath, buyer, 'POST', {});
        const confirm = `/orders/${submitted.orderId}/confirm-rate`;
        await api(confirm, seller, 'POST', { clientVersion: 1 });
        assert.equal((await api(confirm, buyer, 'POST', { clientVersion: 2 })).isDealLocked, true);
      }
    }

    const balance = async () => Number((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: account.id } })).currentBalance);
    const online = await api('/ledger/payments', seller, 'POST', { partnerId: buyer, amount: 1_000, paymentMethod: 'upi', idempotencyKey: randomUUID() }, 201);
    assert.ok(online.voucherId);
    const statutory = await api('/ledger/vouchers/' + online.voucherId, seller);
    assert.equal(statutory.amountPaid, 1_000);
    assert.ok(statutory.paymentRecordId && statutory.voucherNumber && statutory.payer.name && statutory.payee.name);
    assert.equal((await api('/ledger/vouchers/' + statutory.paymentRecordId, buyer)).voucherNumber, statutory.voucherNumber);
    assert.equal(await balance(), 9_000);
    const initiatePath = '/ledger/payments/offline-initiate';
    const cashInput = { partnerId: seller, amount: 2_500, paymentMethod: 'cash', windowHours: 48, idempotencyKey: randomUUID() };
    const cash = await api(initiatePath, buyer, 'POST', cashInput, 201);
    assert.equal(cash.paymentStatus, 'pending');
    assert.equal(cash.windowHours, 48);
    assert.match(cash.confirmationOtp, /^\d{6}$/);
    const repeated = await api(initiatePath, buyer, 'POST', cashInput, 201);
    assert.equal(repeated.paymentId, cash.paymentId);
    assert.equal(repeated.confirmationOtp, cash.confirmationOtp);
    assert.equal(await balance(), 9_000);
    assert.equal(await prisma.khataSettlementVoucher.count({ where: { ledgerId: account.id } }), 1);
    const pending = await api(`/ledger/payments/pending/${buyer}`, seller);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].paymentId, cash.paymentId);
    assert.equal(pending[0].confirmationOtp, null);
    assert.equal(pending[0].canVerify, true);
    await api(`/ledger/payments/pending/${buyer}`, outsider, 'GET', undefined, 404);
    const verify = `/ledger/payments/${cash.paymentId}/verify-otp`;
    const code = { otp: cash.confirmationOtp };
    await api(verify, buyer, 'POST', code, 403);
    await api(verify, seller, 'POST', { otp: code.otp === '123456' ? '654321' : '123456' }, 401);
    assert.equal(await balance(), 9_000);
    const confirmed = await api(verify, seller, 'POST', code);
    assert.equal(confirmed.payment.paymentStatus, 'verified');
    assert.equal(await balance(), 6_500);
    assert.ok(confirmed.voucher.voucherId);
    assert.equal((await api('/ledger/vouchers/' + confirmed.voucher.paymentRecordId, seller)).voucherId, confirmed.voucher.voucherId);
    const entries = await prisma.ledgerEntry.findMany({ where: { transactionId: confirmed.voucher.transactionId } });
    assert.equal(entries.length, 2);
    assert.equal(entries.reduce((sum, entry) => sum + Number(entry.debitAmount), 0), 2_500);
    assert.equal(entries.reduce((sum, entry) => sum + Number(entry.creditAmount), 0), 2_500);
    assert.equal((await api(verify, seller, 'POST', code)).voucher.voucherId, confirmed.voucher.voucherId);
    assert.equal(await balance(), 6_500);

    const chequeInput = { partnerId: seller, amount: 500, paymentMethod: 'cheque', windowHours: 24 };
    const expired = await api(initiatePath, buyer, 'POST', { ...chequeInput, idempotencyKey: randomUUID() }, 201);
    await prisma.paymentRecord.update({ where: { id: expired.paymentId }, data: { confirmationExpiresAt: new Date(Date.now() - 1_000) } });
    await api(`/ledger/payments/${expired.paymentId}/verify-otp`, seller, 'POST', { otp: expired.confirmationOtp }, 410);
    assert.equal((await prisma.paymentRecord.findUniqueOrThrow({ where: { id: expired.paymentId } })).paymentStatus, 'rejected');
    const rejected = await api(initiatePath, seller, 'POST', { ...chequeInput, partnerId: buyer, idempotencyKey: randomUUID() }, 201);
    const buyerPending = await api(`/ledger/payments/pending/${seller}`, buyer);
    assert.equal(buyerPending[0].confirmationOtp, null);
    assert.equal(buyerPending[0].canVerify, true);
    const dispute = await api(`/ledger/payments/${rejected.paymentId}/reject`, buyer, 'POST', { reason: 'Cheque not received' });
    assert.equal(dispute.paymentStatus, 'rejected');
    assert.equal(await balance(), 6_500);
    assert.equal(await prisma.khataSettlementVoucher.count({ where: { ledgerId: account.id } }), 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const orders = { retailerId: buyer, wholesalerId: seller };
    await prisma.otp.deleteMany({ where: { userId: { in: actors } } });
    await prisma.khataSettlementVoucher.deleteMany({ where: { ...orders } });
    await prisma.ledgerEntry.deleteMany({ where: { transaction: { ledger: orders } } });
    await prisma.ledgerTransaction.deleteMany({ where: { ledger: orders } });
    await prisma.paymentRecord.deleteMany({ where: orders });
    await prisma.ledgerCreditReservation.deleteMany({ where: { order: orders } });
    await prisma.wholesalerStockReservation.deleteMany({ where: { order: orders } });
    await prisma.orderEvent.deleteMany({ where: { order: orders } });
    await prisma.invoice.deleteMany({ where: orders });
    await prisma.order.deleteMany({ where: orders });
    await prisma.ledgerAccount.deleteMany({ where: orders });
    await prisma.retailerWholesalerConnection.deleteMany({ where: orders });
    await prisma.wholesalerProduct.deleteMany({ where: { productId, wholesalerId: seller } });
    await prisma.product.deleteMany({ where: { id: productId } });
    await prisma.notification.deleteMany({ where: { userId: { in: actors } } });
    await prisma.user.deleteMany({ where: { id: { in: actors } } });
  }
});
