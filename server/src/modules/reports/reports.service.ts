import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { allocateOpenInvoiceBalances } from '../ledger/open-invoice-balances';
import { deliverableQuantity, dispatchedSubtotal, packFactor } from '../orders/fulfillment-quantities';
import { businessDay, dayMs, ReportFilters } from './reports.validation';

const zero = () => new Prisma.Decimal(0);
const money = (value: Prisma.Decimal) => value.toDecimalPlaces(2).toNumber();
const isSelling = (filters: ReportFilters) => filters.perspective === 'selling';
const gstFilter = (mode: ReportFilters['billMode']) => mode === 'all' ? undefined : mode === 'gst_only';
const delivered = ['delivered', 'partially_fulfilled'] as const;
const fulfilledOrder: Prisma.OrderWhereInput = {
  orderStatus: { notIn: ['cancelled', 'returned'] },
  OR: [{ lifecycleStatus: { in: [...delivered] } }, { orderStatus: 'delivered' }],
};
const productSelect = { productName: true };
const partySelect = { id: true, businessName: true, fullName: true, phoneNumber: true };
const nameOf = (party: { businessName: string | null; fullName: string }) => party.businessName || party.fullName;
const margin = (revenue: Prisma.Decimal, profit: Prisma.Decimal) => revenue.gt(0) ? money(profit.mul(100).div(revenue)) : 0;
type Money = Prisma.Decimal;
type Line = { productId: string; productName: string; baseQty: number; revenue: Money; cost: Money | null };
type Sale = {
  date: Date; reference: string; party: string; gstin: string; gst: boolean; net: Money; gross: Money; discount: Money;
  taxable: Money; tax: Money; cgst: Money | null; sgst: Money | null; igst: Money | null; lines: Line[]; method?: string;
};
type Totals = { revenue: Money; cost: Money; billCount: number };

function subtractDiscount(lines: Line[], discount: Money) {
  const gross = lines.reduce((sum, line) => sum.plus(line.revenue), zero());
  if (gross.lte(0)) return lines;
  const allocation = Prisma.Decimal.min(gross, discount);
  let running = zero();
  let allocated = zero();
  return lines.map((line) => {
    running = running.plus(line.revenue);
    const next = allocation.mul(running).div(gross).toDecimalPlaces(2);
    const revenue = line.revenue.minus(next.minus(allocated));
    allocated = next;
    return { ...line, revenue };
  });
}

function aggregateSales(bills: Sale[]) {
  const days = new Map<string, Totals>();
  const products = new Map<string, { productId: string; productName: string; baseUnitsSold: number; revenue: Money; cost: Money }>();
  let gross = zero(), net = zero(), tax = zero(), discount = zero(), gstRevenue = zero(), nonGstRevenue = zero();
  let revenue = zero(), cost = zero(), missingCostLinesCount = 0, gstCount = 0;
  for (const bill of bills) {
    gross = gross.plus(bill.gross); net = net.plus(bill.net); tax = tax.plus(bill.tax); discount = discount.plus(bill.discount);
    if (bill.gst) { gstCount++; gstRevenue = gstRevenue.plus(bill.net); }
    else nonGstRevenue = nonGstRevenue.plus(bill.net);
    const key = businessDay(bill.date);
    const daily = days.get(key) ?? { revenue: zero(), cost: zero(), billCount: 0 };
    daily.billCount++;
    for (const line of bill.lines) {
      const lineCost = line.cost?.mul(line.baseQty) ?? zero();
      if (line.cost === null) missingCostLinesCount++;
      revenue = revenue.plus(line.revenue); cost = cost.plus(lineCost);
      daily.revenue = daily.revenue.plus(line.revenue); daily.cost = daily.cost.plus(lineCost);
      const product = products.get(line.productId) ?? { productId: line.productId, productName: line.productName, baseUnitsSold: 0, revenue: zero(), cost: zero() };
      product.baseUnitsSold += line.baseQty;
      product.revenue = product.revenue.plus(line.revenue); product.cost = product.cost.plus(lineCost);
      products.set(line.productId, product);
    }
    days.set(key, daily);
  }
  const netProfit = revenue.minus(cost);
  return {
    sales: { netAmount: money(net), totalAmount: money(gross), taxAmount: money(tax), discountAmount: money(discount),
      billCount: bills.length, gstBillCount: gstCount, nonGstBillCount: bills.length - gstCount },
    netProfit: { totalRevenueExTax: money(revenue), totalCost: money(cost), netProfit: money(netProfit),
      marginPct: margin(revenue, netProfit), missingCostLinesCount },
    dailyTrend: [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, daily]) => ({
      date, revenue: money(daily.revenue), cost: money(daily.cost), netProfit: money(daily.revenue.minus(daily.cost)), billCount: daily.billCount,
    })),
    topProducts: [...products.values()].sort((a, b) => b.revenue.minus(b.cost).cmp(a.revenue.minus(a.cost)) || a.productId.localeCompare(b.productId))
      .slice(0, 15).map((product) => ({
        ...product, revenue: money(product.revenue), cost: money(product.cost), netProfit: money(product.revenue.minus(product.cost)),
        marginPct: margin(product.revenue, product.revenue.minus(product.cost)),
      })),
    billModeSplit: { gstRevenue: money(gstRevenue), gstCount, nonGstRevenue: money(nonGstRevenue), nonGstCount: bills.length - gstCount },
  };
}

async function retailSales(tenantId: string, filters: ReportFilters): Promise<Sale[]> {
  const sales = await prisma.retailerSales.findMany({
    where: { retailerId: tenantId, saleDate: filters.dateRange, isGstBill: gstFilter(filters.billMode) },
    include: { saleItems: { include: { product: { select: productSelect } }, orderBy: { id: 'asc' } } },
    orderBy: [{ saleDate: 'asc' }, { id: 'asc' }],
  });
  const ids = new Set<string>();
  const productIds = new Set<string>();
  for (const sale of sales) for (const line of sale.saleItems) {
    if (line.batchId) ids.add(line.batchId);
    productIds.add(line.productId);
  }
  const [batches, inventory] = await Promise.all([
    prisma.inventoryBatch.findMany({ where: { ownerId: tenantId, id: { in: [...ids] } }, select: { id: true, productId: true, costPrice: true } }),
    prisma.retailerInventory.findMany({ where: { retailerId: tenantId, productId: { in: [...productIds] } }, select: { productId: true, costPrice: true } }),
  ]);
  const byBatch = new Map(batches.map((row) => [row.id, row]));
  const byProduct = new Map(inventory.map((row) => [row.productId, row.costPrice]));
  return sales.map((sale) => {
    const cgst = sale.taxAmount.div(2).toDecimalPlaces(2);
    return {
      date: sale.saleDate, reference: sale.billNumber, party: sale.customerName ?? 'Counter sale', gstin: '', gst: sale.isGstBill,
      net: sale.netAmount, gross: sale.totalAmount, discount: sale.discountAmount, tax: sale.taxAmount,
      taxable: sale.totalAmount.minus(sale.discountAmount),
      cgst, sgst: sale.taxAmount.minus(cgst), igst: zero(), method: sale.paymentMethod ?? 'unspecified',
      lines: subtractDiscount(sale.saleItems.map((line) => {
        const batch = line.batchId ? byBatch.get(line.batchId) : undefined;
        const cost = batch?.productId === line.productId ? batch.costPrice : null;
        return { productId: line.productId, productName: line.product.productName, revenue: line.subtotal,
          baseQty: line.baseUnitQuantity ?? line.quantity, cost: cost ?? byProduct.get(line.productId) ?? null };
      }), sale.discountAmount),
    };
  });
}

async function wholesaleSales(tenantId: string, filters: ReportFilters): Promise<Sale[]> {
  const { dateRange } = filters;
  const issued: Prisma.InvoiceWhereInput = { wholesalerId: tenantId, status: 'issued' };
  const orders = await prisma.order.findMany({
    where: {
      wholesalerId: tenantId, isGstBill: gstFilter(filters.billMode),
      AND: [fulfilledOrder, { OR: [true, false].flatMap((isGstBill) => [
        { isGstBill, invoice: { is: { ...issued, isGstBill, issuedAt: dateRange } } },
        { isGstBill, invoice: { isNot: { ...issued, isGstBill } },
          OR: [{ delivery: { deliveredAt: dateRange } }, { delivery: null, updatedAt: dateRange },
            { delivery: { deliveredAt: null }, updatedAt: dateRange }] },
      ]) }],
    },
    select: {
      id: true, orderNumber: true, isGstBill: true, updatedAt: true, subtotal: true, finalPrice: true, discountAmount: true, taxAmount: true,
      delivery: { select: { deliveredAt: true } },
      invoice: { select: { invoiceNumber: true, wholesalerId: true, retailerId: true, retailerName: true, retailerGstin: true, status: true, issuedAt: true, isGstBill: true,
        totalInvoiceAmount: true, taxableAmount: true, totalTaxAmount: true, cgstAmount: true, sgstAmount: true, igstAmount: true } },
      retailer: { select: { ...partySelect, retailerProfile: { select: { gstNumber: true } } } },
      orderItems: { include: { product: { select: productSelect }, wholesalerProduct: { select: { wholesalerId: true, productId: true, marginFloorPrice: true } } },
        orderBy: { id: 'asc' } },
    },
  });
  const products = new Set<string>();
  const numbers = new Set<string>();
  for (const order of orders) for (const line of order.orderItems) {
    products.add(line.productId);
    if (line.batchNumber) numbers.add(line.batchNumber);
  }
  const batches = await prisma.inventoryBatch.findMany({
    where: { ownerId: tenantId, productId: { in: [...products] },
      OR: [{ batchNumber: { in: [...numbers] } }, { isActive: true, remainingBaseQty: { gt: 0 } }] },
    orderBy: [{ expiryDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }, { id: 'asc' }],
  });
  const byNumber = new Map<string, typeof batches[number]>();
  const byProduct = new Map<string, typeof batches[number]>();
  for (const batch of batches) {
    const key = JSON.stringify([batch.productId, batch.batchNumber]);
    if (!byNumber.has(key)) byNumber.set(key, batch);
    if (batch.isActive && batch.remainingBaseQty > 0 && !byProduct.has(batch.productId)) byProduct.set(batch.productId, batch);
  }
  return orders.map((order) => {
    const issued = order.isGstBill === order.invoice?.isGstBill && order.invoice.status === 'issued' &&
      order.invoice.wholesalerId === tenantId && order.invoice.retailerId === order.retailer.id ? order.invoice : null;
    const originalGross = order.orderItems.reduce((sum, line) => sum.plus((line.finalUnitPrice ?? line.quotedUnitPrice ?? zero()).mul(line.quantity)), zero());
    const lines = order.orderItems.filter(deliverableQuantity).map((line) => {
      const quantity = deliverableQuantity(line);
      const batch = (line.batchNumber && byNumber.get(JSON.stringify([line.productId, line.batchNumber]))) || byProduct.get(line.productId);
      const offer = line.wholesalerProduct;
      return { productId: line.productId, productName: line.product.productName, baseQty: quantity * packFactor(line),
        revenue: (line.finalUnitPrice ?? line.quotedUnitPrice ?? zero()).mul(quantity),
        cost: batch?.costPrice ?? (offer?.wholesalerId === tenantId && offer.productId === line.productId ? offer.marginFloorPrice : null) };
    });
    const gross = lines.length ? lines.reduce((sum, line) => sum.plus(line.revenue), zero()) : (order.subtotal ?? order.finalPrice ?? zero());
    const fraction = originalGross.gt(0) ? gross.div(originalGross) : new Prisma.Decimal(1);
    const discount = order.discountAmount.mul(fraction).toDecimalPlaces(2);
    const tax = issued?.totalTaxAmount ?? (order.isGstBill ? order.taxAmount.mul(fraction).toDecimalPlaces(2) : zero());
    const fallback = fraction.lt(1) ? gross.minus(discount).plus(tax) : (order.finalPrice ?? order.subtotal ?? gross);
    return {
      date: issued?.issuedAt ?? order.delivery?.deliveredAt ?? order.updatedAt, reference: issued?.invoiceNumber ?? order.orderNumber,
      party: issued?.retailerName ?? nameOf(order.retailer), gstin: issued?.retailerGstin ?? order.retailer.retailerProfile?.gstNumber ?? '',
      gst: order.isGstBill, net: issued?.totalInvoiceAmount ?? fallback, gross, discount, tax,
      taxable: issued?.taxableAmount ?? gross.minus(discount),
      cgst: issued?.cgstAmount ?? null, sgst: issued?.sgstAmount ?? null, igst: issued?.igstAmount ?? null,
      lines: subtractDiscount(lines, discount),
    };
  }).sort((a, b) => a.date.getTime() - b.date.getTime() || a.reference.localeCompare(b.reference));
}

async function getSales(tenantId: string, filters: ReportFilters) {
  const bills = await (isSelling(filters) ? wholesaleSales(tenantId, filters) : retailSales(tenantId, filters));
  return { bills, ...aggregateSales(bills) };
}

async function getStock(tenantId: string, filters: ReportFilters) {
  const day = businessDay(filters.now);
  const cutoff = new Date(filters.now.getTime() - 30 * dayMs);
  const expiryLimit = new Date(new Date(day).getTime() + 60 * dayMs);
  const [retail, wholesale, batches, lastSales] = await Promise.all([
    isSelling(filters) ? [] : prisma.retailerInventory.findMany({ where: { retailerId: tenantId }, include: { product: { select: productSelect } } }),
    isSelling(filters) ? prisma.wholesalerProduct.findMany({ where: { wholesalerId: tenantId, isActive: true }, include: { product: { select: productSelect } } }) : [],
    prisma.inventoryBatch.findMany({
      where: { ownerId: tenantId, isActive: true, remainingBaseQty: { gt: 0 }, expiryDate: { lte: expiryLimit } },
      include: { product: { select: productSelect } }, orderBy: [{ expiryDate: 'asc' }, { id: 'asc' }],
    }),
    isSelling(filters) ? prisma.$queryRaw<{ product_id: string; last_sold: Date }[]>`
      SELECT i.product_id, max(COALESCE(d.delivered_at, o.updated_at)) AS last_sold
      FROM order_items i JOIN orders o ON o.order_id = i.order_id
      LEFT JOIN deliveries d ON d.order_id = o.order_id
      WHERE o.wholesaler_id = ${tenantId} AND o.order_status NOT IN ('cancelled', 'returned')
        AND (o.order_status = 'delivered' OR o.lifecycle_status IN ('delivered', 'partially_fulfilled'))
        AND (i.dispatched_quantity > 0 OR i.backorder_quantity = 0)
      GROUP BY i.product_id` : [],
  ]);
  const movement = new Map(lastSales.map((row) => [row.product_id, row.last_sold]));
  const stock = [
    ...retail.map((row) => ({ ...row, quantity: row.currentStock, threshold: row.lowStockThreshold, cost: row.costPrice })),
    ...wholesale.map((row) => ({ ...row, quantity: row.stockQuantity, threshold: row.lowStockThreshold, cost: row.marginFloorPrice,
      lastSoldAt: movement.get(row.productId) ?? null })),
  ];
  const costs = new Map(stock.map((row) => [row.productId, row.cost]));
  const expiringBatches = batches.map((batch) => {
    const daysLeft = Math.floor((batch.expiryDate!.getTime() - new Date(day).getTime()) / dayMs);
    const bucket = daysLeft < 0 ? 'EXPIRED' : daysLeft <= 15 ? 'CRITICAL_15D' : daysLeft <= 30 ? 'WARNING_30D' : 'WATCH_60D';
    return { id: batch.id, productId: batch.productId, productName: batch.product.productName, batchNumber: batch.batchNumber,
      expiryDate: batch.expiryDate!.toISOString().slice(0, 10), bucket, daysLeft, remainingBaseQty: batch.remainingBaseQty,
      costValue: money((batch.costPrice ?? costs.get(batch.productId) ?? zero()).mul(batch.remainingBaseQty)), mrp: batch.mrp?.toNumber() ?? null };
  });
  const deadStockItems = stock.flatMap((row) => {
    const since = row.lastSoldAt ?? row.createdAt;
    if (row.quantity === null || row.quantity <= 0 || since > cutoff) return [];
    return [{ productId: row.productId, productName: row.product.productName, stockBaseQty: row.quantity,
      lastSoldAt: row.lastSoldAt?.toISOString() ?? null, daysSinceMovement: Math.floor((filters.now.getTime() - since.getTime()) / dayMs),
      blockedCapitalValue: money((row.cost ?? zero()).mul(row.quantity)) }];
  }).sort((a, b) => b.blockedCapitalValue - a.blockedCapitalValue || a.productName.localeCompare(b.productName));
  const soon = expiringBatches.filter((batch) => batch.daysLeft <= 30);
  return {
    expiringBatches, deadStockItems,
    stockRisk: { lowStockCount: stock.filter((row) => row.quantity !== null && row.threshold !== null && row.quantity <= row.threshold).length,
      expiringSoonCount: soon.length, expiringSoonValue: money(soon.reduce((sum, row) => sum.plus(row.costValue), zero())),
      deadStockCount: deadStockItems.length, deadStockValue: money(deadStockItems.reduce((sum, row) => sum.plus(row.blockedCapitalValue), zero())) },
  };
}

async function getKhata(tenantId: string, now: Date, side?: 'selling' | 'retail') {
  const scope = side === 'selling' ? { wholesalerId: tenantId } : side === 'retail' ? { retailerId: tenantId }
    : { OR: [{ wholesalerId: tenantId }, { retailerId: tenantId }] };
  const accounts = await prisma.ledgerAccount.findMany({
    where: { ...scope, ...(side ? { connection: { connectionStatus: 'active' } } : {}) },
    include: { connection: true, retailer: { select: partySelect }, wholesaler: { select: partySelect } },
  });
  if (!accounts.length) return [];
  const [invoices, orders, credits] = await Promise.all([
    prisma.invoice.findMany({
      where: scope, select: { id: true, orderId: true, issuedAt: true, retailerId: true, wholesalerId: true, totalInvoiceAmount: true, status: true },
    }),
    prisma.order.findMany({ where: { ...scope, AND: [fulfilledOrder, { invoice: null }] }, select: {
      id: true, retailerId: true, wholesalerId: true, subtotal: true, finalPrice: true, updatedAt: true, discountAmount: true,
      delivery: { select: { deliveredAt: true } }, orderItems: { select: {
        quantity: true, dispatchedQuantity: true, backorderQuantity: true, finalUnitPrice: true, quotedUnitPrice: true,
      } },
    } }),
    prisma.ledgerTransaction.findMany({
      where: { ledger: { ...scope, ...(side ? { connection: { connectionStatus: 'active' } } : {}) }, isCredit: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { ledgerId: true, amount: true, orderId: true, notes: true, sourceEventKey: true },
    }),
  ]);
  const pair = (row: { retailerId: string; wholesalerId: string }) => JSON.stringify([row.retailerId, row.wholesalerId]);
  const group = <T,>(rows: T[], key: (row: T) => string) => {
    const groups = new Map<string, T[]>();
    for (const row of rows) {
      const list = groups.get(key(row));
      if (list) list.push(row);
      else groups.set(key(row), [row]);
    }
    return groups;
  };
  const invoicesByPair = group(invoices, pair);
  const legacyOrdersByPair = group(orders.map((order) => ({
    id: order.id, orderId: order.id, retailerId: order.retailerId, wholesalerId: order.wholesalerId,
    issuedAt: order.delivery?.deliveredAt ?? order.updatedAt,
    totalInvoiceAmount: order.orderItems.some((line) => line.backorderQuantity > 0)
      ? dispatchedSubtotal(order.orderItems, order.discountAmount) : order.finalPrice ?? order.subtotal ?? zero(),
    status: 'issued',
  })), pair);
  const creditsByLedger = group(credits, (row) => row.ledgerId);
  return accounts.map((account) => {
    const key = pair(account);
    const officialInvoices = invoicesByPair.get(key) ?? [];
    const legacyOrders = legacyOrdersByPair.get(key) ?? [];
    const postings = creditsByLedger.get(account.id) ?? [];
    // Credit enforcement has always used issued invoices. An unpaid legacy order
    // can be shown in aging before its invoice exists without changing that gate.
    const invoiceBalances = allocateOpenInvoiceBalances(officialInvoices, postings);
    const balances = legacyOrders.length > 0
      ? allocateOpenInvoiceBalances([...officialInvoices, ...legacyOrders], postings) : invoiceBalances;
    const totals = [zero(), zero(), zero(), zero()];
    let overdueAmount = zero();
    const { paymentTermDays, creditLimit, overduePolicy } = account.connection;
    for (const { invoice, balance } of balances) {
      const age = Math.floor((now.getTime() - invoice.issuedAt.getTime()) / dayMs);
      const index = age <= 15 ? 0 : age <= 30 ? 1 : age <= 60 ? 2 : 3;
      totals[index] = totals[index].plus(balance);
    }
    for (const { invoice, balance } of invoiceBalances) {
      if (invoice.issuedAt.getTime() + paymentTermDays * dayMs < now.getTime()) overdueAmount = overdueAmount.plus(balance);
    }
    const receivable = account.wholesalerId === tenantId;
    const partner = receivable ? account.retailer : account.wholesaler;
    return { partnerId: partner.id, connectionId: account.connectionId, partnerName: nameOf(partner), partnerPhone: partner.phoneNumber,
      currentBalance: money(account.currentBalance), creditLimit: money(creditLimit), paymentTermDays, overduePolicy, receivable,
      bucket0to15: money(totals[0]), bucket16to30: money(totals[1]), bucket31to60: money(totals[2]), bucketOver60: money(totals[3]),
      overdueAmount: money(overdueAmount) };
  }).sort((a, b) => b.overdueAmount - a.overdueAmount || a.partnerName.localeCompare(b.partnerName));
}

const verifiedPeriod = (dateRange: ReportFilters['dateRange']): Prisma.PaymentRecordWhereInput => ({
  paymentStatus: 'verified', OR: [{ verifiedAt: dateRange }, { verifiedAt: null, paymentDate: dateRange }],
});

async function team(tenantId: string, filters: ReportFilters) {
  if (!isSelling(filters)) {
    const staff = await prisma.retailerSubUser.findMany({
      where: { retailerId: tenantId }, select: { id: true, fullName: true, roleName: true, isActive: true }, orderBy: { fullName: 'asc' },
    });
    return staff.map((member) => ({ ...member, counterName: null }));
  }
  const staff = await prisma.wholesalerSubUser.findMany({
    where: { wholesalerId: tenantId }, select: { id: true, fullName: true, roleName: true, isActive: true }, orderBy: { fullName: 'asc' },
  });
  if (!staff.length) return [];
  const memberIds = staff.map((member) => member.id);
  const [onboarding, collections, orders] = await Promise.all([
    prisma.retailerWholesalerConnection.groupBy({
      by: ['connectedBySubUserId'], where: { wholesalerId: tenantId, connectedBySubUserId: { in: memberIds } }, _count: { _all: true },
    }),
    prisma.paymentRecord.groupBy({
      by: ['collectedBySubUserId'], where: { wholesalerId: tenantId, collectedBySubUserId: { in: memberIds }, ...verifiedPeriod(filters.dateRange) },
      _count: { _all: true }, _sum: { amount: true },
    }),
    prisma.orderEvent.findMany({
      where: { actorReference: { in: memberIds }, actorUserId: tenantId, actorSource: 'authenticated_user',
        order: { wholesalerId: tenantId }, createdAt: filters.dateRange },
      distinct: ['actorReference', 'orderId'], select: { actorReference: true, orderId: true },
    }),
  ]);
  const onboarded = new Map(onboarding.map((row) => [row.connectedBySubUserId, row._count._all]));
  const collected = new Map(collections.map((row) => [row.collectedBySubUserId, row]));
  const handled = new Map<string | null, number>();
  for (const row of orders) handled.set(row.actorReference, (handled.get(row.actorReference) ?? 0) + 1);
  return staff.map((member) => ({
    ...member, onboardedRetailersCount: onboarded.get(member.id) ?? 0, ordersHandledCount: handled.get(member.id) ?? 0,
    collectionsCount: collected.get(member.id)?._count._all ?? 0,
    collectionsAmount: money(collected.get(member.id)?._sum.amount ?? zero()),
  }));
}

async function paymentBreakdown(tenantId: string, filters: ReportFilters, bills: Sale[]) {
  if (isSelling(filters)) {
    const split = gstFilter(filters.billMode);
    const rows = await prisma.paymentRecord.groupBy({
      by: ['paymentMethod'], where: { wholesalerId: tenantId, ...verifiedPeriod(filters.dateRange),
        ...(split !== undefined && { ledgerTransactions: { some: { order: { wholesalerId: tenantId, isGstBill: split } } } }),
      }, _count: { _all: true }, _sum: { amount: true },
    });
    return rows.map((row) => ({ method: row.paymentMethod ?? 'unspecified', amount: money(row._sum.amount ?? zero()), count: row._count._all }))
      .sort((a, b) => b.amount - a.amount);
  }
  const breakdown = new Map<string, { amount: Money; count: number }>();
  for (const bill of bills) {
    const method = bill.method ?? 'unspecified';
    const prior = breakdown.get(method) ?? { amount: zero(), count: 0 };
    breakdown.set(method, { amount: prior.amount.plus(bill.net), count: prior.count + 1 });
  }
  return [...breakdown].map(([method, value]) => ({ method, count: value.count, amount: money(value.amount) })).sort((a, b) => b.amount - a.amount);
}

export class ReportsService {
  static async overview(tenantId: string, filters: ReportFilters) {
    const [{ sales, netProfit }, { stockRisk }, accounts] = await Promise.all([
      getSales(tenantId, filters), getStock(tenantId, filters), getKhata(tenantId, filters.now),
    ]);
    const receivable = accounts.filter((row) => row.receivable);
    const payable = accounts.filter((row) => !row.receivable);
    const sum = (rows: typeof accounts, key: 'currentBalance' | 'overdueAmount') => money(rows.reduce((value, row) => value.plus(row[key]), zero()));
    return { sales, netProfit, stockRisk, khata: {
      totalReceivable: sum(receivable, 'currentBalance'), totalPayable: sum(payable, 'currentBalance'),
      receivablePartners: receivable.length, payablePartners: payable.length,
      totalOverdueReceivable: sum(receivable, 'overdueAmount'), totalOverduePayable: sum(payable, 'overdueAmount'),
    } };
  }

  static async profitSales(tenantId: string, filters: ReportFilters) {
    const { bills, dailyTrend, topProducts, billModeSplit } = await getSales(tenantId, filters);
    return { dailyTrend, topProducts, billModeSplit, paymentBreakdown: await paymentBreakdown(tenantId, filters, bills) };
  }

  static async stockHealth(tenantId: string, filters: ReportFilters) {
    const { expiringBatches, deadStockItems } = await getStock(tenantId, filters);
    return { expiringBatches, deadStockItems };
  }

  static async khataAndTeam(tenantId: string, filters: ReportFilters) {
    const [khataAging, salesmanPerformance] = await Promise.all([getKhata(tenantId, filters.now, filters.perspective), team(tenantId, filters)]);
    return { khataAging, salesmanPerformance };
  }

  static async caPack(tenantId: string, filters: ReportFilters) {
    const scope = isSelling(filters) ? { wholesalerId: tenantId } : { retailerId: tenantId };
    const split = gstFilter(filters.billMode);
    const [{ bills, sales, netProfit, topProducts }, khataAging, user, notes, returns, vouchers] = await Promise.all([
      getSales(tenantId, filters),
      getKhata(tenantId, filters.now, filters.perspective),
      prisma.user.findUniqueOrThrow({ where: { id: tenantId }, select: {
        businessName: true, fullName: true, phoneNumber: true, retailerProfile: { select: { gstNumber: true } },
        wholesalerProfile: { select: { gstNumber: true } },
        addresses: { take: 1, orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] },
      } }),
      prisma.creditNote.findMany({
        where: { ...scope, status: 'issued', issuedAt: filters.dateRange, order: { ...scope, isGstBill: split } },
        orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
      }),
      prisma.returnBucketItem.findMany({
        where: { ...scope, status: 'settled_in_khata', creditNoteId: null, settledAt: filters.dateRange,
          ...(split === true ? { order: { ...scope, isGstBill: true } } :
            split === false ? { OR: [{ order: null }, { order: { ...scope, isGstBill: false } }] } : {}),
        }, include: { retailer: { select: partySelect }, wholesaler: { select: partySelect } }, orderBy: [{ settledAt: 'asc' }, { id: 'asc' }],
      }),
      prisma.khataSettlementVoucher.findMany({
        where: { ...scope, settledAt: filters.dateRange, paymentRecord: { ...scope, paymentStatus: 'verified' } },
        include: { retailer: { select: partySelect }, wholesaler: { select: partySelect } }, orderBy: [{ settledAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const address = user.addresses[0];
    const calcTax = (key: 'cgst' | 'sgst' | 'igst') => money(bills.reduce((sum, bill) => sum.plus(bill[key] ?? 0), zero()));
    const unknownTax = bills.filter((bill) => bill.gst && bill.cgst === null);
    return {
      from: filters.from, to: filters.to, billMode: filters.billMode, perspective: filters.perspective,
      business: { name: nameOf(user), phone: user.phoneNumber ?? '',
        gstin: (isSelling(filters) ? user.wholesalerProfile?.gstNumber ?? user.retailerProfile?.gstNumber :
          user.retailerProfile?.gstNumber ?? user.wholesalerProfile?.gstNumber) ?? '',
        address: address ? [address.addressLine1, address.addressLine2, address.city, address.state, address.postalCode].filter(Boolean).join(', ') : '' },
      sales, netProfit, topProducts, khataAging, taxable: money(bills.reduce((sum, bill) => sum.plus(bill.taxable), zero())),
      cgst: calcTax('cgst'), sgst: calcTax('sgst'), igst: calcTax('igst'),
      missingTaxBreakdown: unknownTax.length,
      salesRegister: bills.map((bill) => [
        bill.reference, businessDay(bill.date), bill.party, bill.gstin, bill.gst ? 'GST' : 'NON-GST',
        money(bill.taxable), bill.cgst === null ? (bill.gst ? null : 0) : money(bill.cgst),
        bill.sgst === null ? (bill.gst ? null : 0) : money(bill.sgst), bill.igst === null ? (bill.gst ? null : 0) : money(bill.igst), money(bill.net),
      ]),
      creditRegister: [
        ...notes.map((note) => [note.creditNoteNumber, businessDay(note.issuedAt), isSelling(filters) ? note.retailerName : note.wholesalerName,
          note.reason ?? '', money(note.taxableAmount), money(note.gstAmount), money(note.creditNoteAmount)]),
        ...returns.map((item) => [item.id, businessDay(item.settledAt!), nameOf(isSelling(filters) ? item.retailer : item.wholesaler),
          item.reason, money(item.totalValue), 0, money(item.totalValue)]),
      ],
      settlementRegister: vouchers.map((voucher) => [voucher.voucherNumber, businessDay(voucher.settledAt),
        nameOf(isSelling(filters) ? voucher.retailer : voucher.wholesaler), voucher.paymentMethod, voucher.paymentReference ?? '',
        money(voucher.amountPaid), money(voucher.closingBalance)]),
    };
  }
}

export type CaPack = Awaited<ReturnType<typeof ReportsService.caPack>>;
