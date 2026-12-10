import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { prisma } from '../db';
import { errorHandler } from '../middleware/error.middleware';
import { AuthService } from '../modules/auth/auth.service';
import { SubscriptionService } from '../modules/subscriptions/subscription.service';
import syncRouter from '../modules/sync/sync.routes';

test('offline sync applies ordered tenant deltas atomically, isolates conflicts and honors live permissions', async () => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL ?? '').hostname), 'Use local PostgreSQL for this fixture.');
  const [buyer, other, wholesaler, sharedProduct, privateProduct] = Array.from({ length: 5 }, () => randomUUID());
  const tenantIds = [buyer, other, wholesaler];
  const productIds = [sharedProduct, privateProduct];
  const app = express();
  app.use(express.json());
  app.use('/api/v1/sync', syncRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { port } = address;
    const owner = (tenantId: string) => AuthService.generateToken({ userId: tenantId, tenantId, userType: 'retailer' });
    const call = async (path: string, token: string, data?: object, expected = 200, intendedTenant?: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/sync${path}`, {
        method: data ? 'POST' : 'GET', body: data && JSON.stringify(data),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
          ...(intendedTenant && { 'X-Sharvin-Sync-Tenant': intendedTenant }) },
      });
      const result = await response.json();
      assert.equal(response.status, expected, JSON.stringify(result));
      return result.data;
    };
    await prisma.user.createMany({ data: tenantIds.map((id) => ({
      id, userType: id === wholesaler ? 'wholesaler' : 'retailer', fullName: 'Offline fixture', isActive: true, isEmailVerified: true,
    })) });
    const cashier = await prisma.retailerSubUser.create({ data: {
      retailerId: buyer, fullName: 'Offline Cashier', roleName: 'cashier', permissions: {
        create: [{ permissionKey: 'pos.sell', isEnabled: true }, { permissionKey: 'pos.read', isEnabled: false }],
      },
    } });
    const cashierToken = AuthService.generateToken({ userId: buyer, tenantId: buyer, userType: 'retailer',
      principalKind: 'retailer_staff', principalId: cashier.id });
    await prisma.product.createMany({ data: [
      { id: sharedProduct, productName: 'Shared fixture product' }, { id: privateProduct, productName: 'Private fixture product' },
    ] });
    await prisma.retailerInventory.createMany({ data: [
      { retailerId: buyer, productId: sharedProduct, currentStock: 0, sellingPrice: 10 },
      { retailerId: other, productId: sharedProduct, currentStock: 1, sellingPrice: 10 },
      { retailerId: other, productId: privateProduct, currentStock: 10, sellingPrice: 10 },
    ] });
    await prisma.retailerWholesalerConnection.create({ data: { retailerId: buyer, wholesalerId: wholesaler, connectionStatus: 'active' } });
    const stock = async (retailerId = buyer) => (await prisma.retailerInventory.findUniqueOrThrow({
      where: { retailerId_productId: { retailerId, productId: sharedProduct } },
    })).currentStock;
    const first = Date.now() - 60_000;
    const event = (eventType: string, payload: object, offset: number, clientEventId: string = randomUUID()) => ({
      eventType, payload, clientEventId, clientTimestamp: new Date(first + offset).toISOString(),
    });
    const adjustment = (delta: number, offset = 0, id?: string) =>
      event('stock_adjust', { productId: sharedProduct, deltaBaseUnits: delta, reason: 'Fixture count' }, offset, id);
    const sale = (qty: number, offset: number) => event('pos_sale', {
      items: [{ productId: sharedProduct, quantity: qty, unitPrice: 10 }],
    }, offset);
    const batch = (token: string, events: ReturnType<typeof event>[], expected = 200, scope?: string) =>
      call('/batch', token, { deviceId: 'offline-fixture-phone', events }, expected, scope);
    const firstAdjustment = adjustment(20);
    const firstSale = sale(15, 100);
    const unordered = [firstSale, firstAdjustment];
    const applied = await batch(owner(buyer), unordered);
    assert.equal(applied.appliedCount, 2);
    assert.deepEqual(applied.results.map((row: { clientEventId: string }) => row.clientEventId), [firstAdjustment.clientEventId, firstSale.clientEventId]);
    assert.equal(await stock(), 5);
    assert.equal(typeof applied.results[1].result.billNumber, 'string');

    const replay = await batch(owner(buyer), unordered);
    assert.deepEqual([replay.appliedCount, replay.duplicateCount, await stock()], [0, 2, 5]);
    assert.equal(replay.results[1].result.saleId, applied.results[1].result.saleId);
    assert.equal(await prisma.retailerSales.count({ where: { retailerId: buyer } }), 1);
    const isolated = await batch(owner(buyer), [sale(999, 200), sale(2, 200)]);
    assert.deepEqual([isolated.conflictCount, isolated.appliedCount, isolated.results[0].status, isolated.results[1].status, await stock()],
      [1, 1, 'conflict', 'applied', 3]);
    assert.equal(await prisma.retailerSales.count({ where: { retailerId: buyer } }), 2);

    const denied = await batch(cashierToken, [adjustment(1, 300)]);
    assert.deepEqual([denied.results[0].status, denied.results[0].errorCode, await stock()], ['conflict', 'FORBIDDEN', 3]);
    await batch(owner(other), [firstAdjustment], 403, buyer);
    assert.equal(await stock(other), 1);
    const otherApplied = await batch(owner(other), [firstAdjustment], 200, other);
    assert.deepEqual([otherApplied.results[0].status, await stock(other), await stock()], ['applied', 21, 3]);

    const concurrent = adjustment(2, 400);
    const races = await Promise.all([batch(owner(buyer), [concurrent]), batch(owner(buyer), [concurrent])]);
    assert.deepEqual(races.map((result) => result.results[0].status).sort(), ['applied', 'duplicate']);
    assert.equal(await stock(), 5);
    const snapshot = await call('/snapshot', owner(buyer));
    assert.equal(snapshot.tenantId, buyer);
    assert.deepEqual(snapshot.posProducts.map((row: { productId: string }) => row.productId), [sharedProduct]);
    assert.equal(snapshot.posProducts[0].currentStock, 5);
    assert.equal(snapshot.connectedSuppliers.length, 1);
    assert.ok(JSON.stringify(snapshot.connectedSuppliers).includes(wholesaler));
    const status = await call('/status', owner(buyer));
    assert.deepEqual([status.appliedCount, status.conflictCount], [4, 2]);
    assert.ok(status.events.every((row: { tenantId: string; clientEventId: string }) => row.tenantId === buyer && !row.clientEventId.startsWith(buyer + ':')));
    assert.ok(status.events.some((row: { clientEventId: string }) => row.clientEventId === firstSale.clientEventId));

    await SubscriptionService.selectFreeBasic(other);
    await prisma.retailerSales.createMany({ data: Array.from({ length: 15 }, () => ({
      retailerId: other, billNumber: `OFFLINE-LIMIT-${randomUUID()}`, totalAmount: 10, netAmount: 10,
    })) });
    const quota = await batch(owner(other), [sale(1, 500)]);
    assert.deepEqual([quota.results[0].status, quota.results[0].errorCode, await stock(other)], ['conflict', 'PLAN_UPGRADE_REQUIRED', 21]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$transaction(async (tx) => {
      await tx.retailerSales.deleteMany({ where: { retailerId: { in: tenantIds } } });
      await tx.user.deleteMany({ where: { id: { in: tenantIds } } });
      await tx.product.deleteMany({ where: { id: { in: productIds } } });
    });
  }
});
