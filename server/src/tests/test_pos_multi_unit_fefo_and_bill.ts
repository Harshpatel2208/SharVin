import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { prisma } from '../db';
import { PosService } from '../modules/pos/pos.service';
import { UnitBatchService } from '../modules/inventory/unit-batch.service';
import { InventoryService } from '../modules/inventory/inventory.service';
import { AuthService } from '../modules/auth/auth.service';
import { inventoryRouter } from '../modules/inventory/inventory.routes';
import posRouter from '../modules/pos/pos.routes';
import { errorHandler } from '../middleware/error.middleware';

test('Prompt #5: Multi-unit POS, FEFO deduction, idempotency, GST/Non-GST, public bill and self-healing barcode', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Run only against local PostgreSQL.');

  const retailerId = randomUUID();
  const secondRetailerId = randomUUID();
  const productId = randomUUID();
  const clientEventId1 = `test-evt-${randomUUID()}`;
  const clientEventId2 = `test-evt-${randomUUID()}`;

  const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  const expiry1 = daysFromNow(15);
  const expiry2 = daysFromNow(120);
  const testPhone = '9' + Math.floor(100000000 + Math.random() * 900000000);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/inventory', inventoryRouter);
  app.use('/api/v1/pos', posRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}/api/v1`;

  try {
    // 1. Setup: Create Retailer User with profile & address
    await prisma.user.create({
      data: {
        id: retailerId,
        userType: 'retailer',
        fullName: 'Ramesh Kirana Store',
        businessName: 'Ramesh Super Kirana',
        phoneNumber: testPhone,
        whatsappNumber: testPhone,
        isActive: true,
        isEmailVerified: true,
        retailerProfile: {
          create: {
            gstNumber: '27AAAAA0000A1Z5',
          },
        },
        addresses: {
          create: {
            addressLine1: 'Shop 4, Market Road',
            city: 'Pune',
            state: 'Maharashtra',
            postalCode: '411001',
            isPrimary: true,
          },
        },
      },
    });

    // 2. Setup: Create Product & Retailer Inventory
    await prisma.product.create({
      data: {
        id: productId,
        productName: 'Parle-G Gold Biscuits',
        createdByUserId: retailerId,
        unitOfMeasure: 'piece',
      },
    });

    await prisma.retailerInventory.create({
      data: {
        retailerId,
        productId,
        currentStock: 0,
        costPrice: 10,
        sellingPrice: 15,
        mrp: 15,
        lowStockThreshold: 10,
      },
    });

    // 3. Setup: 3 Unit Tiers (Piece=1, Peti=12, Box=48 with box barcode)
    const tiers = await UnitBatchService.upsertProductUnitTiers(retailerId, productId, [
      { tierName: 'Piece', tierLevel: 0, conversionFactor: 1, isBaseUnit: true },
      { tierName: 'Peti', tierLevel: 1, conversionFactor: 12, isBaseUnit: false },
      { tierName: 'Box', tierLevel: 2, conversionFactor: 48, isBaseUnit: false, barcode: 'BOX-890123456789' },
    ]);
    const [pieceTier, petiTier, boxTier] = tiers;
    assert.equal(tiers.length, 3);
    assert.equal(boxTier.barcode, 'BOX-890123456789');

    // 4. Setup: 2 Batches (Batch 1: 30 pcs expiring in 15 days; Batch 2: 60 pcs expiring in 120 days; total 90 pcs)
    const batch1 = await UnitBatchService.addStockBatch(retailerId, 'retailer', {
      productId,
      batchNumber: 'BATCH-EXP-EARLY',
      quantity: 30,
      unitTierId: pieceTier.id,
      costPrice: 300,
      mrp: 15,
      expiryDate: expiry1,
    });

    const batch2 = await UnitBatchService.addStockBatch(retailerId, 'retailer', {
      productId,
      batchNumber: 'BATCH-EXP-LATE',
      quantity: 60,
      unitTierId: pieceTier.id,
      costPrice: 600,
      mrp: 15,
      expiryDate: expiry2,
    });

    const inventoryBefore = await prisma.retailerInventory.findUniqueOrThrow({
      where: { retailerId_productId: { retailerId, productId } },
    });
    assert.equal(inventoryBefore.currentStock, 90, 'Initial inventory must be 90 pcs');

    // =========================================================================
    // STEP 1: Method B Outer-Box Checkout (Non-GST / Simple Bill)
    // =========================================================================
    console.log('-> Testing Method B Outer-Box Checkout (Non-GST)...');
    const checkoutBox = () => PosService.recordSale(retailerId, {
      items: [
        {
          productId,
          quantity: 1,
          unitTierId: boxTier.id,
          unitPrice: 720,
          discount: 0,
        },
      ],
      discountAmount: 0,
      taxAmount: 99,
      isGstBill: false,
      clientEventId: clientEventId1,
      paymentMethod: 'cash',
    });
    const [sale1, concurrentReplay] = await Promise.all([checkoutBox(), checkoutBox()]);
    assert.equal(concurrentReplay.saleId, sale1.saleId);

    assert.ok(sale1.saleId, 'Sale ID must be returned');
    assert.ok(sale1.publicBillToken, 'publicBillToken must be generated and returned');
    assert.equal(sale1.isGstBill, false, 'isGstBill must be false');
    assert.equal(sale1.taxAmount, 0, 'taxAmount must be 0 for Non-GST bill');
    assert.equal(sale1.items[0].unitName, 'Box', 'Receipt item must preserve unitName');
    assert.equal(sale1.items[0].baseUnitQuantity, 48, 'Receipt item must record 48 base units');
    const persistedLine = await prisma.retailerSaleItem.findFirstOrThrow({ where: { saleId: sale1.saleId } });
    assert.equal(persistedLine.batchId, batch1.id);
    assert.equal(persistedLine.baseUnitQuantity, 48);
    assert.equal(persistedLine.unitTierId, boxTier.id);

    // Verify FEFO batch deduction: Batch 1 (30 pcs) fully consumed & inactive; Batch 2 (60 pcs) reduced by 18 to 42
    const b1After = await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch1.id } });
    const b2After = await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch2.id } });
    assert.equal(b1After.remainingBaseQty, 0, 'Batch 1 (earlier expiry) must be drained to 0');
    assert.equal(b1After.isActive, false, 'Batch 1 must be marked inactive');
    assert.equal(b2After.remainingBaseQty, 42, 'Batch 2 must be reduced from 60 to 42 (60 - 18)');
    assert.equal(b2After.isActive, true, 'Batch 2 must remain active');

    const invAfterSale1 = await prisma.retailerInventory.findUniqueOrThrow({
      where: { retailerId_productId: { retailerId, productId } },
    });
    assert.equal(invAfterSale1.currentStock, 42, 'Retailer currentStock must be exactly 42 pcs');

    // =========================================================================
    // STEP 2: Idempotency with clientEventId
    // =========================================================================
    console.log('-> Testing Idempotency with replay of clientEventId...');
    const replayedSale = await checkoutBox();

    assert.equal(replayedSale.saleId, sale1.saleId, 'Replayed sale must return identical saleId');
    assert.equal(replayedSale.billNumber, sale1.billNumber, 'Replayed sale must return identical billNumber');

    const invAfterReplay = await prisma.retailerInventory.findUniqueOrThrow({
      where: { retailerId_productId: { retailerId, productId } },
    });
    assert.equal(invAfterReplay.currentStock, 42, 'Stock must NOT be decremented again on replayed event');
    assert.equal(replayedSale.publicBillToken, sale1.publicBillToken);
    await prisma.user.create({ data: { id: secondRetailerId, userType: 'retailer', fullName: 'Second POS fixture' } });
    await prisma.retailerInventory.create({ data: { retailerId: secondRetailerId, productId, currentStock: 3 } });
    const secondSale = await PosService.recordSale(secondRetailerId, {
      items: [{ productId, quantity: 1, unitPrice: 15, discount: 0 }, { productId, quantity: 2, unitPrice: 15, discount: 0 }],
      discountAmount: 0, taxAmount: 0, isGstBill: false, clientEventId: clientEventId1, paymentMethod: 'cash',
    });
    assert.notEqual(secondSale.saleId, sale1.saleId);
    assert.equal(secondSale.items[1].remainingStock, 0);
    assert.equal(await prisma.stockAlert.count({ where: { retailerId: secondRetailerId, productId } }), 1);

    // =========================================================================
    // STEP 3: Method A Checkout (Pakka GST Bill) & 7-Day Velocity
    // =========================================================================
    console.log('-> Testing Method A Checkout (Pakka GST Bill)...');
    const sale2 = await PosService.recordSale(retailerId, {
      items: [
        {
          productId,
          quantity: 1,
          unitTierId: petiTier.id,
          unitPrice: 180,
          discount: 0,
        },
      ],
      discountAmount: 0.2,
      taxAmount: 0,
      isGstBill: true,
      clientEventId: clientEventId2,
      paymentMethod: 'upi',
    });

    assert.equal(sale2.isGstBill, true, 'isGstBill must be true');
    assert.equal(sale2.taxAmount, 8.99);
    assert.equal(sale2.cgstAmount, 4.5);
    assert.equal(sale2.sgstAmount, 4.49);
    assert.equal(sale2.items[0].unitName, 'Peti', 'Unit name must be Peti');
    assert.equal(sale2.items[0].baseUnitQuantity, 12, 'Base unit quantity must be 12 (1 Peti = 12 pcs)');

    const b2AfterSale2 = await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch2.id } });
    assert.equal(b2AfterSale2.remainingBaseQty, 30, 'Batch 2 must be decremented from 42 to 30 (42 - 12)');

    const invAfterSale2 = await prisma.retailerInventory.findUniqueOrThrow({
      where: { retailerId_productId: { retailerId, productId } },
    });
    assert.equal(invAfterSale2.currentStock, 30, 'Current stock must be 30');

    // Test 7-Day Velocity base-unit aggregation
    console.log('-> Testing 7-Day Velocity base-unit aggregation...');
    const result = await InventoryService.getReorderPredictions(retailerId);
    const itemPrediction = result.predictions.find((p) => p.productId === productId);
    assert.ok(itemPrediction, 'Product must appear in velocity predictions');
    assert.equal(
      itemPrediction.unitsSoldLast7Days,
      60,
      `Expected 60 base units sold (48 from Box + 12 from Peti), got ${itemPrediction.unitsSoldLast7Days}`
    );

    // =========================================================================
    // STEP 4: Public Customer Bill View (/bill/:billToken)
    // =========================================================================
    console.log('-> Testing Public Customer Bill View...');
    assert.ok(sale2.publicBillToken, 'sale2 must have publicBillToken');
    const response = await fetch(`${base}/pos/public-bill/${sale2.publicBillToken}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    const publicBill = (await response.json()).data;

    assert.equal(publicBill.shop.businessName, 'Ramesh Super Kirana');
    assert.equal(publicBill.shop.phoneNumber, testPhone);
    assert.equal(publicBill.shop.whatsappNumber, testPhone);
    assert.equal(publicBill.shop.gstNumber, '27AAAAA0000A1Z5');
    assert.ok(publicBill.shop.address?.includes('Pune'), 'Address must contain city Pune');
    assert.equal(publicBill.bill.isGstBill, true);
    assert.equal(publicBill.bill.items.length, 1);
    assert.equal(publicBill.bill.items[0].productName, 'Parle-G Gold Biscuits');
    assert.equal(publicBill.bill.items[0].unitName, 'Peti');
    assert.equal(publicBill.bill.items[0].quantity, 1);
    assert.ok(publicBill.bill.cgstAmount > 0, 'CGST amount must be present for GST bill');
    assert.ok(publicBill.bill.sgstAmount > 0, 'SGST amount must be present for GST bill');

    // Ensure zero leak of internal cost, margins, batch IDs, or passwords
    const serialized = JSON.stringify(publicBill);
    assert.equal(serialized.includes('costPrice'), false, 'Public bill must never expose costPrice');
    assert.equal(serialized.includes('margin'), false, 'Public bill must never expose margin');
    assert.equal(serialized.includes(batch1.id), false, 'Public bill must never expose internal batch IDs');
    assert.equal(serialized.includes(batch2.id), false, 'Public bill must never expose internal batch IDs');

    // Unknown bill token returns 404
    assert.equal((await fetch(`${base}/pos/public-bill/${randomUUID().replaceAll('-', '').slice(0, 16)}`)).status, 404);
    const simple = await fetch(`${base}/pos/public-bill/${sale1.publicBillToken}`);
    assert.equal(simple.status, 200);
    assert.equal(Object.hasOwn((await simple.json()).data.shop, 'gstNumber'), false);

    // =========================================================================
    // STEP 5: Self-Healing Barcode
    // =========================================================================
    console.log('-> Testing Self-Healing Barcode Attachment & Resolution...');
    const newPetiBarcode = `PETI-${randomUUID()}`;
    const token = AuthService.generateToken({ userId: retailerId, tenantId: retailerId, userType: 'retailer' });
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const attach = await fetch(`${base}/inventory/unit-tiers/${petiTier.id}/barcode`, {
      headers, method: 'PATCH', body: JSON.stringify({ barcode: newPetiBarcode }),
    });
    assert.equal(attach.status, 200);
    assert.equal((await attach.json()).data.barcode, newPetiBarcode);
    const lookup = await fetch(`${base}/inventory/barcode-lookup/${newPetiBarcode}`, { headers });
    assert.equal(lookup.status, 200);
    const resolved = (await lookup.json()).data;
    assert.equal(resolved.product.id, productId, 'Resolved product must match');
    assert.equal(resolved.matchedTier.id, petiTier.id, 'Resolved tier must match Peti');
    assert.equal(resolved.matchedTier.conversionFactor, 12, 'Resolved tier conversion factor must be 12');

    console.log('All Prompt #5 assertions passed successfully! ✨');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    // Teardown test artifacts
    const retailers = { in: [retailerId, secondRetailerId] };
    await prisma.retailerSaleItem.deleteMany({ where: { sale: { retailerId: retailers } } });
    await prisma.retailerSales.deleteMany({ where: { retailerId: retailers } });
    await prisma.inventoryBatch.deleteMany({ where: { ownerId: retailerId } });
    await prisma.productUnitTier.deleteMany({ where: { ownerId: retailerId } });
    await prisma.retailerInventory.deleteMany({ where: { retailerId: retailers } });
    await prisma.address.deleteMany({ where: { userId: retailerId } });
    await prisma.retailerProfile.deleteMany({ where: { userId: retailerId } });
    await prisma.product.deleteMany({ where: { id: productId } });
    await prisma.user.deleteMany({ where: { id: retailers } });
  }
});
