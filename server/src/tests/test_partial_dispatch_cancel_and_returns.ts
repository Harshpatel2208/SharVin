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
import returnsRouter from '../modules/returns/return-bucket.routes';

test('dispatch splits packs, gates cancellation, settles returns once and transfers free pieces', async () => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL ?? '').hostname), 'Use local PostgreSQL for this fixture.');
  const [buyer, seller, stranger, productId] = Array.from({ length: 4 }, randomUUID);
  const users = [buyer, seller, stranger];
  const app = express();
  app.use(express.json());
  app.use('/api/v1/orders', orderRouter);
  app.use('/api/v1', deliveryRouter);
  app.use('/api/v1/returns', returnsRouter);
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
      return body.data;
    };
    await prisma.user.createMany({ data: users.map((id) => ({
      id, userType: id === seller ? 'wholesaler' : 'retailer', fullName: 'Fulfillment fixture',
      isActive: true, isVerified: true, isEmailVerified: true,
    })) });
    const connection = await prisma.retailerWholesalerConnection.create({ data: { ...pair, connectionStatus: 'active', creditLimit: 50_000 } });
    const account = await prisma.ledgerAccount.create({ data: { ...pair, connectionId: connection.id, currentBalance: 1_000 } });
    await prisma.product.create({ data: { id: productId, productName: 'Fixture custom product' } });
    const offer = await prisma.wholesalerProduct.create({ data: { productId, wholesalerId: seller, basePrice: 50, stockQuantity: 200 } });
    const balance = async () => Number((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: account.id } })).currentBalance);
    const stock = async () => (await prisma.wholesalerProduct.findUniqueOrThrow({ where: { id: offer.id } })).stockQuantity;
    const makeOrder = (quantity: number, factor = 1) => prisma.$transaction(async (tx) => {
      const order = await tx.order.create({ data: {
        ...pair, connectionId: connection.id, orderNumber: `TEST-${randomUUID()}`, orderStatus: 'deal_locked', lifecycleStatus: 'accepted',
        subtotal: quantity * 50, finalPrice: quantity * 50,
        orderItems: { create: { productId, wholesalerProductId: offer.id, quantity, finalUnitPrice: 50, baseUnitQuantity: quantity * factor,
          unitName: factor > 1 ? 'Pack' : 'Piece' } },
      }, include: { orderItems: true } });
      const line = order.orderItems[0];
      await tx.wholesalerProduct.update({ where: { id: offer.id }, data: { stockQuantity: { decrement: quantity * factor } } });
      await tx.wholesalerStockReservation.create({ data: { orderId: order.id, orderItemId: line.id, wholesalerProductId: offer.id, quantity: quantity * factor } });
      await LedgerService.reserveOrderCreditInTransaction(tx, order.id, quantity * 50);
      return { order, line, path: `/orders/${order.id}` };
    });
    const checkEntries = async (sourceEventKey: string, amount: number) => {
      const posting = await prisma.ledgerTransaction.findUniqueOrThrow({ where: { sourceEventKey }, include: { entries: true } });
      assert.equal(posting.entries.length, 2);
      assert.equal(posting.entries.reduce((sum, entry) => sum + Number(entry.debitAmount), 0), amount);
      assert.equal(posting.entries.reduce((sum, entry) => sum + Number(entry.creditAmount), 0), amount);
    };

    const partial = await makeOrder(20, 2);
    await prisma.order.update({ where: { id: partial.order.id }, data: { discountAmount: 100, finalPrice: 900 } });
    const delivery = await call(partial.path + '/dispatch', seller, 'POST', {
      dispatchedItems: [{ orderItemId: partial.line.id, dispatchQuantity: 12 }],
    }, 201);
    const shipped = await prisma.orderItem.findUniqueOrThrow({ where: { id: partial.line.id } });
    assert.deepEqual([shipped.dispatchedQuantity, shipped.backorderQuantity, shipped.backorderStatus], [12, 8, 'pending_buyer_decision']);
    assert.equal(delivery.partialDispatch.revisedDispatchedAmount, 540);
    assert.equal(await prisma.notification.count({ where: { userId: buyer, referenceId: partial.order.id, notificationType: 'partial_dispatch_backorder' } }), 1);
    const choices = { decisions: [{ orderItemId: partial.line.id, action: 'keep' }] };
    await call(partial.path + '/backorder-decision', stranger, 'POST', choices, 404);
    await call(partial.path + '/backorder-decision', buyer, 'POST', choices);
    assert.equal((await prisma.orderItem.findUniqueOrThrow({ where: { id: partial.line.id } })).backorderStatus, 'kept_for_next_dispatch');
    const beforeChild = await stock();
    const followUp = await call(partial.path + '/dispatch-backorder', seller, 'POST', {}, 201);
    const child = await prisma.order.findUniqueOrThrow({ where: { id: followUp.orderId }, include: { orderItems: true, stockReservations: true } });
    assert.equal(child.orderNumber, partial.order.orderNumber + '-BO1');
    assert.deepEqual([child.lifecycleStatus, child.orderItems[0].quantity, child.orderItems[0].unitName, child.stockReservations[0].quantity], ['accepted', 8, 'Pack', 16]);
    assert.equal(Number(child.finalPrice), 360);
    assert.equal(await stock(), beforeChild);
    assert.equal((await prisma.orderItem.findUniqueOrThrow({ where: { id: partial.line.id } })).backorderStatus, 'fulfilled');
    assert.equal((await call(`/deliveries/driver-portal/${delivery.driverAccessToken}`, null)).items[0].orderedQuantity, 12);

    const beforeLoad = await makeOrder(4);
    const reservedStock = await stock();
    const cancelled = await call(beforeLoad.path + '/cancel', buyer, 'POST', {});
    assert.equal(cancelled.lifecycleStatus, 'cancelled');
    assert.equal(await stock(), reservedStock! + 4);
    const afterLoad = await makeOrder(5);
    const loaded = await call(afterLoad.path + '/tempo-loaded', seller, 'POST', {});
    assert.ok(loaded.tempoLoadedAt);
    await call(afterLoad.path + '/cancel', buyer, 'POST', {}, 409);
    assert.equal((await call(afterLoad.path + '/cancel-request', buyer, 'POST', { reason: 'Wrong branch ordered' })).cancellationStatus, 'pending');
    assert.equal((await call(afterLoad.path + '/cancel-decision', seller, 'POST', { decision: 'approve', penaltyAmount: 350 })).lifecycleStatus, 'cancelled');
    assert.equal(await balance(), 1_350);
    await checkEntries(`cancel_penalty:${afterLoad.order.id}`, 350);

    const expiry = new Date(Date.now() + 5 * 86_400_000);
    await prisma.retailerInventory.create({ data: { retailerId: buyer, productId, currentStock: 30 } });
    const lot = await prisma.inventoryBatch.create({ data: { ownerId: buyer, productId, batchNumber: 'TEST-NEAR',
      expiryDate: expiry, receivedBaseQty: 30, remainingBaseQty: 30, costPrice: 50 } });
    const added = await call('/returns/items', buyer, 'POST', {
      wholesalerId: seller, productId, batchId: lot.id, quantityBaseUnits: 10, unitPrice: 50, reason: 'near_expiry',
    }, 201);
    assert.equal(await prisma.retailerInventory.findFirst({ where: { retailerId: buyer, productId } }).then((row) => row?.currentStock), 20);
    assert.equal((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: lot.id } })).remainingBaseQty, 20);
    assert.deepEqual((await call('/returns/bucket', stranger)).items, []);
    const itemIds = [added.id];
    await call('/returns/bucket/status', seller, 'PATCH', { itemIds, status: 'pickup_scheduled' });
    await call('/returns/bucket/status', seller, 'PATCH', { itemIds, status: 'picked_up' });
    const idempotencyKey = randomUUID();
    const settled = await call('/returns/bucket/settle', seller, 'POST', { retailerId: buyer, itemIds, idempotencyKey });
    assert.equal(settled.totalSettleAmount, 500);
    assert.equal(await balance(), 850);
    assert.equal((await prisma.returnBucketItem.findUniqueOrThrow({ where: { id: added.id } })).status, 'settled_in_khata');
    await call('/returns/bucket/settle', seller, 'POST', { retailerId: buyer, itemIds, idempotencyKey: randomUUID() }, 409);
    await checkEntries(`return_bucket_settle:${idempotencyKey}`, 500);

    const bonus = await makeOrder(3);
    await prisma.chatMessage.create({ data: {
      orderId: bonus.order.id, connectionId: connection.id, senderUserId: seller, senderUserType: 'wholesaler', messageType: 'system',
      fileAttachments: { type: 'deal_locked', appliedSchemes: [{ productId, freeBonusBaseUnits: 2 }] },
    } });
    const bonusDispatch = await call(bonus.path + '/dispatch', seller, 'POST', {}, 201);
    const code = await call(bonus.path + '/handover-code', buyer);
    const delivered = await call(`/deliveries/driver-portal/${bonusDispatch.driverAccessToken}/verify-otp`, null, 'POST', { otpCode: code.handoverCode });
    assert.equal(delivered.inventoryRebalanced[0].freeBonusUnitsAdded, 2);
    assert.equal(delivered.inventoryRebalanced[0].quantityAdded, 5);
    assert.equal((await prisma.retailerInventory.findFirstOrThrow({ where: { retailerId: buyer, productId } })).currentStock, 25);
    assert.equal((await prisma.inventoryBatch.findFirstOrThrow({ where: { sourceOrderId: bonus.order.id, costPrice: 0 } })).remainingBaseQty, 2);
    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { orderId: bonus.order.id } });
    assert.equal(Number(invoice.taxableAmount), 150);
    await LedgerService.postDeliveredOrderToLedger(bonus.order.id);
    assert.equal(await balance(), 850 + Number(invoice.totalInvoiceAmount));

    const damaged = await makeOrder(3, 2);
    const damagedDispatch = await call(damaged.path + '/dispatch', seller, 'POST', {}, 201);
    const damagedCode = await call(damaged.path + '/handover-code', buyer);
    await call(`/deliveries/driver-portal/${damagedDispatch.driverAccessToken}/verify-otp`, null, 'POST', {
      otpCode: damagedCode.handoverCode, damagedQuantity: 1,
    });
    const credited = await prisma.returnBucketItem.findFirstOrThrow({ where: { orderId: damaged.order.id } });
    assert.ok(credited.creditNoteId);
    assert.equal(credited.quantityBaseUnits, 2);
    assert.equal(credited.status, 'settled_in_khata');
    const beforeAttempt = await balance();
    await call('/returns/bucket/settle', seller, 'POST', { retailerId: buyer, itemIds: [credited.id], idempotencyKey: randomUUID() }, 409);
    assert.equal(await balance(), beforeAttempt);

    const partialCode = await call(partial.path + '/handover-code', buyer);
    const partialResult = await call(`/deliveries/driver-portal/${delivery.driverAccessToken}/verify-otp`, null, 'POST', {
      otpCode: partialCode.handoverCode,
    });
    assert.equal(partialResult.acceptedUnits, 12);
    assert.equal(partialResult.inventoryRebalanced[0].quantityAdded, 24);
    const partialInvoice = await prisma.invoice.findUniqueOrThrow({ where: { orderId: partial.order.id } });
    assert.equal(Number(partialInvoice.taxableAmount), 540);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$transaction(async (tx) => {
      const orders = await tx.order.findMany({ where: pair, select: { id: true } });
      const orderId = { in: orders.map((order) => order.id) };
      await tx.returnBucketItem.deleteMany({ where: pair });
      await tx.ledgerEntry.deleteMany({ where: { transaction: { ledger: pair } } });
      await tx.ledgerTransaction.deleteMany({ where: { ledger: pair } });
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
