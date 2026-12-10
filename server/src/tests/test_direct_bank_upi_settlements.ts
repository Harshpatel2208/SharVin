import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { prisma } from '../db';
import { errorHandler } from '../middleware/error.middleware';
import { AuthService } from '../modules/auth/auth.service';
import ordersRouter from '../modules/orders/order-lifecycle.routes';
import ledgerRouter from '../modules/ledger/ledger.routes';

test('Direct settlements enforce payout isolation and post verified funds once', async () => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL ?? '').hostname), 'Use local PostgreSQL for this fixture.');
  const [buyer, seller, outsider] = Array.from({ length: 3 }, () => randomUUID());
  const actors = [buyer, seller, outsider];
  const staff = randomUUID();
  const app = express();
  app.use(express.json());
  app.use('/api/v1/ledger', ledgerRouter);
  app.use('/api/v1/orders', ordersRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { port } = address;
    async function api(path: string, actor: string, method = 'GET', input?: object, expected = 200) {
      const token = AuthService.generateToken(actor === staff ? {
        userId: seller, tenantId: seller, userType: 'wholesaler', principalId: staff, principalKind: 'wholesaler_staff',
      } : { userId: actor, tenantId: actor, userType: actor === seller ? 'wholesaler' : 'retailer' });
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
      isActive: true, isVerified: true, isEmailVerified: true, canSell: id === seller,
    })) });
    const pair = { retailerId: buyer, wholesalerId: seller };
    const connection = await prisma.retailerWholesalerConnection.create({ data: {
      ...pair, connectionStatus: 'active', creditLimit: 50_000, paymentTermDays: 15,
    } });
    const account = await prisma.ledgerAccount.create({ data: { ...pair, connectionId: connection.id, currentBalance: 500_000 } });

    await prisma.wholesalerSubUser.create({ data: {
      id: staff, wholesalerId: seller, fullName: 'Fixture staff', roleName: 'wholesaler_manager', phoneNumber: staff,
    } });
    await prisma.wholesalerProfile.create({ data: { userId: seller } });
    const details = { bankAccountName: 'Demo Fixture', bankAccountNumber: '990000000008',
      bankIfsc: 'DEMO0000001', bankName: 'Demo Bank', bankBranch: null, upiId: 'fixture@demobank' };
    await api('/ledger/payment-details', seller, 'PATCH', { ...details, bankIfsc: 'BAD' }, 400);
    await api('/ledger/payment-details', seller, 'PATCH', { ...details, upiId: 'not-a-vpa' }, 400);
    await api('/ledger/payment-details', staff, 'PATCH', details, 403);
    await api('/ledger/payment-details', buyer, 'PATCH', details, 403);
    assert.equal((await api('/ledger/payment-details', seller, 'PATCH', details)).bankIfsc, details.bankIfsc);
    assert.equal((await api('/ledger/partners/' + connection.id + '/payment-details', buyer)).upiId, details.upiId);
    await api('/ledger/partners/' + connection.id + '/payment-details', outsider, 'GET', undefined, 403);
    const path = '/ledger/direct-settlements';
    const orderId = randomUUID();
    const orderNumber = 'SETTLEMENT-' + orderId;
    await prisma.order.create({ data: { id: orderId, ...pair, connectionId: connection.id, orderNumber, orderStatus: 'delivered', lifecycleStatus: 'delivered' } });
    await prisma.invoice.create({ data: { ...pair, orderId, orderNumber, invoiceNumber: 'INV-' + orderId,
      wholesalerName: 'Fixture supplier', wholesalerAddress: 'Fixture address', wholesalerGstin: '07BBBBB1111B2Z6',
      retailerName: 'Fixture buyer', retailerAddress: 'Fixture address', retailerGstin: '07AAAAA0000A1Z5',
      taxableAmount: 111250.25, totalTaxAmount: 0, totalInvoiceAmount: 111250.25, itemsSnapshot: [],
      signatureHash: 'a'.repeat(64), qrCodeData: 'test-qr', status: 'issued',
    } });
    const paymentSummary = async () => (await api('/orders', buyer)).find((order: { id: string }) => order.id === orderId);
    assert.equal((await paymentSummary()).paymentStatus, 'UNPAID');
    await api(path, seller, 'POST', { partnerId: connection.id, amount: 100, paymentMethod: 'upi',
      paymentReferenceNumber: 'WRONGSIDE1', idempotencyKey: randomUUID() }, 403);
    let balance = 500_000;
    for (const [paymentMethod, amount] of [['upi', 1250.25], ['neft', 110_000], ['rtgs', 200_000], ['cheque', 5_000]] as const) {
      const paymentReferenceNumber = paymentMethod === 'cheque' ? '000789' : paymentMethod.toUpperCase() + '458755';
      const input = { partnerId: connection.id, paymentMethod, amount, paymentReferenceNumber, idempotencyKey: randomUUID(),
        ...(paymentMethod === 'upi' || paymentMethod === 'neft' ? { orderId } : {}) };
      const result = await api(path, buyer, 'POST', input);
      assert.equal(result.paymentStatus, 'pending');
      assert.equal((await api(path, buyer, 'POST', input)).paymentId, result.paymentId);
      assert.equal((await api(path + '/' + connection.id, seller))[0].paymentReferenceNumber, paymentReferenceNumber);
      assert.equal(Number((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: account.id } })).currentBalance), balance);
      await api(path + '/' + result.paymentId + '/confirm', outsider, 'POST', {}, 403);
      const confirm = () => api(path + '/' + result.paymentId + '/confirm', seller, 'POST', {});
      const [confirmed, replay] = await Promise.all([confirm(), confirm()]);
      assert.ok(confirmed.voucherId);
      assert.equal(replay.voucherId, confirmed.voucherId);
      const voucher = await api('/ledger/vouchers/' + confirmed.voucherId, buyer);
      assert.equal(voucher.paymentMethod, paymentMethod);
      assert.equal(voucher.paymentReferenceNumber, paymentReferenceNumber);
      if (paymentMethod === 'upi') {
        const summary = await paymentSummary();
        assert.equal(summary.paymentStatus, 'PARTIALLY_PAID');
        assert.equal(summary.remainingDue, 110000);
      } else if (paymentMethod === 'neft') {
        assert.equal((await paymentSummary()).paymentStatus, 'PAID');
        assert.equal((await paymentSummary()).remainingDue, 0);
      }
      balance -= amount;
      assert.equal(Number((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: account.id } })).currentBalance), balance);
    }
    const rejected = await api(path, buyer, 'POST', { partnerId: connection.id, amount: 100, paymentMethod: 'upi',
      paymentReferenceNumber: 'REJECT123', idempotencyKey: randomUUID() });
    await api(path + '/' + rejected.paymentId + '/reject', seller, 'POST', { reason: 'Transfer not received' });
    assert.equal(await prisma.khataSettlementVoucher.count({ where: { ledgerId: account.id } }), 4);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const pair = { retailerId: buyer, wholesalerId: seller };
    await prisma.khataSettlementVoucher.deleteMany({ where: pair });
    await prisma.ledgerEntry.deleteMany({ where: { transaction: { ledger: pair } } });
    await prisma.ledgerTransaction.deleteMany({ where: { ledger: pair } });
    await prisma.paymentRecord.deleteMany({ where: pair });
    await prisma.invoice.deleteMany({ where: pair });
    await prisma.order.deleteMany({ where: pair });
    await prisma.ledgerAccount.deleteMany({ where: pair });
    await prisma.retailerWholesalerConnection.deleteMany({ where: pair });
    await prisma.wholesalerSubUser.deleteMany({ where: { id: staff } });
    await prisma.wholesalerProfile.deleteMany({ where: { userId: seller } });
    await prisma.user.deleteMany({ where: { id: { in: actors } } });
  }
});
