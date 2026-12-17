import 'dotenv/config';
import { randomBytes, randomInt } from 'node:crypto';
import { writeFile, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import bcrypt from 'bcryptjs';
import { Prisma, PrismaClient, type OrderStatus, type OrderLifecycleStatus } from '@prisma/client';
import type { SubscriptionService } from '../modules/subscriptions/subscription.service';
import { encryptPaymentOtp, hashPaymentOtp } from '../modules/ledger/payment-otp';
import { buildAutoSearchAliases } from '../utils/phonetic-search';
import { accounts as manifestAccounts, connections as manifestConnections, groupLabels, id, password, products, random, validateManifest, type Account, type Group } from './demo-ecosystem-manifest';

const days = 86_400_000;
const at = (base: Date, offset: number) => new Date(base.getTime() + offset * days);
const money = (paise: number) => (paise / 100).toFixed(2);
const catalogId = (group: Group, index: number) => id('product:' + group + ':' + index);
const stockId = (owner: Account, index: number) => id('stock:' + owner.key + ':' + index);
const batchId = (owner: Account, index: number, lot: number) => id('batch:' + owner.key + ':' + index + ':' + lot);
const tierId = (owner: Account, index: number, tier: number) => id('tier:' + owner.key + ':' + index + ':' + tier);
const batchNumber = (owner: Account, index: number, lot: number) => 'DEMO-' + owner.key.toUpperCase() + '-' + (index + 1) + '-' + (lot + 1);
const showSchemes = new Set(['wholesalera1', 'wholesalerb1', 'distributorc1']);
const groupCOnly = process.argv.includes('--group-c-catalog');
const accountPassword = groupCOnly ? process.env.SHARVIN_DEMO_GROUP_C_PASSWORD : password;
const accounts = groupCOnly
  ? manifestAccounts.filter(({ group }) => group === 'c').map((account) => ({ ...account, email: account.key + '@example.com' }))
  : manifestAccounts;
const connections = groupCOnly ? manifestConnections.filter(({ buyer, seller }) => buyer.group === 'c' && seller.group === 'c') : manifestConnections;
const showcaseRetailers = accounts.filter(({ key }) => ['retailera1', 'retailerb1', 'retailerc1'].includes(key));
const ownerIds = accounts.map(({ id }) => id);
const emailList = accounts.map(({ email }) => email);
const phoneList = groupCOnly ? [] : accounts.map(({ phone }) => phone);
const reset = process.argv.includes('--reset');

function guardTarget() {
  const flags = process.argv.slice(2);
  if (flags.some((flag) => !['--reset', '--allow-demo-seed', '--group-c-catalog'].includes(flag))) throw new Error('Unknown seed flag.');
  if (groupCOnly && reset) throw new Error('Group C catalog provisioning cannot be combined with reset.');
  if (groupCOnly && (!accountPassword || accountPassword.length < 16 || accountPassword === password)) {
    throw new Error('Set a new private SHARVIN_DEMO_GROUP_C_PASSWORD of at least 16 characters.');
  }
  const allowed = flags.includes('--allow-demo-seed');
  if (process.env.NODE_ENV === 'production' && !allowed) throw new Error('Production demo seeding requires --allow-demo-seed.');
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !allowed) {
    throw new Error('A non-local database requires --allow-demo-seed.');
  }
}

async function assertOwnership(tx: Prisma.TransactionClient) {
  const filters = { OR: [{ email: { in: emailList, mode: 'insensitive' as const } }, { phoneNumber: { in: phoneList } }] };
  const existing = await tx.user.findMany({
    where: { OR: [...filters.OR, { id: { in: ownerIds } }] },
    select: { id: true, email: true, phoneNumber: true, createdAt: true },
  });
  for (const row of existing) {
    const expected = accounts.find((account) => account.id === row.id);
    if (!expected || row.email !== expected.email || row.phoneNumber !== (groupCOnly ? null : expected.phone)) {
      throw new Error('A demo email, mobile number, or fixture ID is already in use. No accounts were changed.');
    }
  }
  const [retailStaff, wholesaleStaff] = await Promise.all([
    tx.retailerSubUser.count({ where: filters }), tx.wholesalerSubUser.count({ where: filters }),
  ]);
  if (retailStaff || wholesaleStaff) throw new Error('A demo email or mobile number is already assigned to a staff account.');
  return existing;
}

async function seedAccounts(tx: Prisma.TransactionClient, trialData: Record<'buy' | 'sell', ReturnType<typeof SubscriptionService.trialData>>, hash: string, now: Date, existing: Set<string>) {
  for (const [index, account] of accounts.entries()) {
    const canSell = account.tier !== 'retailer';
    const payout = {
      bankAccountHolderName: 'DEMO ONLY — ' + account.businessName,
      bankAccountNumber: String(990000000000 + index),
      bankIfscCode: 'DEMO0000001',
      bankName: 'SharVin Demo Bank',
      bankBranch: 'Demo Branch',
      upiId: account.key + '@demobank',
    };
    if (existing.has(account.id)) {
      if (canSell) await tx.wholesalerProfile.updateMany({
        where: { userId: account.id, bankAccountNumber: null, bankIfscCode: null, bankAccountHolderName: null,
          bankName: null, bankBranch: null, upiId: null },
        data: payout,
      });
      continue;
    }
    const canBuy = account.tier !== 'factory';
    const profile = { gstNumber: account.gstNumber, businessCategory: groupLabels[account.group] };
    await tx.user.create({ data: {
      id: account.id, email: account.email, phoneNumber: groupCOnly ? null : account.phone, passwordHash: hash,
      fullName: account.fullName, businessName: account.businessName, userType: canSell ? 'wholesaler' : 'retailer',
      businessTier: account.tier, canSell, canBuy, isActive: true, isVerified: true, isEmailVerified: true, createdAt: now,
      wholesalerProfile: canSell ? { create: { ...profile, ...payout, schemesEnabled: showSchemes.has(account.key) } } : undefined,
      retailerProfile: canBuy ? { create: profile } : undefined,
      addresses: { create: { id: id('address:' + account.key), addressType: 'business', addressLine1: account.addressLine1,
        city: account.city, state: 'Gujarat', postalCode: account.postalCode, latitude: account.latitude, longitude: account.longitude, isPrimary: true } },
      userSubscription: { create: trialData[canSell ? 'sell' : 'buy'] },
    } });
  }
}

function packSizes(group: Group, index: number): Array<[string, number]> {
  if (group === 'a') return [[index === 1 ? 'Pouch' : 'Piece', 1], ['Peti', 12], [index === 8 ? 'Tin' : 'Box', index % 2 === 0 ? 24 : 48]];
  if (group === 'b') return [['Piece', 1], ['Inner Box', 6], ['Master Carton', 24]];
  return [['Piece', 1], ['Inner Box', index % 2 === 0 ? 5 : 10], ['Master Carton', index % 2 === 0 ? 20 : 50]];
}

async function seedCatalog(tx: Prisma.TransactionClient, base: Date) {
  const listings: Prisma.WholesalerProductCreateManyInput[] = [];
  const inventory: Prisma.RetailerInventoryCreateManyInput[] = [];
  const batches: Prisma.InventoryBatchCreateManyInput[] = [];
  const tiers: Prisma.ProductUnitTierCreateManyInput[] = [];
  const catalog: Prisma.ProductCreateManyInput[] = [];
  const groups: Group[] = groupCOnly ? ['c'] : Object.keys(products) as Group[];
  for (const group of groups) {
    const members = accounts.filter((account) => account.group === group);
    const creator = members[0];
    products[group].forEach(([productName, brand, wholesale, mrp], index) => {
      const productId = catalogId(group, index);
      catalog.push({
        id: productId, productName, brandName: brand, createdByUserId: creator.id,
        unitOfMeasure: packSizes(group, index)[0][0], searchAliases: buildAutoSearchAliases(productName, brand),
        hasWarranty: group === 'c', warrantyDurationMonths: group === 'c' ? 12 : undefined, createdAt: at(base, -40),
      });
      for (const owner of members) {
        const retail = owner.tier === 'retailer';
        const isShowcase = showcaseRetailers.some((account) => account.id === owner.id);
        const low = retail && (index === 2 || index === 6 || index === 11);
        const stock = low ? 2 + Math.floor(random() * 4) : retail ? 20 + Math.floor(random() * 34) : 140 + Math.floor(random() * 230);
        const nearExpiry = group === 'a' && index % 4 === 0 ? at(base, 10 + Math.floor(random() * 16)) : null;
        const costPrice = Number((wholesale * (retail ? 0.98 : 0.8)).toFixed(2));
        const retailPrice = Math.max(wholesale + 1, Math.floor(mrp * 0.96));
        const preferred = connections.find(({ buyer }) => buyer.id === owner.id)?.seller.id;
        const sold = isShowcase && index < 4 ? [8, 4, 6, 3][index] : 0;
        if (retail) inventory.push({
          id: stockId(owner, index), retailerId: owner.id, productId, currentStock: stock, costPrice, sellingPrice: retailPrice, mrp,
          lowStockThreshold: 10, reorderQuantity: 24, preferredWholesalerId: preferred, lastRestockedAt: at(base, -35),
          lastSoldAt: sold ? at(base, -1) : null, salesLast7Days: sold, salesLast30Days: sold * 2, avgDailySales: (sold / 7).toFixed(2),
        });
        else listings.push({
          id: stockId(owner, index), wholesalerId: owner.id, productId, basePrice: wholesale,
          marginFloorPrice: costPrice, minimumOrderQuantity: packSizes(group, index)[1][1], stockQuantity: stock,
          lowStockThreshold: 15, batchNumber: batchNumber(owner, index, 0), expiryDate: nearExpiry, isClearance: !!nearExpiry,
          clearanceDiscountPercent: nearExpiry ? 8 : null,
        });
        const oldQuantity = Math.ceil(stock / 3);
        [oldQuantity, stock - oldQuantity].forEach((remainingBaseQty, lot) => batches.push({
          id: batchId(owner, index, lot), ownerId: owner.id, productId, batchNumber: batchNumber(owner, index, lot),
          remainingBaseQty, receivedBaseQty: remainingBaseQty + (lot === 0 ? sold * 2 : 0), mrp, costPrice,
          expiryDate: group === 'a' ? (lot === 0 ? nearExpiry ?? at(base, 60) : at(base, 180)) : null,
          createdAt: at(base, lot === 0 ? -37 : -35),
        }));
        packSizes(group, index).forEach(([tierName, conversionFactor], level) => tiers.push({
          id: tierId(owner, index, level), ownerId: owner.id, productId, tierName, tierLevel: level, conversionFactor,
          isBaseUnit: level === 0, wholesalePrice: wholesale * conversionFactor, retailPrice: retailPrice * conversionFactor,
          barcode: '29' + owner.phone.slice(-2) + String(index + 1).padStart(3, '0') + '0000' + level,
        }));
      }
    });
  }
  await tx.product.createMany({ data: catalog, skipDuplicates: true });
  await tx.wholesalerProduct.createMany({ data: listings, skipDuplicates: true });
  await tx.retailerInventory.createMany({ data: inventory, skipDuplicates: true });
  await tx.inventoryBatch.createMany({ data: batches, skipDuplicates: true });
  await tx.productUnitTier.createMany({ data: tiers, skipDuplicates: true });
  for (const seller of accounts.filter(({ key }) => showSchemes.has(key))) {
    await tx.productScheme.createMany({ data: [
      { id: id('scheme:free:' + seller.key), sellerId: seller.id, productId: catalogId(seller.group, 0), schemeType: 'quantity_free', minQuantity: 24, freeQuantity: 2, title: 'Buy 24, get 2 free' },
      { id: id('scheme:discount:' + seller.key), sellerId: seller.id, schemeType: 'percentage_discount', discountPercent: 5, title: '5% trade discount' },
      { id: id('scheme:cash:' + seller.key), sellerId: seller.id, schemeType: 'cash_discount', discountPercent: 2, earlyPayDays: 7, title: '2% within 7 days' },
    ], skipDuplicates: true });
  }
  return { products: catalog.length, sellerListings: listings.length, retailerInventory: inventory.length, batches: batches.length, unitTiers: tiers.length };
}

const policies = ['auto_block', 'soft_warning_approval', 'reminder_only'] as const;
type Pair = typeof connections[number];
const stages = [
  ['negotiating', 'submitted'], ['deal_locked', 'accepted'],
  ['dispatched', 'dispatched'], ['delivered', 'delivered'],
] as const satisfies readonly (readonly [OrderStatus, OrderLifecycleStatus])[];
const orderKey = (pair: Pair, index: number) => pair.buyer.key + ':' + pair.seller.key + ':' + index;
const ordersFor = (pair: Pair, index: number): number[] => pair.buyer.key.endsWith('1') && pair.seller.key.endsWith('1') ? [0, 1, 2, 3, 4, 5] : index % 5 === 0 ? [3] : [];
const plannedOrders = connections.flatMap((pair, index) => ordersFor(pair, index).map((stage) => ({ pair, stage, key: orderKey(pair, stage) })));

async function seedConnections(tx: Prisma.TransactionClient, base: Date) {
  await tx.retailerWholesalerConnection.createMany({ data: connections.map((pair, index) => ({
    id: pair.id, retailerId: pair.buyer.id, wholesalerId: pair.seller.id, connectionStatus: 'active',
    overduePolicy: policies[index % policies.length], creditLimit: pair.buyer.group === 'c' ? 150000 : 50000,
    paymentTermDays: index % 5 === 0 ? 5 : 15, cashDiscountPercent: index % 4 === 0 ? 2 : null,
    cashDiscountDays: index % 4 === 0 ? 7 : null, createdAt: at(base, -38),
  })), skipDuplicates: true });
  const fixtureIds = connections.map(({ id }) => id);
  const found = await tx.retailerWholesalerConnection.findMany({ where: { id: { in: fixtureIds } }, select: { id: true, retailerId: true, wholesalerId: true } });
  const byId = new Map(found.map((row) => [row.id, row]));
  if (connections.some((pair) => byId.get(pair.id)?.retailerId !== pair.buyer.id || byId.get(pair.id)?.wholesalerId !== pair.seller.id)) throw new Error('A trading connection is already in use.');
  await tx.ledgerAccount.createMany({ data: connections.map((pair) => ({
    id: id('ledger:' + pair.id), retailerId: pair.buyer.id, wholesalerId: pair.seller.id, connectionId: pair.id, createdAt: at(base, -38),
  })), skipDuplicates: true });
  const ledgers = await tx.ledgerAccount.findMany({ where: { id: { in: connections.map(({ id: connectionId }) => id('ledger:' + connectionId)) } } });
  const ledgerById = new Map(ledgers.map((ledger) => [ledger.connectionId, ledger]));
  if (connections.some((pair) => ledgerById.get(pair.id)?.retailerId !== pair.buyer.id || ledgerById.get(pair.id)?.wholesalerId !== pair.seller.id)) throw new Error('A ledger is already in use.');
  return ledgerById;
}

function planLine(group: Group, stage: number) {
  const skuIndex = (stage * 3) % products[group].length;
  const [productName, , wholesale, , gstRate] = products[group][skuIndex];
  const quantity = packSizes(group, skuIndex)[1][1] + stage % 3 * 2;
  const subtotal = (wholesale - (stage === 0 ? 0 : Math.floor(wholesale * 0.025))) * quantity * 100;
  return { skuIndex, productName, quantity, subtotal, gstRate, productId: catalogId(group, skuIndex) };
}

async function seedOrders(tx: Prisma.TransactionClient, base: Date, ledgers: Awaited<ReturnType<typeof seedConnections>>) {
  const existing = await tx.order.findMany({
    where: { id: { in: plannedOrders.map(({ key }) => id('order:' + key)) } },
    select: { id: true, retailerId: true, wholesalerId: true, connectionId: true },
  });
  const byId = new Map(existing.map((order) => [order.id, order]));
  for (const { pair, stage, key } of [...plannedOrders].sort((a, b) => b.stage - a.stage)) {
    const orderId = id('order:' + key);
    const saved = byId.get(orderId);
    if (saved) {
      if (saved.retailerId !== pair.buyer.id || saved.wholesalerId !== pair.seller.id || saved.connectionId !== pair.id) throw new Error('A demo order ID is already in use.');
      continue;
    }
    const index = Math.min(stage, 3);
    const [orderStatus, lifecycleStatus] = index === 2 ? stages[1] : stages[index];
    const createdAt = at(base, stage < 3 ? -Math.max(0, 2 - stage) : -[0, 0, 0, 4, 25, 36][stage]);
    const deliveredAt = at(createdAt, 1);
    const isGstBill = true;
    const line = planLine(pair.buyer.group, stage);
    const tax = isGstBill ? 2 * Math.round(line.subtotal * line.gstRate / 200) : 0;
    const finalPrice = money(line.subtotal + tax);
    const itemId = id('item:' + key);
    const unitName = packSizes(pair.buyer.group, line.skuIndex)[0][0];
    const ledger = ledgers.get(pair.id)!;
    const unitPrice = money(line.subtotal / line.quantity);
    await tx.order.create({ data: {
      id: orderId, retailerId: pair.buyer.id, wholesalerId: pair.seller.id, connectionId: pair.id,
      orderNumber: 'DEMO-' + pair.buyer.key.toUpperCase() + '-' + pair.seller.key.toUpperCase() + '-' + (stage + 1),
      orderStatus, lifecycleStatus, subtotal: money(line.subtotal), taxAmount: money(tax), finalPrice, isGstBill, createdAt,
      finalPriceEnteredAt: stage > 0 ? createdAt : undefined, finalPriceAcceptedAt: stage > 0 ? createdAt : undefined,
      deliveryMethod: 'local_driver',
      negotiationState: { create: { status: stage === 0 ? 'bargaining' : 'locked',
        version: stage === 0 ? 2 : 3, retailerConfirmed: stage > 0, wholesalerConfirmed: stage > 0,
        activeProposedPrices: { [itemId]: Number(unitPrice) }, activeProposedQuantities: { [itemId]: line.quantity } } },
      orderItems: { create: {
        id: itemId, productId: line.productId, wholesalerProductId: stockId(pair.seller, line.skuIndex),
        quantity: line.quantity, baseUnitQuantity: line.quantity, unitTierId: tierId(pair.seller, line.skuIndex, 0),
        unitName, quotedUnitPrice: unitPrice, finalUnitPrice: stage > 0 ? unitPrice : undefined,
        lineTotal: money(line.subtotal), dispatchedQuantity: stage >= 3 ? line.quantity : 0,
        batchNumber: batchNumber(pair.seller, line.skuIndex, 0), addedAt: createdAt, priceLockedAt: stage > 0 ? createdAt : undefined,
      } },
    } });
    if (stage === 1 || stage === 2) {
      await tx.wholesalerStockReservation.create({ data: {
        id: id('reservation:' + key), orderId, orderItemId: itemId, wholesalerProductId: stockId(pair.seller, line.skuIndex), quantity: line.quantity,
      } });
    }
    if (stage >= 3) {
      await tx.delivery.create({ data: {
        id: id('delivery:' + key), orderId, deliveryType: 'local_driver', driverName: 'Demo Driver', deliveryStatus: 'delivered',
        pickedUpAt: createdAt, deliveredAt, deliveryOtpVerifiedAt: deliveredAt, trackingMilestone: 'delivered', createdAt,
        destinationAddress: pair.buyer.addressLine1 + ', ' + pair.buyer.city,
        currentLatitude: pair.buyer.latitude, currentLongitude: pair.buyer.longitude,
        destinationLatitude: pair.buyer.latitude, destinationLongitude: pair.buyer.longitude,
      } });
      const current = await tx.ledgerAccount.findUniqueOrThrow({ where: { id: ledger.id }, select: { currentBalance: true, lastTransactionAt: true } });
      const after = current.currentBalance.plus(finalPrice);
      await tx.ledgerTransaction.create({ data: {
        id: id('transaction:' + key), sourceEventKey: 'demo:delivered:' + orderId, orderId, ledgerId: ledger.id, createdByUserId: pair.seller.id,
        amount: finalPrice, transactionType: 'order_placed', isCredit: false, balanceBefore: current.currentBalance, balanceAfter: after,
        notes: 'Demo delivered trade invoice', createdAt: deliveredAt,
        entries: { create: [
          { id: id('journal:debit:' + key), accountCode: 'accounts_receivable', debitAmount: finalPrice, createdAt: deliveredAt },
          { id: id('journal:credit:' + key), accountCode: 'sales_revenue', creditAmount: finalPrice, createdAt: deliveredAt },
        ] },
      } });
      await tx.ledgerAccount.update({ where: { id: ledger.id }, data: {
        currentBalance: after, totalDebit: { increment: finalPrice },
        lastTransactionAt: current.lastTransactionAt && current.lastTransactionAt > deliveredAt ? current.lastTransactionAt : deliveredAt,
      } });
      await tx.retailerWholesalerConnection.update({ where: { id: pair.id }, data: {
        totalOrdersPlaced: { increment: 1 }, totalAmountTraded: { increment: finalPrice }, lastOrderDate: createdAt,
      } });
    }
  }
}

const stageMessages = [
  ['Namaste, can you improve the rate if I pick up this lot?', 'Haan bhai, aaje thodo better rate aapi shaku chu.', 'Theek hai, revised quote bhej dijiye.'],
  ['Rate confirmed. Please keep the stock ready for loading.', 'Barabar, packing chalu kari didhu chhe.'],
];
async function seedChats(tx: Prisma.TransactionClient, base: Date) {
  const data = plannedOrders.filter(({ stage }) => stage <= 1).flatMap(({ pair, key, stage }) =>
    stageMessages[stage].map((messageText, index): Prisma.ChatMessageCreateManyInput => ({
      id: id('chat:' + key + ':' + index), orderId: id('order:' + key), connectionId: pair.id,
      senderUserId: index % 2 ? pair.seller.id : pair.buyer.id,
      senderUserType: index % 2 || pair.buyer.tier !== 'retailer' ? 'wholesaler' : 'retailer',
      messageText, isDelivered: true, createdAt: new Date(at(base, -1).getTime() + index * 60_000),
    })));
  if (reset) await tx.chatMessage.deleteMany({ where: {
    OR: data.map(({ id, orderId, connectionId, senderUserId }) => ({ id, orderId, connectionId, senderUserId })),
  } });
  await tx.chatMessage.createMany({ data, skipDuplicates: true });
}

async function seedReturns(tx: Prisma.TransactionClient, base: Date) {
  const data = showcaseRetailers.filter(({ group }) => group !== 'c').flatMap((buyer) => {
    const { seller } = connections.find((pair) => pair.buyer.id === buyer.id)!;
    return [0, 1, 2].map((index): Prisma.ReturnBucketItemCreateManyInput => {
      const price = products[buyer.group][index][2];
      return {
        id: id('return:' + buyer.key + ':' + index), retailerId: buyer.id, wholesalerId: seller.id,
        productId: catalogId(buyer.group, index), batchNumber: batchNumber(buyer, index, 0),
        quantityBaseUnits: index + 1, unitPrice: price, totalValue: price * (index + 1),
        expiryDate: buyer.group === 'a' ? at(base, 14 + index) : undefined,
        reason: buyer.group === 'a' ? 'near_expiry' : 'defective',
        status: index === 1 ? 'pickup_scheduled' : 'open_in_bucket', batchMonth: base.toISOString().slice(0, 7),
        createdAt: at(base, -index),
      };
    });
  });
  if (reset) await tx.returnBucketItem.deleteMany({ where: {
    OR: data.map(({ id, retailerId, wholesalerId, productId }) => ({ id, retailerId, wholesalerId, productId })),
    status: { in: ['open_in_bucket', 'pickup_scheduled'] }, creditNoteId: null, settledAt: null, proofImageUrl: null,
  } });
  await tx.returnBucketItem.createMany({ data, skipDuplicates: true });
}

const posLine = (index: number) => ({ skuIndex: index % 4, quantity: 1 + index % 3, offset: -index * 2 });
async function seedSales(tx: Prisma.TransactionClient, base: Date) {
  for (const buyer of showcaseRetailers) {
    for (let index = 0; index < 7; index++) {
      const saleId = id('sale:' + buyer.key + ':' + index);
      const existing = await tx.retailerSales.findUnique({ where: { id: saleId }, select: { retailerId: true } });
      if (existing) {
        if (existing.retailerId !== buyer.id) throw new Error('A demo POS sale ID is already in use.');
        continue;
      }
      const { skuIndex, quantity, offset } = posLine(index);
      const [, , wholesale, mrp, gstRate] = products[buyer.group][skuIndex];
      const price = Math.max(wholesale + 1, Math.floor(mrp * 0.96));
      const isGstBill = index % 2 === 0;
      const subtotal = price * quantity * 100;
      const tax = isGstBill ? 2 * Math.round(subtotal * gstRate / 200) : 0;
      const saleDate = at(base, offset);
      await tx.retailerSales.create({ data: {
        id: saleId, retailerId: buyer.id, billNumber: 'DEMO-POS-' + buyer.key.toUpperCase() + '-' + (index + 1),
        totalAmount: money(subtotal), taxAmount: money(tax), netAmount: money(subtotal + tax),
        paymentMethod: ['cash', 'upi', 'khata'][index % 3], isGstBill, saleDate, createdAt: saleDate,
        publicBillToken: randomBytes(24).toString('hex'),
        saleItems: { create: {
          id: id('sale-item:' + buyer.key + ':' + index), quantity, unitPrice: price, subtotal: money(subtotal),
          productId: catalogId(buyer.group, skuIndex), batchId: batchId(buyer, skuIndex, 0),
          unitTierId: tierId(buyer, skuIndex, 0), unitName: packSizes(buyer.group, skuIndex)[0][0],
          baseUnitQuantity: quantity, hasWarranty: buyer.group === 'c', createdAt: saleDate,
        } },
      } });
    }
  }
}

async function seedCashOtp(tx: Prisma.TransactionClient, now: Date) {
  const pair = connections.find(({ buyer, seller }) => buyer.key === 'retailera1' && seller.key === 'wholesalera1')!;
  const paymentId = id('pending-cash:' + pair.id);
  const payment = await tx.paymentRecord.findUnique({ where: { id: paymentId } });
  const ledgerId = id('ledger:' + pair.id);
  if (payment) {
    if (payment.retailerId !== pair.buyer.id || payment.wholesalerId !== pair.seller.id || payment.ledgerId !== ledgerId) throw new Error('A demo payment ID is already in use.');
    return;
  }
  const code = String(randomInt(100000, 1000000));
  const expiresAt = at(now, 2);
  await tx.paymentRecord.create({ data: {
    id: paymentId, ledgerId, retailerId: pair.buyer.id, wholesalerId: pair.seller.id,
    amount: 500, paymentMethod: 'cash', paymentStatus: 'pending', paymentDate: now,
    paymentOtp: hashPaymentOtp(paymentId, code), confirmationExpiresAt: expiresAt,
    paymentReferenceNumber: 'DEMO-CASH-001', idempotencyKey: 'demo:' + paymentId,
  } });
  await tx.otp.create({ data: {
    id: id('payment-otp:' + pair.id), userId: pair.buyer.id, referenceId: paymentId, otpType: 'payment_verify', expiresAt,
    otpCode: encryptPaymentOtp(paymentId, pair.buyer.id, { otp: code, attempts: 0, notes: 'Demo cash payment awaiting handover' }),
  } });
}

async function completeDeliveryAndInvoices(prisma: PrismaClient) {
  const [{ InvoiceService }, { DeliveryService }] = await Promise.all([
    import('../modules/invoice/invoice.service.js'), import('../modules/delivery/delivery.service.js'),
  ]);
  for (const { pair, key, stage } of plannedOrders.filter(({ stage }) => stage >= 2)) {
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: id('order:' + key) }, include: { delivery: true, invoice: true, orderItems: { include: { product: true } } },
    });
    if (order.connectionId !== pair.id || order.retailerId !== pair.buyer.id || order.wholesalerId !== pair.seller.id) throw new Error('Order ownership changed during demo seed.');
    if (stage === 2 && !order.delivery && order.orderStatus === 'deal_locked') {
      await DeliveryService.dispatchOrder({
        orderId: order.id, deliveryType: 'local_driver', driverName: 'Demo Driver', distanceKm: 12,
        destinationAddress: pair.buyer.addressLine1 + ', ' + pair.buyer.city,
        destinationLatitude: pair.buyer.latitude, destinationLongitude: pair.buyer.longitude,
        dispatchedItems: order.orderItems.map((item) => ({ orderItemId: item.id, dispatchQuantity: item.baseUnitQuantity ?? item.quantity })),
      }, pair.seller.id, 'wholesaler');
    }
    if (order.orderStatus === 'delivered' && !order.invoice) {
      await InvoiceService.autoGenerateInvoiceForOrder({
        orderId: order.id, wholesalerId: pair.seller.id, retailerId: pair.buyer.id, wholesalerState: 'Gujarat', retailerState: 'Gujarat',
        items: order.orderItems.map((item) => ({
          productId: item.productId, productName: item.product.productName,
          quantity: item.quantity, unit: item.unitName ?? undefined,
          hsnCode: InvoiceService.getHsnAndGstRate(item.product.productName).hsn,
          gstRate: order.isGstBill ? planLine(pair.buyer.group, stage).gstRate : 0,
          unitPrice: item.finalUnitPrice?.toNumber() ?? 0,
        })),
      });
    }
  }
}

function cheatSheet() {
  const lines = ['# SharVin demo accounts', '', 'Development and isolated demo environments only. These are synthetic identities and GSTINs. Do not use them for live trade or external messaging.', '',
    '## Best showcase accounts to login first', '',
    '- Kirana: retailera1 / wholesalera1 for low-stock buying, near-expiry batches, POS, and pending cash confirmation.',
    '- Home decor: retailerb1 / wholesalerb1 / distributorb1 for supplier choice and two-tier purchasing.',
    '- Electronics: retailerc1 / wholesalerc1 / distributorc1 / factoryc1 for four-tier purchasing and warranties.', ''];
  for (const group of Object.keys(groupLabels) as Group[]) {
    lines.push('## Group ' + group.toUpperCase() + ' — ' + groupLabels[group], '',
      '| Business | Tier | Email | Mobile | Password | Connected partners |', '| --- | --- | --- | --- | --- | --- |');
    for (const account of accounts.filter((account) => account.group === group)) {
      const partners = connections.filter(({ buyer, seller }) => buyer.id === account.id || seller.id === account.id)
        .map(({ buyer, seller }) => buyer.id === account.id ? seller.businessName + ' (' + seller.email + ')' : buyer.businessName + ' (' + buyer.email + ')');
      lines.push('| ' + [account.businessName, account.tier, account.email, account.phone, password, partners.join('; ')].join(' | ') + ' |');
    }
    lines.push('');
  }
  return lines.join('\n');
}

async function main() {
  guardTarget();
  validateManifest();
  const prisma = new PrismaClient();
  try {
    const existing = await prisma.$transaction(assertOwnership);
    const now = new Date();
    const { SubscriptionService } = await import('../modules/subscriptions/subscription.service.js');
    if (await prisma.featurePackage.count() === 0) {
      await SubscriptionService.trialPackageId(false);
    }
    const packages = await prisma.featurePackage.findMany({
      where: { packageCode: { in: ['retailer_full_pos', 'wholesaler_pro'] }, isActive: true },
      select: { id: true, packageCode: true },
    });
    const buyPackage = packages.find((row) => row.packageCode === 'retailer_full_pos');
    const sellPackage = packages.find((row) => row.packageCode === 'wholesaler_pro');
    if (!buyPackage || !sellPackage) throw new Error('Initialize the standard SharVin subscription packages before running the demo seed.');
    const trials = { buy: SubscriptionService.trialData(buyPackage.id, now), sell: SubscriptionService.trialData(sellPackage.id, now) };
    const hash = existing.length < accounts.length ? await bcrypt.hash(accountPassword!, 12) : '';
    const catalogCounts = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(17120261201)) AS fixture_lock`;
      const owners = await assertOwnership(tx);
      if (owners.length < accounts.length && !hash) throw new Error('Demo accounts changed during seeding. Rerun the command.');
      const base = owners.find((user) => user.id === accounts[0].id)?.createdAt ?? now;
      await seedAccounts(tx, trials, hash, base, new Set(owners.map(({ id }) => id)));
      const ledgers = await seedConnections(tx, base);
      const catalog = await seedCatalog(tx, base);
      if (groupCOnly) {
        const users = await tx.user.count({ where: { id: { in: ownerIds } } });
        const productCount = await tx.product.count({
          where: { id: { in: products.c.map((_, index) => catalogId('c', index)) } },
        });
        if (users !== accounts.length || productCount !== products.c.length) throw new Error('Group C provisioning verification failed.');
        return catalog;
      }
      await seedOrders(tx, base, ledgers);
      await seedChats(tx, base);
      await seedReturns(tx, base);
      await seedSales(tx, base);
      await seedCashOtp(tx, now);
      return catalog;
    }, { maxWait: 15_000, timeout: 75_000 });

    if (groupCOnly) {
      console.log(JSON.stringify({ group: 'C', users: accounts.length, connections: connections.length, ...catalogCounts }));
      return;
    }

    await completeDeliveryAndInvoices(prisma);
    const orderIds = plannedOrders.map(({ key }) => id('order:' + key));
    const scope = { in: orderIds };
    const [orders, invoiceRows, deliveries, sales, users, ledgerAccounts, demoConnections, journalEntries] = await Promise.all([
      prisma.order.count({ where: { id: scope } }), prisma.invoice.findMany({ where: { orderId: scope }, select: {
        totalInvoiceAmount: true, isGstBill: true, order: { select: { finalPrice: true, isGstBill: true } },
      } }),
      prisma.delivery.count({ where: { orderId: scope } }),
      prisma.retailerSales.count({ where: { retailerId: { in: ownerIds }, billNumber: { startsWith: 'DEMO-POS-' } } }),
      prisma.user.count({ where: { id: { in: ownerIds }, email: { in: emailList } } }),
      prisma.ledgerAccount.count({ where: { connectionId: { in: connections.map(({ id }) => id) } } }),
      prisma.retailerWholesalerConnection.count({ where: { id: { in: connections.map(({ id }) => id) } } }),
      prisma.ledgerEntry.count({ where: { transaction: { orderId: scope, sourceEventKey: { startsWith: 'demo:delivered:' } } } }),
    ]);
    const invoices = invoiceRows.length;
    if (invoiceRows.some((invoice) => !invoice.order.finalPrice?.eq(invoice.totalInvoiceAmount) || invoice.order.isGstBill !== invoice.isGstBill)) {
      throw new Error('Demo invoice reconciliation failed. An invoice amount or tax mode differs from its order.');
    }
    const deliveredCount = plannedOrders.filter(({ stage }) => stage >= 3).length;
    const dispatchCount = plannedOrders.filter(({ stage }) => stage >= 2).length;
    if (users !== accounts.length || orders !== plannedOrders.length || sales !== 21 || ledgerAccounts !== connections.length ||
        demoConnections !== connections.length || invoices < deliveredCount || deliveries < dispatchCount || journalEntries !== deliveredCount * 2) {
      throw new Error('Seed verification failed: a fixture count does not match the manifest.');
    }
    const repositoryRoot = resolve(__dirname, '../../..');
    const temporary = resolve(repositoryRoot, '.DEMO_ACCOUNTS.' + process.pid + '.tmp');
    await writeFile(temporary, cheatSheet(), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, resolve(repositoryRoot, 'DEMO_ACCOUNTS.md'));
    if (!process.env.INVOICE_PRIVATE_KEY || !process.env.INVOICE_PUBLIC_KEY) {
      console.warn('Invoice signing keys are process-local. Configure a shared development key pair to verify demo QR signatures across processes.');
    }
    if (reset) console.log('Reset restored only generated chat messages and unsettled return fixtures. Trade and ledger history was preserved.');
    console.log(JSON.stringify({
      users, connections: { a: 7, b: connections.filter(({ buyer }) => buyer.group === 'b').length, c: connections.filter(({ buyer }) => buyer.group === 'c').length },
      ...catalogCounts, orders, invoices, deliveries, sales, ledgerAccounts, journalEntries,
    }));
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch((error: unknown) => {
  console.error('Demo seeding failed. ' + (error instanceof Error ? error.message : 'Unknown error'));
  process.exitCode = 1;
});
