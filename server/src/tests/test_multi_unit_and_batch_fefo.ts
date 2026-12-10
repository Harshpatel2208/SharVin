import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { prisma } from '../db';
import { CartService } from '../modules/cart/cart.service';
import { ChatService } from '../modules/chat/chat.service';
import { DeliveryService } from '../modules/delivery/delivery.service';
import { UnitBatchService } from '../modules/inventory/unit-batch.service';

test('a wholesale box moves through cart, FEFO delivery and retailer stock exactly once', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Run only against local PostgreSQL.');

  const sellerId = randomUUID();
  const buyerId = randomUUID();
  const strangerId = randomUUID();
  const ownerIds = [sellerId, buyerId, strangerId];
  const productId = randomUUID();
  let orderId: string | undefined;
  const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  const expiryA = daysFromNow(20);
  const expiryB = daysFromNow(180);

  try {
    const listing = await prisma.$transaction(async (tx) => {
      await tx.user.createMany({ data: [
        { id: sellerId, userType: 'wholesaler', fullName: 'FEFO Fixture Seller', isActive: true },
        { id: buyerId, userType: 'retailer', fullName: 'FEFO Fixture Buyer', isActive: true },
        { id: strangerId, userType: 'retailer', fullName: 'FEFO Fixture Unrelated Buyer', isActive: true },
      ] });
      const connection = await tx.retailerWholesalerConnection.create({ data: {
        retailerId: buyerId, wholesalerId: sellerId, connectionStatus: 'active', creditLimit: 10_000, paymentTermDays: 15,
      } });
      await tx.ledgerAccount.create({ data: { retailerId: buyerId, wholesalerId: sellerId, connectionId: connection.id } });
      await tx.product.create({ data: { id: productId, productName: 'FEFO Fixture Product', createdByUserId: sellerId } });
      return tx.wholesalerProduct.create({ data: {
        productId, wholesalerId: sellerId, basePrice: 80, minimumOrderQuantity: 12, stockQuantity: 0,
      } });
    });

    const tiers = await UnitBatchService.upsertProductUnitTiers(sellerId, productId, [
      { tierName: 'Piece', tierLevel: 0, conversionFactor: 1, isBaseUnit: true },
      { tierName: 'Peti', tierLevel: 1, conversionFactor: 12, isBaseUnit: false },
      { tierName: 'Box', tierLevel: 2, conversionFactor: 48, isBaseUnit: false, barcode: 'BOX-8901234' },
    ]);
    const [piece, peti, box] = tiers;
    const barcode = await UnitBatchService.resolveBarcodeWithUnit(sellerId, 'BOX-8901234');
    assert.equal(barcode?.matchedTier?.id, box.id);
    assert.equal(barcode?.matchedTier?.conversionFactor, 48);
    await assert.rejects(UnitBatchService.getProductUnitTiers(strangerId, productId), { statusCode: 404 });
    await assert.rejects(UnitBatchService.attachUnitTierBarcode(buyerId, box.id, 'UNAUTHORIZED-BOX'), { statusCode: 404 });
    assert.deepEqual((await UnitBatchService.getProductUnitTiers(buyerId, productId)).map((tier) => tier.id), tiers.map((tier) => tier.id));

    const batchA = await UnitBatchService.addStockBatch(sellerId, 'wholesaler', {
      productId, batchNumber: 'Batch A', quantity: 2, unitTierId: peti.id, costPrice: 720, mrp: 100, expiryDate: expiryA,
    });
    const batchB = await UnitBatchService.addStockBatch(sellerId, 'wholesaler', {
      productId, batchNumber: 'Batch B', quantity: 48, unitTierId: piece.id, costPrice: 70, mrp: 105, expiryDate: expiryB,
    });
    assert.equal(batchA.remainingBaseQty, 24);
    assert.equal(Number(batchA.costPrice), 60);
    assert.equal((await prisma.wholesalerProduct.findUniqueOrThrow({ where: { id: listing.id } })).stockQuantity, 72);
    assert.deepEqual((await UnitBatchService.listProductBatches(sellerId, productId)).map((batch) => batch.id), [batchA.id, batchB.id]);

    const item = await CartService.addItemToCart(buyerId, { wholesalerId: sellerId, productId, unitTierId: box.id, quantity: 1 });
    orderId = item.orderId;
    const line = (await CartService.getRetailerCarts(buyerId)).carts[0].items[0];
    assert.equal(line.unitTierId, box.id);
    assert.equal(line.unitName, 'Box');
    assert.equal(line.conversionFactor, 48);
    assert.equal(line.baseUnitQuantity, 48);
    assert.equal(line.quotedUnitPrice, 3_840);
    assert.equal(line.isMoqSatisfied, true);
    assert.equal((await CartService.updateItemQuantity(buyerId, item.orderItemId, 2)).baseUnitQuantity, 96);
    assert.equal((await CartService.updateItemQuantity(buyerId, item.orderItemId, 1)).baseUnitQuantity, 48);
    await CartService.submitCart(buyerId, sellerId, { deliveryMethod: 'local_driver' });

    await ChatService.proposeRate({
      orderId, userId: sellerId, userType: 'wholesaler',
      items: [{ orderItemId: item.orderItemId, proposedQuantity: 1, proposedUnitPrice: 3_840 }],
    });
    await ChatService.confirmRate({ orderId, userId: sellerId, userType: 'wholesaler' });
    await ChatService.confirmRate({ orderId, userId: buyerId, userType: 'retailer' });
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).lifecycleStatus, 'accepted');
    assert.equal((await prisma.wholesalerProduct.findUniqueOrThrow({ where: { id: listing.id } })).stockQuantity, 24);
    const delivery = await DeliveryService.dispatchOrder({ orderId, deliveryType: 'local_driver' }, sellerId, 'wholesaler');
    assert.ok(delivery.retailerOtpCode && delivery.driverAccessToken);
    const verify = () => DeliveryService.verifyDriverOtp(delivery.driverAccessToken, { otpCode: delivery.retailerOtpCode! });

    // An expired second lot leaves too few unexpired pieces. The OTP and every stock change must roll back.
    await prisma.inventoryBatch.update({ where: { id: batchB.id }, data: { expiryDate: new Date(daysFromNow(-1)) } });
    await assert.rejects(verify(), { statusCode: 409 });
    assert.equal((await prisma.delivery.findUniqueOrThrow({ where: { orderId } })).deliveryOtpVerifiedAt, null);
    assert.equal((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchA.id } })).remainingBaseQty, 24);
    assert.equal(await prisma.retailerInventory.count({ where: { retailerId: buyerId, productId } }), 0);
    assert.equal(await prisma.deliveryRebalance.count({ where: { orderId } }), 0);
    await prisma.inventoryBatch.update({ where: { id: batchB.id }, data: { expiryDate: new Date(expiryB) } });

    const verified = await Promise.all([verify(), verify()]);
    assert.ok(verified.every((result) => result.isVerified && result.acceptedUnits === 1));
    assert.ok(verified.every((result) => result.inventoryRebalanced?.[0].quantityAdded === 48));
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).lifecycleStatus, 'delivered');
    const sellerLots = await prisma.inventoryBatch.findMany({ where: { ownerId: sellerId, productId }, orderBy: { expiryDate: 'asc' } });
    assert.deepEqual(sellerLots.map((batch) => [batch.remainingBaseQty, batch.isActive]), [[0, false], [24, true]]);
    const sellerStock = await prisma.wholesalerProduct.findUniqueOrThrow({ where: { id: listing.id } });
    assert.equal(sellerStock.stockQuantity, 24);
    assert.equal(sellerStock.batchNumber, 'Batch B');
    const buyerStock = await prisma.retailerInventory.findUniqueOrThrow({ where: { retailerId_productId: { retailerId: buyerId, productId } } });
    assert.equal(buyerStock.currentStock, 48);
    assert.equal(Number(buyerStock.costPrice), 80);
    assert.equal(Number(buyerStock.mrp), 100);
    const buyerLots = await prisma.inventoryBatch.findMany({ where: { ownerId: buyerId, productId }, orderBy: { expiryDate: 'asc' } });
    assert.deepEqual(buyerLots.map((lot) => [
      lot.batchNumber, lot.receivedBaseQty, lot.remainingBaseQty, Number(lot.costPrice), Number(lot.mrp),
      lot.expiryDate?.toISOString().slice(0, 10), lot.sourceOrderId,
    ]), [
      ['Batch A', 24, 24, 80, 100, expiryA, orderId],
      ['Batch B', 24, 24, 80, 105, expiryB, orderId],
    ]);
    const inherited = await prisma.productUnitTier.findMany({ where: { ownerId: buyerId, productId }, orderBy: { tierLevel: 'asc' } });
    assert.deepEqual(inherited.map((tier) => [tier.tierName, tier.conversionFactor]), [['Piece', 1], ['Peti', 12], ['Box', 48]]);
    assert.equal((await UnitBatchService.resolveBarcodeWithUnit(buyerId, 'BOX-8901234'))?.matchedTier?.ownerId, buyerId);
    const report = await DeliveryService.getRebalanceSummary(orderId, buyerId, 'retailer');
    assert.equal(report.totalUnitsTransferred, 48);
    assert.equal(report.adjustedOrderAmount, 3_840);
  } finally {
    await prisma.$transaction(async (tx) => {
      if (orderId) {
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
        await tx.order.deleteMany({ where: { id: orderId, retailerId: buyerId, wholesalerId: sellerId } });
      }
      await tx.ledgerAccount.deleteMany({ where: { retailerId: buyerId, wholesalerId: sellerId } });
      await tx.retailerInventory.deleteMany({ where: { productId, retailerId: buyerId } });
      await tx.wholesalerProduct.deleteMany({ where: { productId, wholesalerId: sellerId } });
      await tx.product.deleteMany({ where: { id: productId, createdByUserId: sellerId } });
      await tx.user.deleteMany({ where: { id: { in: ownerIds } } });
    });
  }
});
