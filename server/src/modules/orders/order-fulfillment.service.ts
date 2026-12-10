import { Order, Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { LedgerService } from '../ledger/ledger.service';
import { packFactor } from './fulfillment-quantities';

const conflict = (message: string) => new AppError(AppErrorCode.CONFLICT, message, 409);
export const tempoCancellationMessage = 'Tempo is already loaded. Please send a cancellation request in chat for wholesaler approval.';
const terminal = new Set(['delivered', 'partially_fulfilled', 'cancelled', 'rejected']);

async function lockOrder(tx: Prisma.TransactionClient, id: string, actorId: string, side: 'buyer' | 'seller') {
  const buyer = side === 'buyer' ? actorId : null;
  const seller = side === 'seller' ? actorId : null;
  const [lock] = await tx.$queryRaw<{ order_id: string }[]>`
    SELECT order_id FROM orders WHERE order_id = ${id}
    AND (${buyer}::text IS NULL OR retailer_id = ${buyer})
    AND (${seller}::text IS NULL OR wholesaler_id = ${seller}) FOR UPDATE`;
  if (!lock) throw new AppError(AppErrorCode.NOT_FOUND, 'Order not found', 404);
  return tx.order.findUniqueOrThrow({ where: { id }, include: {
    delivery: true, orderItems: { include: { stockReservation: true }, orderBy: [{ wholesalerProductId: 'asc' }, { id: 'asc' }] },
  } });
}

async function announce(tx: Prisma.TransactionClient, order: Order, actor: string, role: 'wholesaler' | 'retailer',
  type: string, message: string, details: Prisma.InputJsonObject = {}) {
  await tx.chatMessage.create({ data: { orderId: order.id, connectionId: order.connectionId, senderUserId: actor,
    senderUserType: role, messageType: 'system', messageText: message, fileAttachments: { type, ...details } } });
  await tx.notification.create({ data: {
    userId: role === 'wholesaler' ? order.retailerId : order.wholesalerId, notificationType: type,
    title: `Order ${order.orderNumber}`, message, referenceId: order.id, referenceType: 'order', actionUrl: `/orders?orderId=${order.id}`,
  } });
}

async function event(tx: Prisma.TransactionClient, order: Order, actor: string, actorRole: 'retailer' | 'wholesaler',
  code: string, message: string, toStatus = order.lifecycleStatus) {
  await tx.orderEvent.create({ data: { orderId: order.id, fromStatus: order.lifecycleStatus, toStatus,
    actorUserId: actor, actorRole, reason: { code, message } } });
}

async function restoreStock(tx: Prisma.TransactionClient, reservation: { id: string; quantity: number; wholesalerProductId: string },
  sellerId: string, requested: number, restock = true) {
  if (requested > reservation.quantity) throw conflict('Stock reservation no longer covers this backorder');
  if (restock) {
    const result = await tx.wholesalerProduct.updateMany({
      where: { id: reservation.wholesalerProductId, wholesalerId: sellerId, stockQuantity: { not: null } },
      data: { stockQuantity: { increment: requested }, version: { increment: 1 } },
    });
    if (!result.count) throw conflict('Reserved stock could not be restored');
  }
  await tx.wholesalerStockReservation.update({ where: { id: reservation.id },
    data: requested === reservation.quantity ? { status: 'released', releasedAt: new Date() }
      : { quantity: { decrement: requested } } });
}

type LockedOrder = Awaited<ReturnType<typeof lockOrder>>;
function isClosed(order: LockedOrder) {
  return terminal.has(order.lifecycleStatus) || ['delivered', 'cancelled', 'returned'].includes(order.orderStatus) ||
    Boolean(order.delivery?.deliveryOtpVerifiedAt);
}

async function cancel(tx: Prisma.TransactionClient, order: LockedOrder, actor: string, role: 'retailer' | 'wholesaler',
  reason: string, penalty: number, notes?: string) {
  if (isClosed(order)) throw conflict('This order can no longer be cancelled');
  const now = new Date();
  for (const line of order.orderItems) {
    if (line.stockReservation && line.stockReservation.status !== 'released') {
      await restoreStock(tx, line.stockReservation, order.wholesalerId, line.stockReservation.quantity);
    }
  }
  if (order.delivery) await tx.delivery.update({ where: { id: order.delivery.id },
    data: { deliveryStatus: 'returned', driverAccessToken: null, deliveryOtp: null, deliveryOtpEncrypted: null } });
  await tx.orderItem.updateMany({ where: { orderId: order.id, backorderStatus: { in: ['pending_buyer_decision', 'kept_for_next_dispatch'] } },
    data: { backorderStatus: 'cancelled' } });
  const updated = await tx.order.update({ where: { id: order.id }, data: {
    orderStatus: 'cancelled', lifecycleStatus: 'cancelled', cancellationStatus: 'approved',
    cancellationRequestedBy: order.retailerId, cancellationReason: reason, cancellationPenalty: penalty, cancelledAt: now,
  } });
  await LedgerService.releaseOrderCreditInTransaction(tx, order.id);
  await LedgerService.reverseCancelledOrderInTransaction(tx, { orderId: order.id, reason }, actor, true);
  if (penalty > 0) await LedgerService.postRelationshipAdjustment(tx, {
    retailerId: order.retailerId, wholesalerId: order.wholesalerId, connectionId: order.connectionId,
    orderId: order.id, actorId: actor, amount: new Prisma.Decimal(penalty), sourceEventKey: `cancel_penalty:${order.id}`,
    kind: 'cancel_penalty', notes: reason,
  });
  await event(tx, order, actor, role, 'order_cancelled', reason, 'cancelled');
  await announce(tx, order, actor, role, 'order_cancelled', penalty ? `Order cancelled with a ₹${penalty} Khata penalty.` : 'Order cancelled.',
    { penaltyAmount: penalty, reason, ...(notes ? { notes } : {}) });
  return updated;
}

export class OrderFulfillmentService {
  static tempoLoaded(id: string, actor: string) {
    return prisma.$transaction(async (tx) => {
      const order = await lockOrder(tx, id, actor, 'seller');
      if (isClosed(order)) throw conflict('This order cannot be loaded');
      if (order.tempoLoadedAt) return order;
      if (!['deal_locked', 'confirmed', 'packing', 'ready_for_dispatch'].includes(order.orderStatus)) throw conflict('Only a locked order can be loaded');
      const updated = await tx.order.update({ where: { id }, data: { tempoLoadedAt: new Date(), orderStatus: 'ready_for_dispatch' } });
      const message = 'Tempo loaded — order can no longer be self-cancelled';
      await event(tx, order, actor, 'wholesaler', 'tempo_loaded', message);
      await announce(tx, order, actor, 'wholesaler', 'tempo_loaded', message);
      return updated;
    });
  }

  static cancelBeforeLoading(id: string, actor: string, reason: string) {
    return prisma.$transaction(async (tx) => {
      const order = await lockOrder(tx, id, actor, 'buyer');
      if (isClosed(order)) throw conflict('This order can no longer be cancelled');
      if (order.tempoLoadedAt) throw conflict(tempoCancellationMessage);
      if (order.lifecycleStatus === 'dispatched' || order.delivery) throw conflict('This order has already dispatched');
      return cancel(tx, order, actor, 'retailer', reason, 0);
    });
  }

  static requestCancellation(id: string, actor: string, reason: string) {
    return prisma.$transaction(async (tx) => {
      const order = await lockOrder(tx, id, actor, 'buyer');
      if (!order.tempoLoadedAt || isClosed(order)) throw conflict('Cancellation requests require an active loaded order');
      if (order.cancellationStatus === 'pending') throw conflict('A cancellation request is already pending');
      if (order.orderItems.some((line) => line.backorderStatus === 'fulfilled')) throw conflict('A follow-up order already exists');
      const updated = await tx.order.update({ where: { id }, data: { cancellationRequestedBy: actor, cancellationReason: reason, cancellationStatus: 'pending' } });
      await announce(tx, order, actor, 'retailer', 'cancel_request', `Buyer requested cancellation: ${reason}`, { reason });
      return updated;
    });
  }

  static decideCancellation(id: string, actor: string, decision: 'approve' | 'reject', penalty: number, notes?: string) {
    return prisma.$transaction(async (tx) => {
      const order = await lockOrder(tx, id, actor, 'seller');
      if (order.cancellationStatus !== 'pending' || isClosed(order)) throw conflict('This order has no actionable cancellation request');
      if (decision === 'approve') return cancel(tx, order, actor, 'wholesaler', order.cancellationReason ?? 'Cancellation approved', penalty, notes);
      const updated = await tx.order.update({ where: { id }, data: { cancellationStatus: 'rejected' } });
      await announce(tx, order, actor, 'wholesaler', 'cancel_rejected', 'The wholesaler declined the cancellation request.', { notes: notes ?? '' });
      return updated;
    });
  }

  static decideBackorders(id: string, actor: string, decisions: Array<{ orderItemId: string; action: 'keep' | 'cancel' }>) {
    return prisma.$transaction(async (tx) => {
      const order = await lockOrder(tx, id, actor, 'buyer');
      if (order.orderStatus === 'cancelled' || order.cancellationStatus === 'pending') throw conflict('The order is cancelled or awaiting cancellation');
      const byId = new Map(decisions.map((decision) => [decision.orderItemId, decision.action]));
      const lines = order.orderItems.filter((line) => byId.has(line.id) && line.backorderStatus === 'pending_buyer_decision');
      if (lines.length !== decisions.length) throw conflict('Select distinct pending backorder items from this order');
      for (const line of lines) {
        const keep = byId.get(line.id) === 'keep';
        if (!keep && line.stockReservation && line.stockReservation.status !== 'released') {
          await restoreStock(tx, line.stockReservation, order.wholesalerId, line.backorderQuantity * packFactor(line));
        }
        await tx.orderItem.update({ where: { id: line.id }, data: { backorderStatus: keep ? 'kept_for_next_dispatch' : 'cancelled' } });
      }
      await announce(tx, order, actor, 'retailer', 'backorder_decision', 'The buyer updated their remaining packs.', { decisions });
      return { orderId: id, decisions };
    });
  }

  static createBackorder(id: string, actor: string) {
    return prisma.$transaction(async (tx) => {
      const order = await lockOrder(tx, id, actor, 'seller');
      if (order.orderStatus === 'cancelled' || order.cancellationStatus === 'pending') throw conflict('The order is cancelled or awaiting cancellation');
      const lines = order.orderItems.filter((line) => line.backorderStatus === 'kept_for_next_dispatch' && line.backorderQuantity > 0);
      if (!lines.length) throw conflict('There are no approved backorders to dispatch');
      const subtotal = lines.reduce((sum, line) =>
        sum.plus(new Prisma.Decimal(line.finalUnitPrice ?? line.quotedUnitPrice ?? 0).mul(line.backorderQuantity)), new Prisma.Decimal(0));
      const original = order.orderItems.reduce((sum, line) => sum.plus(new Prisma.Decimal(line.finalUnitPrice ?? line.quotedUnitPrice ?? 0).mul(line.quantity)), new Prisma.Decimal(0));
      if (original.lte(0) || subtotal.lte(0)) throw conflict('Backorders require an agreed price');
      const ratio = subtotal.div(original);
      const discountAmount = order.discountAmount.mul(ratio).toDecimalPlaces(2);
      const taxAmount = order.taxAmount.mul(ratio).toDecimalPlaces(2);
      let suffix = 1;
      while (await tx.order.findUnique({ where: { orderNumber: `${order.orderNumber}-BO${suffix}` }, select: { id: true } })) suffix++;
      const child = await tx.order.create({ data: {
        retailerId: order.retailerId, wholesalerId: actor, connectionId: order.connectionId,
        orderNumber: `${order.orderNumber}-BO${suffix}`, orderStatus: 'deal_locked', lifecycleStatus: 'accepted',
        subtotal, discountAmount, taxAmount, finalPrice: subtotal.minus(discountAmount).plus(taxAmount),
        isGstBill: order.isGstBill, deliveryMethod: order.deliveryMethod, finalPriceAcceptedAt: new Date(),
      } });
      const locked = await tx.chatMessage.findFirst({
        where: { orderId: order.id, messageType: 'system', fileAttachments: { path: ['type'], equals: 'deal_locked' } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { fileAttachments: true },
      });
      const priorBenefits = (locked?.fileAttachments as {
        schemeSummary?: { lineBenefitsByItemId?: Record<string, { discountAmount: number; freeBonusBaseUnits: number }> };
      } | null)?.schemeSummary?.lineBenefitsByItemId;
      const childBenefits: Record<string, { discountAmount: number; freeBonusBaseUnits: number }> = {};
      let discountRemaining = discountAmount;
      for (const line of lines) {
        const offerId = line.wholesalerProductId;
        if (!offerId) throw conflict('Backorder has no wholesale listing');
        const quantity = line.backorderQuantity * packFactor(line);
        const offer = await tx.wholesalerProduct.findFirst({ where: { id: offerId, wholesalerId: actor, productId: line.productId, isActive: true } });
        if (!offer || offer.stockQuantity === null) throw conflict('Backorder listing is no longer active');
        const reservation = line.stockReservation;
        if (reservation && reservation.status !== 'released') await restoreStock(tx, reservation, actor, quantity, false);
        else {
          const taken = await tx.wholesalerProduct.updateMany({ where: { id: offerId, wholesalerId: actor, stockQuantity: { gte: quantity } },
            data: { stockQuantity: { decrement: quantity }, version: { increment: 1 } } });
          if (!taken.count) throw conflict('Not enough stock for the backorder');
        }
        const childLine = await tx.orderItem.create({ data: {
          orderId: child.id, wholesalerProductId: offerId, productId: line.productId, quantity: line.backorderQuantity,
          baseUnitQuantity: quantity, finalUnitPrice: line.finalUnitPrice ?? line.quotedUnitPrice, quotedUnitPrice: line.quotedUnitPrice,
          unitTierId: line.unitTierId, unitName: line.unitName, batchNumber: line.batchNumber, expiryDate: line.expiryDate,
          lineTotal: new Prisma.Decimal(line.finalUnitPrice ?? line.quotedUnitPrice ?? 0).mul(line.backorderQuantity),
        } });
        await tx.wholesalerStockReservation.create({ data: { orderId: child.id, orderItemId: childLine.id, wholesalerProductId: offerId, quantity } });
        await tx.orderItem.update({ where: { id: line.id }, data: { backorderStatus: 'fulfilled' } });
        const priorBonus = priorBenefits?.[line.id]?.freeBonusBaseUnits ?? 0;
        const share = line === lines.at(-1) ? discountRemaining
          : Prisma.Decimal.min(discountRemaining, discountAmount.mul(childLine.lineTotal ?? 0).div(subtotal).toDecimalPlaces(2));
        discountRemaining = discountRemaining.minus(share);
        childBenefits[childLine.id] = {
          discountAmount: share.toNumber(),
          freeBonusBaseUnits: Number.isSafeInteger(priorBonus) && priorBonus > 0
            ? priorBonus - Math.floor(priorBonus * line.dispatchedQuantity / line.quantity) : 0,
        };
      }
      await tx.chatMessage.create({ data: { orderId: child.id, connectionId: child.connectionId, senderUserId: actor,
        senderUserType: 'wholesaler', messageType: 'system', messageText: 'Agreed rates carried into the backorder.',
        fileAttachments: { type: 'deal_locked', schemeSummary: {
          schemesEnabled: Boolean(priorBenefits), appliedSchemes: [], lineBenefitsByItemId: childBenefits,
          totalSchemeDiscount: discountAmount.toNumber(), eligibleCashDiscount: null,
          totalFreeBonusBaseUnits: Object.values(childBenefits).reduce((sum, line) => sum + line.freeBonusBaseUnits, 0),
          netPayableBeforeGst: subtotal.minus(discountAmount).toNumber(),
        } } } });
      await LedgerService.reserveOrderCreditInTransaction(tx, child.id, child.finalPrice!);
      await event(tx, child, actor, 'wholesaler', 'backorder_created', `Follow-up to ${order.orderNumber}`);
      await announce(tx, child, actor, 'wholesaler', 'backorder_created', `Your backorder is ready on ${child.orderNumber}.`, { parentOrderId: id });
      return { orderId: child.id, orderNumber: child.orderNumber };
    }, { timeout: 15_000 });
  }
}
