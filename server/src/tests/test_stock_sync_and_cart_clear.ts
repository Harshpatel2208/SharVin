import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { prisma } from '../db';
import { errorHandler } from '../middleware/error.middleware';
import { AuthService } from '../modules/auth/auth.service';
import { CartService } from '../modules/cart/cart.service';
import { ChatService } from '../modules/chat/chat.service';
import { DeliveryService } from '../modules/delivery/delivery.service';
import { inventoryRouter } from '../modules/inventory/inventory.routes';
import { UnitBatchService } from '../modules/inventory/unit-batch.service';
import { PosService } from '../modules/pos/pos.service';

test('stock signals resolve alerts, the stock endpoint reports live status, and submitted carts clear only their supplier', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Run only against local PostgreSQL.');

  const [buyerId, sellerOneId, sellerTwoId] = Array.from({ length: 3 }, randomUUID);
  const productOneId = randomUUID();
  const productTwoId = randomUUID();
  const users = [buyerId, sellerOneId, sellerTwoId];
  const products = [productOneId, productTwoId];
  const orderIds: string[] = [];
  const app = express();
  app.use(express.json());
  app.use('/api/v1/inventory', inventoryRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');

    await prisma.$transaction(async (tx) => {
      await tx.user.createMany({ data: [
        { id: buyerId, userType: 'retailer', fullName: 'Stock sync fixture buyer', isActive: true, isEmailVerified: true },
        { id: sellerOneId, userType: 'wholesaler', fullName: 'Stock sync fixture seller one', isActive: true, isEmailVerified: true },
        { id: sellerTwoId, userType: 'wholesaler', fullName: 'Stock sync fixture seller two', isActive: true, isEmailVerified: true },
      ] });
      const firstConnection = await tx.retailerWholesalerConnection.create({ data: {
        retailerId: buyerId, wholesalerId: sellerOneId, connectionStatus: 'active', creditLimit: 50_000, paymentTermDays: 15,
      } });
      const secondConnection = await tx.retailerWholesalerConnection.create({ data: {
        retailerId: buyerId, wholesalerId: sellerTwoId, connectionStatus: 'active', creditLimit: 50_000, paymentTermDays: 15,
      } });
      await tx.ledgerAccount.createMany({ data: [
        { retailerId: buyerId, wholesalerId: sellerOneId, connectionId: firstConnection.id },
        { retailerId: buyerId, wholesalerId: sellerTwoId, connectionId: secondConnection.id },
      ] });
      await tx.product.createMany({ data: [
        { id: productOneId, productName: 'Stock sync fixture one', createdByUserId: sellerOneId },
        { id: productTwoId, productName: 'Stock sync fixture two', createdByUserId: sellerTwoId },
      ] });
      await tx.wholesalerProduct.createMany({ data: [
        { productId: productOneId, wholesalerId: sellerOneId, basePrice: 80, minimumOrderQuantity: 1, stockQuantity: 0 },
        { productId: productTwoId, wholesalerId: sellerTwoId, basePrice: 50, minimumOrderQuantity: 1, stockQuantity: 0 },
      ] });
      const firstInventory = await tx.retailerInventory.create({ data: {
        retailerId: buyerId, productId: productOneId, currentStock: 2, lowStockThreshold: 10, costPrice: 80, sellingPrice: 100,
      } });
      const secondInventory = await tx.retailerInventory.create({ data: {
        retailerId: buyerId, productId: productTwoId, currentStock: 0, lowStockThreshold: 5, costPrice: 50, sellingPrice: 60,
      } });
      await tx.stockAlert.createMany({ data: [
        { retailerId: buyerId, inventoryId: firstInventory.id, productId: productOneId, currentStock: 2, lowStockThreshold: 10, actionTaken: 'pending' },
        { retailerId: buyerId, inventoryId: secondInventory.id, productId: productTwoId, currentStock: 0, lowStockThreshold: 5, actionTaken: 'pending' },
      ] });
      await tx.notification.createMany({ data: [
        { userId: buyerId, notificationType: 'stock_alert', category: 'STOCK', entityId: productOneId, title: 'Low stock', message: 'Stock sync fixture one is low.' },
        { userId: buyerId, notificationType: 'stock_alert', category: 'STOCK', entityId: productTwoId, title: 'Out of stock', message: 'Stock sync fixture two is out.' },
      ] });
    });

    const firstTiers = await UnitBatchService.upsertProductUnitTiers(sellerOneId, productOneId, [
      { tierName: 'Piece', tierLevel: 0, conversionFactor: 1, isBaseUnit: true },
      { tierName: 'Box', tierLevel: 1, conversionFactor: 48, isBaseUnit: false },
    ]);
    const secondTiers = await UnitBatchService.upsertProductUnitTiers(sellerTwoId, productTwoId, [
      { tierName: 'Piece', tierLevel: 0, conversionFactor: 1, isBaseUnit: true },
    ]);
    const firstBox = firstTiers.find((tier) => tier.tierName === 'Box');
    assert.ok(firstBox);
    await UnitBatchService.addStockBatch(sellerOneId, 'wholesaler', {
      productId: productOneId, batchNumber: 'Seller one lot', quantity: 48, costPrice: 80, mrp: 100,
    });
    await UnitBatchService.addStockBatch(sellerTwoId, 'wholesaler', {
      productId: productTwoId, batchNumber: 'Seller two lot', quantity: 20, costPrice: 50, mrp: 60,
    });

    const firstItem = await CartService.addItemToCart(buyerId, {
      wholesalerId: sellerOneId, productId: productOneId, unitTierId: firstBox.id, quantity: 1,
    });
    const secondItem = await CartService.addItemToCart(buyerId, {
      wholesalerId: sellerTwoId, productId: productTwoId, unitTierId: secondTiers[0].id, quantity: 1,
    });
    orderIds.push(firstItem.orderId, secondItem.orderId);
    assert.equal((await CartService.getRetailerCarts(buyerId)).carts.length, 2);

    const token = AuthService.generateToken({ userId: buyerId, tenantId: buyerId, userType: 'retailer' });
    const getStock = async () => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/inventory/stock`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body as { data: Array<{ productId: string; currentStock: number; stockStatus: string; unitTiers: unknown[] }>; total: number };
    };
    const before = await getStock();
    assert.equal(before.total, 2);
    assert.deepEqual(before.data.map((row) => [row.productId, row.currentStock, row.stockStatus]), [
      [productTwoId, 0, 'OUT_OF_STOCK'],
      [productOneId, 2, 'LOW_STOCK'],
    ]);
    assert.ok(before.data.every((row) => row.unitTiers.length > 0));

    await CartService.submitCart(buyerId, sellerOneId, { deliveryMethod: 'local_driver' });
    const remainingCarts = (await CartService.getRetailerCarts(buyerId)).carts;
    assert.deepEqual(remainingCarts.map((cart) => cart.wholesaler.wholesalerId), [sellerTwoId]);
    const submitted = await prisma.order.findUniqueOrThrow({ where: { id: firstItem.orderId }, include: { orderItems: true } });
    assert.equal(submitted.lifecycleStatus, 'submitted');
    assert.equal(submitted.orderItems.length, 1);
    await prisma.retailerWholesalerConnection.updateMany({
      where: { retailerId: buyerId, wholesalerId: sellerTwoId },
      data: { creditLimit: 1 },
    });
    await assert.rejects(
      CartService.submitCart(buyerId, sellerTwoId, { deliveryMethod: 'local_driver' }),
      { statusCode: 409 },
    );
    const blockedDraft = await prisma.order.findUniqueOrThrow({
      where: { id: secondItem.orderId },
      include: { orderItems: true },
    });
    assert.equal(blockedDraft.lifecycleStatus, 'draft');
    assert.deepEqual(blockedDraft.orderItems.map((item) => item.id), [secondItem.orderItemId]);

    await ChatService.proposeRate({
      orderId: firstItem.orderId, userId: sellerOneId, userType: 'wholesaler',
      items: [{ orderItemId: firstItem.orderItemId, proposedQuantity: 1, proposedUnitPrice: 3_840 }],
    });
    await ChatService.confirmRate({ orderId: firstItem.orderId, userId: sellerOneId, userType: 'wholesaler' });
    await ChatService.confirmRate({ orderId: firstItem.orderId, userId: buyerId, userType: 'retailer' });
    const delivery = await DeliveryService.dispatchOrder({ orderId: firstItem.orderId, deliveryType: 'local_driver' }, sellerOneId, 'wholesaler');
    const verified = await DeliveryService.verifyDriverOtp(delivery.driverAccessToken, { otpCode: delivery.retailerOtpCode! });
    assert.equal(verified.isVerified, true);

    const buyerStock = await prisma.retailerInventory.findUniqueOrThrow({
      where: { retailerId_productId: { retailerId: buyerId, productId: productOneId } },
    });
    assert.equal(buyerStock.currentStock, 50);
    const resolvedOnDelivery = await prisma.stockAlert.findFirstOrThrow({ where: { retailerId: buyerId, productId: productOneId } });
    assert.equal(resolvedOnDelivery.actionTaken, 'reordered');
    assert.ok(resolvedOnDelivery.actionTakenAt);
    const deliveryNotification = await prisma.notification.findFirstOrThrow({ where: { userId: buyerId, category: 'STOCK', entityId: productOneId } });
    assert.equal(deliveryNotification.isRead, true);
    assert.ok(deliveryNotification.readAt);
    assert.ok(deliveryNotification.actionTakenAt);

    const manualStock = await UnitBatchService.addStockBatch(buyerId, 'retailer', {
      productId: productTwoId, batchNumber: 'Manual stock lot', quantity: 10, costPrice: 50, mrp: 60,
    });
    assert.equal(manualStock.currentStock, 10);
    assert.equal(manualStock.alertsResolved, 1);
    const resolvedOnBatch = await prisma.stockAlert.findFirstOrThrow({ where: { retailerId: buyerId, productId: productTwoId } });
    assert.equal(resolvedOnBatch.actionTaken, 'restocked');
    const batchNotification = await prisma.notification.findFirstOrThrow({ where: { userId: buyerId, category: 'STOCK', entityId: productTwoId } });
    assert.equal(batchNotification.isRead, true);
    assert.ok(batchNotification.readAt);

    const after = await getStock();
    assert.equal(after.total, 2);
    assert.deepEqual(after.data.map((row) => [row.productId, row.currentStock, row.stockStatus]), [
      [productTwoId, 10, 'IN_STOCK'],
      [productOneId, 50, 'IN_STOCK'],
    ]);

    await PosService.recordSale(buyerId, {
      items: [{ productId: productTwoId, quantity: 10, unitPrice: 60, discount: 0 }],
      discountAmount: 0,
      taxAmount: 0,
      isGstBill: false,
      clientEventId: randomUUID(),
      paymentMethod: 'cash',
    });
    const afterSale = (await getStock()).data.find((row) => row.productId === productTwoId);
    assert.equal(afterSale?.currentStock, 0);
    assert.equal(afterSale?.stockStatus, 'OUT_OF_STOCK');
    const pendingAlert = await prisma.stockAlert.findFirstOrThrow({
      where: { retailerId: buyerId, productId: productTwoId, actionTaken: 'pending' },
    });
    assert.equal(pendingAlert.currentStock, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$transaction(async (tx) => {
      await tx.retailerSaleItem.deleteMany({ where: { sale: { retailerId: buyerId } } });
      await tx.retailerSales.deleteMany({ where: { retailerId: buyerId } });
      const orderId = { in: orderIds };
      await tx.ledgerEntry.deleteMany({ where: { transaction: { orderId } } });
      await tx.ledgerTransaction.deleteMany({ where: { orderId } });
      await tx.invoice.deleteMany({ where: { orderId } });
      await tx.otp.deleteMany({ where: { referenceId: orderId } });
      await tx.deliveryRebalance.deleteMany({ where: { orderId } });
      await tx.delivery.deleteMany({ where: { orderId } });
      await tx.orderEvent.deleteMany({ where: { orderId } });
      await tx.wholesalerStockReservation.deleteMany({ where: { orderId } });
      await tx.ledgerCreditReservation.deleteMany({ where: { orderId } });
      await tx.chatMessage.deleteMany({ where: { orderId } });
      await tx.stockAlert.deleteMany({ where: { productId: { in: products } } });
      await tx.notification.deleteMany({ where: { userId: { in: users } } });
      await tx.inventoryBatch.deleteMany({ where: { productId: { in: products } } });
      await tx.productUnitTier.deleteMany({ where: { productId: { in: products } } });
      await tx.order.deleteMany({ where: { id: orderId } });
      await tx.retailerInventory.deleteMany({ where: { retailerId: buyerId, productId: { in: products } } });
      await tx.wholesalerProduct.deleteMany({ where: { productId: { in: products } } });
      await tx.ledgerAccount.deleteMany({ where: { retailerId: buyerId, wholesalerId: { in: [sellerOneId, sellerTwoId] } } });
      await tx.retailerWholesalerConnection.deleteMany({ where: { retailerId: buyerId, wholesalerId: { in: [sellerOneId, sellerTwoId] } } });
      await tx.product.deleteMany({ where: { id: { in: products } } });
      await tx.user.deleteMany({ where: { id: { in: users } } });
    }, { timeout: 15_000 });
  }
});
