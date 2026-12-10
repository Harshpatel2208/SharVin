import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { prisma } from '../../db';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { Logger } from '../../utils/logger';
import { addToCartSchema } from '../cart/cart.validation';
import { CartService } from '../cart/cart.service';
import { UnitBatchService } from '../inventory/unit-batch.service';
import { PosService } from '../pos/pos.service';
import { createSaleSchema } from '../pos/pos.validation';
import { SubscriptionService } from '../subscriptions/subscription.service';
import { NetworkService } from '../wholesaler/network.service';
import { stockAdjustSchema, SyncBatch, syncCartUpdateSchema, SyncEvent } from './sync.validation';

type Actor = NonNullable<AuthenticatedRequest['user']>;
type Result = {
  clientEventId: string; status: 'applied' | 'duplicate' | 'conflict';
  result?: Prisma.JsonValue; errorMessage?: string; errorCode?: string;
};
const has = (actor: Actor, permission: string) => actor.permissions?.some((value) => value === '*' || value === permission);

function permitted(actor: Actor, eventType: string) {
  if (eventType === 'pos_sale') return actor.userType === 'retailer' && has(actor, 'pos.sell');
  if (eventType === 'stock_adjust') return has(actor, 'inventory.manage');
  return ['cart_add_item', 'cart_update_qty'].includes(eventType) && actor.canBuy && has(actor, 'orders.manage');
}

async function lockEvent(tx: Prisma.TransactionClient, key: string) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${'sync:event:' + key}, 0))`;
}

async function adjustStock(tx: Prisma.TransactionClient, tenantId: string, data: ReturnType<typeof stockAdjustSchema.parse>, eventId: string) {
  const { productId, deltaBaseUnits } = data;
  await UnitBatchService.lockInventoryBatches(tx, tenantId, productId);
  const [row] = await tx.$queryRaw<{ id: string; quantity: number }[]>`
    SELECT inventory_id AS id, current_stock AS quantity FROM retailer_inventory
    WHERE retailer_id = ${tenantId} AND product_id = ${productId} FOR UPDATE`;
  if (!row) throw new AppError(AppErrorCode.NOT_FOUND, 'This item is not in your shop inventory', 404);
  const currentStock = row.quantity + deltaBaseUnits;
  if (currentStock < 0 || currentStock > 2_147_483_647) {
    throw new AppError(AppErrorCode.CONFLICT, 'That stock adjustment would exceed the available quantity or stock range', 409);
  }
  if (deltaBaseUnits < 0) await UnitBatchService.deductInventoryFefo(tx, tenantId, productId, -deltaBaseUnits);
  else if (await tx.inventoryBatch.count({ where: { ownerId: tenantId, productId } })) {
    const inventory = await tx.retailerInventory.findUniqueOrThrow({ where: { id: row.id }, select: { costPrice: true } });
    await tx.inventoryBatch.create({ data: {
      ownerId: tenantId, productId, batchNumber: `SYNC-${eventId}`, costPrice: inventory.costPrice,
      receivedBaseQty: deltaBaseUnits, remainingBaseQty: deltaBaseUnits,
    } });
  }
  const record = await tx.retailerInventory.update({
    where: { id: row.id, retailerId: tenantId }, data: { currentStock, version: { increment: 1 } },
    select: { productId: true, currentStock: true, version: true },
  });
  return { ...record, deltaBaseUnits, ...(data.reason && { reason: data.reason }) };
}

async function apply(tx: Prisma.TransactionClient, actor: Actor, event: SyncEvent): Promise<Prisma.InputJsonObject> {
  const tenantId = actor.tenantId;
  switch (event.eventType) {
    case 'pos_sale': {
      const sale = await PosService.recordSale(tenantId,
        createSaleSchema.parse({ ...event.payload, clientEventId: event.clientEventId }), tx);
      return { saleId: sale.saleId, billNumber: sale.billNumber, publicBillToken: sale.publicBillToken,
        totalAmount: sale.totalAmount, discountAmount: sale.discountAmount, taxAmount: sale.taxAmount, netAmount: sale.netAmount,
        cgstAmount: sale.cgstAmount, sgstAmount: sale.sgstAmount, saleDate: sale.saleDate.toISOString(),
      };
    }
    case 'cart_add_item': {
      const item = await CartService.addItemToCart(tenantId, addToCartSchema.parse(event.payload), tx);
      return { orderId: item.orderId, orderItemId: item.orderItemId, quantity: item.quantity };
    }
    case 'cart_update_qty': {
      const { orderItemId, quantity } = syncCartUpdateSchema.parse(event.payload);
      const item = await CartService.updateItemQuantity(tenantId, orderItemId, quantity, tx);
      return { orderId: item.orderId, orderItemId, quantity, deleted: item.deleted };
    }
    case 'stock_adjust': return adjustStock(tx, tenantId, stockAdjustSchema.parse(event.payload), event.clientEventId);
  }
}

function conflictFor(error: unknown) {
  if (error instanceof AppError) return {
    errorMessage: error.message, errorCode: typeof error.details?.code === 'string' ? error.details.code : error.code,
  };
  if (error instanceof ZodError) return { errorMessage: error.issues[0]?.message ?? 'Invalid offline action', errorCode: 'BAD_REQUEST' };
  if (error instanceof Prisma.PrismaClientKnownRequestError && ['P2002', 'P2025', 'P2034'].includes(error.code)) {
    return { errorMessage: 'The record changed while this action was syncing. Refresh and retry.', errorCode: 'CONFLICT' };
  }
  return { errorMessage: 'This action could not sync. Please retry shortly.', errorCode: 'TEMPORARY_ERROR' };
}

function duplicate(event: SyncEvent, row: { eventType: string; payload: Prisma.JsonValue }, actor: Actor): Result {
  if (row.eventType !== event.eventType || !permitted(actor, row.eventType)) {
    throw new AppError(AppErrorCode.FORBIDDEN, 'You cannot access this saved action', 403);
  }
  return { clientEventId: event.clientEventId, status: 'duplicate', result: row.payload };
}

async function processEvent(actor: Actor, deviceId: string, event: SyncEvent, preparePos: () => Promise<unknown>): Promise<Result> {
  const tenantId = actor.tenantId;
  const key = `${tenantId}:${event.clientEventId}`;
  const where = { clientEventId: key, tenantId };
  const identity = { deviceId, eventType: event.eventType, clientTimestamp: new Date(event.clientTimestamp) };
  try {
    if (!permitted(actor, event.eventType)) throw new AppError(AppErrorCode.FORBIDDEN, 'You do not have permission to sync this action', 403);
    if (event.eventType === 'pos_sale') {
      // POS checks the plan and monthly quota again inside the same transaction as the bill.
      await preparePos();
    }
    return await prisma.$transaction(async (tx) => {
      await lockEvent(tx, key);
      const prior = await tx.syncOutboxLog.findUnique({ where });
      if (prior?.status === 'applied') return duplicate(event, prior, actor);
      const result = await apply(tx, actor, event);
      const data = { ...identity, status: 'applied', payload: result, errorMessage: null, processedAt: new Date() };
      const saved = await tx.syncOutboxLog.upsert({ where, create: { tenantId, clientEventId: key, ...data }, update: data,
        select: { payload: true } });
      return { clientEventId: event.clientEventId, status: 'applied', result: saved.payload };
    }, { timeout: 15_000 });
  } catch (error) {
    const failure = conflictFor(error);
    if (failure.errorCode === 'TEMPORARY_ERROR') Logger.warn('Offline action did not apply', { tenantId, eventType: event.eventType });
    try {
      return await prisma.$transaction(async (tx) => {
        await lockEvent(tx, key);
        const prior = await tx.syncOutboxLog.findUnique({ where });
        if (prior?.status === 'applied') {
          if (prior.eventType === event.eventType && permitted(actor, prior.eventType)) return duplicate(event, prior, actor);
        } else {
          const data = { ...identity, status: 'conflict', payload: { errorCode: failure.errorCode },
            errorMessage: failure.errorMessage, processedAt: new Date() };
          await tx.syncOutboxLog.upsert({ where, create: { tenantId, clientEventId: key, ...data }, update: data });
        }
        return { clientEventId: event.clientEventId, status: 'conflict', ...failure };
      });
    } catch {
      Logger.warn('Could not record offline conflict', { tenantId, eventType: event.eventType });
      return { clientEventId: event.clientEventId, status: 'conflict', ...failure };
    }
  }
}

export class SyncService {
  static async batch(actor: Actor, batch: SyncBatch) {
    const ordered = [...batch.events].sort((a, b) => Date.parse(a.clientTimestamp) - Date.parse(b.clientTimestamp));
    const results: Result[] = [];
    let summary: Promise<unknown> | undefined;
    const preparePos = () => summary ??= SubscriptionService.getSubscriptionSummary(actor.tenantId);
    for (const event of ordered) results.push(await processEvent(actor, batch.deviceId, event, preparePos));
    return { serverTimestamp: new Date(), processedCount: results.length,
      appliedCount: results.filter((row) => row.status === 'applied').length,
      duplicateCount: results.filter((row) => row.status === 'duplicate').length,
      conflictCount: results.filter((row) => row.status === 'conflict').length, results };
  }

  static async snapshot(actor: Actor) {
    const [posProducts, partners] = await Promise.all([
      actor.userType === 'retailer' && (has(actor, 'pos.read') || has(actor, 'pos.sell')) ? PosService.searchProducts(actor.tenantId) : [],
      actor.canBuy && (has(actor, 'orders.read') || has(actor, 'orders.manage')) ? NetworkService.getPartners(actor.tenantId) : undefined,
    ]);
    return { serverTimestamp: new Date(), tenantId: actor.tenantId, userType: actor.userType, posProducts,
      connectedSuppliers: partners?.suppliers ?? [] };
  }

  static async status(actor: Actor) {
    const tenantId = actor.tenantId;
    const [rows, counts] = await Promise.all([
      prisma.syncOutboxLog.findMany({ where: { tenantId }, take: 25, orderBy: [{ processedAt: 'desc' }, { id: 'asc' }] }),
      prisma.syncOutboxLog.groupBy({ by: ['status'], where: { tenantId }, _count: { _all: true } }),
    ]);
    return {
      appliedCount: counts.find((row) => row.status === 'applied')?._count._all ?? 0,
      conflictCount: counts.find((row) => row.status === 'conflict')?._count._all ?? 0,
      events: rows.map(({ clientEventId, ...row }) => ({
        ...row, clientEventId: clientEventId.startsWith(tenantId + ':') ? clientEventId.slice(tenantId.length + 1) : clientEventId,
        payload: permitted(actor, row.eventType) ? row.payload : undefined,
      })),
    };
  }
}
