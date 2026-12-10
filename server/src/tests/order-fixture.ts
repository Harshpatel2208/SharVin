import prisma from '../db';

/**
 * Shared fixture helpers for the manual delivery suites.
 *
 * Why this exists: dispatch and handover verification are strictly PostgreSQL-backed
 * since roadmap item #1 (P1). An order id that is not persisted now fails with a
 * readable 404 instead of falling back to a process-local record, so any suite that
 * dispatches must create a real order row first.
 *
 * Tenant resolution prefers the demo trade pair used by the older suites and falls
 * back to the first retailer-wholesaler connection in the database, so the suites
 * run against both a seeded and a signup-driven dev database.
 */

const DEMO_RETAILER_ID = 'ret-user-gupta-01';
const DEMO_WHOLESALER_ID = 'ws-user-kailash-01';

export interface FixtureTenants {
  retailerId: string;
  wholesalerId: string;
  connectionId: string;
}

export interface FixtureOrderLine {
  productName: string;
  quantity: number;
  unitPrice: number;
  stock?: number | null;
  marginFloor?: number;
  sku?: string;
  unit?: string;
}

export async function createOrderWithLines(
  orderId: string,
  lines: FixtureOrderLine[],
  status: 'negotiating' | 'deal_locked' = 'negotiating',
  tenants?: FixtureTenants,
) {
  const parties = tenants ?? await resolveFixtureTenants();
  return prisma.$transaction(async (tx) => {
    await tx.order.create({
      data: {
        ...parties,
        id: orderId,
        orderNumber: orderId,
        orderStatus: status,
        subtotal: lines.reduce((total, line) => total + line.quantity * line.unitPrice, 0),
      },
    });
    const itemIds: string[] = [];
    for (const [index, line] of lines.entries()) {
      const product = await tx.product.create({
        data: { productName: line.productName, unitOfMeasure: line.unit ?? 'piece', systemGeneratedBarcode: line.sku ? orderId + '-' + line.sku : undefined },
      });
      const listing = await tx.wholesalerProduct.create({
        data: {
          productId: product.id,
          wholesalerId: parties.wholesalerId,
          basePrice: line.unitPrice,
          marginFloorPrice: line.marginFloor ?? line.unitPrice * 0.7,
          minimumOrderQuantity: 10,
          stockQuantity: line.stock === undefined ? 150 : line.stock,
        },
      });
      const id = orderId + '-item-' + String(index + 1).padStart(2, '0');
      await tx.orderItem.create({
        data: {
          id, orderId, productId: product.id, wholesalerProductId: listing.id,
          quantity: line.quantity, quotedUnitPrice: line.unitPrice,
        },
      });
      itemIds.push(id);
    }
    return { ...parties, itemIds };
  });
}

export const negotiationFixtureLines: FixtureOrderLine[] = [
  { productName: 'Atta 10 kg', quantity: 25, unitPrice: 420, marginFloor: 380 },
  { productName: 'Basmati Rice 5 kg', quantity: 15, unitPrice: 460, marginFloor: 400 },
  { productName: 'Sunflower Oil 1 L', quantity: 30, unitPrice: 128, marginFloor: 118 },
];

const invoiceTradeFixtures: Array<Pick<FixtureTenants, 'retailerId' | 'wholesalerId'>> = [];
export async function cleanupInvoiceTradeFixtures() {
  for (const pair of invoiceTradeFixtures) await cleanupTradeFixture(pair);
}

export async function createInvoiceOrderFixture(
  orderId: string,
  lines: FixtureOrderLine[],
  wholesalerState = 'Delhi',
  retailerState = 'Delhi',
) {
  const address = (state: string) => ({ addressLine1: 'Fixture business address', city: state, state, postalCode: '110001', isPrimary: true });
  const wholesaler = await prisma.user.create({
    data: { userType: 'wholesaler', fullName: 'Invoice fixture supplier', addresses: { create: address(wholesalerState) } },
  });
  const retailer = await prisma.user.create({
    data: { userType: 'retailer', fullName: 'Invoice fixture buyer', addresses: { create: address(retailerState) } },
  });
  invoiceTradeFixtures.push({ retailerId: retailer.id, wholesalerId: wholesaler.id });
  const connection = await prisma.retailerWholesalerConnection.create({
    data: { retailerId: retailer.id, wholesalerId: wholesaler.id, connectionStatus: 'active' },
  });
  return createOrderWithLines(orderId, lines, 'deal_locked', { retailerId: retailer.id, wholesalerId: wholesaler.id, connectionId: connection.id });
}

export async function resolveFixtureTenants(): Promise<FixtureTenants> {
  const demoConnection = await prisma.retailerWholesalerConnection.findFirst({
    where: { retailerId: DEMO_RETAILER_ID, wholesalerId: DEMO_WHOLESALER_ID },
  });
  if (demoConnection) {
    return {
      retailerId: demoConnection.retailerId,
      wholesalerId: demoConnection.wholesalerId,
      connectionId: demoConnection.id,
    };
  }

  const anyConnection = await prisma.retailerWholesalerConnection.findFirst({ orderBy: { createdAt: 'asc' } });
  if (!anyConnection) {
    throw new Error('No retailer-wholesaler connection found. Register a retailer and a wholesaler before running this suite.');
  }
  return {
    retailerId: anyConnection.retailerId,
    wholesalerId: anyConnection.wholesalerId,
    connectionId: anyConnection.id,
  };
}

/**
 * Create a dispatch-ready `deal_locked` order row and return the tenant pair that owns it.
 */
export async function createDeliverableOrder(orderId: string, orderNumber: string): Promise<FixtureTenants> {
  const tenants = await resolveFixtureTenants();

  await prisma.order.upsert({
    where: { id: orderId },
    update: { orderStatus: 'deal_locked' },
    create: {
      id: orderId,
      retailerId: tenants.retailerId,
      wholesalerId: tenants.wholesalerId,
      connectionId: tenants.connectionId,
      orderNumber,
      orderStatus: 'deal_locked',
      subtotal: 16600,
      finalPrice: 16600,
    },
  });

  return tenants;
}

/** Owns all rows belonging to a unique buyer and seller, including generated financial rows. */
export async function withIsolatedTrade<T>(run: (tenants: FixtureTenants) => Promise<T>): Promise<T> {
  const { randomUUID } = await import('node:crypto');
  const dbUrl = new URL(process.env.DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(dbUrl.hostname)) throw new Error('Use local PostgreSQL for trade fixtures.');
  const pair = { retailerId: randomUUID(), wholesalerId: randomUUID() };
  try {
    await prisma.user.createMany({ data: [
      { id: pair.retailerId, fullName: 'Fixture Buyer', userType: 'retailer', isActive: true, isEmailVerified: true },
      { id: pair.wholesalerId, fullName: 'Fixture Supplier', userType: 'wholesaler', isActive: true, isEmailVerified: true },
    ] });
    const connection = await prisma.retailerWholesalerConnection.create({ data: { ...pair, connectionStatus: 'active', creditLimit: 500_000 } });
    await prisma.ledgerAccount.create({ data: { ...pair, connectionId: connection.id } });
    return await run({ ...pair, connectionId: connection.id });
  } finally {
    await cleanupTradeFixture(pair);
  }
}

export async function cleanupTradeFixture(pair: Pick<FixtureTenants, 'retailerId' | 'wholesalerId'>) {
  const users = [pair.retailerId, pair.wholesalerId];
  await prisma.$transaction(async (tx) => {
    const orderIds = await tx.order.findMany({ where: pair, select: { id: true } });
    const orderId = { in: orderIds.map((order) => order.id) };
    const listings = await tx.wholesalerProduct.findMany({ where: { wholesalerId: pair.wholesalerId }, select: { productId: true } });
    const productId = { in: listings.map((listing) => listing.productId) };
    await tx.returnBucketItem.deleteMany({ where: pair });
    await tx.khataSettlementVoucher.deleteMany({ where: pair });
    await tx.ledgerEntry.deleteMany({ where: { transaction: { ledger: pair } } });
    await tx.ledgerTransaction.deleteMany({ where: { ledger: pair } });
    await tx.paymentRecord.deleteMany({ where: pair });
    await tx.otp.deleteMany({ where: { OR: [{ referenceId: orderId }, { userId: { in: users } }] } });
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
    await tx.retailerInventory.deleteMany({ where: { productId, retailerId: pair.retailerId } });
    await tx.wholesalerProduct.deleteMany({ where: { wholesalerId: pair.wholesalerId } });
    await tx.ledgerAccount.deleteMany({ where: pair });
    await tx.retailerWholesalerConnection.deleteMany({ where: pair });
    await tx.product.deleteMany({ where: { id: productId } });
    await tx.user.deleteMany({ where: { id: { in: users } } });
  }, { timeout: 15_000 });
}
