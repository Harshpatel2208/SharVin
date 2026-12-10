import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import express from 'express';
import { prisma } from '../db';
import { errorHandler } from '../middleware/error.middleware';
import { AuthService } from '../modules/auth/auth.service';
import posRouter from '../modules/pos/pos.routes';
import reportsRouter from '../modules/reports/reports.routes';
import { dayMs } from '../modules/reports/reports.validation';

test('tenant-scoped reports use real POS and Khata data and export real CA XLSX and PDF files', async () => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL ?? '').hostname), 'Use local PostgreSQL for this fixture.');
  const [buyer, seller, visitor, productId, oldProductId, newProductId] = Array.from({ length: 6 }, () => randomUUID());
  const users = [buyer, seller, visitor];
  const productIds = [productId, oldProductId, newProductId];
  const pair = { retailerId: buyer, wholesalerId: seller };
  const now = new Date();
  const app = express();
  app.use(express.json());
  app.use('/api/v1/pos', posRouter);
  app.use('/api/v1/reports', reportsRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { port } = address;
    const owner = (id: string) => AuthService.generateToken({ userId: id, tenantId: id, userType: id === seller ? 'wholesaler' : 'retailer' });
    const request = (path: string, jwt: string, body?: object) => fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const api = async (path: string, jwt: string, body?: object, status = 200) => {
      const response = await request(path, jwt, body);
      const json = await response.json();
      assert.equal(response.status, status, JSON.stringify(json));
      return json.data;
    };
    await prisma.user.createMany({ data: users.map((id) => ({
      id, userType: id === seller ? 'wholesaler' : 'retailer', fullName: 'Reports Owner', businessName: id === seller ? 'Reports Wholesale' : 'Reports Retail',
      isActive: true, isVerified: true, isEmailVerified: true,
    })) });
    const gstNumber = '24AAPAX' + String(parseInt(buyer.slice(0, 6), 16)).padStart(4, '0').slice(-4) + 'A1Z5';
    await prisma.retailerProfile.create({ data: { userId: buyer, gstNumber } });
    const cashier = await prisma.retailerSubUser.create({ data: {
      retailerId: buyer, fullName: 'Fixture Cashier', roleName: 'cashier', isActive: true,
      permissions: { create: [{ permissionKey: 'pos.sell', isEnabled: true }, { permissionKey: 'pos.read', isEnabled: false }] },
    } });
    const cashierJwt = AuthService.generateToken({ userId: buyer, tenantId: buyer, userType: 'retailer',
      principalKind: 'retailer_staff', principalId: cashier.id });
    await api('/reports/overview', cashierJwt, undefined, 403);
    await api('/reports/ca-pack/export', cashierJwt, undefined, 403);
    await api('/reports/overview?perspective=selling', owner(visitor), undefined, 403);
    await api('/reports/overview?range=custom&from=2026-11-30&to=2026-11-01', owner(buyer), undefined, 400);

    await prisma.product.createMany({ data: [
      { id: productId, productName: 'Reports fixture rice' },
      { id: oldProductId, productName: 'Old unsold item' },
      { id: newProductId, productName: 'New unsold item' },
    ] });
    await prisma.retailerInventory.createMany({ data: [
      { retailerId: buyer, productId, currentStock: 20, costPrice: 25, sellingPrice: 100 },
      { retailerId: buyer, productId: oldProductId, currentStock: 5, costPrice: 30, createdAt: new Date(now.getTime() - 40 * dayMs) },
      { retailerId: buyer, productId: newProductId, currentStock: 5, costPrice: 30 },
    ] });
    const expiring = await prisma.inventoryBatch.create({ data: {
      ownerId: buyer, productId, batchNumber: 'Batch A', costPrice: 80, receivedBaseQty: 20, remainingBaseQty: 20,
      expiryDate: new Date(now.getTime() + 10 * dayMs),
    } });
    const checkout = { paymentMethod: 'upi', items: [{ productId, quantity: 5, unitPrice: 100 }], isGstBill: true, clientEventId: randomUUID() };
    await api('/pos/sales', cashierJwt, checkout, 201);
    await api('/pos/sales', owner(buyer), { ...checkout, paymentMethod: 'cash', isGstBill: false,
      clientEventId: randomUUID(), items: [{ productId, quantity: 2, unitPrice: 100 }] }, 201);
    const complete = await api('/reports/overview?billMode=all', owner(buyer));
    assert.deepEqual(complete.netProfit, { totalRevenueExTax: 700, totalCost: 560, netProfit: 140, marginPct: 20, missingCostLinesCount: 0 });
    assert.deepEqual([complete.sales.billCount, complete.sales.gstBillCount, complete.sales.nonGstBillCount], [2, 1, 1]);
    assert.equal(complete.stockRisk.expiringSoonValue, 13 * 80);
    const gstOnly = await api('/reports/overview?billMode=gst_only', owner(buyer));
    assert.deepEqual(gstOnly.netProfit, { totalRevenueExTax: 500, totalCost: 400, netProfit: 100, marginPct: 20, missingCostLinesCount: 0 });
    const blocked = await api('/reports/overview?billMode=all', owner(visitor));
    assert.equal(blocked.sales.billCount, 0);
    const stock = await api('/reports/stock-health', owner(buyer));
    assert.equal(stock.expiringBatches[0].id, expiring.id);
    assert.equal(stock.expiringBatches[0].bucket, 'CRITICAL_15D');
    assert.deepEqual(stock.deadStockItems.map((item: { productId: string }) => item.productId), [oldProductId]);
    const profit = await api('/reports/profit-sales', owner(buyer));
    assert.equal(profit.topProducts[0].baseUnitsSold, 7);
    assert.equal(profit.topProducts[0].netProfit, 140);
    assert.equal(profit.paymentBreakdown.length, 2);

    const salesman = await prisma.wholesalerSubUser.create({ data: {
      wholesalerId: seller, phoneNumber: 'reports-' + seller, fullName: 'Fixture Salesman', roleName: 'salesman',
    } });
    const connection = await prisma.retailerWholesalerConnection.create({ data: {
      ...pair, connectionStatus: 'active', connectedBySubUserId: salesman.id, paymentTermDays: 15,
    } });
    const account = await prisma.ledgerAccount.create({ data: {
      ...pair, connectionId: connection.id, currentBalance: 800, totalDebit: 1000, totalCredit: 200,
    } });
    const offer = await prisma.wholesalerProduct.create({ data: {
      wholesalerId: seller, productId, basePrice: 30, marginFloorPrice: 17, stockQuantity: 20, lowStockThreshold: 1,
    } });
    await prisma.inventoryBatch.create({ data: {
      ownerId: seller, productId, batchNumber: 'Original sold lot', costPrice: 20, receivedBaseQty: 10, remainingBaseQty: 0, isActive: false,
    } });
    const aged = new Date(now.getTime() - 20 * dayMs);
    const orderNumber = 'REPORTS-' + randomUUID();
    const order = await prisma.order.create({ data: {
      ...pair, orderNumber, connectionId: connection.id, orderStatus: 'delivered', lifecycleStatus: 'delivered',
      finalPrice: 1000, subtotal: 1000, isGstBill: true, createdAt: aged, updatedAt: aged,
      orderItems: { create: { productId, wholesalerProductId: offer.id, quantity: 10, baseUnitQuantity: 20,
        batchNumber: 'Original sold lot', finalUnitPrice: 100, dispatchedQuantity: 10 } },
    } });
    await prisma.invoice.create({ data: {
      ...pair, orderId: order.id, orderNumber, invoiceNumber: 'INV-' + orderNumber,
      wholesalerName: 'Reports Wholesale', wholesalerAddress: 'Gujarat', retailerName: 'Reports Retail', retailerAddress: 'Gujarat',
      taxableAmount: 1000, totalTaxAmount: 0, totalInvoiceAmount: 1000, issuedAt: aged, itemsSnapshot: [],
      signatureHash: 'a'.repeat(64), qrCodeData: order.id, status: 'issued',
    } });
    const cash = await prisma.paymentRecord.create({ data: {
      ...pair, ledgerId: account.id, amount: 200, paymentMethod: 'cash', paymentStatus: 'verified', verifiedAt: now,
      collectedBySubUserId: salesman.id,
    } });
    await prisma.paymentRecord.create({ data: {
      ...pair, ledgerId: account.id, amount: 999, paymentMethod: 'cash', paymentStatus: 'pending', collectedBySubUserId: salesman.id,
    } });
    await prisma.ledgerTransaction.create({ data: {
      ledgerId: account.id, orderId: order.id, paymentId: cash.id, transactionType: 'payment_received', amount: 200, isCredit: true,
      sourceEventKey: 'reports-fixture:' + randomUUID(), balanceBefore: 1000, balanceAfter: 800,
      entries: { create: [{ accountCode: 'cash', debitAmount: 200 }, { accountCode: 'accounts_receivable', creditAmount: 200 }] },
    } });
    await prisma.orderEvent.create({ data: { orderId: order.id, toStatus: 'delivered', actorUserId: seller, actorRole: 'wholesaler',
      actorSource: 'authenticated_user', actorReference: salesman.id, reason: { code: 'test' } } });
    const aging = await api('/reports/khata-and-team?range=30d', owner(seller));
    assert.deepEqual([aging.khataAging[0].bucket16to30, aging.khataAging[0].overdueAmount], [800, 800]);
    assert.deepEqual([aging.salesmanPerformance[0].onboardedRetailersCount, aging.salesmanPerformance[0].collectionsCount,
      aging.salesmanPerformance[0].collectionsAmount, aging.salesmanPerformance[0].ordersHandledCount], [1, 1, 200, 1]);
    const wholesale = await api('/reports/overview?range=30d', owner(seller));
    assert.deepEqual([wholesale.netProfit.totalRevenueExTax, wholesale.netProfit.totalCost, wholesale.khata.totalOverdueReceivable], [1000, 400, 800]);

    const xlsx = await request('/reports/ca-pack/export?format=xlsx&billMode=gst_only', owner(buyer));
    assert.equal(xlsx.status, 200, await xlsx.clone().text().then((body) => xlsx.ok ? '' : body));
    assert.match(xlsx.headers.get('content-type') ?? '', /spreadsheetml\.sheet/);
    assert.match(xlsx.headers.get('content-disposition') ?? '', /SharVin-CA-Pack-\d{4}-\d{2}-\d{2}_to_\d{4}-\d{2}-\d{2}\.xlsx/);
    const workbookBytes = await xlsx.arrayBuffer();
    assert.equal(Buffer.from(workbookBytes).subarray(0, 2).toString(), 'PK');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(workbookBytes);
    assert.deepEqual(workbook.worksheets.map((sheet) => sheet.name), ['Summary', 'Sales_Register', 'Credit_Notes_Returns', 'Khata_Settlements']);
    assert.equal(workbook.getWorksheet('Sales_Register')?.actualRowCount, 2);
    assert.equal(workbook.getWorksheet('Sales_Register')?.getCell('E2').value, 'GST');
    assert.equal(workbook.getWorksheet('Sales_Register')?.getCell('F2').value, 500);
    const pdf = await request('/reports/ca-pack/export?format=pdf&billMode=all', owner(buyer));
    assert.equal(pdf.status, 200);
    assert.match(pdf.headers.get('content-type') ?? '', /application\/pdf/);
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$transaction(async (tx) => {
      await tx.ledgerEntry.deleteMany({ where: { transaction: { ledger: pair } } });
      await tx.ledgerTransaction.deleteMany({ where: { ledger: pair } });
      await tx.paymentRecord.deleteMany({ where: pair });
      await tx.ledgerAccount.deleteMany({ where: pair });
      await tx.orderEvent.deleteMany({ where: { order: pair } });
      await tx.invoice.deleteMany({ where: pair });
      await tx.order.deleteMany({ where: pair });
      await tx.retailerWholesalerConnection.deleteMany({ where: pair });
      await tx.retailerSales.deleteMany({ where: { retailerId: buyer } });
      await tx.inventoryBatch.deleteMany({ where: { ownerId: { in: users }, productId: { in: productIds } } });
      await tx.product.deleteMany({ where: { id: { in: productIds } } });
      await tx.user.deleteMany({ where: { id: { in: users } } });
    }, { timeout: 15_000 });
  }
});
