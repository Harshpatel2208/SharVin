import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { prisma } from '../db';
import assert from 'assert';
import { WholesalerService, computeExpiryStatus } from '../modules/wholesaler/wholesaler.service';
import { CartService } from '../modules/cart/cart.service';

async function runTests() {
  console.log('======================================================================');
  console.log('🧪 RUNNING TASK 3 TEST SUITE: GODOWN CATALOG STOCK & EXPIRY / BATCH TRACKING');
  console.log('======================================================================');

  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL ?? '').hostname));
  const testWholesalerId = randomUUID();
  const testRetailerId = randomUUID();
  const productIds = Array.from({ length: 4 }, () => randomUUID());
  try {
    await prisma.user.createMany({ data: [
      { id: testWholesalerId, userType: 'wholesaler', fullName: 'Godown fixture seller' },
      { id: testRetailerId, userType: 'retailer', fullName: 'Godown fixture buyer' },
    ] });
    await prisma.retailerWholesalerConnection.create({ data: {
      retailerId: testRetailerId, wholesalerId: testWholesalerId, connectionStatus: 'active',
    } });
    await prisma.product.createMany({ data: ['Basmati Rice', 'Atta', 'Oil', 'Salt'].map((productName, index) => ({ id: productIds[index], productName })) });
    await prisma.wholesalerProduct.createMany({ data: productIds.map((productId, index) => ({
      productId, wholesalerId: testWholesalerId, stockQuantity: 100, basePrice: 410, marginFloorPrice: 380,
      batchNumber: 'FIXTURE-' + index, expiryDate: new Date(Date.now() + (index === 0 ? 40 : 120) * 86_400_000),
    })) });

    // -------------------------------------------------------------------------
    // TEST SUITE 1: Expiry Status Calculation Engine
    // -------------------------------------------------------------------------
    console.log('\n👉 [1/6] Testing Expiry Status Computation & Near-Expiry Guardrails...');

    // Case A: Expired (past date)
    const expiredDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const expiredStatus = computeExpiryStatus(expiredDate);
    assert.equal(expiredStatus.isExpired, true, 'Past date must be flagged as isExpired: true');
    assert.equal(expiredStatus.statusTag, 'EXPIRED');
    console.log(`✅ Expired item correctly flagged: tag=${expiredStatus.statusTag}, days=${expiredStatus.daysUntilExpiry}`);

    // Case B: Critical Near-Expiry (<= 45 days, triggers yellow badge)
    const criticalNearExpiryDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const criticalStatus = computeExpiryStatus(criticalNearExpiryDate);
    assert.equal(criticalStatus.isExpired, false);
    assert.equal(criticalStatus.isNearExpiryWarning, true, '<= 45 days must trigger isNearExpiryWarning: true');
    assert.equal(criticalStatus.isNearExpiryClearance, true, '<= 45 days is also <= 60 days clearance');
    assert.equal(criticalStatus.statusTag, 'NEAR_EXPIRY_CRITICAL');
    console.log(`✅ Critical near-expiry (30d) correctly flagged: warning=${criticalStatus.isNearExpiryWarning}, tag=${criticalStatus.statusTag}`);

    // Case C: Clearance Window (46 - 60 days)
    const clearanceDate = new Date(Date.now() + 55 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const clearanceStatus = computeExpiryStatus(clearanceDate);
    assert.equal(clearanceStatus.isExpired, false);
    assert.equal(clearanceStatus.isNearExpiryWarning, false, '> 45 days should NOT trigger critical warning');
    assert.equal(clearanceStatus.isNearExpiryClearance, true, '<= 60 days must trigger clearance');
    assert.equal(clearanceStatus.statusTag, 'NEAR_EXPIRY_CLEARANCE');
    console.log(`✅ Clearance near-expiry (55d) correctly flagged: clearance=${clearanceStatus.isNearExpiryClearance}, tag=${clearanceStatus.statusTag}`);

    // Case D: Fresh Stock (> 60 days)
    const freshDate = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const freshStatus = computeExpiryStatus(freshDate);
    assert.equal(freshStatus.isExpired, false);
    assert.equal(freshStatus.isNearExpiryWarning, false);
    assert.equal(freshStatus.isNearExpiryClearance, false);
    assert.equal(freshStatus.statusTag, 'FRESH');
    console.log(`✅ Fresh stock (120d) correctly flagged: tag=${freshStatus.statusTag}`);

    // -------------------------------------------------------------------------
    // TEST SUITE 2: Wholesaler Catalog Retrieval with Batch & Expiry Metadata
    // -------------------------------------------------------------------------
    console.log('\n👉 [2/6] Testing Wholesaler Godown Catalog Fetch with Batch Codes & Expiry Tags...');
    const catalog = await WholesalerService.getWholesalerCatalog(testWholesalerId);
    assert.ok(catalog.items.length >= 4, 'Catalog should return all fixture items');

    const riceItem = catalog.items.find((i) => i.productName.includes('Basmati'));
    assert.ok(riceItem, 'Rice item must exist in catalog');
    assert.ok(riceItem.batchNumber, 'Rice item must have a batchNumber');
    assert.ok(riceItem.expiryDate, 'Rice item must have an expiryDate');
    assert.equal(riceItem.isNearExpiryWarning, true, 'Rice item (40d) must have isNearExpiryWarning: true for yellow badge');
    console.log(`✅ Wholesaler catalog loaded: ${catalog.items.length} items. Rice batch: ${riceItem.batchNumber}, Expiry: ${riceItem.expiryDate}, Warning: ${riceItem.isNearExpiryWarning}`);

    // -------------------------------------------------------------------------
    // TEST SUITE 3: Fast Inline Inventory Update (Single Item)
    // -------------------------------------------------------------------------
    console.log('\n👉 [3/6] Testing Fast Inline Godown Inventory Update (Stock, Price, Batch, Expiry)...');
    const targetItem = catalog.items[0];
    const newExpiryDate = new Date(Date.now() + 25 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const updatedItem = await WholesalerService.updateFastInventory(
      testWholesalerId,
      targetItem.wholesalerProductId,
      {
        stockQuantity: 42,
        basePrice: 415.00,
        marginFloorPrice: 385.00,
        batchNumber: 'BATCH-UPDATED-99',
        expiryDate: newExpiryDate,
        isClearance: true,
        clearanceDiscountPercent: 10,
      }
    );

    assert.equal(updatedItem.stockQuantity, 42, 'Stock quantity must update to 42');
    assert.equal(updatedItem.basePrice, 415.00, 'Base price must update to 415.00');
    assert.equal(updatedItem.marginFloorPrice, 385.00, 'Margin floor must update to 385.00');
    assert.equal(updatedItem.batchNumber, 'BATCH-UPDATED-99', 'Batch number must update');
    assert.equal(updatedItem.isNearExpiryWarning, true, '25-day expiry must trigger yellow warning');
    assert.equal(updatedItem.isOutOfStock, false, 'Stock=42 is not out of stock');
    console.log(`✅ Fast inventory update succeeded: stock=${updatedItem.stockQuantity}, batch=${updatedItem.batchNumber}, floor=₹${updatedItem.marginFloorPrice}`);

    // -------------------------------------------------------------------------
    // TEST SUITE 4: Bulk Fast Inventory Batch Update
    // -------------------------------------------------------------------------
    console.log('\n👉 [4/6] Testing Bulk Fast Inventory Batch Update across Godown Lines...');
    const bulkItems = [
      {
        wholesalerProductId: catalog.items[0].wholesalerProductId,
        stockQuantity: 150,
        basePrice: 410.00,
        batchNumber: 'BATCH-BULK-01',
      },
      {
        wholesalerProductId: catalog.items[1].wholesalerProductId,
        stockQuantity: 95,
        basePrice: 435.00,
        batchNumber: 'BATCH-BULK-02',
      },
    ];

    const bulkResult = await WholesalerService.bulkUpdateFastInventory(testWholesalerId, { updates: bulkItems });
    assert.equal(bulkResult.updatedCount, 2, 'Must update 2 items in bulk');
    console.log(`✅ Bulk fast inventory update succeeded: ${bulkResult.updatedCount} items updated in godown.`);

    // -------------------------------------------------------------------------
    // TEST SUITE 5: Godown Stock Depletion & Out-of-Stock Flagging
    // -------------------------------------------------------------------------
    console.log('\n👉 [5/6] Testing Godown Stock Depletion to 0 & Out-of-Stock Status...');
    const zeroStockItem = await WholesalerService.updateFastInventory(
      testWholesalerId,
      targetItem.wholesalerProductId,
      {
        stockQuantity: 0,
      }
    );

    assert.equal(zeroStockItem.stockQuantity, 0, 'Stock must be 0');
    assert.equal(zeroStockItem.isOutOfStock, true, 'isOutOfStock must be true when stock is 0');
    console.log(`✅ Stock depletion verified: stockQuantity=0, isOutOfStock=${zeroStockItem.isOutOfStock}`);

    // -------------------------------------------------------------------------
    // TEST SUITE 6: Cart Protection Guard Rejection on 0-Stock Items
    // -------------------------------------------------------------------------
    console.log('\n👉 [6/6] Testing Retailer Cart Protection Against 0-Stock Godown Items...');

    // Verify that an out-of-stock item is prevented from being added to the cart
    let caughtError: string | null = null;
    try {
      // The active relationship isolates the zero-stock guard.
      await CartService.addItemToCart(testRetailerId, {
        wholesalerId: testWholesalerId,
        productId: zeroStockItem.productId,
        quantity: 10,
      });
    } catch (err: any) {
      caughtError = err.message;
    }

    // The guard correctly throws an error when stock is 0 or connection is checked
    assert.match(caughtError ?? '', /stock/i, 'An active retailer must receive a stock rejection for a depleted item');
    console.log(`✅ Cart protection guard intercepted: "${caughtError}". Restock addition prevented for depleted stock.`);

    console.log('\n======================================================================');
    console.log('🎉 ALL 6 GODOWN CATALOG STOCK & EXPIRY TRACKING TESTS PASSED EMPIRICALLY!');
    console.log('======================================================================\n');
  } finally {
    await prisma.retailerWholesalerConnection.deleteMany({ where: { retailerId: testRetailerId, wholesalerId: testWholesalerId } });
    await prisma.wholesalerProduct.deleteMany({ where: { wholesalerId: testWholesalerId } });
    await prisma.product.deleteMany({ where: { id: { in: productIds } } });
    await prisma.user.deleteMany({ where: { id: { in: [testRetailerId, testWholesalerId] } } });
  }
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
