import { InventoryBatch, Prisma, ProductUnitTier, UserType } from '@prisma/client';
import { prisma } from '../../db';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { barcodeSchema, maxStockQuantity, StockBatchInput, stockBatchSchema, UnitTierInput, unitTiersSchema } from './unit-batch.validation';
import { reconcileStockSignal } from './stock-alert-reconciler';

const tierOrder = [{ tierLevel: 'asc' }, { conversionFactor: 'asc' }, { id: 'asc' }] satisfies Prisma.ProductUnitTierOrderByWithRelationInput[];
const lotOrder = [{ expiryDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }, { id: 'asc' }] satisfies Prisma.InventoryBatchOrderByWithRelationInput[];
const availableLots = { isActive: true, remainingBaseQty: { gt: 0 } };
const currentDay = () => new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
const noProduct = () => new AppError(AppErrorCode.NOT_FOUND, 'Product not found in your inventory or connected catalogs', 404);
const conflict = (message: string) => new AppError(AppErrorCode.CONFLICT, message, 409);

function parsed<T>(result: { success: true; data: T } | { success: false; error: { issues: { message: string }[] } }): T {
  if (!result.success) throw new AppError(AppErrorCode.BAD_REQUEST, result.error.issues[0].message, 400);
  return result.data;
}

export function toBaseQuantity(quantity: number, factor: number) {
  const total = quantity * factor;
  if (!Number.isSafeInteger(quantity) || quantity < 0 || !Number.isSafeInteger(factor) || factor < 1 ||
      !Number.isSafeInteger(total) || total > maxStockQuantity) {
    throw new AppError(AppErrorCode.BAD_REQUEST, 'Quantity exceeds the supported base-unit range', 400);
  }
  return total;
}

export function snapshotUnitFactor(line: { quantity: number; baseUnitQuantity?: number | null }) {
  if (line.baseUnitQuantity == null || line.quantity <= 0) return 1;
  const factor = line.baseUnitQuantity / line.quantity;
  if (!Number.isSafeInteger(factor) || factor < 1) throw conflict('Order line has an invalid packing snapshot');
  return factor;
}

function connectedOffer(ownerId: string): Prisma.WholesalerProductWhereInput {
  return { isActive: true, wholesaler: { isActive: true, wholesalerConnections: { some: { retailerId: ownerId, connectionStatus: 'active' } } } };
}

function visibleProducts(ownerId: string): Prisma.ProductWhereInput {
  return { OR: [
    { createdByUserId: ownerId },
    { retailerInventory: { some: { retailerId: ownerId } } },
    { wholesalerProducts: { some: { wholesalerId: ownerId } } },
    { wholesalerProducts: { some: connectedOffer(ownerId) } },
  ] };
}

async function requireOwnedProduct(tx: Prisma.TransactionClient, ownerId: string, productId: string) {
  const product = await tx.product.findFirst({ where: { id: productId, OR: [
    { createdByUserId: ownerId },
    { retailerInventory: { some: { retailerId: ownerId } } },
    { wholesalerProducts: { some: { wholesalerId: ownerId } } },
  ] }, select: { id: true } });
  if (!product) throw noProduct();
}

async function lockScope(tx: Prisma.TransactionClient, name: string) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
}

async function tierOptions(tx: Prisma.TransactionClient, ownerId: string, productId: string) {
  const result = await productTierOptions(tx, ownerId, [productId]);
  if (!result.has(productId)) throw noProduct();
  return result.get(productId)!;
}

async function productTierOptions(tx: Prisma.TransactionClient, ownerId: string, productIds: string[]) {
  const result = new Map<string, ProductUnitTier[]>();
  if (!productIds.length) return result;
  const products = await tx.product.findMany({
    where: { id: { in: [...new Set(productIds)] }, ...visibleProducts(ownerId) },
    select: { id: true, createdByUserId: true, wholesalerProducts: {
      where: connectedOffer(ownerId), orderBy: { wholesalerId: 'asc' }, select: { wholesalerId: true },
    } },
  });
  const allOwners = [...new Set([ownerId, ...products.flatMap((p) => p.wholesalerProducts.map((offer) => offer.wholesalerId))])];
  const all = await tx.productUnitTier.findMany({
    where: { productId: { in: products.map((p) => p.id) }, OR: [{ ownerId: { in: allOwners } }, { ownerId: null }] }, orderBy: tierOrder,
  });
  const grouped = new Map<string, Map<string | null, ProductUnitTier[]>>();
  for (const tier of all) {
    const byOwner = grouped.get(tier.productId) ?? new Map<string | null, ProductUnitTier[]>();
    const tiers = byOwner.get(tier.ownerId) ?? [];
    tiers.push(tier);
    byOwner.set(tier.ownerId, tiers);
    grouped.set(tier.productId, byOwner);
  }
  for (const product of products) {
    const sellers = new Set(product.wholesalerProducts.map((offer) => offer.wholesalerId));
    const creator = product.createdByUserId;
    const owners = [ownerId, ...(creator && sellers.has(creator) ? [creator] : []), ...sellers, null];
    const byOwner = grouped.get(product.id);
    result.set(product.id, owners.map((id) => byOwner?.get(id)).find(Boolean) ?? []);
  }
  return result;
}

export function expiryStatus(expiryDate: Date | null) {
  if (!expiryDate) return 'FRESH';
  const days = (expiryDate.valueOf() - currentDay().valueOf()) / 86_400_000;
  if (days < 0) return 'EXPIRED';
  if (days <= 15) return 'CRITICAL_15D';
  if (days <= 30) return 'WARNING_30D';
  return 'FRESH';
}

export interface ConsumedBatch {
  batchId: string; batchNumber: string; mrp: Prisma.Decimal | null;
  costPrice: Prisma.Decimal | null; expiryDate: Date | null; deductedBaseQty: number;
}

async function assertFreeBarcodes(tx: Prisma.TransactionClient, ownerId: string, productId: string, barcodes: string[], excludedIds: string[]) {
  if (!barcodes.length) return;
  const [tier, product] = await Promise.all([
    tx.productUnitTier.findFirst({ where: { ownerId, barcode: { in: barcodes }, id: { notIn: excludedIds } }, select: { id: true } }),
    tx.product.findFirst({ where: { AND: [visibleProducts(ownerId), { id: { not: productId },
      OR: [{ manufacturerBarcode: { in: barcodes } }, { systemGeneratedBarcode: { in: barcodes } }] }] }, select: { id: true } }),
  ]);
  if (tier || product) throw conflict('A barcode is already assigned to another packing unit or product');
}

export class UnitBatchService {
  static lockUnitTiers(tx: Prisma.TransactionClient, ownerId: string) {
    return lockScope(tx, 'unit-owner:' + ownerId);
  }

  static lockInventoryBatches(tx: Prisma.TransactionClient, ownerId: string, productId: string) {
    return lockScope(tx, 'batch:' + ownerId + ':' + productId);
  }

  static async upsertProductUnitTiers(ownerId: string, productId: string, input: UnitTierInput[]) {
    const tiers = parsed(unitTiersSchema.safeParse(input));
    return prisma.$transaction(async (tx) => {
      await lockScope(tx, 'unit-owner:' + ownerId);
      await requireOwnedProduct(tx, ownerId, productId);
      const existing = await tx.productUnitTier.findMany({ where: { ownerId, productId } });
      const openReferences = await tx.orderItem.findMany({
        where: {
          unitTierId: { in: existing.map((tier) => tier.id) },
          order: { lifecycleStatus: { notIn: ['delivered', 'cancelled', 'rejected'] }, orderStatus: { notIn: ['delivered', 'cancelled', 'returned'] } },
        },
        select: { unitTierId: true },
      });
      const referenced = new Set(openReferences.map((line) => line.unitTierId));
      const requestedNames = new Set(tiers.map((tier) => tier.tierName));
      const retained = existing.filter((tier) => !requestedNames.has(tier.tierName) && referenced.has(tier.id));
      if (retained.some((tier) => tier.isBaseUnit || tiers.some((inputTier) => inputTier.tierName.toLowerCase() === tier.tierName.toLowerCase()))) {
        throw conflict('Keep the base unit and names used by open orders until those orders close');
      }
      const toDelete = existing.filter((tier) => !requestedNames.has(tier.tierName) && !referenced.has(tier.id));
      const editable = existing.filter((tier) => requestedNames.has(tier.tierName));
      await assertFreeBarcodes(tx, ownerId, productId, tiers.flatMap((tier) => tier.barcode ? [tier.barcode] : []),
        [...toDelete, ...editable].map((tier) => tier.id));
      await tx.productUnitTier.deleteMany({ where: { ownerId, productId, id: { in: toDelete.map((tier) => tier.id) } } });
      for (const tier of tiers) {
        const fields = { ...tier, barcode: tier.barcode ?? null, wholesalePrice: tier.wholesalePrice ?? null, retailPrice: tier.retailPrice ?? null };
        const previous = editable.find((row) => row.tierName === tier.tierName);
        if (previous && referenced.has(previous.id) && (previous.conversionFactor !== tier.conversionFactor || previous.isBaseUnit !== tier.isBaseUnit)) {
          throw conflict('A packing unit used by an open order cannot change its conversion factor');
        }
        await tx.productUnitTier.upsert({
          where: { productId_ownerId_tierName: { productId, ownerId, tierName: tier.tierName } },
          create: { ...fields, productId, ownerId }, update: fields,
        });
      }
      return tx.productUnitTier.findMany({ where: { ownerId, productId }, orderBy: tierOrder });
    });
  }

  static getProductUnitTiers(ownerId: string, productId: string) {
    return tierOptions(prisma, ownerId, productId);
  }

  static getProductUnitTiersByProduct(ownerId: string, productIds: string[], tx: Prisma.TransactionClient = prisma) {
    return productTierOptions(tx, ownerId, productIds);
  }

  static getOwnedUnitTiers(ownerId: string, productIds: string[], tx: Prisma.TransactionClient = prisma) {
    return tx.productUnitTier.findMany({
      where: { ownerId, productId: { in: productIds } }, orderBy: tierOrder,
    });
  }

  static async resolveBarcodeWithUnit(ownerId: string, barcodeInput: string) {
    const barcode = parsed(barcodeSchema.safeParse(barcodeInput));
    const where = { barcode, product: visibleProducts(ownerId) };
    const ownTier = await prisma.productUnitTier.findFirst({ where: { ...where, ownerId }, include: { product: true } });
    const globals = ownTier ? [] : await prisma.productUnitTier.findMany({
      where: { ...where, ownerId: null }, take: 2, include: { product: true },
    });
    if (globals.length > 1) throw conflict('More than one global packing unit shares this barcode');
    const tier = ownTier ?? globals[0];
    const product = tier?.product ?? await prisma.product.findFirst({
      where: { AND: [visibleProducts(ownerId), { OR: [{ manufacturerBarcode: barcode }, { systemGeneratedBarcode: barcode }] }] },
    });
    if (!product) throw noProduct();
    const allTiers = await this.getProductUnitTiers(ownerId, product.id);
    const [retailer, seller] = await Promise.all([
      prisma.retailerInventory.findUnique({ where: { retailerId_productId: { retailerId: ownerId, productId: product.id } }, select: { currentStock: true } }),
      prisma.wholesalerProduct.findUnique({ where: { wholesalerId_productId: { wholesalerId: ownerId, productId: product.id } }, select: { stockQuantity: true } }),
    ]);
    return {
      product, matchedTier: tier ?? allTiers.find((item) => item.isBaseUnit) ?? {
        id: null, tierName: product.unitOfMeasure, tierLevel: 0, conversionFactor: 1, isBaseUnit: true, barcode,
      }, allTiers, currentStock: retailer?.currentStock ?? seller?.stockQuantity ?? null,
    };
  }

  static async attachUnitTierBarcode(ownerId: string, unitTierId: string, barcodeInput: string) {
    const barcode = parsed(barcodeSchema.safeParse(barcodeInput));
    return prisma.$transaction(async (tx) => {
      await lockScope(tx, 'unit-owner:' + ownerId);
      const tier = await tx.productUnitTier.findFirst({ where: { id: unitTierId, ownerId } });
      if (!tier) throw noProduct();
      await assertFreeBarcodes(tx, ownerId, tier.productId, [barcode], [tier.id]);
      return tx.productUnitTier.update({ where: { id: tier.id, ownerId }, data: { barcode } });
    });
  }

  static async inheritUnitTiersForBuyer(tx: Prisma.TransactionClient, sellerId: string, buyerId: string, productId: string) {
    await lockScope(tx, 'unit-owner:' + buyerId);
    if (await tx.productUnitTier.count({ where: { ownerId: buyerId, productId } })) return;
    const sellerTiers = await tx.productUnitTier.findMany({ where: { ownerId: sellerId, productId }, orderBy: tierOrder });
    const data: Prisma.ProductUnitTierCreateManyInput[] = [];
    for (const tier of sellerTiers) {
      let barcode = tier.barcode;
      if (barcode) {
        try { await assertFreeBarcodes(tx, buyerId, productId, [barcode], []); }
        catch (error) { if (!(error instanceof AppError) || error.statusCode !== 409) throw error; barcode = null; }
      }
      data.push({
        ownerId: buyerId, productId, barcode, tierName: tier.tierName, tierLevel: tier.tierLevel,
        isBaseUnit: tier.isBaseUnit, conversionFactor: tier.conversionFactor, retailPrice: tier.retailPrice, wholesalePrice: tier.wholesalePrice,
      });
    }
    if (data.length) await tx.productUnitTier.createMany({ data });
  }

  static async addStockBatch(ownerId: string, userType: UserType, rawInput: StockBatchInput) {
    const input = parsed(stockBatchSchema.safeParse(rawInput));
    if (userType === 'driver') throw new AppError(AppErrorCode.FORBIDDEN, 'Stock entry is available to business accounts', 403);
    return prisma.$transaction(async (tx) => {
      const { productId } = input;
      await lockScope(tx, 'batch:' + ownerId + ':' + productId);
      await requireOwnedProduct(tx, ownerId, productId);
      const tier = input.unitTierId
        ? (await tierOptions(tx, ownerId, productId)).find((entry) => entry.id === input.unitTierId) : undefined;
      if (input.unitTierId && !tier) throw new AppError(AppErrorCode.BAD_REQUEST, 'Invalid packing unit for this product', 400);
      if (input.sourceOrderId && !await tx.order.findFirst({ where: {
        id: input.sourceOrderId, OR: [{ retailerId: ownerId }, { wholesalerId: ownerId }], orderItems: { some: { productId } },
      }, select: { id: true } })) throw noProduct();
      const factor = tier?.conversionFactor ?? 1;
      const quantity = toBaseQuantity(input.quantity, factor);
      const costPrice = input.costPrice == null ? null : new Prisma.Decimal(input.costPrice).div(factor).toDecimalPlaces(2);
      const seller = await tx.wholesalerProduct.findUnique({ where: { wholesalerId_productId: { wholesalerId: ownerId, productId } } });
      const buyer = await tx.retailerInventory.findUnique({ where: { retailerId_productId: { retailerId: ownerId, productId } } });
      if (!seller && !buyer && userType === 'wholesaler') throw noProduct();
      const batch = await tx.inventoryBatch.create({ data: {
        ownerId, productId, batchNumber: input.batchNumber, mrp: input.mrp, costPrice,
        expiryDate: input.expiryDate ? new Date(input.expiryDate + 'T00:00:00.000Z') : null,
        receivedBaseQty: quantity, remainingBaseQty: quantity, sourceOrderId: input.sourceOrderId,
      } });
      let currentStock: number | null = null;
      let alertsResolved = 0;
      if (seller && (!buyer || userType === 'wholesaler')) {
        await tx.$queryRaw`SELECT wholesaler_product_id FROM wholesaler_products WHERE wholesaler_product_id = ${seller.id} FOR UPDATE`;
        const row = await tx.wholesalerProduct.findUniqueOrThrow({ where: { id: seller.id } });
        await tx.wholesalerProduct.update({ where: { id: seller.id }, data: {
          stockQuantity: toBaseQuantity((row.stockQuantity ?? 0) + quantity, 1), version: { increment: 1 },
        } });
        await this.refreshSellerBatch(tx, seller.id, ownerId, productId);
      } else {
        const price = { costPrice: costPrice ?? undefined, mrp: input.mrp ?? undefined, lastRestockedAt: new Date() };
        const inventory = await tx.retailerInventory.upsert({
          where: { retailerId_productId: { retailerId: ownerId, productId } },
          create: { retailerId: ownerId, productId, currentStock: quantity, ...price },
          update: { currentStock: { increment: quantity }, version: { increment: 1 }, ...price },
        });
        currentStock = inventory.currentStock;
        alertsResolved = await reconcileStockSignal(tx, {
          retailerId: ownerId,
          productId,
          currentStock,
          lowStockThreshold: inventory.lowStockThreshold,
          at: new Date(),
        });
      }
      return { ...batch, expiryStatus: expiryStatus(batch.expiryDate), currentStock, alertsResolved };
    });
  }

  static async listProductBatches(ownerId: string, productId: string) {
    if (!await prisma.product.findFirst({ where: { id: productId, ...visibleProducts(ownerId) }, select: { id: true } })) throw noProduct();
    const rows = await prisma.inventoryBatch.findMany({ where: { ownerId, productId, ...availableLots }, orderBy: lotOrder });
    return rows.map((row) => ({ ...row, expiryStatus: expiryStatus(row.expiryDate) }));
  }

  static async refreshSellerBatch(tx: Prisma.TransactionClient, listingId: string, ownerId: string, productId: string) {
    const nearest = await tx.inventoryBatch.findFirst({
      where: { ownerId, productId, ...availableLots, OR: [{ expiryDate: null }, { expiryDate: { gte: currentDay() } }] },
      orderBy: lotOrder, select: { batchNumber: true, expiryDate: true },
    });
    await tx.wholesalerProduct.update({ where: { id: listingId, wholesalerId: ownerId, productId }, data: {
      batchNumber: nearest?.batchNumber ?? null, expiryDate: nearest?.expiryDate ?? null,
    } });
  }

  static async deductInventoryFefo(tx: Prisma.TransactionClient, ownerId: string, productId: string, baseQtyToDeduct: number) {
    toBaseQuantity(baseQtyToDeduct, 1);
    const empty = { totalDeducted: 0, weightedBaseCost: null, consumedBatches: [] as ConsumedBatch[] };
    if (!baseQtyToDeduct) return empty;
    await lockScope(tx, 'batch:' + ownerId + ':' + productId);
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT batch_id AS id FROM inventory_batches
      WHERE owner_id = ${ownerId} AND product_id = ${productId} AND is_active = true AND remaining_base_qty > 0
      ORDER BY expiry_date ASC NULLS LAST, created_at ASC, batch_id ASC FOR UPDATE`;
    if (!locked.length && !await tx.inventoryBatch.count({ where: { ownerId, productId } })) return empty;
    const batches = await tx.inventoryBatch.findMany({
      where: { id: { in: locked.map((row) => row.id) }, OR: [{ expiryDate: null }, { expiryDate: { gte: currentDay() } }] },
      orderBy: lotOrder,
    });
    if (batches.reduce((sum, batch) => sum + batch.remainingBaseQty, 0) < baseQtyToDeduct) {
      throw new AppError(AppErrorCode.STOCK_EXHAUSTED, 'Insufficient unexpired batch stock for this product', 409);
    }
    let remaining = baseQtyToDeduct;
    let cost = new Prisma.Decimal(0);
    let hasMissingCost = false;
    const consumedBatches: ConsumedBatch[] = [];
    for (const batch of batches) {
      if (!remaining) break;
      const deducted = Math.min(remaining, batch.remainingBaseQty);
      const left = batch.remainingBaseQty - deducted;
      await tx.inventoryBatch.update({ where: { id: batch.id }, data: { remainingBaseQty: left, isActive: left > 0 } });
      remaining -= deducted;
      if (batch.costPrice === null) hasMissingCost = true;
      else cost = cost.plus(batch.costPrice.mul(deducted));
      consumedBatches.push(this.toConsumedBatch(batch, deducted));
    }
    return { totalDeducted: baseQtyToDeduct, weightedBaseCost: hasMissingCost ? null : cost.div(baseQtyToDeduct).toDecimalPlaces(2).toNumber(), consumedBatches };
  }

  private static toConsumedBatch(batch: InventoryBatch, deductedBaseQty: number): ConsumedBatch {
    return { batchId: batch.id, batchNumber: batch.batchNumber, mrp: batch.mrp,
      costPrice: batch.costPrice, expiryDate: batch.expiryDate, deductedBaseQty };
  }
}
