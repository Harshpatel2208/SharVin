import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { prisma } from '../db';
import { errorHandler } from '../middleware/error.middleware';
import { AuthService } from '../modules/auth/auth.service';
import notifications from '../modules/notifications/notification.routes';

test('notification reads, context resolution and reminder claims are tenant-scoped', async () => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL ?? '').hostname));
  const buyer = randomUUID(), seller = randomUUID(), productId = randomUUID(), orderId = randomUUID();
  const app = express();
  app.use(express.json());
  app.use('/api/v1/notifications', notifications);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const token = (id: string) => AuthService.generateToken({ userId: id, tenantId: id, userType: id === buyer ? 'retailer' : 'wholesaler' });
  async function call(path: string, method = 'GET', body?: object, actor = buyer) {
    const response = await fetch(`http://127.0.0.1:${(address as { port: number }).port}/api/v1/notifications${path}`, {
      method, headers: { Authorization: 'Bearer ' + token(actor), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data.data;
  }
  try {
    await prisma.user.createMany({ data: [
      { id: buyer, userType: 'retailer', fullName: 'Notification fixture buyer', isActive: true, isVerified: true, isEmailVerified: true },
      { id: seller, userType: 'wholesaler', fullName: 'Notification fixture seller', isActive: true, isVerified: true, isEmailVerified: true },
    ] });
    const pair = { retailerId: buyer, wholesalerId: seller };
    const connection = await prisma.retailerWholesalerConnection.create({ data: { ...pair, connectionStatus: 'active' } });
    await prisma.product.create({ data: { id: productId, productName: 'Notification fixture' } });
    await prisma.retailerInventory.create({ data: { retailerId: buyer, productId, currentStock: 1, lowStockThreshold: 5, sellingPrice: 10, costPrice: 8 } });
    await prisma.order.create({ data: { id: orderId, ...pair, connectionId: connection.id, orderNumber: 'NOTICE-' + orderId,
      lifecycleStatus: 'submitted', orderStatus: 'negotiating' } });
    const createdAt = new Date(Date.now() - 31 * 60_000);
    const order = await prisma.notification.create({ data: { userId: buyer, notificationType: 'order_update',
      title: 'Order', message: 'Order pending', referenceId: orderId, referenceType: 'order', createdAt } });
    assert.equal(order.category, 'ORDER');
    assert.equal(await call('/' + order.id + '/action-taken', 'PATCH', undefined, seller).then((v) => v.unreadCount), 0);
    assert.equal((await call('/' + order.id + '/read', 'PATCH')).unreadCount, 0);
    assert.equal((await prisma.notification.findUniqueOrThrow({ where: { id: order.id } })).actionTakenAt, null);
    const stock = await prisma.notification.create({ data: { userId: buyer, notificationType: 'stock_alert', title: 'Stock', message: 'Stock low',
      referenceId: productId, referenceType: 'product', createdAt } });
    await prisma.notification.createMany({ data: ['GENERAL', 'CONNECTION'].map((category) => ({
      userId: buyer, notificationType: category.toLowerCase(), category, title: category, message: category, createdAt,
    })) });
    assert.equal((await call('/read-all','PATCH')).unreadCount, 0);
    const due = await call('/pending-reminders');
    assert.deepEqual(new Set(due.map((item: { id: string }) => item.id)), new Set([order.id, stock.id]));
    const claims = await Promise.all([call('/' + stock.id + '/reminded','PATCH'), call('/' + stock.id + '/reminded','PATCH')]);
    assert.equal(claims.filter((row) => row.claimed).length, 1);
    await call('/resolve-by-context','POST',{ route: '/orders?orderId=' + orderId });
    await call('/resolve-by-context','POST',{ route: '/inventory?tab=alerts' });
    assert.deepEqual(await call('/pending-reminders'), []);
    assert.equal(await prisma.notification.count({ where: { id: { in: [order.id, stock.id] }, actionTakenAt: { not: null } } }), 2);
    await prisma.retailerInventory.update({ where: { retailerId_productId: { retailerId: buyer, productId } }, data: { currentStock: 20 } });
    const stale = await prisma.notification.create({ data: { userId: buyer, category: 'STOCK', entityId: productId,
      notificationType: 'stock_alert', title: 'Stock', message: 'Old alert', createdAt } });
    assert.deepEqual(await call('/pending-reminders'), []);
    assert.ok((await prisma.notification.findUniqueOrThrow({ where: { id: stale.id } })).actionTakenAt);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.notification.deleteMany({ where: { userId: { in: [buyer, seller] } } });
    await prisma.order.deleteMany({ where: { id: orderId } });
    await prisma.retailerWholesalerConnection.deleteMany({ where: { retailerId: buyer, wholesalerId: seller } });
    await prisma.retailerInventory.deleteMany({ where: { retailerId: buyer, productId } });
    await prisma.product.deleteMany({ where: { id: productId } });
    await prisma.user.deleteMany({ where: { id: { in: [buyer, seller] } } });
  }
});
