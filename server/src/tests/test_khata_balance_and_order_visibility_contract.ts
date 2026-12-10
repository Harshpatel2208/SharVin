import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { prisma } from '../db';
import { errorHandler } from '../middleware/error.middleware';
import { AuthService } from '../modules/auth/auth.service';
import deliveryRouter from '../modules/delivery/delivery.routes';
import { LedgerService } from '../modules/ledger/ledger.service';
import orderRouter from '../modules/orders/order-lifecycle.routes';
import cartRouter from '../modules/cart/cart.routes';
import ledgerRouter from '../modules/ledger/ledger.routes';

test('Verified delivery posts Khata once and exposes identical buyer, seller, order and checkout balances', async () => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL ?? '').hostname), 'Use local PostgreSQL for this fixture.');
  const [buyer, seller, stranger, productId] = Array.from({ length: 4 }, randomUUID);
  const users = [buyer, seller, stranger];
  const app = express();
  app.use(express.json());
  app.use('/api/v1/orders', orderRouter);
  app.use('/api/v1', deliveryRouter);
  app.use('/api/v1/cart', cartRouter);
  app.use('/api/v1/ledger', ledgerRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  const pair = { retailerId: buyer, wholesalerId: seller };
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { port } = address;
    const call = async (path: string, actor: string | null, method = 'GET', input?: object, status = 200) => {
      const token = actor && AuthService.generateToken({ userId: actor, tenantId: actor, userType: actor === seller ? 'wholesaler' : 'retailer' });
      const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
        method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: input && JSON.stringify(input),
      });
      const body = await response.json();
      assert.equal(response.status, status, JSON.stringify(body));
      return status >= 400 ? body.error.details : body.data;
    };
    await prisma.user.createMany({ data: users.map((id) => ({
      id, userType: id === seller ? 'wholesaler' : 'retailer', fullName: 'Fulfillment fixture',
      isActive: true, isVerified: true, isEmailVerified: true,
    })) });
    const connection = await prisma.retailerWholesalerConnection.create({ data: { ...pair, connectionStatus: 'active', creditLimit: 50_000 } });
    const account = await prisma.ledgerAccount.create({ data: { ...pair, connectionId: connection.id, currentBalance: 0 } });
    await prisma.product.create({ data: { id: productId, productName: 'Salt' } });
    const offer = await prisma.wholesalerProduct.create({ data: { productId, wholesalerId: seller, basePrice: 49_494, stockQuantity: 200, minimumOrderQuantity: 1 } });
    const deliveredOrder = await prisma.$transaction(async (tx) => {
      const order = await tx.order.create({ data: {
        ...pair, connectionId: connection.id, orderNumber: 'KHATA-' + randomUUID(), orderStatus: 'deal_locked', lifecycleStatus: 'accepted',
        subtotal: 49_494, finalPrice: 49_494,
        orderItems: { create: { productId, wholesalerProductId: offer.id, quantity: 1, baseUnitQuantity: 1,
          finalUnitPrice: 49_494, quotedUnitPrice: 49_494, lineTotal: 49_494 } },
      }, include: { orderItems: true } });
      await tx.wholesalerProduct.update({ where: { id: offer.id }, data: { stockQuantity: { decrement: 1 } } });
      await tx.wholesalerStockReservation.create({ data: {
        orderId: order.id, orderItemId: order.orderItems[0].id, wholesalerProductId: offer.id, quantity: 1,
      } });
      await LedgerService.reserveOrderCreditInTransaction(tx, order.id, 49_494);
      return order;
    });
    const path = '/orders/' + deliveredOrder.id;
    const dispatch = await call(path + '/dispatch', seller, 'POST', {}, 201);
    const { handoverCode } = await call(path + '/handover-code', buyer);
    const handover = '/deliveries/driver-portal/' + dispatch.driverAccessToken + '/verify-otp';
    await call(handover, null, 'POST', { otpCode: handoverCode });
    const ledger = '/ledger/accounts/' + connection.id;
    const buyerSummary = await call(ledger, buyer);
    assert.deepEqual([buyerSummary.payable, buyerSummary.receivable, buyerSummary.utilizedAmount,
      buyerSummary.availableCredit, buyerSummary.utilizedPercent, buyerSummary.reservedCredit], [49_494, 0, 49_494, 506, 98.988, 0]);
    const sellerSummary = await call(ledger, seller);
    assert.deepEqual([sellerSummary.receivable, sellerSummary.payable], [49_494, 0]);
    const orders = await call('/orders', buyer);
    const order = orders.find((row: { id: string }) => row.id === deliveredOrder.id);
    assert.deepEqual([order.lifecycleStatus, order.paymentStatus, order.remainingDue, order.partnerId],
      ['delivered', 'UNPAID', 49_494, connection.id]);
    assert.equal((await call('/orders', stranger)).length, 0);
    await LedgerService.postDeliveredOrderToLedger(deliveredOrder.id);
    assert.equal(await prisma.ledgerTransaction.count({ where: { ledgerId: account.id, orderId: deliveredOrder.id } }), 1);

    await prisma.wholesalerProduct.update({ where: { id: offer.id }, data: { basePrice: 49_560 } });
    const draft = await call('/cart/items', buyer, 'POST', { wholesalerId: seller, productId, quantity: 1 }, 201);
    const blocked = await call('/cart/wholesaler/' + seller + '/submit', buyer, 'POST', {}, 409);
    assert.deepEqual([blocked.outstandingDebt, blocked.requestedExposure, blocked.projectedExposure, blocked.exceedingBy, blocked.minSettlement],
      [49_494, 49_560, 99_054, 49_054, 49_054]);
    const profile = await call('/ledger/credit-profile/' + connection.id + '?cartTotal=49560', buyer);
    assert.deepEqual([profile.outstandingDebt, profile.projectedExposure, profile.exceedingBy, profile.minSettlement],
      [49_494, 99_054, 49_054, 49_054]);
    const payment = await call('/ledger/direct-settlements', buyer, 'POST', { partnerId: connection.id, orderId: deliveredOrder.id,
      amount: 49_494, paymentMethod: 'upi', paymentReferenceNumber: 'KHATA' + randomUUID().replaceAll('-', ''), idempotencyKey: randomUUID() });
    await call('/ledger/direct-settlements/' + payment.paymentId + '/confirm', seller, 'POST', {});
    const paidOrder = (await call('/orders', buyer)).find((row: { id: string }) => row.id === deliveredOrder.id);
    assert.deepEqual([paidOrder.paymentStatus, paidOrder.remainingDue, (await call(ledger, buyer)).payable], ['PAID', 0, 0]);

    await prisma.product.update({ where: { id: productId }, data: { productName: 'Rice' } });
    const gstProfile = await call('/ledger/credit-profile/' + connection.id + '?cartTotal=49560&orderId=' + draft.orderId, buyer);
    assert.deepEqual([gstProfile.requestedExposure, gstProfile.exceedingBy], [52_038, 2_038]);
    const gstBlock = await call('/cart/wholesaler/' + seller + '/submit', buyer, 'POST', {}, 409);
    assert.equal(gstBlock.requestedExposure, 52_038);
    await prisma.retailerWholesalerConnection.update({ where: { id: connection.id }, data: { creditLimit: 52_038 } });
    const reservation = await prisma.$transaction((tx) => LedgerService.reserveOrderCreditInTransaction(tx, draft.orderId, 49_560));
    assert.equal(reservation.amount.toFixed(2), '52038.00');
    assert.equal((await call(ledger, buyer)).status, 'approaching_limit');
    await prisma.retailerWholesalerConnection.update({ where: { id: connection.id }, data: { creditLimit: 52_037 } });
    assert.equal((await call(ledger, buyer)).status, 'limit_exceeded');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$transaction(async (tx) => {
      const orders = await tx.order.findMany({ where: pair, select: { id: true } });
      const orderId = { in: orders.map((order) => order.id) };
      await tx.returnBucketItem.deleteMany({ where: pair });
      await tx.khataSettlementVoucher.deleteMany({ where: pair });
      await tx.ledgerEntry.deleteMany({ where: { transaction: { ledger: pair } } });
      await tx.ledgerTransaction.deleteMany({ where: { ledger: pair } });
      await tx.paymentRecord.deleteMany({ where: pair });
      await tx.otp.deleteMany({ where: { referenceId: orderId } });
      await tx.deliveryDispute.deleteMany({ where: { orderId } });
      await tx.creditNote.deleteMany({ where: { orderId } });
      await tx.invoice.deleteMany({ where: { orderId } });
      await tx.deliveryRebalance.deleteMany({ where: { orderId } });
      await tx.delivery.deleteMany({ where: { orderId } });
      await tx.orderEvent.deleteMany({ where: { orderId } });
      await tx.ledgerCreditReservation.deleteMany({ where: { orderId } });
      await tx.wholesalerStockReservation.deleteMany({ where: { orderId } });
      await tx.chatMessage.deleteMany({ where: { orderId } });
      await tx.inventoryBatch.deleteMany({ where: { productId, ownerId: { in: users } } });
      await tx.order.deleteMany({ where: pair });
      await tx.retailerInventory.deleteMany({ where: { productId, retailerId: buyer } });
      await tx.wholesalerProduct.deleteMany({ where: { productId, wholesalerId: seller } });
      await tx.ledgerAccount.deleteMany({ where: pair });
      await tx.retailerWholesalerConnection.deleteMany({ where: pair });
      await tx.notification.deleteMany({ where: { userId: { in: users } } });
      await tx.product.deleteMany({ where: { id: productId } });
      await tx.user.deleteMany({ where: { id: { in: users } } });
    }, { timeout: 15_000 });
  }
});
