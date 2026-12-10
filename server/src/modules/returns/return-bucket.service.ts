import { Prisma, ReturnBucketStatus } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../db';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { UnitBatchService } from '../inventory/unit-batch.service';
import { LedgerService } from '../ledger/ledger.service';
import { bucketQuerySchema, bucketSettleSchema, bucketStatusSchema, returnItemSchema, returnMonth } from './return-bucket.validation';

const unsettled = new Set<ReturnBucketStatus>(['open_in_bucket', 'pickup_scheduled', 'picked_up']);
const shelfReasons = new Set(['near_expiry', 'expired', 'defective']);
const conflict = (message: string) => new AppError(AppErrorCode.CONFLICT, message, 409);

async function notify(tx: Prisma.TransactionClient, tenantId: string, message: string, referenceId: string) {
  await tx.notification.create({ data: { userId: tenantId, notificationType: 'return_bucket', title: 'Monthly returns',
    message, referenceId, referenceType: 'return_bucket', actionUrl: '/returns' } });
}

async function lockItems(tx: Prisma.TransactionClient, ownerId: string, ids: string[], retailerId?: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT return_item_id AS id FROM return_bucket_items
    WHERE wholesaler_id = ${ownerId} AND return_item_id IN (${Prisma.join(ids)})
      AND (${retailerId ?? null}::text IS NULL OR retailer_id = ${retailerId ?? null})
    ORDER BY return_item_id FOR UPDATE`;
  if (rows.length !== ids.length) throw new AppError(AppErrorCode.NOT_FOUND, 'One or more return items were not found', 404);
  return tx.returnBucketItem.findMany({ where: { wholesalerId: ownerId, id: { in: ids } } });
}

export class ReturnBucketService {
  static add(retailerId: string, input: z.infer<typeof returnItemSchema>) {
    if (new Prisma.Decimal(input.unitPrice).mul(input.quantityBaseUnits).gt('9999999999.99')) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Return value exceeds the supported amount', 400);
    }
    return prisma.$transaction(async (tx) => {
      const connection = await tx.retailerWholesalerConnection.findFirst({
        where: { retailerId, wholesalerId: input.wholesalerId, connectionStatus: 'active' },
      });
      if (!connection) throw new AppError(AppErrorCode.NOT_FOUND, 'Active supplier relationship not found', 404);
      if (input.orderId) {
        const [orderLock] = await tx.$queryRaw<{ order_id: string }[]>`
          SELECT order_id FROM orders WHERE order_id = ${input.orderId} AND retailer_id = ${retailerId}
          AND wholesaler_id = ${input.wholesalerId} FOR UPDATE`;
        const order = orderLock && await tx.order.findFirst({
          where: { id: input.orderId, retailerId, wholesalerId: input.wholesalerId, orderItems: { some: { productId: input.productId } } },
        });
        if (!order) throw new AppError(AppErrorCode.NOT_FOUND, 'Product is not on this order', 404);
        if (await tx.returnBucketItem.findFirst({ where: {
          orderId: order.id, productId: input.productId, creditNoteId: { not: null },
        } })) throw conflict('This order line already has a delivery credit');
      }
      const product = await tx.product.findFirst({ where: { id: input.productId, OR: [
        { retailerInventory: { some: { retailerId } } },
        { wholesalerProducts: { some: { wholesalerId: input.wholesalerId } } },
      ] } });
      if (!product) throw new AppError(AppErrorCode.NOT_FOUND, 'Product is unavailable for this return', 404);

      const lots: Array<{ quantity: number; batchNumber: string | null; expiryDate: Date | null }> = [];
      let remaining = input.quantityBaseUnits;
      const expiryDate = input.expiryDate ? new Date(input.expiryDate + 'T00:00:00Z') : null;
      if (shelfReasons.has(input.reason)) {
        await UnitBatchService.lockInventoryBatches(tx, retailerId, input.productId);
        const inventoryKey = { retailerId, productId: input.productId };
        const inventory = await tx.retailerInventory.updateMany({ where: { ...inventoryKey, currentStock: { gte: remaining } },
          data: { currentStock: { decrement: remaining }, version: { increment: 1 } } });
        if (!inventory.count) throw conflict('There is not enough stock to move into this return bucket');
        const batches = await tx.inventoryBatch.findMany({ where: {
          ownerId: retailerId, productId: input.productId, isActive: true, remainingBaseQty: { gt: 0 },
          id: input.batchId, batchNumber: !input.batchId ? input.batchNumber : undefined,
        }, orderBy: [{ expiryDate: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }] });
        for (const batch of batches) {
          if (!remaining) break;
          const quantity = Math.min(remaining, batch.remainingBaseQty);
          const updated = await tx.inventoryBatch.updateMany({ where: { id: batch.id, ownerId: retailerId, remainingBaseQty: batch.remainingBaseQty },
            data: { remainingBaseQty: { decrement: quantity }, isActive: batch.remainingBaseQty > quantity } });
          if (!updated.count) throw conflict('Batch stock changed. Refresh and try again.');
          lots.push({ quantity, batchNumber: batch.batchNumber, expiryDate: batch.expiryDate });
          remaining -= quantity;
        }
        if (remaining && (input.batchId || batches.length || await tx.inventoryBatch.count({
          where: { ownerId: retailerId, productId: input.productId, isActive: true, remainingBaseQty: { gt: 0 } },
        }))) throw conflict('There is not enough stock in the selected batch');
      }
      if (remaining) lots.push({ quantity: remaining, batchNumber: input.batchNumber ?? null, expiryDate });
      const items = [];
      for (const lot of lots) {
        items.push(await tx.returnBucketItem.create({ data: {
          retailerId, wholesalerId: connection.wholesalerId, productId: product.id, orderId: input.orderId,
          batchNumber: lot.batchNumber, expiryDate: lot.expiryDate, quantityBaseUnits: lot.quantity,
          unitPrice: input.unitPrice, totalValue: new Prisma.Decimal(input.unitPrice).mul(lot.quantity).toDecimalPlaces(2),
          reason: input.reason, proofImageUrl: input.proofImageUrl, batchMonth: input.batchMonth ?? returnMonth(),
        } }));
      }
      await notify(tx, connection.wholesalerId, `${input.quantityBaseUnits} pieces of ${product.productName} were added to the return bucket.`, items[0].id);
      return items[0];
    });
  }

  static async list(tenantId: string, query: z.infer<typeof bucketQuerySchema>) {
    const items = await prisma.returnBucketItem.findMany({
      where: { OR: [
        { retailerId: tenantId, wholesalerId: query.partnerId },
        { wholesalerId: tenantId, retailerId: query.partnerId },
      ], batchMonth: query.batchMonth ?? returnMonth(), status: query.status },
      include: { product: { select: { productName: true } }, retailer: { select: { businessName: true, fullName: true } },
        wholesaler: { select: { businessName: true, fullName: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
    const groups = new Map<string, { partnerId: string; batchMonth: string; openItemCount: number; pickupScheduledCount: number;
      openTotalValue: Prisma.Decimal; settledTotalValue: Prisma.Decimal }>();
    for (const item of items) {
      const partnerId = item.retailerId === tenantId ? item.wholesalerId : item.retailerId;
      const groupKey = `${partnerId}:${item.batchMonth}`;
      const group = groups.get(groupKey) ?? { partnerId, batchMonth: item.batchMonth, openItemCount: 0, pickupScheduledCount: 0,
        openTotalValue: new Prisma.Decimal(0), settledTotalValue: new Prisma.Decimal(0) };
      if (unsettled.has(item.status)) {
        group.openItemCount++;
        group.openTotalValue = group.openTotalValue.plus(item.totalValue);
      }
      if (item.status === 'pickup_scheduled') group.pickupScheduledCount++;
      if (item.status === 'settled_in_khata') group.settledTotalValue = group.settledTotalValue.plus(item.totalValue);
      groups.set(groupKey, group);
    }
    return { items, summary: [...groups.values()] };
  }

  static async options(tenantId: string) {
    const [connections, inventory, batches] = await Promise.all([
      prisma.retailerWholesalerConnection.findMany({ where: { connectionStatus: 'active', OR: [{ retailerId: tenantId }, { wholesalerId: tenantId }] },
        select: { retailer: { select: { id: true, businessName: true, fullName: true } }, wholesaler: { select: { id: true, businessName: true, fullName: true } } } }),
      prisma.retailerInventory.findMany({ where: { retailerId: tenantId },
        select: { productId: true, currentStock: true, costPrice: true, product: { select: { productName: true } } },
        orderBy: { product: { productName: 'asc' } }, take: 500 }),
      prisma.inventoryBatch.findMany({ where: { ownerId: tenantId, isActive: true, remainingBaseQty: { gt: 0 } },
        select: { id: true, productId: true, batchNumber: true, expiryDate: true, remainingBaseQty: true, costPrice: true, sourceOrderId: true } }),
    ]);
    const orderIds = [...new Set(batches.flatMap((batch) => batch.sourceOrderId ? [batch.sourceOrderId] : []))];
    const purchases = await prisma.order.findMany({ where: { id: { in: orderIds }, retailerId: tenantId },
      select: { id: true, wholesalerId: true } });
    const suppliers = new Map(purchases.map((order) => [order.id, order.wholesalerId]));
    return { partners: connections.map(({ retailer, wholesaler }) => {
      const amBuyer = retailer.id === tenantId;
      const partner = amBuyer ? wholesaler : retailer;
      return { id: partner.id, name: partner.businessName || partner.fullName, isSupplier: amBuyer };
    }), inventory, batches: batches.map(({ sourceOrderId, ...batch }) => ({ ...batch, supplierId: suppliers.get(sourceOrderId ?? '') ?? null })) };
  }

  static changeStatus(wholesalerId: string, input: z.infer<typeof bucketStatusSchema>) {
    return prisma.$transaction(async (tx) => {
      const items = await lockItems(tx, wholesalerId, input.itemIds);
      const from: Record<typeof input.status, ReturnBucketStatus[]> = {
        pickup_scheduled: ['open_in_bucket'], picked_up: ['pickup_scheduled'], rejected: ['open_in_bucket', 'pickup_scheduled', 'picked_up'],
      };
      if (items.some((item) => item.creditNoteId || !from[input.status].includes(item.status))) throw conflict('Return items cannot move to that status');
      await tx.returnBucketItem.updateMany({ where: { wholesalerId, id: { in: input.itemIds } }, data: { status: input.status } });
      for (const buyer of new Set(items.map((item) => item.retailerId))) {
        await notify(tx, buyer, `Your return status: ${input.status.replaceAll('_', ' ')}.`, items.find((item) => item.retailerId === buyer)!.id);
      }
      return { updatedCount: items.length };
    });
  }

  static settle(wholesalerId: string, input: z.infer<typeof bucketSettleSchema>) {
    return prisma.$transaction(async (tx) => {
      const items = await lockItems(tx, wholesalerId, input.itemIds, input.retailerId);
      if (items.some((item) => item.creditNoteId || !unsettled.has(item.status))) throw conflict('A selected return is already credited or unavailable');
      if (new Set(items.map((item) => item.batchMonth)).size !== 1) throw conflict('Settle a single return month at a time');
      const connection = await tx.retailerWholesalerConnection.findFirst({ where: { retailerId: input.retailerId, wholesalerId } });
      if (!connection) throw conflict('Trading relationship is no longer available');
      const amount = items.reduce((sum, item) => sum.plus(item.totalValue), new Prisma.Decimal(0));
      const balance = await LedgerService.postRelationshipAdjustment(tx, {
        retailerId: input.retailerId, wholesalerId, connectionId: connection.id, actorId: wholesalerId,
        sourceEventKey: `return_bucket_settle:${input.idempotencyKey}`, amount, kind: 'return_credit', notes: input.notes,
      });
      await tx.returnBucketItem.updateMany({ where: { wholesalerId, id: { in: input.itemIds } },
        data: { status: 'settled_in_khata', settledAt: new Date() } });
      await notify(tx, input.retailerId, `₹${amount.toFixed(2)} in returns was settled in your Khata.`, items[0].id);
      return { settledCount: items.length, totalSettleAmount: amount.toNumber(), ledgerBalanceAfter: balance.toNumber(), settledItemIds: input.itemIds };
    });
  }
}
