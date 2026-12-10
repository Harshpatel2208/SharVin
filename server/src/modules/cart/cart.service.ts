import { prisma } from '../../db';
import { transitionOrderLifecycleInTransaction } from '../orders/order-lifecycle.service';
import { Prisma, ProductUnitTier, WholesalerProduct } from '@prisma/client';
import { AddToCartInput, AutoDraftInput, SubmitCartInput } from './cart.validation';
import { computeExpiryStatus } from '../wholesaler/wholesaler.service';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { snapshotUnitFactor, toBaseQuantity, UnitBatchService } from '../inventory/unit-batch.service';
import { randomBytes } from 'node:crypto';
import { repeatableOrders } from '../wholesaler/network.service';
import { InventoryService, ReorderPrediction, SupplierPackRecommendation } from '../inventory/inventory.service';

type DraftLine = {
  productId: string; unitTierId: string | null; quantity: number; baseUnitQuantity: number | null;
  quotedUnitPrice: Prisma.Decimal | null; id: string;
};
type DraftOffer = WholesalerProduct & { product: { productName: string; unitOfMeasure: string } };

function lockDraft(tx: Prisma.TransactionClient, buyerId: string, sellerId: string) {
  return tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${'wholesale-cart:' + buyerId + ':' + sellerId}, 0))`;
}

function findDraft(tx: Prisma.TransactionClient, retailerId: string, wholesalerId: string) {
  return tx.order.findFirst({ where: { retailerId, wholesalerId, orderStatus: 'negotiating', lifecycleStatus: 'draft' },
    include: { orderItems: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
}

async function requirePair(tx: Prisma.TransactionClient, retailerId: string, wholesalerId: string) {
  const connection = await tx.retailerWholesalerConnection.findFirst({
    where: { retailerId, wholesalerId, connectionStatus: 'active', wholesaler: { isActive: true } },
    include: { wholesaler: { select: { businessName: true, fullName: true } } },
  });
  if (!connection) throw new AppError(AppErrorCode.FORBIDDEN, 'No active connection found with this wholesale supplier', 403);
  return connection;
}

function createDraft(tx: Prisma.TransactionClient, retailerId: string, wholesalerId: string, connectionId: string) {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const orderNumber = `ORD-${date}-${randomBytes(6).toString('hex').toUpperCase()}`;
  return tx.order.create({ data: { retailerId, wholesalerId, connectionId, orderNumber,
    orderStatus: 'negotiating', lifecycleStatus: 'draft' }, include: { orderItems: true } });
}

function totalDraftStock(lines: DraftLine[], productId: string) {
  return lines.reduce((sum, line) => sum + (line.productId === productId ? line.baseUnitQuantity ?? line.quantity : 0), 0);
}

async function writeDraftLine(tx: Prisma.TransactionClient, orderId: string, lines: DraftLine[], offer: DraftOffer,
  tier: ProductUnitTier | undefined, quantityAdded: number, reprice: boolean) {
  const existing = lines.find((line) => line.productId === offer.productId && line.unitTierId === (tier?.id ?? null));
  const factor = tier?.conversionFactor ?? 1;
  const price = (!reprice && existing?.quotedUnitPrice) || tier?.wholesalePrice || offer.basePrice.mul(factor);
  const quantity = (existing?.quantity ?? 0) + quantityAdded;
  const baseUnitQuantity = toBaseQuantity(quantity, factor);
  const data = {
    wholesalerProductId: offer.id, quantity, baseUnitQuantity, unitTierId: tier?.id ?? null,
    unitName: tier?.tierName ?? offer.product.unitOfMeasure, quotedUnitPrice: price, lineTotal: price.mul(quantity),
    batchNumber: offer.batchNumber, expiryDate: offer.expiryDate,
  };
  const line = existing ? await tx.orderItem.update({ where: { id: existing.id }, data })
    : await tx.orderItem.create({ data: { ...data, orderId, productId: offer.productId } });
  if (existing) Object.assign(existing, line);
  else lines.push(line);
  return line;
}

async function refreshDraftSubtotal(tx: Prisma.TransactionClient, orderId: string) {
  const { _sum, _count } = await tx.orderItem.aggregate({ where: { orderId }, _sum: { lineTotal: true }, _count: true });
  const subtotal = _sum.lineTotal ?? new Prisma.Decimal(0);
  await tx.order.update({ where: { id: orderId }, data: { subtotal } });
  return { subtotal: subtotal.toNumber(), lineCount: _count };
}

function rememberSupplier(tx: Prisma.TransactionClient, retailerId: string, productId: string, wholesalerId: string) {
  return tx.retailerInventory.updateMany({ where: { retailerId, productId, preferredWholesalerId: null },
    data: { preferredWholesalerId: wholesalerId } });
}

function draftItem(order: { orderNumber: string; wholesalerId: string }, offer: DraftOffer,
  tier: ProductUnitTier | undefined, quantity: number, unitPrice: number) {
  return {
    productId: offer.productId, productName: offer.product.productName, wholesalerId: order.wholesalerId,
    quantity, baseUnitQuantity: toBaseQuantity(quantity, tier?.conversionFactor ?? 1), unitTierId: tier?.id ?? null,
    unitName: tier?.tierName ?? offer.product.unitOfMeasure, unitPrice, orderNumber: order.orderNumber,
  };
}

export class CartService {
  /**
   * Retrieve all active supplier-isolated wholesale carts for a retailer.
   */
  static async getRetailerCarts(retailerId: string) {
    let orders: any[] = [];
    try {
      orders = await prisma.order.findMany({
        where: {
          retailerId,
          orderStatus: 'negotiating', // draft cart status
          lifecycleStatus: 'draft',
        },
        include: {
          wholesaler: {
            include: {
              wholesalerProfile: true,
            },
          },
          connection: true,
          orderItems: {
            include: {
              product: true,
              wholesalerProduct: true,
            },
            orderBy: {
              addedAt: 'asc',
            },
          },
        },
        orderBy: {
          updatedAt: 'desc',
        },
      });
    } catch (err) {
      throw err;
    }

    const carts = orders.map((order: any) => {
      let subtotal = new Prisma.Decimal(0);
      let totalQuantity = 0;
      const moqViolations: Array<{
        productName: string;
        currentQuantity: number;
        minimumOrderQuantity: number;
        deficit: number;
      }> = [];
  
      const formattedItems = order.orderItems.map((item: any) => {
        const factor = snapshotUnitFactor(item);
        const basePrice = item.quotedUnitPrice 
          ? new Prisma.Decimal(item.quotedUnitPrice) 
          : item.wholesalerProduct 
            ? new Prisma.Decimal(item.wholesalerProduct.basePrice) 
            : new Prisma.Decimal(0);
  
        const lineTotal = basePrice.mul(item.quantity);
        subtotal = subtotal.plus(lineTotal);
        totalQuantity += item.quantity;
  
        const moq = Math.ceil((item.wholesalerProduct?.minimumOrderQuantity ?? 1) / factor);
        const baseUnitQuantity = item.baseUnitQuantity ?? item.quantity;
        const isMoqSatisfied = item.quantity >= moq;
  
        if (!isMoqSatisfied) {
          moqViolations.push({
            productName: item.product.productName,
            currentQuantity: item.quantity,
            minimumOrderQuantity: moq,
            deficit: moq - item.quantity,
          });
        }
  
        const rawExpiry = item.expiryDate || item.wholesalerProduct?.expiryDate;
        const expiryStatus = computeExpiryStatus(rawExpiry);
        const isOutOfStock = item.wholesalerProduct?.stockQuantity !== null && (item.wholesalerProduct?.stockQuantity ?? 0) <= 0;
  
        return {
          orderItemId: item.id,
          productId: item.productId,
          wholesalerProductId: item.wholesalerProductId,
          productName: item.product.productName,
          brandName: item.product.brandName,
          barcode: item.product.manufacturerBarcode || item.product.systemGeneratedBarcode,
          unitOfMeasure: item.product.unitOfMeasure,
          quantity: item.quantity,
          unitTierId: item.unitTierId,
          unitName: item.unitName,
          baseUnitQuantity,
          conversionFactor: factor,
          quotedUnitPrice: basePrice.toNumber(),
          lineTotal: lineTotal.toNumber(),
          minimumOrderQuantity: moq,
          isMoqSatisfied,
          stockAvailable: item.wholesalerProduct?.stockQuantity == null ? null : Math.floor(item.wholesalerProduct.stockQuantity / factor),
          isStockSufficient: item.wholesalerProduct?.stockQuantity === null || (item.wholesalerProduct?.stockQuantity ?? 0) >= baseUnitQuantity,
          isOutOfStock,
          batchNumber: item.batchNumber || item.wholesalerProduct?.batchNumber || null,
          expiryDate: rawExpiry ? new Date(rawExpiry).toISOString().slice(0, 10) : null,
          expiryStatus,
          isNearExpiryWarning: expiryStatus.isNearExpiryWarning,
          isNearExpiryClearance: expiryStatus.isNearExpiryClearance,
          addedAt: item.addedAt,
        };
      });
  
      const allMoqSatisfied = moqViolations.length === 0;
  
      return {
        orderId: order.id,
        orderNumber: order.orderNumber,
        orderStatus: order.orderStatus,
        wholesaler: {
          wholesalerId: order.wholesalerId,
          businessName: order.wholesaler.businessName,
          phoneNumber: order.wholesaler.phoneNumber,
          gstNumber: order.wholesaler.wholesalerProfile?.gstNumber || null,
          businessCategory: order.wholesaler.wholesalerProfile?.businessCategory || null,
        },
        connectionId: order.connectionId,
        items: formattedItems,
        summary: {
          totalItems: formattedItems.length,
          totalQuantity,
          subtotal: subtotal.toNumber(),
          allMoqSatisfied,
          canSubmit: formattedItems.length > 0 && allMoqSatisfied,
          moqViolations,
        },
        deliveryMethod: order.deliveryMethod,
        updatedAt: order.updatedAt,
      };
    });

    return {
      totalCarts: carts.length,
      carts,
    };
  }

  /**
   * Add a product to a specific wholesaler's draft cart (or increment quantity).
   */
  static async addItemToCart(retailerId: string, input: AddToCartInput, transaction?: Prisma.TransactionClient) {
    const add = async (tx: Prisma.TransactionClient) => {
      const { wholesalerId, productId } = input;
      await lockDraft(tx, retailerId, wholesalerId);
      const connection = await requirePair(tx, retailerId, wholesalerId);
      if (input.unitTierId) await UnitBatchService.lockUnitTiers(tx, wholesalerId);
      const offer = await tx.wholesalerProduct.findFirst({ where: { productId, wholesalerId, isActive: true }, include: { product: true } });
      if (!offer) throw new AppError(AppErrorCode.NOT_FOUND, 'Product not found in the supplier catalog', 404);
      const tier = input.unitTierId ? (await UnitBatchService.getOwnedUnitTiers(wholesalerId, [productId], tx))
        .find((entry) => entry.id === input.unitTierId) : undefined;
      if (input.unitTierId && !tier) throw new AppError(AppErrorCode.BAD_REQUEST, 'Invalid packing unit for this wholesaler product', 400);
      const factor = tier?.conversionFactor ?? 1;
      const order = await findDraft(tx, retailerId, wholesalerId) ?? await createDraft(tx, retailerId, wholesalerId, connection.id);
      if (offer.stockQuantity !== null && totalDraftStock(order.orderItems, productId) + toBaseQuantity(input.quantity, factor) > offer.stockQuantity) {
        throw new AppError(AppErrorCode.STOCK_EXHAUSTED, 'Insufficient catalog stock for this cart quantity', 409);
      }
      const line = await writeDraftLine(tx, order.id, order.orderItems, offer, tier, input.quantity, false);
      await rememberSupplier(tx, retailerId, productId, wholesalerId);
      const totals = await refreshDraftSubtotal(tx, order.id);
      const moq = Math.ceil(offer.minimumOrderQuantity / factor);
      return {
        orderId: order.id, orderNumber: order.orderNumber, wholesalerId,
        wholesalerName: connection.wholesaler.businessName || connection.wholesaler.fullName,
        orderItemId: line.id, productId, productName: offer.product.productName, quantity: line.quantity,
        unitTierId: line.unitTierId, unitName: line.unitName, baseUnitQuantity: line.baseUnitQuantity,
        conversionFactor: factor, unitPrice: Number(line.quotedUnitPrice), lineTotal: Number(line.lineTotal),
        minimumOrderQuantity: moq, isMoqSatisfied: line.quantity >= moq, cartSubtotal: totals.subtotal,
        totalItemsInCart: totals.lineCount,
      };
    };
    return transaction ? add(transaction) : prisma.$transaction(add);
  }

  static async repeatLastOrder(retailerId: string, wholesalerId: string) {
    return prisma.$transaction(async (tx) => {
      await lockDraft(tx, retailerId, wholesalerId);
      const connection = await requirePair(tx, retailerId, wholesalerId);
      await UnitBatchService.lockUnitTiers(tx, wholesalerId);
      const source = await tx.order.findFirst({
        where: repeatableOrders(retailerId, wholesalerId), orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: { orderItems: { include: { product: { select: { productName: true } } }, orderBy: [{ addedAt: 'asc' }, { id: 'asc' }] } },
      });
      if (!source) throw new AppError(AppErrorCode.NOT_FOUND, 'No previous order found with this supplier to repeat', 404);
      let order = await findDraft(tx, retailerId, wholesalerId);
      const productIds = [...new Set(source.orderItems.map((item) => item.productId))];
      const [offers, tiers] = await Promise.all([
        tx.wholesalerProduct.findMany({ where: { wholesalerId, productId: { in: productIds }, isActive: true }, include: { product: true } }),
        UnitBatchService.getOwnedUnitTiers(wholesalerId, productIds, tx),
      ]);
      const offerByProduct = new Map(offers.map((offer) => [offer.productId, offer]));
      const addedItems: ReturnType<typeof draftItem>[] = [];
      const skippedItems: { productId: string; productName: string; reason: 'out_of_stock' | 'discontinued' }[] = [];
      for (const item of source.orderItems) {
        const { productId } = item;
        const offer = offerByProduct.get(productId);
        const description = { productId, productName: item.product.productName };
        if (!offer) { skippedItems.push({ ...description, reason: 'discontinued' }); continue; }
        const productTiers = tiers.filter((tier) => tier.productId === productId);
        const tier = productTiers.find((entry) => entry.id === item.unitTierId)
          ?? productTiers.find((entry) => entry.tierName.toLowerCase() === item.unitName?.toLowerCase())
          ?? productTiers.find((entry) => entry.isBaseUnit);
        const factor = tier?.conversionFactor ?? 1;
        const quantity = Math.max(item.quantity, Math.ceil(Math.max(1, offer.minimumOrderQuantity) / factor));
        const requested = toBaseQuantity(quantity, factor);
        if (offer.stockQuantity !== null && totalDraftStock(order?.orderItems ?? [], productId) + requested > offer.stockQuantity) {
          skippedItems.push({ ...description, reason: 'out_of_stock' });
          continue;
        }
        order ??= await createDraft(tx, retailerId, wholesalerId, connection.id);
        const line = await writeDraftLine(tx, order.id, order.orderItems, offer, tier, quantity, true);
        await rememberSupplier(tx, retailerId, productId, wholesalerId);
        addedItems.push(draftItem(order, offer, tier, quantity, Number(line.quotedUnitPrice)));
      }
      return {
        orderId: order?.id ?? null, orderNumber: order?.orderNumber ?? null, sourceOrderNumber: source.orderNumber,
        addedItems, skippedItems, cartSubtotal: order ? (await refreshDraftSubtotal(tx, order.id)).subtotal : 0,
      };
    }, { timeout: 15_000 });
  }

  static async autoDraftLowStock(retailerId: string, input: AutoDraftInput) {
    const { predictions } = await InventoryService.getReorderPredictions(retailerId, { productIds: input.productIds, liveOnly: true });
    const eligible = input.productIds ? predictions : predictions.filter((item) =>
      item.urgencyLevel === 'CRITICAL' || item.urgencyLevel === 'HIGH' || item.currentStock <= item.lowStockThreshold);
    const selected = eligible.flatMap((item) => {
      const wholesalerId = Object.hasOwn(input.supplierOverrides ?? {}, item.productId) ? input.supplierOverrides![item.productId] : undefined;
      return wholesalerId ? [{ productId: item.productId, wholesalerId }] : [];
    });
    if (selected.length) {
      await prisma.$transaction(async (tx) => {
        const suppliers = [...new Set(selected.map((entry) => entry.wholesalerId))];
        const pairs = await tx.retailerWholesalerConnection.findMany({
          where: { retailerId, wholesalerId: { in: suppliers }, connectionStatus: 'active', wholesaler: { isActive: true } },
          select: { wholesalerId: true },
        });
        if (pairs.length !== suppliers.length) throw new AppError(AppErrorCode.FORBIDDEN, 'Choose an active paired supplier', 403);
        for (const entry of selected.sort((a, b) => a.productId.localeCompare(b.productId))) {
          await tx.retailerInventory.updateMany({ where: { retailerId, productId: entry.productId },
            data: { preferredWholesalerId: entry.wholesalerId } });
        }
      });
    }
    const overrides = new Map(selected.map((entry) => [entry.productId, entry.wholesalerId]));
    type Choice = { productId: string; productName: string; availableSuppliers: SupplierPackRecommendation[] };
    const needsSupplierChoice: Choice[] = [];
    const unmatchedItems: { productId: string; productName: string; reason: string }[] = [];
    const addedItems: ReturnType<typeof draftItem>[] = [];
    const draftedCartsSummary: { orderId: string; orderNumber: string; wholesalerId: string; cartSubtotal: number; itemsAdded: number }[] = [];
    const groups = new Map<string, { item: ReorderPrediction; recommendation: SupplierPackRecommendation }[]>();
    for (const item of eligible) {
      const preferred = overrides.get(item.productId) ?? item.preferredWholesalerId;
      const { productId, productName, availableSuppliers } = item;
      const recommendation = availableSuppliers.find((entry) => entry.wholesalerId === preferred)
        ?? (availableSuppliers.length === 1 ? availableSuppliers[0] : undefined);
      if (!recommendation) {
        if (availableSuppliers.length > 1) needsSupplierChoice.push({ productId, productName, availableSuppliers });
        else unmatchedItems.push({ productId, productName, reason: 'no_available_supplier' });
        continue;
      }
      const group = groups.get(recommendation.wholesalerId) ?? [];
      group.push({ item, recommendation });
      groups.set(recommendation.wholesalerId, group);
    }
    for (const [wholesalerId, rows] of groups) {
      const result = await prisma.$transaction(async (tx) => {
        await lockDraft(tx, retailerId, wholesalerId);
        const connection = await requirePair(tx, retailerId, wholesalerId);
        await UnitBatchService.lockUnitTiers(tx, wholesalerId);
        let order = await findDraft(tx, retailerId, wholesalerId);
        const products = rows.map(({ item }) => item.productId);
        const [offers, tiers] = await Promise.all([
          tx.wholesalerProduct.findMany({ where: { wholesalerId, productId: { in: products }, isActive: true }, include: { product: true } }),
          UnitBatchService.getOwnedUnitTiers(wholesalerId, products, tx),
        ]);
        const byProduct = new Map(offers.map((offer) => [offer.productId, offer]));
        const additions: ReturnType<typeof draftItem>[] = [];
        const unmatched: typeof unmatchedItems = [];
        for (const { item, recommendation } of rows.sort((a, b) => a.item.productId.localeCompare(b.item.productId))) {
          const { productId, productName } = item;
          const offer = byProduct.get(productId);
          const tier = tiers.find((entry) => entry.id === recommendation.recommendedTierId && entry.productId === productId);
          const factor = tier?.conversionFactor ?? 1;
          const existingBase = totalDraftStock(order?.orderItems ?? [], productId);
          if (existingBase >= recommendation.totalBaseUnits) {
            await rememberSupplier(tx, retailerId, productId, wholesalerId);
            continue;
          }
          const currentLine = order?.orderItems.find((line) => line.productId === productId && line.unitTierId === (tier?.id ?? null));
          const quantity = Math.max(Math.ceil((recommendation.totalBaseUnits - existingBase) / factor),
            Math.ceil((offer?.minimumOrderQuantity ?? 1) / factor) - (currentLine?.quantity ?? 0));
          if (!offer || offer.stockQuantity === null || existingBase + quantity * factor > offer.stockQuantity ||
              (recommendation.recommendedTierId && (!tier || factor !== recommendation.conversionFactor))) {
            unmatched.push({ productId, productName, reason: 'supplier_stock_or_packing_changed' });
            continue;
          }
          order ??= await createDraft(tx, retailerId, wholesalerId, connection.id);
          const line = await writeDraftLine(tx, order.id, order.orderItems, offer, tier, quantity, true);
          await rememberSupplier(tx, retailerId, productId, wholesalerId);
          additions.push(draftItem(order, offer, tier, quantity, Number(line.quotedUnitPrice)));
        }
        const summary = order ? { orderId: order.id, orderNumber: order.orderNumber, wholesalerId,
          cartSubtotal: additions.length ? (await refreshDraftSubtotal(tx, order.id)).subtotal : Number(order.subtotal ?? 0),
          itemsAdded: additions.length } : null;
        return { additions, unmatched, summary };
      }, { timeout: 15_000 });
      addedItems.push(...result.additions);
      unmatchedItems.push(...result.unmatched);
      if (result.summary) draftedCartsSummary.push(result.summary);
    }
    return { draftedCartsSummary, addedItems, needsSupplierChoice, unmatchedItems };
  }
  
  /**
   * Update quantity of a line item in a wholesale cart.
   */
  static async updateItemQuantity(retailerId: string, orderItemId: string, quantity: number, transaction?: Prisma.TransactionClient) {
    const update = async (tx: Prisma.TransactionClient) => {
      const itemScope = { id: orderItemId, order: { retailerId, orderStatus: 'negotiating' as const, lifecycleStatus: 'draft' as const } };
      const itemReference = await tx.orderItem.findFirst({ where: itemScope, select: { order: { select: { wholesalerId: true } } } });
      if (!itemReference) throw new AppError(AppErrorCode.NOT_FOUND, 'Draft cart item not found', 404);
      await lockDraft(tx, retailerId, itemReference.order.wholesalerId);
      const orderItem = await tx.orderItem.findFirst({
        where: itemScope,
        include: {
          order: true,
          product: true,
          wholesalerProduct: true,
        },
      });
  
      if (!orderItem) throw new AppError(AppErrorCode.NOT_FOUND, 'Draft cart item not found', 404);
  
      if (quantity === 0) {
        // Delete item
        await tx.orderItem.delete({
          where: { id: orderItemId },
        });
  
        // Recalculate subtotal
        const remaining = await tx.orderItem.findMany({
          where: { orderId: orderItem.orderId },
        });
        const subtotal = remaining.reduce((acc, curr) => acc.plus(curr.lineTotal || 0), new Prisma.Decimal(0));
        await tx.order.update({
          where: { id: orderItem.orderId },
          data: { subtotal },
        });
  
        return {
          deleted: true,
          orderItemId,
          orderId: orderItem.orderId,
          remainingItemsCount: remaining.length,
          cartSubtotal: subtotal.toNumber(),
        };
      }
  
      // Update quantity
      const unitPrice = orderItem.quotedUnitPrice ? new Prisma.Decimal(orderItem.quotedUnitPrice) : new Prisma.Decimal(0);
      const lineTotal = unitPrice.mul(quantity);
      const factor = snapshotUnitFactor(orderItem);
  
      const updated = await tx.orderItem.update({
        where: { id: orderItemId },
        data: {
          quantity,
          baseUnitQuantity: toBaseQuantity(quantity, factor),
          lineTotal,
        },
      });
  
      // Recalculate subtotal
      const allItems = await tx.orderItem.findMany({
        where: { orderId: orderItem.orderId },
      });
      const subtotal = allItems.reduce((acc, curr) => acc.plus(curr.lineTotal || 0), new Prisma.Decimal(0));
      await tx.order.update({
        where: { id: orderItem.orderId },
        data: { subtotal },
      });
  
      const moq = Math.ceil((orderItem.wholesalerProduct?.minimumOrderQuantity ?? 1) / factor);
  
      return {
        deleted: false,
        orderItemId: updated.id,
        orderId: orderItem.orderId,
        quantity: updated.quantity,
        unitTierId: updated.unitTierId,
        unitName: updated.unitName,
        baseUnitQuantity: updated.baseUnitQuantity,
        conversionFactor: factor,
        unitPrice: unitPrice.toNumber(),
        lineTotal: lineTotal.toNumber(),
        minimumOrderQuantity: moq,
        isMoqSatisfied: updated.quantity >= moq,
        cartSubtotal: subtotal.toNumber(),
      };
    };
    return transaction ? update(transaction) : prisma.$transaction(update);
  }

  /**
   * Remove a line item from a wholesale cart.
   */
  static async removeItem(retailerId: string, orderItemId: string) {
    return this.updateItemQuantity(retailerId, orderItemId, 0);
  }

  /**
   * Clear all items from a wholesaler's draft cart.
   */
  static async clearCart(retailerId: string, wholesalerId: string) {
    return prisma.$transaction(async (tx) => {
      await lockDraft(tx, retailerId, wholesalerId);
      const order = await tx.order.findFirst({
        where: {
          retailerId,
          wholesalerId,
          orderStatus: 'negotiating',
          lifecycleStatus: 'draft',
        },
      });
  
      if (!order) {
        throw new Error('Draft cart not found for this wholesaler');
      }
  
      await tx.orderItem.deleteMany({
        where: { orderId: order.id },
      });
  
      await tx.order.update({
        where: { id: order.id },
        data: { subtotal: new Prisma.Decimal(0) },
      });
  
      return {
        success: true,
        orderId: order.id,
        message: 'Wholesale cart cleared',
      };
    });
  }
  
  /**
   * Submit draft cart for live bargaining & order processing.
   */
  static async submitCart(retailerId: string, wholesalerId: string, input: SubmitCartInput) {
    return prisma.$transaction(async (tx) => {
      await lockDraft(tx, retailerId, wholesalerId);
      const order = await tx.order.findFirst({
        where: {
          retailerId,
          wholesalerId,
          orderStatus: 'negotiating',
          lifecycleStatus: { in: ['draft', 'submitted'] },
        },
        orderBy: [{ lifecycleStatus: 'asc' }, { createdAt: 'desc' }],
        include: {
          wholesaler: true,
          orderItems: {
            include: {
              product: true,
              wholesalerProduct: true,
            },
          },
        },
      });
  
      if (!order || order.orderItems.length === 0) {
        throw new Error('Cannot submit an empty cart');
      }
  
      // Verify MOQs
      const moqFailures = [];
      for (const item of order.orderItems) {
        const moq = Math.ceil((item.wholesalerProduct?.minimumOrderQuantity ?? 1) / snapshotUnitFactor(item));
        if (item.quantity < moq) {
          moqFailures.push(
            `"${item.product.productName}" requires MOQ of ${moq} (currently ${item.quantity})`
          );
        }
      }
  
      if (moqFailures.length > 0) {
        throw new Error(`MOQ requirement not met: ${moqFailures.join('; ')}`);
      }
  
      const subtotal = order.orderItems.reduce((acc, curr) => acc.plus(curr.lineTotal || 0), new Prisma.Decimal(0));
  
      const updatedOrder = await tx.order.update({
        where: { id: order.id },
        data: {
          subtotal,
          deliveryMethod: input.deliveryMethod || null,
        },
      });

      if (order.lifecycleStatus === 'draft') {
        await transitionOrderLifecycleInTransaction(tx, {
          orderId: order.id,
          toStatus: 'submitted',
          actorUserId: retailerId,
          actorRole: 'retailer',
          reason: {
            code: 'retailer_submitted_cart',
            message: 'Retailer submitted the cart for wholesale negotiation',
          },
          expectedFromStatus: 'draft',
        });
      } else if (order.lifecycleStatus !== 'submitted') {
        throw new AppError(
          AppErrorCode.CONFLICT,
          `Order cannot be submitted from lifecycle status ${order.lifecycleStatus}`,
          409,
        );
      }
  
      return {
        success: true,
        orderId: updatedOrder.id,
        orderNumber: updatedOrder.orderNumber,
        wholesalerId: order.wholesalerId,
        wholesalerName: order.wholesaler.businessName,
        totalItems: order.orderItems.length,
        subtotal: subtotal.toNumber(),
        status: updatedOrder.orderStatus,
        lifecycleStatus: order.lifecycleStatus === 'draft' ? 'submitted' : order.lifecycleStatus,
        message: 'Wholesale cart verified and ready for live price bargaining',
      };
    });
  }
}
