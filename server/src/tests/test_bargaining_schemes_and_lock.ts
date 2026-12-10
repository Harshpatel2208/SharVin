import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import express from 'express';
import { Server } from 'socket.io';
import { io as connectSocket, type Socket } from 'socket.io-client';
import { prisma } from '../db';
import { AuthService } from '../modules/auth/auth.service';
import authRoutes from '../modules/auth/auth.routes';
import chatRoutes from '../modules/chat/chat.routes';
import { registerChatGateway } from '../modules/chat/chat.gateway';
import { InvoiceService } from '../modules/invoice/invoice.service';
import schemeRouter from '../modules/schemes/scheme.routes';
import { errorHandler } from '../middleware/error.middleware';

test('schemes and cash discount are isolated, auditable and shared across REST and Socket.IO', { timeout: 25_000 }, async () => {
  const database = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(database.hostname), 'Use local PostgreSQL for this test.');
  const [sellerId, buyerId, outsiderId, productId, orderId, connectionId, orderItemId] = Array.from({ length: 7 }, () => randomUUID());
  const users = [sellerId, buyerId, outsiderId];
  const app = express();
  const server = createServer(app);
  const io = new Server(server);
  let socket: Socket | undefined;
  app.set('io', io);
  app.use(express.json());
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/schemes', schemeRouter);
  app.use('/api/v1', chatRoutes);
  app.use(errorHandler);
  registerChatGateway(io, 'http://localhost:5173');
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address();
    assert.ok(port && typeof port === 'object');
    const origin = `http://127.0.0.1:${port.port}`;
    const token = (id: string) => AuthService.generateToken({
      userId: id, tenantId: id, userType: id === buyerId ? 'retailer' : 'wholesaler',
    });
    const request = async (actor: string, path: string, method = 'GET', body?: object) => {
      const response = await fetch(origin + '/api/v1' + path, { method,
        headers: { Authorization: `Bearer ${token(actor)}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, payload: await response.json() };
    };
    const api = async (actor: string, path: string, method = 'GET', body?: object) => {
      const response = await request(actor, path, method, body);
      assert.equal(response.payload.success, true, JSON.stringify(response));
      return response.payload.data;
    };
    await prisma.$transaction(async (tx) => {
      await tx.user.createMany({ data: users.map((id) => ({
        id, userType: id === buyerId ? 'retailer' : 'wholesaler', fullName: 'Negotiation Test', isActive: true, isEmailVerified: true,
      })) });
      await tx.wholesalerProfile.create({ data: { userId: sellerId } });
      await tx.product.create({ data: { id: productId, productName: 'Fixture rice' } });
      const offer = await tx.wholesalerProduct.create({ data: {
        wholesalerId: sellerId, productId, basePrice: 20, minimumOrderQuantity: 12, stockQuantity: 500,
      } });
      await tx.retailerWholesalerConnection.create({ data: { id: connectionId, retailerId: buyerId, wholesalerId: sellerId,
        connectionStatus: 'active', creditLimit: 50_000, paymentTermDays: 15 } });
      await tx.ledgerAccount.create({ data: { retailerId: buyerId, wholesalerId: sellerId, connectionId } });
      await tx.order.create({ data: { id: orderId, retailerId: buyerId, wholesalerId: sellerId,
        connectionId, orderNumber: 'TEST-SCHEME-' + orderId, orderStatus: 'negotiating', lifecycleStatus: 'submitted', subtotal: 1000 } });
      await tx.orderItem.create({ data: { id: orderItemId, orderId, productId, wholesalerProductId: offer.id,
        quantity: 1, baseUnitQuantity: 48, unitName: 'Box', quotedUnitPrice: 1000, lineTotal: 1000 } });
    });

    const productScheme = await api(sellerId, '/schemes', 'POST', {
      title: 'Two bonus pieces', schemeType: 'quantity_free', productId, minQuantity: 24, freeQuantity: 2,
    });
    await api(sellerId, '/schemes', 'POST', { title: 'Five percent off', schemeType: 'percentage_discount', discountPercent: 5 });
    await api(sellerId, '/schemes', 'POST', { title: 'Early payment', schemeType: 'cash_discount', discountPercent: 2, earlyPayDays: 7 });
    assert.equal((await request(outsiderId, `/schemes/${productScheme.id}`, 'PATCH', { isActive: false })).status, 404);
    assert.equal((await request(outsiderId, `/schemes/connection/${connectionId}/cash-discount`, 'PATCH',
      { cashDiscountPercent: 3, cashDiscountDays: 9 })).status, 404);
    const root = `/orders/${orderId}`;
    const supplierPath = `/schemes/supplier/${sellerId}`;
    const off = await api(buyerId, root + '/negotiation-status');
    assert.deepEqual([off.schemeSummary.schemesEnabled, off.schemeSummary.totalSchemeDiscount, off.schemeSummary.totalFreeBonusBaseUnits], [false, 0, 0]);
    assert.deepEqual((await api(buyerId, supplierPath)).schemes, []);
    await api(sellerId, '/schemes/toggle', 'PATCH', { enabled: true });
    assert.equal((await api(sellerId, '/auth/profile')).schemesEnabled, true);
    assert.equal((await api(sellerId, '/auth/me')).schemesEnabled, true);
    assert.equal((await api(buyerId, supplierPath)).schemes.length, 3);
    const enabled = await api(buyerId, root + '/negotiation-status');
    assert.equal(enabled.schemeSummary.totalFreeBonusBaseUnits, 4);
    assert.equal(enabled.schemeSummary.totalSchemeDiscount, 50);
    assert.equal(enabled.schemeSummary.netPayableBeforeGst, 950);
    assert.deepEqual(enabled.schemeSummary.eligibleCashDiscount, { percent: 2, earlyPayDays: 7, potentialSavings: 19, title: 'Early payment' });

    socket = connectSocket(origin, { auth: { token: token(buyerId) }, transports: ['websocket'], reconnection: false });
    const buyerSocket = socket;
    await new Promise<void>((resolve, reject) => {
      buyerSocket.once('connect', resolve);
      buyerSocket.once('connect_error', reject);
    });
    const join = await buyerSocket.timeout(4000).emitWithAck('join_order', { orderId });
    assert.equal(join.success, true);
    const waitForEvent = (event: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Missing event ${event}`)), 4000);
      buyerSocket.once(event, (data) => { clearTimeout(timer); resolve(data); });
    });
    const snapshot = waitForEvent('negotiation:updated');
    const lineProposed = waitForEvent('line_rate_proposed');
    const proposal = await api(sellerId, root + '/propose-rate', 'POST', {
      clientVersion: enabled.version, items: [{ orderItemId, proposedUnitPrice: 1000 }],
    });
    assert.equal((await lineProposed).lineExGstTotal, 950);
    const event = await snapshot;
    assert.equal(event.subtotal, 950);
    assert.equal(Number(event.grandTotal), 950 + Number(event.gstAmount));
    const flags = event.status as { retailerConfirmed: boolean; wholesalerConfirmed: boolean };
    assert.equal(flags.retailerConfirmed, false);
    assert.equal(flags.wholesalerConfirmed, true);
    assert.equal(proposal.schemeSummary.totalFreeBonusBaseUnits, 4);
    const stale = await request(sellerId, root + '/propose-rate', 'POST', {
      clientVersion: enabled.version, items: [{ orderItemId, proposedUnitPrice: 1000 }],
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.payload.error.code, 'OPTIMISTIC_LOCK_ERROR');
    assert.deepEqual(stale.payload.error.details, { currentVersion: proposal.version, currentStatus: 'rate_proposed' });
    const staleSocket = await buyerSocket.timeout(4000).emitWithAck('confirm_rate', { orderId, clientVersion: enabled.version });
    assert.equal(staleSocket.code, 'OPTIMISTIC_LOCK_ERROR');
    assert.equal(staleSocket.currentVersion, proposal.version);

    const sellerConfirm = await api(sellerId, root + '/confirm-rate', 'POST', { clientVersion: proposal.version });
    assert.equal(sellerConfirm.isDealLocked, false);
    const lineLocked = waitForEvent('line_rate_locked');
    const orderLocked = waitForEvent('order_price_locked');
    const buyerConfirm = await api(buyerId, root + '/confirm-rate', 'POST', { clientVersion: sellerConfirm.version });
    assert.equal(buyerConfirm.isDealLocked, true);
    assert.equal((await lineLocked).reason, 'deal_sealed');
    assert.equal((await orderLocked).finalPrice, 950);
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    assert.equal(Number(stored.discountAmount), 50);
    assert.equal(Number(stored.finalPrice), 950);
    assert.equal((await request(buyerId, root + '/messages', 'POST', { messageType: 'system', messageText: 'System-only event' })).status, 400);
    await api(sellerId, '/auth/profile', 'PATCH', { schemesEnabled: false });
    const locked = await api(buyerId, root + '/negotiation-status');
    assert.deepEqual(locked.schemeSummary, buyerConfirm.schemeSummary);
    const invoice = await InvoiceService.autoGenerateInvoiceForOrder({ orderId });
    assert.equal(invoice.taxableAmount, 950);
    assert.equal(invoice.totalInvoiceAmount, 997.5);
  } finally {
    socket?.disconnect();
    await new Promise<void>((resolve) => io.close(() => resolve()));
    await prisma.$transaction(async (tx) => {
      await tx.orderEvent.deleteMany({ where: { orderId } });
      await tx.wholesalerStockReservation.deleteMany({ where: { orderId } });
      await tx.ledgerCreditReservation.deleteMany({ where: { orderId } });
      await tx.chatMessage.deleteMany({ where: { orderId } });
      await tx.invoice.deleteMany({ where: { orderId } });
      await tx.order.deleteMany({ where: { id: orderId, retailerId: buyerId } });
      await tx.ledgerAccount.deleteMany({ where: { retailerId: buyerId, wholesalerId: sellerId } });
      await tx.product.deleteMany({ where: { id: productId } });
      await tx.user.deleteMany({ where: { id: { in: users } } });
    });
  }
});
