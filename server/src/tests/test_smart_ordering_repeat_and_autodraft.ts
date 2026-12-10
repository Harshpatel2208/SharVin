import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { prisma } from '../db';
import { AuthService } from '../modules/auth/auth.service';
import cartRouter from '../modules/cart/cart.routes';
import { inventoryRouter } from '../modules/inventory/inventory.routes';
import networkRouter from '../modules/wholesaler/network.routes';
import { errorHandler } from '../middleware/error.middleware';
import { UnitBatchService } from '../modules/inventory/unit-batch.service';

test('paired catalog, remembered supplier selection, and repeat at the live wholesale rate', async () => {
  const database = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(database.hostname), 'Use local PostgreSQL for this fixture.');
  const [buyer, seller1, seller2, outsider, productA, productB] = Array.from({ length: 6 }, () => randomUUID());
  const userIds = [buyer, seller1, seller2, outsider];
  const productIds = [productA, productB];
  const app = express();
  app.use(express.json());
  app.use('/api/v1/cart', cartRouter);
  app.use('/api/v1/inventory', inventoryRouter);
  app.use('/api/v1/network', networkRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const request = async (path: string, method = 'GET', input?: object, actor = buyer) => {
      const token = AuthService.generateToken({ userId: actor, tenantId: actor, userType: 'retailer' });
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: input === undefined ? undefined : JSON.stringify(input),
      });
      return { status: response.status, body: await response.json() };
    };
    const api = async (path: string, method = 'GET', input?: object) => {
      const result = await request(path, method, input);
      assert.ok(result.status >= 200 && result.status < 300, JSON.stringify(result));
      return result.body.data;
    };
    await prisma.user.createMany({ data: userIds.map((id) => ({
      id, userType: id === seller1 || id === seller2 ? 'wholesaler' : 'retailer',
      fullName: id === seller1 ? 'Wholesale One' : id === seller2 ? 'Wholesale Two' : 'Fixture Buyer',
      isActive: true, isEmailVerified: true,
    })) });
    await prisma.product.createMany({ data: [
      { id: productA, productName: 'Fixture Ghee', brandName: 'Fixture Dairy', searchAliases: 'clarified butter' },
      { id: productB, productName: 'Fixture Rice' },
    ] });
    await prisma.retailerInventory.createMany({ data: [
      { retailerId: buyer, productId: productA, currentStock: 2, lowStockThreshold: 10, salesLast7Days: 140 },
      { retailerId: buyer, productId: productB, currentStock: 80, lowStockThreshold: 10 },
    ] });
    await prisma.wholesalerProduct.createMany({ data: [
      { productId: productA, wholesalerId: seller1, basePrice: 75, minimumOrderQuantity: 12, stockQuantity: 100 },
      { productId: productA, wholesalerId: seller2, basePrice: 80, minimumOrderQuantity: 12, stockQuantity: 500 },
      { productId: productB, wholesalerId: seller2, basePrice: 10, minimumOrderQuantity: 1, stockQuantity: 200 },
    ] });
    const configureTiers = (ownerId: string) => UnitBatchService.upsertProductUnitTiers(ownerId, productA, [
      { tierName: 'Piece', tierLevel: 0, isBaseUnit: true, conversionFactor: 1 },
      { tierName: 'Box', tierLevel: 1, isBaseUnit: false, conversionFactor: 48, barcode: 'TEST-OUTER-BOX' },
    ]);
    await configureTiers(seller1);
    const [, box] = await configureTiers(seller2);
    await prisma.retailerWholesalerConnection.createMany({ data: [seller1, seller2].map((wholesalerId) => ({
      retailerId: buyer, wholesalerId, connectionStatus: 'active', creditLimit: 50_000, paymentTermDays: 15,
    })) });
    const catalogPath = `/network/suppliers/${seller2}/catalog`;
    const autoDraft = '/cart/auto-draft-low-stock';
    assert.equal((await request(catalogPath, 'GET', undefined, outsider)).status, 403);
    assert.equal((await request(`/inventory/products/${productA}/preferred-supplier`, 'PATCH', { wholesalerId: seller2 }, outsider)).status, 403);
    const catalog = await api(catalogPath + '?search=test-outer');
    assert.equal(catalog.items.length, 1);
    assert.equal(catalog.items[0].stockQuantity, 500);
    assert.equal(catalog.items[0].unitTiers[1].id, box.id);
    assert.equal(catalog.hasLastOrder, false);
    assert.equal((await api(catalogPath + '?search=CLARIFIED')).items[0].productId, productA);

    const undecided = await api(autoDraft, 'POST', {});
    assert.deepEqual(undecided.addedItems, []);
    assert.equal(undecided.needsSupplierChoice[0].productId, productA);
    assert.deepEqual(new Set(undecided.needsSupplierChoice[0].availableSuppliers.map((entry: { wholesalerId: string }) => entry.wholesalerId)), new Set([seller1, seller2]));
    const chosen = await api(autoDraft, 'POST', { supplierOverrides: { [productA]: seller2 } });
    assert.equal(chosen.addedItems[0].wholesalerId, seller2);
    assert.equal(chosen.addedItems[0].unitTierId, box.id);
    assert.equal(chosen.addedItems[0].quantity, 3);
    assert.equal(chosen.addedItems[0].baseUnitQuantity, 144);
    assert.equal((await prisma.retailerInventory.findUniqueOrThrow({ where: { retailerId_productId: { retailerId: buyer, productId: productA } } })).preferredWholesalerId, seller2);
    const replays = await Promise.all([api(autoDraft, 'POST', {}), api(autoDraft, 'POST', {})]);
    for (const replay of replays) {
      assert.deepEqual(replay.needsSupplierChoice, []);
      assert.deepEqual(replay.addedItems, []);
      assert.equal(replay.draftedCartsSummary[0].wholesalerId, seller2);
    }
    await api('/cart/items', 'POST', { wholesalerId: seller2, productId: productB, quantity: 2 });
    assert.equal((await prisma.retailerInventory.findUniqueOrThrow({ where: { retailerId_productId: { retailerId: buyer, productId: productB } } })).preferredWholesalerId, seller2);
    const submitted = await api(`/cart/wholesaler/${seller2}/submit`, 'POST', {});
    assert.equal(submitted.lifecycleStatus, 'submitted');
    const after = await api(catalogPath);
    assert.equal(after.hasLastOrder, true);
    assert.equal(after.lastOrderNumber, submitted.orderNumber);
    await prisma.wholesalerProduct.update({
      where: { wholesalerId_productId: { wholesalerId: seller2, productId: productA } }, data: { basePrice: 90 },
    });
    await prisma.wholesalerProduct.update({
      where: { wholesalerId_productId: { wholesalerId: seller2, productId: productB } }, data: { stockQuantity: 0 },
    });
    const repeat = await api(`/cart/wholesaler/${seller2}/repeat-last`, 'POST');
    assert.notEqual(repeat.orderId, submitted.orderId);
    assert.equal(repeat.sourceOrderNumber, submitted.orderNumber);
    assert.equal(repeat.addedItems.length, 1);
    assert.equal(repeat.addedItems[0].unitTierId, box.id);
    assert.equal(repeat.addedItems[0].unitPrice, 4_320);
    assert.equal(repeat.cartSubtotal, 12_960);
    assert.deepEqual(repeat.skippedItems.map((item: { productId: string; reason: string }) => [item.productId, item.reason]), [[productB, 'out_of_stock']]);
    const original = await prisma.order.findUniqueOrThrow({ where: { id: submitted.orderId }, include: { orderItems: true } });
    assert.equal(original.orderItems.length, 2);
    assert.equal(Number(original.orderItems.find((line) => line.productId === productA)!.quotedUnitPrice), 3_840);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$transaction(async (tx) => {
      await tx.orderEvent.deleteMany({ where: { order: { retailerId: buyer } } });
      await tx.order.deleteMany({ where: { retailerId: buyer } });
      await tx.ledgerAccount.deleteMany({ where: { retailerId: buyer, wholesalerId: { in: [seller1, seller2] } } });
      await tx.retailerInventory.deleteMany({ where: { retailerId: buyer, productId: { in: productIds } } });
      await tx.product.deleteMany({ where: { id: { in: productIds } } });
      await tx.user.deleteMany({ where: { id: { in: userIds } } });
    });
  }
});
