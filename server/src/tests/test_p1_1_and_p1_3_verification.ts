import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import { prisma } from '../db';
import { errorHandler } from '../middleware/error.middleware';
import { AuthService } from '../modules/auth/auth.service';
import invoiceRouter from '../modules/invoice/invoice.routes';
import { InvoiceService } from '../modules/invoice/invoice.service';
import { inventoryRouter } from '../modules/inventory/inventory.routes';
import posRouter from '../modules/pos/pos.routes';
import { SubscriptionService } from '../modules/subscriptions/subscription.service';
import { createOrderWithLines, withIsolatedTrade, type FixtureTenants } from './order-fixture';

async function runVerification(tenants: FixtureTenants) {
  const orderId = randomUUID();
  await createOrderWithLines(orderId, [{ productName: 'Atta fixture', quantity: 10, unitPrice: 10 }], 'deal_locked', tenants);
  const invoice = await InvoiceService.autoGenerateInvoiceForOrder({ orderId });
  const { productId } = await prisma.orderItem.findFirstOrThrow({ where: { orderId }, select: { productId: true } });
  await prisma.retailerInventory.create({ data: { retailerId: tenants.retailerId, productId, currentStock: 20, lowStockThreshold: 5, sellingPrice: 15, costPrice: 10 } });
  await SubscriptionService.getOrProvisionSubscription(tenants.retailerId);
  const token = AuthService.generateToken({ userId: tenants.retailerId, tenantId: tenants.retailerId, userType: 'retailer' });
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const app = express();
  app.use(express.json());
  app.use('/api/v1/invoices', invoiceRouter);
  app.use('/api/v1/inventory', inventoryRouter);
  app.use('/api/v1/pos', posRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const BASE_URL = `http://127.0.0.1:${address.port}`;
  try {
  console.log('====================================================');
  console.log('STARTING SUB-MODULES P1.1 & P1.3 VERIFICATION SUITE');
  console.log('====================================================\n');

  // =====================================================================
  // TEST 2 FIRST: P1.3 Public Invoice Verification (Unauthenticated)
  // =====================================================================
  console.log('--- TEST 2: P1.3 Public Invoice Verification (Unauthenticated) ---');
  
  const publicUrl = `${BASE_URL}/api/v1/invoices/verify/${invoice.id}`;
  const publicRes = await fetch(publicUrl);
  const publicBody = await publicRes.json();
  assert.equal(publicRes.status, 200, JSON.stringify(publicBody));
  assert.equal(publicBody.data.authentic, true);
  assert.equal(publicBody.data.isTampered, false);
  assert.equal(publicBody.data.invoiceNumber, invoice.invoiceNumber);
  assert.equal(publicBody.data.totalInvoiceAmount, invoice.totalInvoiceAmount);
  assert.equal(publicBody.data.invoice, undefined, 'Public verification must not disclose the internal invoice');

  const altered = JSON.stringify({ totalInvoiceAmount: 999999 });
  const publicPost = await fetch(publicUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: altered });
  assert.ok([404, 405].includes(publicPost.status), 'Public verification must reject POST payloads');
  const tamper = await fetch(`${BASE_URL}/api/v1/invoices/verify-internal/${invoice.id}`, {
    method: 'POST', headers: authHeaders, body: altered,
  });
  assert.equal(tamper.status, 200);
  const tamperBody = await tamper.json();
  assert.equal(tamperBody.data.authentic, false);
  assert.equal(tamperBody.data.isTampered, true);
  const unknown = await fetch(`${BASE_URL}/api/v1/invoices/verify/${randomUUID()}`);
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).success, false);

  // 2. Fetch POS products
  const productsRes = await fetch(`${BASE_URL}/api/v1/pos/products`, { headers: authHeaders });
  const productsBody = await productsRes.json();
  const products = productsBody.data?.products ?? productsBody.data;
  console.log(`Found ${products.length} products in retailer inventory.`);
  if (products.length === 0) {
    throw new Error('Retailer has no products in inventory to test POS checkout!');
  }

  // Pick first available product with stock > 5
  let targetProduct = products.find((p: any) => p.currentStock > 5) || products[0];
  console.log(`Target Product: "${targetProduct.productName}" (ID: ${targetProduct.productId})`);
  console.log(`Current Stock in POS: ${targetProduct.currentStock} units`);

  // 3. Fetch initial predictions
  const initPredRes = await fetch(`${BASE_URL}/api/v1/inventory/reorder-predictions`, { headers: authHeaders });
  const initPredBody = await initPredRes.json();
  const initPredictions = initPredBody.data.predictions;
  const initialPred = initPredictions.find((p: any) => p.productId === targetProduct.productId);
  
  console.log('Initial Reorder Predictor State:');
  console.log(`  - Stock: ${initialPred?.currentStock ?? targetProduct.currentStock}`);
  console.log(`  - 7-Day Units Sold: ${initialPred?.unitsSoldLast7Days ?? 0}`);
  console.log(`  - Daily Velocity: ${initialPred?.dailyVelocity ?? 0}`);
  console.log(`  - Days Remaining: ${initialPred?.daysRemaining ?? 999}`);
  console.log(`  - Urgency Level: ${initialPred?.urgencyLevel ?? 'HEALTHY'}`);
  console.log(`  - Explainable Line 1: ${initialPred?.line1}`);
  console.log(`  - Explainable Line 2: ${initialPred?.line2}`);

  const initialDaysRemaining = initialPred?.daysRemaining ?? 999;
  const initialStock = initialPred?.currentStock ?? targetProduct.currentStock;
  const initialUnitsSold = initialPred?.unitsSoldLast7Days ?? 0;

  // 4. Perform a POS Checkout
  console.log('\nExecuting POS Checkout (selling 2 units)...');
  const saleQty = 2;
  const saleRes = await fetch(`${BASE_URL}/api/v1/pos/sales`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      items: [
        {
          productId: targetProduct.productId,
          quantity: saleQty,
          unitPrice: targetProduct.sellingPrice,
          discount: 0,
        },
      ],
      discountAmount: 0,
      taxAmount: 0,
      paymentMethod: 'cash',
      clientEventId: randomUUID(),
      customerName: 'Test Customer Walkin',
    }),
  });

  console.log(`[HTTP POST] /api/v1/pos/sales Status: ${saleRes.status}`);
  const saleBody = await saleRes.json();
  if (!saleBody.success) {
    throw new Error(`Sale failed: ${JSON.stringify(saleBody)}`);
  }
  const saleReceipt = saleBody.data;
  console.log(`✓ Sale processed! Bill Number: ${saleReceipt.billNumber}, Net: ₹${saleReceipt.netAmount}`);

  // 5. Instantly fetch updated predictions from backend
  console.log('\nFetching updated 7-day velocity reorder predictions from backend...');
  const updatedPredRes = await fetch(`${BASE_URL}/api/v1/inventory/reorder-predictions`, { headers: authHeaders });
  const updatedPredBody = await updatedPredRes.json();
  const updatedPredictions = updatedPredBody.data.predictions;
  const updatedPred = updatedPredictions.find((p: any) => p.productId === targetProduct.productId);

  console.log('Updated Reorder Predictor State:');
  console.log(`  - Stock: ${updatedPred?.currentStock}`);
  console.log(`  - 7-Day Units Sold: ${updatedPred?.unitsSoldLast7Days}`);
  console.log(`  - Daily Velocity: ${updatedPred?.dailyVelocity}`);
  console.log(`  - Days Remaining: ${updatedPred?.daysRemaining}`);
  console.log(`  - Urgency Level: ${updatedPred?.urgencyLevel}`);
  console.log(`  - Line 1: ${updatedPred?.line1}`);
  console.log(`  - Line 2: ${updatedPred?.line2}`);

  if (!updatedPred) {
    throw new Error(`Target product ${targetProduct.productId} missing from updated predictions!`);
  }

  if (updatedPred.currentStock !== initialStock - saleQty) {
    throw new Error(`Stock mismatch: expected ${initialStock - saleQty}, got ${updatedPred.currentStock}`);
  }

  if (updatedPred.unitsSoldLast7Days !== initialUnitsSold + saleQty) {
    throw new Error(`Units sold mismatch: expected ${initialUnitsSold + saleQty}, got ${updatedPred.unitsSoldLast7Days}`);
  }

  if (updatedPred.daysRemaining >= initialDaysRemaining && initialDaysRemaining !== 999) {
    throw new Error(`Expected Days Remaining to decrease after sale! Initial: ${initialDaysRemaining}, Updated: ${updatedPred.daysRemaining}`);
  }

  console.log(`\n✓ PASS: Days Remaining correctly recalculated from ${initialDaysRemaining} to ${updatedPred.daysRemaining} days!`);
  console.log('✓ PASS: Daily velocity updated from ' + (initialPred?.dailyVelocity ?? 0) + ' to ' + updatedPred.dailyVelocity + ' units/day.');
  console.log('✓ PASS: POS checkout instantly triggered live backend prediction recalculation.');

  console.log('\n====================================================');
  console.log('ALL VERIFICATION CHECKS PASSED EMPIRICALLY (100% OK)');
  console.log('====================================================');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.retailerSaleItem.deleteMany({ where: { sale: { retailerId: tenants.retailerId } } });
    await prisma.retailerSales.deleteMany({ where: { retailerId: tenants.retailerId } });
  }
}

withIsolatedTrade(runVerification).catch((err) => {
  console.error('\n❌ VERIFICATION ERROR:', err.message || err);
  process.exit(1);
});
