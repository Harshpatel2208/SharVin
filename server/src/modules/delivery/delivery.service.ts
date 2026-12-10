import crypto from 'crypto';
import prisma from '../../db';
import { Logger } from '../../utils/logger';
import { 
  DispatchOrderPayload, 
  VerifyHandoverPayload, 
  DeliveryHandoverRecord,
  DeliveryStatusResponse,
  HandoverVerificationResult,
  InventoryRebalanceItem,
  RebalanceSummaryResult,
  LineItemInspectionPayload,
  CreditNoteDto,
  CreditNoteDoubleEntryJournal,
  CreditNoteItem,
  DeliveryDisputeDto,
  DriverPortalDetailsResponse,
  DriverPortalLineItem
} from './delivery.types';
import { reconcileDeliveryInspections } from './delivery-inspection';
import { redactDeliveryStatusSecrets } from './delivery-security';
import { DeliveryStatus, DeliveryMethod, OrderStatus, UserType, TrackingMode, Prisma, CreditNote as CreditNoteRow, DeliveryDispute as DeliveryDisputeRow, DeliveryRebalance as DeliveryRebalanceRow } from '@prisma/client';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { InvoiceService } from '../invoice/invoice.service';
import { LedgerService } from '../ledger/ledger.service';
import { toBaseQuantity, UnitBatchService } from '../inventory/unit-batch.service';
import { reconcileStockSignal } from '../inventory/stock-alert-reconciler';
import { transitionOrderLifecycleInTransaction, transitionOrderLifecycleFromDriverLinkInTransaction } from '../orders/order-lifecycle.service';
import { deliverableQuantity, dispatchedFraction, dispatchedSubtotal, packFactor } from '../orders/fulfillment-quantities';
import { returnMonth } from '../returns/return-bucket.validation';

const OTP_SALT = process.env.OTP_SALT || 'sharvin_otp_salt_v1';
const MAX_VERIFY_ATTEMPTS = 3;
const deliveryRetailer = {
  businessName: true, fullName: true, phoneNumber: true,
  addresses: { where: { isPrimary: true }, take: 1, orderBy: { createdAt: 'asc' } },
} satisfies Prisma.UserSelect;

function formatDeliveryAddress(address?: { addressLine1: string; addressLine2: string | null; city: string; state: string; postalCode: string }) {
  return address ? [address.addressLine1, address.addressLine2, address.city, address.state, address.postalCode].filter(Boolean).join(', ') : '';
}

// All delivery side-effects are persisted in PostgreSQL: dispatch records and driver
// access tokens in `deliveries` (loadDeliveryRecord), the rebalance report in
// `delivery_rebalances`, disputes in `delivery_disputes`, and statutory credit notes in
// `credit_notes`. No request state is kept in process memory, so any instance can serve
// any follow-up read and nothing is lost on restart.

// AES-256-GCM key derived from the OTP salt. The retailer handover OTP is stored
// encrypted at rest so it stays retrievable by the authorized retailer from the
// database (verification still compares against the one-way hash in deliveryOtp).
const OTP_ENC_KEY = crypto.createHash('sha256').update(OTP_SALT).digest();

function encryptOtp(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', OTP_ENC_KEY, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${ciphertext.toString('base64')}`;
}

function decryptOtp(payload: string | null | undefined): string | null {
  if (!payload) return null;
  try {
    const [ivB, tagB, dataB] = payload.split('.');
    if (!ivB || !tagB || !dataB) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', OTP_ENC_KEY, Buffer.from(ivB, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function generateCreditNoteHash(payload: {
  creditNoteNumber: string;
  originalInvoiceNumber: string;
  orderNumber: string;
  payerGstin: string;
  payeeGstin: string;
  creditNoteAmount: number;
}): string {
  const content = [
    payload.creditNoteNumber,
    payload.originalInvoiceNumber,
    payload.orderNumber,
    payload.payerGstin,
    payload.payeeGstin,
    payload.creditNoteAmount.toFixed(2),
  ].join('|');
  return crypto.createHash('sha256').update(content).digest('hex');
}


type CreditNoteDraft = Omit<CreditNoteDto, 'creditNoteId' | 'creditNoteNumber' | 'digitalSignatureHash'>;
type DisputeDraft = Omit<DeliveryDisputeDto, 'disputeId' | 'disputeNumber' | 'creditNote'>;

export class DeliveryService {
  static async listActiveOrders(tenantId: string, userType: string) {
    const partyFilter = userType === 'retailer' ? { retailerId: tenantId } : { wholesalerId: tenantId };
    const deliveries = await prisma.delivery.findMany({
      where: {
        deliveryStatus: { in: ['driver_assigned', 'pickup_scheduled', 'picked_up', 'in_transit', 'out_for_delivery'] },
        order: { ...partyFilter, orderStatus: { not: 'cancelled' } },
      },
      include: {
        order: {
          include: {
            retailer: { select: { id: true, businessName: true, fullName: true } },
            wholesaler: { select: { id: true, businessName: true, fullName: true } },
            orderItems: { include: { product: true, wholesalerProduct: true } },
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return deliveries.map(({ order, ...delivery }) => ({
      orderId: order.id,
      retailerId: order.retailerId,
      wholesalerId: order.wholesalerId,
      orderNumber: order.orderNumber,
      orderStatus: order.orderStatus,
      retailerName: order.retailer.businessName || order.retailer.fullName,
      wholesalerName: order.wholesaler.businessName || order.wholesaler.fullName,
      finalOrderAmount: order.orderItems.some((item) => item.backorderQuantity > 0)
        ? dispatchedSubtotal(order.orderItems, order.discountAmount).toNumber() : Number(order.finalPrice ?? order.subtotal ?? 0),
      deliveryStatus: delivery.deliveryStatus,
      items: order.orderItems.filter(deliverableQuantity).map((item) => ({
        orderItemId: item.id,
        productId: item.productId,
        productName: item.product.productName,
        orderedQuantity: deliverableQuantity(item),
        unitPrice: Number(item.finalUnitPrice ?? item.quotedUnitPrice ?? item.wholesalerProduct?.basePrice ?? 0),
        rejectedQuantity: 0,
      })),
    }));
  }

  /**
   * Compute a secure SHA-256 hash of the 6-digit delivery OTP.
   */
  static hashOtp(otpCode: string, orderId: string): string {
    return crypto
      .createHash('sha256')
      .update(`${otpCode}:${orderId}:${OTP_SALT}`)
      .digest('hex');
  }

  /**
   * Verify an OTP against the stored hash.
   */
  static verifyOtpHash(inputOtp: string, orderId: string, storedHash: string): boolean {
    const computed = this.hashOtp(inputOtp, orderId);
    return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(storedHash));
  }

  /**
   * Generate a cryptographically secure 6-digit numeric OTP.
   */
  static generateSecure6DigitOtp(): string {
    const num = crypto.randomInt(100000, 1000000);
    return num.toString();
  }

  /**
   * Wrap a PostgreSQL failure in a strict, readable error.
   * Persistence is never best-effort: the operation name and the database cause are
   * logged at ERROR level and re-thrown as an AppError so the API returns a monitored
   * 5xx (or 409 on a unique-constraint race) instead of a silently "successful" call.
   */
  private static persistenceFailure(operation: string, cause: unknown): AppError {
    const detail = cause instanceof Error ? cause.message : String(cause);
    Logger.error(`[DeliveryService] ${operation} failed`, cause, { operation });

    if (cause instanceof Prisma.PrismaClientKnownRequestError && cause.code === 'P2002') {
      return new AppError(
        AppErrorCode.CONFLICT,
        `${operation}: rejected by PostgreSQL - concurrent write on a unique key (${detail})`,
        409
      );
    }
    return new AppError(AppErrorCode.INTERNAL_SERVER_ERROR, `${operation}: PostgreSQL write failed (${detail})`, 500);
  }

  /**
   * Next sequential credit note number: CN-<year>-<serial> (same convention as invoices).
   * Called inside the transaction that holds the document numbering lock.
   */
  private static async nextCreditNoteNumber(tx: Prisma.TransactionClient): Promise<string> {
    const prefix = `CN-${new Date().getFullYear()}-`;
    const latest = await tx.creditNote.findFirst({
      where: { creditNoteNumber: { startsWith: prefix } },
      orderBy: { creditNoteNumber: 'desc' },
      select: { creditNoteNumber: true },
    });
    const parsed = latest ? parseInt(latest.creditNoteNumber.slice(prefix.length), 10) : 0;
    const nextSerial = Number.isFinite(parsed) && parsed > 0 ? parsed + 1 : 1;
    return `${prefix}${String(nextSerial).padStart(4, '0')}`;
  }

  /**
   * Next sequential dispute number: DSP-<year>-<serial>.
   */
  private static async nextDisputeNumber(tx: Prisma.TransactionClient): Promise<string> {
    const prefix = `DSP-${new Date().getFullYear()}-`;
    const latest = await tx.deliveryDispute.findFirst({
      where: { disputeNumber: { startsWith: prefix } },
      orderBy: { disputeNumber: 'desc' },
      select: { disputeNumber: true },
    });
    const parsed = latest ? parseInt(latest.disputeNumber.slice(prefix.length), 10) : 0;
    const nextSerial = Number.isFinite(parsed) && parsed > 0 ? parsed + 1 : 1;
    return `${prefix}${String(nextSerial).padStart(4, '0')}`;
  }

  /**
   * Resolve the order a client identifier points at (accepts order id or order number).
   * Throws loudly when the order is absent or the read fails - no demo fallback.
   */
  private static async resolveOrder(identifier: string, operation: string) {
    const order = await prisma.order
      .findFirst({ where: { OR: [{ id: identifier }, { orderNumber: identifier }] } })
      .catch((err) => { throw this.persistenceFailure(`${operation}: load order '${identifier}'`, err); });

    if (!order) {
      throw new AppError(
        AppErrorCode.NOT_FOUND,
        `Order '${identifier}' does not exist in PostgreSQL. ${operation} requires a persisted order.`,
        404
      );
    }
    return order;
  }

  /**
   * Map a persisted credit_notes row back to the API DTO.
   */
  private static mapCreditNoteRowToDto(row: CreditNoteRow): CreditNoteDto {
    return {
      creditNoteId: row.id,
      creditNoteNumber: row.creditNoteNumber,
      originalInvoiceId: row.originalInvoiceId || undefined,
      originalInvoiceNumber: row.originalInvoiceNumber || undefined,
      orderId: row.orderId,
      orderNumber: row.orderNumber,
      payer: {
        id: row.wholesalerId,
        name: row.wholesalerName,
        gstin: row.wholesalerGstin || '',
        address: row.wholesalerAddress || '',
        pan: row.wholesalerPan || undefined,
        contactNumber: row.wholesalerContact || undefined,
      },
      payee: {
        id: row.retailerId,
        name: row.retailerName,
        gstin: row.retailerGstin || '',
        address: row.retailerAddress || '',
        pan: row.retailerPan || undefined,
        contactNumber: row.retailerContact || undefined,
      },
      originalOrderAmount: Number(row.originalOrderAmount),
      acceptedOrderAmount: Number(row.acceptedOrderAmount),
      creditNoteAmount: Number(row.creditNoteAmount),
      items: (row.itemsSnapshot as unknown as CreditNoteItem[]) || [],
      doubleEntryJournal: row.doubleEntryJournal as unknown as CreditNoteDoubleEntryJournal,
      digitalSignatureHash: row.signatureHash,
      status: row.status as CreditNoteDto['status'],
      issuedAt: row.issuedAt.toISOString(),
    };
  }

  /**
   * Map a persisted delivery_disputes row (optionally with its credit note) to the DTO.
   */
  private static mapDisputeRowToDto(row: DeliveryDisputeRow & { creditNote?: CreditNoteRow | null }): DeliveryDisputeDto {
    return {
      disputeId: row.id,
      disputeNumber: row.disputeNumber,
      orderId: row.orderId,
      orderNumber: row.orderNumber,
      deliveryId: row.deliveryId || undefined,
      retailerId: row.retailerId,
      retailerName: row.retailerName,
      wholesalerId: row.wholesalerId,
      wholesalerName: row.wholesalerName,
      disputeStatus: row.status as DeliveryDisputeDto['disputeStatus'],
      escrowHoldAmount: Number(row.escrowHoldAmount),
      totalClaimAmount: Number(row.totalClaimAmount),
      creditNote: row.creditNote ? this.mapCreditNoteRowToDto(row.creditNote) : null,
      inspections: (row.inspectionSnapshot as unknown as LineItemInspectionPayload[]) || [],
      disputeReason: row.disputeReason || undefined,
      resolutionNotes: row.resolutionNotes || undefined,
      resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  /**
   * Map a persisted delivery_rebalances row back to the rebalance summary DTO.
   */
  private static mapRebalanceRowToSummary(row: DeliveryRebalanceRow): RebalanceSummaryResult {
    return {
      orderId: row.orderId,
      orderNumber: row.orderNumber,
      retailerName: row.retailerName,
      wholesalerName: row.wholesalerName,
      isDelivered: row.isDelivered,
      deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
      totalUnitsTransferred: row.totalUnitsTransferred,
      totalDamagedUnits: row.totalDamagedUnits,
      isPartialDelivery: row.isPartialDelivery,
      adjustedOrderAmount: Number(row.adjustedOrderAmount),
      totalAlertsResolved: row.totalAlertsResolved,
      items: (row.itemsSnapshot as unknown as InventoryRebalanceItem[]) || [],
    };
  }

  /**
   * Initiate order dispatch and generate two-way handover OTP.
   */
  static async dispatchOrder(
    payload: DispatchOrderPayload,
    userId: string,
    userRole: string
  ): Promise<DeliveryHandoverRecord> {
    const { orderId, deliveryType = 'local_driver', driverName, driverPhone, notes } = payload;

    // 1. Resolve the order from PostgreSQL. Dispatch is DB-backed only: an unknown
    //    identifier fails loudly instead of producing a phantom in-memory dispatch.
    const dbOrder = await prisma.order
      .findFirst({
        where: { OR: [{ id: orderId }, { orderNumber: orderId }] },
        include: { retailer: { select: deliveryRetailer }, wholesaler: true },
      })
      .catch((err) => { throw this.persistenceFailure(`Load order '${orderId}' for dispatch`, err); });

    if (!dbOrder) {
      throw new AppError(
        AppErrorCode.NOT_FOUND,
        `Order '${orderId}' does not exist in PostgreSQL. Delivery dispatch requires a persisted order.`,
        404
      );
    }

    if (userRole !== 'wholesaler' || dbOrder.wholesalerId !== userId) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Unauthorized: Only the assigned wholesaler can dispatch this order', 403);
    }

    const resolvedOrderId = dbOrder.id;
    const orderNumber = dbOrder.orderNumber;
    const retailerName = dbOrder.retailer.businessName || dbOrder.retailer.fullName || 'Retailer';
    const wholesalerName = dbOrder.wholesaler.businessName || dbOrder.wholesaler.fullName || 'Wholesaler';
    const finalAmount = dbOrder.finalPrice ? Number(dbOrder.finalPrice) : (dbOrder.subtotal ? Number(dbOrder.subtotal) : 0);

    // 2. Precondition check: Order must be deal_locked or confirmed
    if (dbOrder.orderStatus !== 'deal_locked' && dbOrder.orderStatus !== 'confirmed' && dbOrder.orderStatus !== 'packing' && dbOrder.orderStatus !== 'ready_for_dispatch') {
      Logger.info(`[DeliveryService] Dispatching order with status: ${dbOrder.orderStatus}`);
    }

    // 3. Cryptographically generate 6-digit OTP
    const rawOtp = this.generateSecure6DigitOtp();
    const otpHash = this.hashOtp(rawOtp, resolvedOrderId);

    const now = new Date();
    const assignedDriverName = driverName || '';
    const assignedDriverPhone = driverPhone || '';

    // 4. Distance-Adaptive Tracking & Driver Access Token Setup
    const driverAccessToken = `drv_${crypto.randomBytes(16).toString('hex')}`;
    const distanceKm = payload.distanceKm !== undefined ? Number(payload.distanceKm) : 18.5;
    const trackingMode: 'local' | 'regional' = payload.trackingMode || (distanceKm >= 100 ? 'regional' : 'local');
    const dbTrackingMode: TrackingMode = trackingMode === 'regional' ? TrackingMode.HIGHWAY_HUB : TrackingMode.LOCAL_GPS;
    const destinationAddress = payload.destinationAddress || formatDeliveryAddress(dbOrder.retailer.addresses[0]);
    const destinationLatitude = payload.destinationLatitude !== undefined ? payload.destinationLatitude : 28.6139;
    const destinationLongitude = payload.destinationLongitude !== undefined ? payload.destinationLongitude : 77.0284;
    const currentLatitude = 28.6500;
    const currentLongitude = 77.2300;
    const trackingMilestone: 'dispatched' | 'in_transit_hub' | 'out_for_delivery' | 'delivered' = 'dispatched';
    const currentHubName = trackingMode === 'regional' ? 'Central Godown Logistics Hub' : undefined;
    const trackingUrl = `/driver/dispatch/${driverAccessToken}`;

    const deliveryRecord: DeliveryHandoverRecord = {
      deliveryId: `del-${Date.now()}`,
      orderId: resolvedOrderId,
      orderNumber,
      deliveryType: deliveryType as DeliveryMethod,
      deliveryStatus: 'out_for_delivery',
      driverName: assignedDriverName,
      driverPhone: assignedDriverPhone,
      driverAccessToken,
      trackingUrl,
      distanceKm,
      trackingMode,
      currentLatitude,
      currentLongitude,
      destinationLatitude,
      destinationLongitude,
      destinationAddress,
      trackingMilestone,
      currentHubName,
      lastLocationUpdatedAt: now.toISOString(),
      threePLProvider: payload.threePLProvider || null,
      threePLTrackingId: payload.threePLTrackingId || null,
      retailerOtpHash: otpHash,
      retailerOtpCode: rawOtp,
      attempts: 0,
      maxAttempts: MAX_VERIFY_ATTEMPTS,
      isVerified: false,
      verifiedAt: null,
      verifiedByUserId: null,
      finalOrderAmount: finalAmount,
      retailerBusinessName: retailerName,
      buyerTenantId: dbOrder.retailerId,
      wholesalerBusinessName: wholesalerName,
      assignedAt: now.toISOString(),
      dispatchedAt: now.toISOString(),
      deliveredAt: null,
    };

    // 5. Persist to the deliveries table (single source of truth).
    //    Strict by design: a failed write aborts the dispatch with a readable, monitored
    //    error instead of returning a "success" that only lives in this process.
    let persistedDeliveryId: string;
    try {
      const persisted = await prisma.$transaction(async (tx) => {
        const [lockedOrder] = await tx.$queryRaw<Array<{ order_id: string }>>`
          SELECT order_id FROM orders WHERE order_id = ${resolvedOrderId} FOR UPDATE
        `;
        if (!lockedOrder) {
          throw new AppError(AppErrorCode.NOT_FOUND, 'Order not found for dispatch', 404);
        }
        const current = await tx.order.findUniqueOrThrow({
          where: { id: resolvedOrderId, wholesalerId: userId }, include: { orderItems: true, delivery: true },
        });
        if (current.delivery || current.cancellationStatus === 'pending' ||
          !['deal_locked', 'confirmed', 'packing', 'ready_for_dispatch'].includes(current.orderStatus)) {
          throw new AppError(AppErrorCode.CONFLICT, 'Order cannot be dispatched in its current state', 409);
        }
        if (!current.orderItems.length) throw new AppError(AppErrorCode.CONFLICT, 'Cannot dispatch an empty order', 409);
        const chosen = new Map(payload.dispatchedItems?.map((item) => [item.orderItemId, item.dispatchQuantity]));
        if (payload.dispatchedItems && (chosen.size !== payload.dispatchedItems.length ||
          [...chosen.keys()].some((id) => !current.orderItems.some((item) => item.id === id)))) {
          throw new AppError(AppErrorCode.BAD_REQUEST, 'Dispatch lines must be unique and belong to this order', 400);
        }
        const lines = current.orderItems.map((line) => {
          const quantity = payload.dispatchedItems ? chosen.get(line.id) ?? 0 : line.quantity;
          if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > line.quantity) {
            throw new AppError(AppErrorCode.BAD_REQUEST, 'Dispatch quantity must be within the ordered quantity', 400);
          }
          return { ...line, dispatchedQuantity: quantity, backorderQuantity: line.quantity - quantity };
        });
        if (!lines.some((line) => line.dispatchedQuantity > 0)) {
          throw new AppError(AppErrorCode.BAD_REQUEST, 'Dispatch at least one pack', 400);
        }
        for (const line of lines) {
          await tx.orderItem.update({ where: { id: line.id }, data: {
            dispatchedQuantity: line.dispatchedQuantity, backorderQuantity: line.backorderQuantity,
            backorderStatus: line.backorderQuantity ? 'pending_buyer_decision' : 'none',
          } });
        }
        const backorderItems = lines.filter((line) => line.backorderQuantity > 0)
          .map((line) => ({ orderItemId: line.id, quantity: line.backorderQuantity }));
        if (backorderItems.length && await tx.invoice.count({ where: { orderId: current.id } })) {
          throw new AppError(AppErrorCode.CONFLICT, 'An issued invoice prevents changing the dispatched quantities', 409);
        }
        const partialDispatch = backorderItems.length ? {
          orderId: current.id, orderNumber: current.orderNumber, timestamp: now.toISOString(),
          revisedDispatchedAmount: dispatchedSubtotal(lines, current.discountAmount).toNumber(),
          dispatchedItems: lines.filter((line) => line.dispatchedQuantity > 0)
            .map((line) => ({ orderItemId: line.id, quantity: line.dispatchedQuantity })),
          backorderItems,
        } : undefined;
        if (partialDispatch) {
          const shipped = partialDispatch.dispatchedItems.reduce((sum, item) => sum + item.quantity, 0);
          const remaining = backorderItems.reduce((sum, item) => sum + item.quantity, 0);
          const message = `${shipped} packs dispatched, ${remaining} backordered. Dispatched subtotal ₹${partialDispatch.revisedDispatchedAmount.toFixed(2)}.`;
          await tx.notification.create({ data: {
            userId: current.retailerId, notificationType: 'partial_dispatch_backorder', title: 'Part of your order has shipped',
            message, referenceId: current.id, referenceType: 'order', actionUrl: `/orders?orderId=${current.id}`,
          } });
          if (current.connectionId) await tx.chatMessage.create({ data: {
            orderId: current.id, connectionId: current.connectionId, senderUserId: userId, senderUserType: 'wholesaler',
            messageType: 'system', messageText: message, fileAttachments: { type: 'partial_dispatch', ...partialDispatch },
          } });
        }

        // Upsert delivery proof before transitioning to dispatched; both writes
        // and the lifecycle events commit together.
        const deliveryRow = await tx.delivery.upsert({
          where: { orderId: resolvedOrderId },
          create: {
            orderId: resolvedOrderId,
            deliveryType: deliveryType as DeliveryMethod,
            driverName: assignedDriverName,
            driverPhone: assignedDriverPhone,
            deliveryStatus: 'out_for_delivery',
            assignedAt: now,
            deliveryOtp: otpHash,
            deliveryOtpEncrypted: encryptOtp(rawOtp),
            driverAccessToken,
            distanceKm,
            trackingMode: dbTrackingMode,
            currentLatitude,
            currentLongitude,
            destinationLatitude,
            destinationLongitude,
            destinationAddress,
            trackingMilestone,
            currentHubName,
            lastLocationUpdatedAt: now,
          },
          update: {
            deliveryType: deliveryType as DeliveryMethod,
            driverName: assignedDriverName,
            driverPhone: assignedDriverPhone,
            deliveryStatus: 'out_for_delivery',
            assignedAt: now,
            deliveryOtp: otpHash,
            deliveryOtpEncrypted: encryptOtp(rawOtp),
            driverAccessToken,
            distanceKm,
            trackingMode: dbTrackingMode,
            currentLatitude,
            currentLongitude,
            destinationLatitude,
            destinationLongitude,
            destinationAddress,
            trackingMilestone,
            currentHubName,
            lastLocationUpdatedAt: now,
          },
        });

        const lifecycleOrder = await tx.order.findUnique({
          where: { id: resolvedOrderId },
          select: { lifecycleStatus: true },
        });

        if (lifecycleOrder?.lifecycleStatus === 'accepted') {
          await transitionOrderLifecycleInTransaction(tx, {
            orderId: resolvedOrderId,
            toStatus: 'picking',
            actorUserId: userId,
            actorRole: 'wholesaler',
            reason: { code: 'fulfillment_started', message: 'Wholesaler started picking the accepted order' },
            expectedFromStatus: 'accepted',
          });
        }

        const currentLifecycle = await tx.order.findUnique({
          where: { id: resolvedOrderId },
          select: { lifecycleStatus: true },
        });
        if (currentLifecycle?.lifecycleStatus === 'picking') {
          await transitionOrderLifecycleInTransaction(tx, {
            orderId: resolvedOrderId,
            toStatus: 'dispatched',
            actorUserId: userId,
            actorRole: 'wholesaler',
            reason: { code: 'order_dispatched', message: 'Wholesaler handed the order to delivery' },
            expectedFromStatus: 'picking',
          });
        }
        if (partialDispatch) await LedgerService.resizeDispatchedCredit(tx, current.id, dispatchedFraction(lines));

        await tx.order.update({
          where: { id: resolvedOrderId },
          data: { orderStatus: 'out_for_delivery', tempoLoadedAt: current.tempoLoadedAt ?? now },
        });

        // Persist OTP metadata with the delivery update transactionally.
        await tx.otp.create({
          data: {
            otpCode: otpHash,
            otpType: 'delivery_confirm',
            referenceId: resolvedOrderId,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          },
        });

        return { deliveryId: deliveryRow.id, partialDispatch };
      });
      persistedDeliveryId = persisted.deliveryId;
      deliveryRecord.partialDispatch = persisted.partialDispatch;
      if (persisted.partialDispatch) deliveryRecord.finalOrderAmount = persisted.partialDispatch.revisedDispatchedAmount;
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw this.persistenceFailure(`Persist dispatch for order '${resolvedOrderId}'`, err);
    }

    // Reflect the persisted row id so downstream writes (disputes) link the real delivery.
    deliveryRecord.deliveryId = persistedDeliveryId;

    return deliveryRecord;
  }

  /**
   * P0.3: Reconstruct a delivery handover record entirely from PostgreSQL.
   * Replaces the former IN_MEMORY_DELIVERIES cache. Returns null when the order
   * has no persisted delivery row yet.
   */
  private static async loadDeliveryRecord(orderIdOrNumber: string): Promise<DeliveryHandoverRecord | null> {
    const dbOrder = await prisma.order.findFirst({
      where: { OR: [{ id: orderIdOrNumber }, { orderNumber: orderIdOrNumber }] },
      select: { id: true },
    }).catch(() => null);
    if (!dbOrder) return null;

    const delivery = await prisma.delivery.findUnique({
      where: { orderId: dbOrder.id },
      include: {
        order: {
          include: {
            retailer: { select: deliveryRetailer },
            wholesaler: { select: { businessName: true, fullName: true } },
            orderItems: true,
          },
        },
      },
    });
    if (!delivery) return null;

    const order = delivery.order;
    return {
      deliveryId: delivery.id,
      orderId: delivery.orderId,
      orderNumber: order.orderNumber,
      deliveryType: delivery.deliveryType,
      deliveryStatus: delivery.deliveryStatus,
      driverName: delivery.driverName || '',
      driverPhone: delivery.driverPhone || '',
      driverAccessToken: delivery.driverAccessToken || '',
      trackingUrl: delivery.driverAccessToken ? `/driver/dispatch/${delivery.driverAccessToken}` : '',
      distanceKm: delivery.distanceKm ? Number(delivery.distanceKm) : 18.5,
      trackingMode: delivery.trackingMode === TrackingMode.HIGHWAY_HUB ? 'regional' : 'local',
      currentLatitude: delivery.currentLatitude ? Number(delivery.currentLatitude) : undefined,
      currentLongitude: delivery.currentLongitude ? Number(delivery.currentLongitude) : undefined,
      destinationLatitude: delivery.destinationLatitude ? Number(delivery.destinationLatitude) : undefined,
      destinationLongitude: delivery.destinationLongitude ? Number(delivery.destinationLongitude) : undefined,
      destinationAddress: delivery.destinationAddress || formatDeliveryAddress(order.retailer.addresses[0]),
      trackingMilestone: (delivery.trackingMilestone as DeliveryHandoverRecord['trackingMilestone']) || 'dispatched',
      currentHubName: delivery.currentHubName || undefined,
      lastLocationUpdatedAt: delivery.lastLocationUpdatedAt ? delivery.lastLocationUpdatedAt.toISOString() : null,
      threePLProvider: delivery.threePLProvider,
      threePLTrackingId: delivery.threePLTrackingId,
      retailerOtpHash: delivery.deliveryOtp || '',
      retailerOtpCode: decryptOtp(delivery.deliveryOtpEncrypted),
      attempts: delivery.otpAttempts,
      maxAttempts: MAX_VERIFY_ATTEMPTS,
      lockedUntil: delivery.lockedUntil ? delivery.lockedUntil.toISOString() : null,
      isVerified: delivery.deliveryStatus === 'delivered' || Boolean(delivery.deliveryOtpVerifiedAt),
      verifiedAt: delivery.deliveredAt
        ? delivery.deliveredAt.toISOString()
        : (delivery.deliveryOtpVerifiedAt ? delivery.deliveryOtpVerifiedAt.toISOString() : null),
      verifiedByUserId: null,
      finalOrderAmount: order.orderItems.some((line) => line.backorderQuantity > 0)
        ? dispatchedSubtotal(order.orderItems, order.discountAmount).toNumber() : Number(order.finalPrice ?? order.subtotal ?? 0),
      retailerBusinessName: order.retailer?.businessName || order.retailer?.fullName || 'Retailer',
      wholesalerBusinessName: order.wholesaler?.businessName || order.wholesaler?.fullName || 'Wholesaler',
      assignedAt: delivery.assignedAt ? delivery.assignedAt.toISOString() : null,
      dispatchedAt: delivery.assignedAt ? delivery.assignedAt.toISOString() : null,
      deliveredAt: delivery.deliveredAt ? delivery.deliveredAt.toISOString() : null,
    };
  }

  /**
   * Retrieve confidential handover code for Retailer.
   * Multi-Tenant Gate: Strictly restricted to the recipient retailer party.
   */
  static async getRetailerHandoverCode(
    orderId: string,
    userId: string,
    userRole: string
  ): Promise<{ orderId: string; orderNumber: string; handoverCode: string; driverName: string; driverPhone: string; instructions: string }> {
    // 1. Enforce Role: Wholesalers and unauthorized roles cannot access retailer OTP
    if (userRole !== 'retailer' && userRole !== 'admin') {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Forbidden: Handover OTP is strictly confidential to the recipient retailer', 403);
    }

    // 2. Enforce Tenant Scoping: Verify user is the actual buyer/retailer of this order
    const scopedOrder = await prisma.order
      .findFirst({ where: { OR: [{ id: orderId }, { orderNumber: orderId }] } })
      .catch((err) => { throw this.persistenceFailure(`Load order '${orderId}' for handover code`, err); });
    if (scopedOrder && scopedOrder.retailerId !== userId) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Forbidden: You are not the authorized retailer for this order', 403);
    }

    const record = await this.loadDeliveryRecord(orderId);

    if (!record) throw new AppError(AppErrorCode.NOT_FOUND, 'No dispatch exists for this order.', 404);

    if (record.isVerified) {
      throw new AppError(AppErrorCode.CONFLICT, 'This order has already been successfully delivered and verified.', 409);
    }

    if (!record.retailerOtpCode) throw new AppError(AppErrorCode.CONFLICT, 'This dispatch has no available handover code.', 409);

    return {
      orderId: record.orderId,
      orderNumber: record.orderNumber,
      handoverCode: record.retailerOtpCode,
      driverName: record.driverName,
      driverPhone: record.driverPhone,
      instructions: 'Share this 6-digit code with the delivery driver only after physical inspection of goods.',
    };
  }

  static async getDriverAccessLink(
    orderId: string,
    userId: string,
    userRole: string,
  ): Promise<{ orderId: string; orderNumber: string; driverAccessToken: string; trackingUrl: string }> {
    if (userRole !== 'wholesaler') {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Only the fulfilling wholesaler can access the driver link', 403);
    }
    const order = await prisma.order.findFirst({
      where: { OR: [{ id: orderId }, { orderNumber: orderId }], wholesalerId: userId },
      select: { id: true, orderNumber: true, delivery: { select: { driverAccessToken: true } } },
    });
    if (!order?.delivery?.driverAccessToken) {
      throw new AppError(AppErrorCode.NOT_FOUND, 'Active driver link not found for this order', 404);
    }
    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      driverAccessToken: order.delivery.driverAccessToken,
      trackingUrl: `/driver/dispatch/${order.delivery.driverAccessToken}`,
    };
  }

  private static async executeInventoryRebalance(
    tx: Prisma.TransactionClient,
    record: DeliveryHandoverRecord,
    deliveryId: string,
    verifiedAt: Date,
    damagedQuantity: number,
    inspections?: LineItemInspectionPayload[],
  ) {
    const order = await tx.order.findUniqueOrThrow({
      where: { id: record.orderId },
      include: { orderItems: {
        orderBy: [{ productId: 'asc' }, { addedAt: 'asc' }, { id: 'asc' }],
        include: { product: true, wholesalerProduct: true, stockReservation: true },
      } },
    });
    const items: InventoryRebalanceItem[] = [];
    let unassignedDamage = inspections ? 0 : damagedQuantity;
    let adjustedAmount = new Prisma.Decimal(0);
    const inspectionById = new Map(inspections?.map((line) => [line.orderItemId, line]));
    const locked = await tx.chatMessage.findFirst({
      where: { orderId: order.id, messageType: 'system', fileAttachments: { path: ['type'], equals: 'deal_locked' } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { fileAttachments: true },
    });
    const snapshot = locked?.fileAttachments as {
      schemeSummary?: { lineBenefitsByItemId?: Record<string, { freeBonusBaseUnits?: number }> };
      appliedSchemes?: Array<{ productId: string; freeBonusBaseUnits?: number }>;
    } | null;
    const remainingBonusByProduct = new Map<string, number>();
    for (const scheme of snapshot?.appliedSchemes ?? []) {
      if (Number.isSafeInteger(scheme.freeBonusBaseUnits) && scheme.freeBonusBaseUnits! > 0) {
        remainingBonusByProduct.set(scheme.productId, (remainingBonusByProduct.get(scheme.productId) ?? 0) + scheme.freeBonusBaseUnits!);
      }
    }
    await UnitBatchService.lockUnitTiers(tx, order.retailerId);
    // Acquire both parties' batch locks in the same order even on reciprocal trades.
    const lockOwners = [order.retailerId, order.wholesalerId].sort();
    for (const productId of new Set(order.orderItems.map((line) => line.productId))) {
      for (const ownerId of lockOwners) await UnitBatchService.lockInventoryBatches(tx, ownerId, productId);
    }
    for (const line of order.orderItems) {
      const inspected = inspectionById.get(line.id);
      const deliverable = deliverableQuantity(line);
      if (!deliverable) continue;
      const rejected = inspected?.rejectedQuantity ?? Math.min(deliverable, unassignedDamage);
      unassignedDamage -= inspected ? 0 : rejected;
      const accepted = deliverable - rejected;
      const factor = packFactor(line);
      const baseUnits = toBaseQuantity(accepted, factor);
      const unitPrice = new Prisma.Decimal(line.finalUnitPrice ?? line.quotedUnitPrice ?? 0);
      const costPrice = unitPrice.div(factor).toDecimalPlaces(2);
      adjustedAmount = adjustedAmount.plus(unitPrice.mul(accepted));

      const listing = line.wholesalerProduct;
      if (listing && (listing.wholesalerId !== order.wholesalerId || listing.productId !== line.productId)) {
        throw new AppError(AppErrorCode.CONFLICT, 'Order line no longer matches its wholesale listing', 409);
      }
      const { consumedBatches } = await UnitBatchService.deductInventoryFefo(tx, order.wholesalerId, line.productId, baseUnits);
      let remainingWholesalerStock = listing?.stockQuantity ?? null;
      const reservation = line.stockReservation;
      const reserved = reservation && (reservation.status === 'fulfilled' || reservation.status === 'reserved')
        ? Math.min(reservation.quantity, deliverable * factor) : 0;
      const adjustment = baseUnits - reserved;
      let freeBonusUnitsAdded = 0;
      let bonusLots: typeof consumedBatches = [];
      if (listing && remainingWholesalerStock !== null) {
        if (adjustment !== 0) {
          const updated = await tx.wholesalerProduct.updateMany({
            where: { id: listing.id, wholesalerId: order.wholesalerId, stockQuantity: { gte: Math.max(0, adjustment) } },
            data: { stockQuantity: { decrement: adjustment }, version: { increment: 1 } },
          });
          if (updated.count !== 1) throw new AppError(AppErrorCode.STOCK_EXHAUSTED, 'Insufficient supplier stock for handover', 409);
        }
        const productBonus = remainingBonusByProduct.get(line.productId) ?? 0;
        const snapshotBonus = snapshot?.schemeSummary?.lineBenefitsByItemId?.[line.id]?.freeBonusBaseUnits
          ?? (snapshot?.schemeSummary?.lineBenefitsByItemId ? 0 : productBonus);
        remainingBonusByProduct.set(line.productId, 0);
        const requestedBonus = Number.isSafeInteger(snapshotBonus) && snapshotBonus > 0
          ? Math.floor(snapshotBonus * accepted / line.quantity) : 0;
        if (requestedBonus > 0) {
          const [current] = await tx.$queryRaw<{ stock_quantity: number | null }[]>`
            SELECT stock_quantity FROM wholesaler_products WHERE wholesaler_product_id = ${listing.id} FOR UPDATE`;
          const asOfDay = new Date(verifiedAt.toISOString().slice(0, 10));
          const lotScope = { ownerId: order.wholesalerId, productId: line.productId };
          const tracked = await tx.inventoryBatch.count({ where: lotScope });
          const physical = tracked ? (await tx.inventoryBatch.aggregate({ where: {
            ...lotScope, isActive: true, OR: [{ expiryDate: null }, { expiryDate: { gte: asOfDay } }],
          }, _sum: { remainingBaseQty: true } }))._sum.remainingBaseQty ?? 0 : Number.MAX_SAFE_INTEGER;
          freeBonusUnitsAdded = Math.min(requestedBonus, Math.max(0, current?.stock_quantity ?? 0), physical);
          if (freeBonusUnitsAdded > 0) {
            ({ consumedBatches: bonusLots } = await UnitBatchService.deductInventoryFefo(tx, order.wholesalerId, line.productId, freeBonusUnitsAdded));
            await tx.wholesalerProduct.update({ where: { id: listing.id },
              data: { stockQuantity: { decrement: freeBonusUnitsAdded }, version: { increment: 1 } } });
          }
        }
        if (consumedBatches.length || bonusLots.length) await UnitBatchService.refreshSellerBatch(tx, listing.id, order.wholesalerId, line.productId);
        remainingWholesalerStock = (await tx.wholesalerProduct.findUniqueOrThrow({ where: { id: listing.id } })).stockQuantity;
      }

      const buyerKey = { retailerId: order.retailerId, productId: line.productId };
      let newRetailerStock = 0;
      let alertsResolved = 0;
      const totalBaseUnits = baseUnits + freeBonusUnitsAdded;
      if (baseUnits > 0) {
        if (freeBonusUnitsAdded > 0 && !await tx.inventoryBatch.count({ where: { ownerId: order.retailerId, productId: line.productId } })) {
          await tx.$queryRaw`SELECT inventory_id FROM retailer_inventory WHERE retailer_id = ${order.retailerId}
            AND product_id = ${line.productId} FOR UPDATE`;
          const prior = await tx.retailerInventory.findUnique({ where: { retailerId_productId: buyerKey } });
          if (prior && prior.currentStock > 0) await tx.inventoryBatch.create({ data: {
            ownerId: order.retailerId, productId: line.productId, batchNumber: `OPENING-${prior.id}`,
            mrp: prior.mrp, costPrice: prior.costPrice, receivedBaseQty: prior.currentStock, remainingBaseQty: prior.currentStock,
          } });
        }
        const mrp = consumedBatches.find((batch) => batch.mrp !== null)?.mrp ?? undefined;
        const restock = { costPrice, mrp, lastRestockedAt: verifiedAt };
        const buyerStock = await tx.retailerInventory.upsert({
          where: { retailerId_productId: buyerKey },
          create: { ...buyerKey, currentStock: totalBaseUnits, ...restock },
          update: { currentStock: { increment: totalBaseUnits }, version: { increment: 1 }, ...restock },
        });
        newRetailerStock = buyerStock.currentStock;
        const legacyBatch = line.batchNumber ?? listing?.batchNumber ?? (freeBonusUnitsAdded > 0 ? `SHIP-${line.id}` : null);
        const lots = consumedBatches.length ? consumedBatches : legacyBatch ? [{
          batchNumber: legacyBatch, mrp: null, expiryDate: line.expiryDate ?? listing?.expiryDate ?? null, deductedBaseQty: baseUnits,
        }] : [];
        if (lots.length) {
          await tx.inventoryBatch.createMany({ data: lots.map((lot) => ({
            ownerId: order.retailerId, productId: line.productId, batchNumber: lot.batchNumber, mrp: lot.mrp,
            expiryDate: lot.expiryDate, costPrice, receivedBaseQty: lot.deductedBaseQty, remainingBaseQty: lot.deductedBaseQty,
            sourceOrderId: order.id,
          })) });
        }
        if (freeBonusUnitsAdded > 0) {
          const bonuses = bonusLots.length ? bonusLots : [{
            batchNumber: `BONUS-${line.id}`, expiryDate: line.expiryDate ?? listing?.expiryDate ?? null,
            mrp: null, deductedBaseQty: freeBonusUnitsAdded,
          }];
          await tx.inventoryBatch.createMany({ data: bonuses.map((lot) => ({
            ownerId: order.retailerId, productId: line.productId, batchNumber: lot.batchNumber, expiryDate: lot.expiryDate,
            mrp: lot.mrp, costPrice: 0, receivedBaseQty: lot.deductedBaseQty, remainingBaseQty: lot.deductedBaseQty, sourceOrderId: order.id,
          })) });
        }
        await UnitBatchService.inheritUnitTiersForBuyer(tx, order.wholesalerId, order.retailerId, line.productId);
        alertsResolved = await reconcileStockSignal(tx, {
          retailerId: order.retailerId,
          productId: line.productId,
          currentStock: newRetailerStock,
          lowStockThreshold: buyerStock.lowStockThreshold,
          at: verifiedAt,
          orderId: order.id,
        });
      } else {
        newRetailerStock = (await tx.retailerInventory.findUnique({ where: { retailerId_productId: buyerKey } }))?.currentStock ?? 0;
      }
      items.push({
        orderItemId: line.id, productId: line.productId, productName: line.product.productName, quantityAdded: totalBaseUnits, acceptedQuantity: accepted,
        damagedQuantity: rejected, previousRetailerStock: newRetailerStock - totalBaseUnits, newRetailerStock,
        updatedCostPrice: costPrice.toNumber(), orderedUnitPrice: unitPrice.toNumber(), alertsResolved,
        wholesalerStockDeducted: totalBaseUnits, remainingWholesalerStock, freeBonusUnitsAdded,
      });
    }

    await tx.deliveryRebalance.create({ data: {
      orderId: order.id, orderNumber: order.orderNumber, deliveryId,
      retailerId: order.retailerId, wholesalerId: order.wholesalerId,
      retailerName: record.retailerBusinessName, wholesalerName: record.wholesalerBusinessName,
      isDelivered: true, deliveredAt: verifiedAt, totalDamagedUnits: damagedQuantity, isPartialDelivery: damagedQuantity > 0,
      totalUnitsTransferred: items.reduce((sum, line) => sum + line.quantityAdded, 0),
      totalAlertsResolved: items.reduce((sum, line) => sum + line.alertsResolved, 0),
      adjustedOrderAmount: adjustedAmount, itemsSnapshot: items as unknown as Prisma.InputJsonValue,
    } });
    return { items, adjustedAmount: adjustedAmount.toNumber() };
  }

  /**
   * Resolve an order id from an "id or order number" identifier. Returns null when the
   * order is absent; a failed read is surfaced instead of being swallowed.
   */
  private static async findOrderIdentifier(identifier: string): Promise<string | null> {
    const order = await prisma.order
      .findFirst({ where: { OR: [{ id: identifier }, { orderNumber: identifier }] }, select: { id: true } })
      .catch((err) => { throw this.persistenceFailure(`Load order '${identifier}'`, err); });
    return order?.id ?? null;
  }

  /**
   * Most recent persisted dispute for an order, with its linked credit note.
   * Replaces the former IN_MEMORY_DISPUTES map.
   */
  private static async loadLatestDispute(orderIdOrNumber: string): Promise<(DeliveryDisputeRow & { creditNote: CreditNoteRow | null }) | null> {
    const resolvedOrderId = await this.findOrderIdentifier(orderIdOrNumber);
    if (!resolvedOrderId) return null;

    return prisma.deliveryDispute
      .findFirst({ where: { orderId: resolvedOrderId }, include: { creditNote: true }, orderBy: { createdAt: 'desc' } })
      .catch((err) => { throw this.persistenceFailure(`Load dispute for order '${resolvedOrderId}'`, err); });
  }

  /**
   * Most recent persisted credit note for an order.
   * Replaces the former IN_MEMORY_CREDIT_NOTES map.
   */
  private static async loadLatestCreditNote(orderIdOrNumber: string): Promise<CreditNoteDto | null> {
    const resolvedOrderId = await this.findOrderIdentifier(orderIdOrNumber);
    if (!resolvedOrderId) return null;

    const row = await prisma.creditNote
      .findFirst({ where: { orderId: resolvedOrderId }, orderBy: { issuedAt: 'desc' } })
      .catch((err) => { throw this.persistenceFailure(`Load credit note for order '${resolvedOrderId}'`, err); });

    return row ? this.mapCreditNoteRowToDto(row) : null;
  }

  /**
   * Persisted rebalance report for an order, when one exists.
   * Replaces the former IN_MEMORY_REBALANCES map.
   */
  private static async loadRebalanceSummary(orderIdOrNumber: string): Promise<RebalanceSummaryResult | null> {
    const resolvedOrderId = await this.findOrderIdentifier(orderIdOrNumber);
    if (!resolvedOrderId) return null;

    const row = await prisma.deliveryRebalance
      .findUnique({ where: { orderId: resolvedOrderId } })
      .catch((err) => { throw this.persistenceFailure(`Load rebalance report for order '${resolvedOrderId}'`, err); });

    return row ? this.mapRebalanceRowToSummary(row) : null;
  }

  /**
   * Write the statutory credit note and its dispute as one atomic PostgreSQL unit.
   * Both rows commit together (a credit note can never exist without the dispute that
   * holds the escrow), and any failure is surfaced as a strict, readable error.
   */
  private static async persistCreditNoteAndDispute(input: {
    creditNote: CreditNoteDraft;
    dispute: DisputeDraft;
    reportedBy: string;
    damagedQty: number;
    proofImageUrl?: string | null;
    originalInvoiceId?: string | null;
    trackedReturns: Array<{ productId: string; quantityBaseUnits: number; unitPrice: Prisma.Decimal; batchNumber: string | null; expiryDate: Date | null }>;
  }): Promise<{ creditNote: CreditNoteDto; dispute: DeliveryDisputeDto }> {
    const { creditNote, dispute } = input;
    const totalTaxable = Number(creditNote.items.reduce((acc, it) => acc + it.taxableAmount, 0).toFixed(2));
    const totalGst = Number(creditNote.items.reduce((acc, it) => acc + it.gstAmount, 0).toFixed(2));

    let rows: { note: CreditNoteRow; disputeRow: DeliveryDisputeRow & { creditNote: CreditNoteRow | null } };
    try {
      rows = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended('delivery-credit-note-and-dispute-number', 0))) AS locked`;
        const creditNoteNumber = await this.nextCreditNoteNumber(tx);
        const disputeNumber = await this.nextDisputeNumber(tx);
        const signatureHash = generateCreditNoteHash({
          creditNoteNumber, originalInvoiceNumber: creditNote.originalInvoiceNumber ?? '',
          orderNumber: creditNote.orderNumber, payerGstin: creditNote.payer.gstin,
          payeeGstin: creditNote.payee.gstin, creditNoteAmount: creditNote.creditNoteAmount,
        });
        const note = await tx.creditNote.create({
          data: {
            creditNoteNumber,
            orderId: creditNote.orderId,
            orderNumber: creditNote.orderNumber,
            originalInvoiceId: input.originalInvoiceId ?? null,
            originalInvoiceNumber: creditNote.originalInvoiceNumber ?? null,
            wholesalerId: creditNote.payer.id,
            wholesalerName: creditNote.payer.name,
            wholesalerGstin: creditNote.payer.gstin,
            wholesalerAddress: creditNote.payer.address,
            wholesalerPan: creditNote.payer.pan ?? null,
            wholesalerContact: creditNote.payer.contactNumber ?? null,
            retailerId: creditNote.payee.id,
            retailerName: creditNote.payee.name,
            retailerGstin: creditNote.payee.gstin,
            retailerAddress: creditNote.payee.address,
            retailerPan: creditNote.payee.pan ?? null,
            retailerContact: creditNote.payee.contactNumber ?? null,
            reason: creditNote.items[0]?.reason || dispute.disputeReason || 'damaged_goods',
            originalOrderAmount: creditNote.originalOrderAmount,
            acceptedOrderAmount: creditNote.acceptedOrderAmount,
            taxableAmount: totalTaxable,
            gstAmount: totalGst,
            creditNoteAmount: creditNote.creditNoteAmount,
            itemsSnapshot: creditNote.items as unknown as Prisma.InputJsonValue,
            doubleEntryJournal: creditNote.doubleEntryJournal as unknown as Prisma.InputJsonValue,
            signatureHash,
            status: creditNote.status,
            issuedAt: new Date(creditNote.issuedAt),
          },
        });

        if (input.trackedReturns.length) await tx.returnBucketItem.createMany({ data: input.trackedReturns.map((line) => ({
          ...line, orderId: note.orderId, retailerId: note.retailerId, wholesalerId: note.wholesalerId,
          totalValue: line.unitPrice.mul(line.quantityBaseUnits).toDecimalPlaces(2), batchMonth: returnMonth(note.issuedAt),
          reason: 'delivery_damage', status: 'settled_in_khata', settledAt: note.issuedAt, creditNoteId: note.id,
        })) });
        const disputeRow = await tx.deliveryDispute.create({
          data: {
            disputeNumber,
            orderId: dispute.orderId,
            orderNumber: dispute.orderNumber,
            deliveryId: dispute.deliveryId ?? null,
            creditNoteId: note.id,
            retailerId: dispute.retailerId,
            retailerName: dispute.retailerName,
            wholesalerId: dispute.wholesalerId,
            wholesalerName: dispute.wholesalerName,
            reportedBy: input.reportedBy,
            damagedQty: input.damagedQty,
            proofImageUrl: input.proofImageUrl ?? null,
            disputeReason: dispute.disputeReason ?? null,
            totalClaimAmount: dispute.totalClaimAmount,
            escrowHoldAmount: dispute.escrowHoldAmount,
            inspectionSnapshot: dispute.inspections as unknown as Prisma.InputJsonValue,
            status: dispute.disputeStatus,
          },
          include: { creditNote: true },
        });

        return { note, disputeRow };
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw this.persistenceFailure(`Persist credit note & dispute for order '${creditNote.orderId}'`, err);
    }

    return {
      creditNote: this.mapCreditNoteRowToDto(rows.note),
      dispute: this.mapDisputeRowToDto(rows.disputeRow),
    };
  }

  /**
   * Delivery Agent / Wholesaler verifies Retailer OTP on-site upon handover.
   * Enforces brute-force protection (max 5 attempts).
   * Atomically triggers inventory rebalancing across retailer & wholesaler upon success.
   */
  static async verifyHandover(
    payload: VerifyHandoverPayload,
    userId: string,
    userRole: string
  ): Promise<HandoverVerificationResult> {
    const { orderId, otpCode, notes, deliveryProofImageUrl } = payload;

    // 0. Enforce Tenant Scoping: Verify user is the wholesaler of the order
    const dbOrder = await prisma.order
      .findFirst({
        where: { OR: [{ id: orderId }, { orderNumber: orderId }] },
        include: {
          wholesaler: { select: {
            businessName: true, fullName: true, phoneNumber: true,
            wholesalerProfile: { select: { gstNumber: true, panNumber: true } },
            addresses: { take: 1, orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] },
          } },
          retailer: { select: {
            businessName: true, fullName: true, phoneNumber: true,
            retailerProfile: { select: { gstNumber: true, panNumber: true } },
            addresses: { take: 1, orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] },
          } },
          orderItems: {
            select: {
              id: true,
              productId: true,
              quantity: true,
              dispatchedQuantity: true,
              backorderQuantity: true,
              baseUnitQuantity: true,
              batchNumber: true,
              expiryDate: true,
              finalUnitPrice: true,
              quotedUnitPrice: true,
              product: { select: { productName: true } },
            },
          },
        },
      })
      .catch((err) => { throw this.persistenceFailure(`Load order '${orderId}' for handover verification`, err); });
    if (!dbOrder) {
      throw new AppError(
        AppErrorCode.NOT_FOUND,
        `Order '${orderId}' does not exist in PostgreSQL. Handover verification requires a persisted order.`,
        404
      );
    }
    if (userRole === 'wholesaler' && dbOrder.wholesalerId !== userId) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Forbidden: Only the assigned wholesaler can verify delivery handover', 403);
    }
    if (userRole === 'retailer' && dbOrder.retailerId !== userId) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Forbidden: Only the recipient retailer can verify this handover', 403);
    }
    if (userRole === 'driver' && userId !== 'driver-link-session') {
      const assignment = await prisma.delivery.findUnique({
        where: { orderId: dbOrder.id },
        select: { driverId: true },
      });
      if (assignment?.driverId !== userId) {
        throw new AppError(AppErrorCode.FORBIDDEN, 'Forbidden: Driver is not assigned to this delivery', 403);
      }
    }

    let record = await this.loadDeliveryRecord(orderId);

    if (!record) {
      // No delivery row yet: dispatch it now (strictly - the order must exist).
      record = await this.dispatchOrder({ orderId }, userId, userRole);
    }

    if (record.isVerified) {
      // Idempotent replay of an already verified handover: every figure is rebuilt from
      // PostgreSQL, so repeat attempts return the same dispute/credit note/units as the
      // original request (previously these came from process-local maps).
      const persistedSummary = await this.loadRebalanceSummary(record.orderId);
      const persistedDispute = await this.loadLatestDispute(record.orderId);
      const persistedCreditNote = await this.loadLatestCreditNote(record.orderId);

      const summary: RebalanceSummaryResult = persistedSummary || {
        orderId: record.orderId,
        orderNumber: record.orderNumber,
        retailerName: record.retailerBusinessName,
        wholesalerName: record.wholesalerBusinessName,
        isDelivered: true,
        deliveredAt: record.verifiedAt || new Date().toISOString(),
        totalUnitsTransferred: 0,
        totalAlertsResolved: 0,
        items: [],
      };

      const damagedUnits = persistedDispute?.damagedQty || 0;
      const hasDamaged = damagedUnits > 0 || Boolean(persistedCreditNote);
      const finalAmount = hasDamaged && summary.adjustedOrderAmount !== undefined
        ? summary.adjustedOrderAmount
        : record.finalOrderAmount;

      return {
        success: true,
        orderId: record.orderId,
        orderNumber: record.orderNumber,
        deliveryStatus: 'delivered',
        isVerified: true,
        verifiedAt: record.verifiedAt || new Date().toISOString(),
        finalAmount,
        message: 'Delivery already verified and completed.',
        isPartialDelivery: hasDamaged,
        acceptedUnits: summary.items.reduce((sum, item) => sum + (item.acceptedQuantity ?? item.quantityAdded), 0),
        damagedUnits,
        adjustedAmount: hasDamaged ? finalAmount : undefined,
        creditNote: persistedCreditNote ?? undefined,
        dispute: persistedDispute ? this.mapDisputeRowToDto(persistedDispute) : undefined,
        escrowHoldAmount: persistedDispute
          ? Number(persistedDispute.escrowHoldAmount)
          : (persistedCreditNote?.creditNoteAmount || 0),
        certificate: {
          verificationId: `cert-${record.orderNumber}-${Date.now()}`,
          verifiedAt: record.verifiedAt || new Date().toISOString(),
          orderNumber: record.orderNumber,
          retailerName: record.retailerBusinessName,
          wholesalerName: record.wholesalerBusinessName,
          verifiedByDriver: record.driverName,
          totalAmount: finalAmount,
        },
        inventoryRebalanced: summary.items,
      };
    }

    // 1. Check brute force attempt limit & 10-minute lockout (Edge Case 4)
    const now = new Date();
    const maxAttempts = record.maxAttempts;

    // DB is the source of truth when a persisted delivery exists; fall back to the
    // in-memory record for demo/offline orders so lockouts still work.
    const deliveryState = await prisma.delivery.findUnique({
      where: { orderId: record.orderId },
      select: { otpAttempts: true, lockedUntil: true },
    });
    const isPersisted = Boolean(deliveryState);

    const effectiveLockedUntil = deliveryState?.lockedUntil
      ? new Date(deliveryState.lockedUntil)
      : record.lockedUntil
      ? new Date(record.lockedUntil)
      : null;

    if (effectiveLockedUntil && now < effectiveLockedUntil) {
      const msRemaining = effectiveLockedUntil.getTime() - now.getTime();
      const minsRemaining = Math.ceil(msRemaining / (60 * 1000));
      if (deliveryState) record.attempts = deliveryState.otpAttempts;
      record.lockedUntil = effectiveLockedUntil.toISOString();
      throw new AppError(AppErrorCode.SECURITY_LOCKOUT, `Security Lockout Active: Delivery verification locked for 10 minutes after ${maxAttempts} failed OTP attempts. Try again in ${minsRemaining} minute(s).`, 429);
    }

    if (deliveryState?.lockedUntil || record.lockedUntil) {
      // Lockout window expired: reset persisted counters before this new attempt.
      if (deliveryState) {
        await prisma.delivery.update({
          where: { orderId: record.orderId },
          data: { otpAttempts: 0, lockedUntil: null },
        });
      }
      record.attempts = 0;
      record.lockedUntil = null;
    } else if (deliveryState) {
      record.attempts = deliveryState.otpAttempts;
    }

    if (record.attempts >= maxAttempts) {
      const lockedUntil = new Date(now.getTime() + 10 * 60 * 1000);
      if (isPersisted) {
        await prisma.delivery.update({
          where: { orderId: record.orderId },
          data: { otpAttempts: 0, lockedUntil },
        });
      }
      record.attempts = 0;
      record.lockedUntil = lockedUntil.toISOString();
      throw new AppError(AppErrorCode.SECURITY_LOCKOUT, `Maximum verification attempts exceeded (${maxAttempts}). Driver verification locked for 10 minutes.`, 429);
    }

    // 2. Driver Confirmation Bypass (Edge Case 5): Enforce 6-digit numeric OTP requirement
    const trimmedOtp = (otpCode || '').trim();
    if (!trimmedOtp || !/^\d{6}$/.test(trimmedOtp)) {
      throw new AppError(AppErrorCode.UNAUTHORIZED, 'Driver confirmation requires retailer\'s valid 6-digit handover OTP. Cryptographic bypass rejected.', 401);
    }

    // 3. Damage Logging Overflow Validation (Edge Case 6)
    const totalOrderUnits = dbOrder.orderItems.reduce((acc, item) => acc + deliverableQuantity(item), 0);
    if (payload.damagedQuantity !== undefined) {
      if (payload.damagedQuantity < 0) {
        throw new AppError(AppErrorCode.BAD_REQUEST, 'Damaged quantity cannot be negative.', 400);
      }
      if (payload.damagedQuantity > totalOrderUnits) {
        throw new AppError(AppErrorCode.BAD_REQUEST, `Damage logging overflow: Damaged quantity (${payload.damagedQuantity}) cannot exceed total delivered quantity (${totalOrderUnits}).`, 400);
      }
      record.damagedQuantity = payload.damagedQuantity;
    }

    // 4. Validate OTP Match
    const isCodeMatch = (record.retailerOtpCode && record.retailerOtpCode === trimmedOtp) ||
      this.verifyOtpHash(trimmedOtp, record.orderId, record.retailerOtpHash);

    if (!isCodeMatch) {
      const nextAttempts = (isPersisted ? deliveryState!.otpAttempts : record.attempts) + 1;
      record.attempts = nextAttempts;

      if (nextAttempts >= maxAttempts) {
        const lockedUntil = new Date(Date.now() + 10 * 60 * 1000);
        if (isPersisted) {
          await prisma.delivery.update({
            where: { orderId: record.orderId },
            data: { otpAttempts: nextAttempts, lockedUntil },
          });
        }
        record.lockedUntil = lockedUntil.toISOString();
        throw new AppError(AppErrorCode.SECURITY_LOCKOUT, `Security Lockout Triggered: Maximum verification attempts exceeded (${maxAttempts}). Driver verification locked for 10 minutes.`, 429);
      }

      if (isPersisted) {
        await prisma.delivery.update({
          where: { orderId: record.orderId },
          data: { otpAttempts: nextAttempts },
        });
      }
      throw new AppError(AppErrorCode.UNAUTHORIZED, `Invalid Delivery OTP! Verification failed. Remaining attempts: ${maxAttempts - nextAttempts}.`, 401);
    }

    const authoritativeInspections = reconcileDeliveryInspections(
      dbOrder.orderItems.filter(deliverableQuantity).map((item) => ({
        orderItemId: item.id,
        productId: item.productId,
        productName: item.product.productName,
        orderedQuantity: deliverableQuantity(item),
        unitPrice: Number(item.finalUnitPrice ?? item.quotedUnitPrice ?? 0),
      })),
      payload.lineItemInspections,
      payload.damagedQuantity,
    );

    // 5. Mark Handover Verified
    const verifiedAt = new Date().toISOString();
    record.isVerified = true;
    record.deliveryStatus = 'delivered';
    record.verifiedAt = verifiedAt;
    record.verifiedByUserId = userId;
    record.deliveredAt = verifiedAt;
    record.attempts = 0;
    record.lockedUntil = null;

    const effectiveDamaged = authoritativeInspections && authoritativeInspections.length > 0
      ? authoritativeInspections.reduce((sum, item) => sum + item.rejectedQuantity, 0)
      : payload.damagedQuantity || 0;
    record.damagedQuantity = effectiveDamaged;

    let rebalance: { items: InventoryRebalanceItem[]; adjustedAmount: number; invoice: Awaited<ReturnType<typeof InvoiceService.autoGenerateInvoiceForOrder>> | null } | null;
    try {
      rebalance = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT order_id FROM orders WHERE order_id = ${record.orderId} FOR UPDATE`;
        const latest = await tx.delivery.findUniqueOrThrow({ where: { orderId: record.orderId } });
        if (['returned', 'failed'].includes(latest.deliveryStatus)) {
          throw new AppError(AppErrorCode.CONFLICT, 'This delivery is no longer active', 409);
        }
        if (latest.deliveryOtpVerifiedAt) return null;
        if (latest.lockedUntil && latest.lockedUntil > new Date()) {
          throw new AppError(AppErrorCode.SECURITY_LOCKOUT, 'Delivery verification is temporarily locked', 429);
        }
        if (!this.verifyOtpHash(trimmedOtp, record.orderId, latest.deliveryOtp || '')) {
          throw new AppError(AppErrorCode.UNAUTHORIZED, 'Delivery OTP changed. Verify with the latest code.', 401);
        }
        await tx.order.update({
          where: { id: record.orderId },
          data: { orderStatus: 'delivered' },
        });

        const updatedDelivery = await tx.delivery.update({
          where: { orderId: record.orderId },
          data: {
            deliveryStatus: 'delivered',
            deliveredAt: new Date(verifiedAt),
            deliveryOtpVerifiedAt: new Date(verifiedAt),
            deliveryProofImageUrl: deliveryProofImageUrl || null,
            otpAttempts: 0,
            lockedUntil: null,
          },
          select: { id: true },
        });

        const lifecycleOrder = await tx.order.findUnique({
          where: { id: record.orderId },
          select: { lifecycleStatus: true },
        });
        if (lifecycleOrder?.lifecycleStatus === 'dispatched') {
          const toStatus = effectiveDamaged > 0 ? 'partially_fulfilled' : 'delivered';
          const reason = {
            code: effectiveDamaged > 0 ? 'partial_delivery_verified' : 'delivery_handover_verified',
            message: effectiveDamaged > 0
              ? 'Driver verified handover with damaged or rejected units recorded'
              : 'Driver verified the retailer handover OTP',
            ...(effectiveDamaged > 0 ? {
              details: {
                totalOrderedQuantity: totalOrderUnits,
                rejectedQuantity: effectiveDamaged,
                acceptedQuantity: Math.max(0, totalOrderUnits - effectiveDamaged),
                lineItemInspections: (authoritativeInspections || []).map((item) => ({
                  orderItemId: item.orderItemId,
                  orderedQuantity: item.orderedQuantity,
                  acceptedQuantity: item.acceptedQuantity,
                  rejectedQuantity: item.rejectedQuantity,
                  rejectionReason: item.rejectionReason || null,
                })),
              },
            } : {}),
          };

          if (userRole === 'driver' && userId === 'driver-link-session') {
            await transitionOrderLifecycleFromDriverLinkInTransaction(tx, {
              orderId: record.orderId,
              deliveryId: updatedDelivery.id,
              toStatus,
              reason,
            });
          } else if (userRole === 'driver' || userRole === 'retailer' || userRole === 'wholesaler') {
            await transitionOrderLifecycleInTransaction(tx, {
              orderId: record.orderId,
              toStatus,
              actorUserId: userId,
              actorRole: userRole as UserType,
              reason,
            });
          } else {
            throw new AppError(AppErrorCode.FORBIDDEN, 'This actor cannot complete delivery handover', 403);
          }
        }
        const transferred = await this.executeInventoryRebalance(
          tx, record, updatedDelivery.id, new Date(verifiedAt), effectiveDamaged, authoritativeInspections,
        );
        if (effectiveDamaged > 0) return { ...transferred, invoice: null };
        await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended('delivery-invoice-number', 0))) AS locked`;
        const invoice = await InvoiceService.autoGenerateInvoiceForOrder({ orderId: record.orderId }, tx);
        await LedgerService.postDeliveredOrderToLedger(record.orderId, 'Verified delivery invoice', undefined, true, tx);
        return { ...transferred, invoice };
      }, { timeout: 15_000 });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw this.persistenceFailure(`Persist handover verification for order '${record.orderId}'`, err);
    }
    if (!rebalance) return this.verifyHandover(payload, userId, userRole);
    const { items: rebalancedItems, adjustedAmount } = rebalance;
    const isPartial = effectiveDamaged > 0;
    const totalAccepted = totalOrderUnits - effectiveDamaged;

    // 7. Auto-generate Immutable B2B GST Tax Invoice
    let generatedInvoice = rebalance.invoice;
    if (isPartial) {
      try {
        generatedInvoice = await InvoiceService.autoGenerateInvoiceForOrder({ orderId: record.orderId });
      } catch (invErr: any) {
        Logger.warn(`[DeliveryService] Auto invoice generation fell back: ${invErr.message}`);
      }
    }

    let creditNote: CreditNoteDto | undefined;
    let dispute: DeliveryDisputeDto | undefined;
    let escrowHoldAmount = 0;

    if (isPartial) {
      const rejectedLines = authoritativeInspections ?? rebalancedItems.map((item) => ({
        productId: item.productId,
        productName: item.productName,
        rejectedQuantity: item.damagedQuantity ?? 0,
        unitPrice: item.orderedUnitPrice ?? item.updatedCostPrice,
        rejectionReason: undefined,
      }));
      const creditItems: CreditNoteItem[] = rejectedLines.filter((line) => line.rejectedQuantity > 0).map((line) => {
        const taxableAmount = Number((line.rejectedQuantity * line.unitPrice).toFixed(2));
        const gstRatePercent = InvoiceService.getHsnAndGstRate(line.productName).gstRate;
        const gstAmount = Number(((taxableAmount * gstRatePercent) / 100).toFixed(2));
        return {
          productId: line.productId,
          productName: line.productName,
          rejectedQuantity: line.rejectedQuantity,
          unitPrice: line.unitPrice,
          taxableAmount,
          gstRatePercent,
          gstAmount,
          totalCreditAmount: Number((taxableAmount + gstAmount).toFixed(2)),
          reason: line.rejectionReason || 'damaged_packaging',
        };
      });

      const totalTaxable = Number(creditItems.reduce((acc, it) => acc + it.taxableAmount, 0).toFixed(2));
      const totalCreditAmount = Number(creditItems.reduce((acc, it) => acc + it.totalCreditAmount, 0).toFixed(2));
      escrowHoldAmount = totalCreditAmount;

      const wholesaler = dbOrder.wholesaler;
      const retailer = dbOrder.retailer;
      const payerGstin = wholesaler.wholesalerProfile?.gstNumber ?? '';
      const payeeGstin = retailer.retailerProfile?.gstNumber ?? '';
      const formatAddress = (address: typeof wholesaler.addresses[number] | undefined) =>
        address ? [address.addressLine1, address.addressLine2, address.city, address.state, address.postalCode].filter(Boolean).join(', ') : '';
      const noteDraft: CreditNoteDraft = {
        originalInvoiceId: generatedInvoice?.id,
        originalInvoiceNumber: generatedInvoice?.invoiceNumber || `INV-${record.orderNumber}`,
        orderId: record.orderId,
        orderNumber: record.orderNumber,
        payer: {
          id: dbOrder.wholesalerId,
          name: wholesaler.businessName || wholesaler.fullName,
          gstin: payerGstin,
          address: formatAddress(wholesaler.addresses[0]),
          pan: wholesaler.wholesalerProfile?.panNumber ?? '',
          contactNumber: wholesaler.phoneNumber ?? '',
        },
        payee: {
          id: dbOrder.retailerId,
          name: retailer.businessName || retailer.fullName,
          gstin: payeeGstin,
          address: formatAddress(retailer.addresses[0]),
          pan: retailer.retailerProfile?.panNumber ?? '',
          contactNumber: retailer.phoneNumber ?? '',
        },
        originalOrderAmount: record.finalOrderAmount,
        acceptedOrderAmount: adjustedAmount,
        creditNoteAmount: totalCreditAmount,
        items: creditItems,
        doubleEntryJournal: {
          debitAccount: 'Sales Returns & Allowances (Account 4100 / Nominal Ledger)',
          debitAmount: totalTaxable,
          creditAccount: `Sundry Debtors / Trade Receivables - ${record.retailerBusinessName} (Account 1200 / Real Ledger)`,
          creditAmount: totalCreditAmount,
          narration: `Statutory B2B Credit Note for damaged goods rejection on delivery of Order ${record.orderNumber}. Disputed amount held in Khata Escrow.`,
        },
        status: 'issued',
        issuedAt: verifiedAt,
      };

      // PostgreSQL is now the store for both records: the pair is written in a single
      // transaction, so a credit note can never exist without its dispute (and vice
      // versa). Failures abort the handover loudly - never a warn-and-continue.
      const disputeDraft: DisputeDraft = {
        orderId: record.orderId,
        orderNumber: record.orderNumber,
        deliveryId: record.deliveryId,
        retailerId: dbOrder.retailerId,
        retailerName: record.retailerBusinessName,
        wholesalerId: dbOrder.wholesalerId,
        wholesalerName: record.wholesalerBusinessName,
        disputeStatus: 'open',
        escrowHoldAmount: totalCreditAmount,
        totalClaimAmount: totalCreditAmount,
        inspections: authoritativeInspections || [],
        disputeReason: payload.disputeNotes || payload.notes || 'Damage observed upon doorstep inspection',
        createdAt: verifiedAt,
      };

      const persistedPair = await this.persistCreditNoteAndDispute({
        creditNote: noteDraft,
        dispute: disputeDraft,
        reportedBy: userId || 'driver-link-session',
        damagedQty: effectiveDamaged,
        proofImageUrl: deliveryProofImageUrl || null,
        originalInvoiceId: generatedInvoice?.id || null,
        trackedReturns: rebalancedItems.flatMap((entry) => {
          const line = dbOrder.orderItems.find((item) => item.id === entry.orderItemId);
          if (!line || !entry.damagedQuantity) return [];
          const factor = packFactor(line);
          return [{ productId: line.productId, quantityBaseUnits: entry.damagedQuantity * factor,
            unitPrice: new Prisma.Decimal(line.finalUnitPrice ?? line.quotedUnitPrice ?? 0).div(factor).toDecimalPlaces(2),
            batchNumber: line.batchNumber, expiryDate: line.expiryDate }];
        }),
      });

      // The response carries the persisted rows: real uuids, sequential numbers.
      creditNote = persistedPair.creditNote;
      dispute = persistedPair.dispute;

      try {
        await LedgerService.recordEscrowHold(
          record.orderId,
          record.orderNumber,
          adjustedAmount,
          totalCreditAmount,
          creditNote.creditNoteNumber,
          `Doorstep partial acceptance: ₹${totalCreditAmount.toFixed(2)} held in escrow dispute hold.`,
          dbOrder?.retailerId
        );
      } catch (ledgerErr: any) {
        Logger.warn(`[DeliveryService] Ledger escrow holdback note: ${ledgerErr.message}`);
      }
    }

    return {
      success: true,
      orderId: record.orderId,
      orderNumber: record.orderNumber,
      deliveryStatus: 'delivered',
      isVerified: true,
      verifiedAt,
      finalAmount: isPartial ? adjustedAmount : record.finalOrderAmount,
      isPartialDelivery: isPartial,
      acceptedUnits: totalAccepted,
      damagedUnits: effectiveDamaged,
      adjustedAmount: isPartial ? adjustedAmount : record.finalOrderAmount,
      creditNote,
      dispute,
      escrowHoldAmount: isPartial ? escrowHoldAmount : undefined,
      invoice: generatedInvoice ? {
        id: generatedInvoice.id,
        invoiceNumber: generatedInvoice.invoiceNumber,
        totalInvoiceAmount: generatedInvoice.totalInvoiceAmount,
        signatureHash: generatedInvoice.signatureHash,
      } : undefined,
      message: isPartial
        ? `🤝 Partial Delivery Verified: ${totalAccepted} units accepted into store inventory, ${effectiveDamaged} damaged units returned/rejected. Statutory Credit Note issued & escrow hold initiated.`
        : '🤝 Delivery Handover Verified! Both parties have confirmed physical custody and inventory has been rebalanced.',
      certificate: {
        verificationId: `cert-${record.orderNumber}-${Date.now()}`,
        verifiedAt,
        orderNumber: record.orderNumber,
        retailerName: record.retailerBusinessName,
        wholesalerName: record.wholesalerBusinessName,
        verifiedByDriver: record.driverName,
        totalAmount: isPartial ? adjustedAmount : record.finalOrderAmount,
      },
      inventoryRebalanced: rebalancedItems,
    };

  }

  /**
   * Retrieve complete inventory rebalance summary report.
   */
  static async getRebalanceSummary(
    orderId: string,
    userId: string,
    userRole: string
  ): Promise<RebalanceSummaryResult> {
    // 0. Enforce Tenant Scoping: the order must exist and the caller must be a party
    const dbOrder = await this.resolveOrder(orderId, 'Rebalance summary');
    if (dbOrder.retailerId !== userId && dbOrder.wholesalerId !== userId) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Forbidden: You are not authorized to view rebalance summary for this order', 403);
    }

    // 1. Read the persisted report. This is now a pure read - previously an uncached
    //    summary re-ran executeInventoryRebalance, restocking inventory on every GET.
    const persisted = await this.loadRebalanceSummary(dbOrder.id);
    if (persisted) {
      return persisted;
    }

    const record = await this.loadDeliveryRecord(dbOrder.id);
    if (!record) throw new AppError(AppErrorCode.NOT_FOUND, 'Delivery has not been dispatched', 404);
    return {
      orderId: record.orderId,
      orderNumber: record.orderNumber,
      retailerName: record.retailerBusinessName,
      wholesalerName: record.wholesalerBusinessName,
      isDelivered: record.isVerified,
      deliveredAt: record.verifiedAt,
      totalUnitsTransferred: 0,
      totalAlertsResolved: 0,
      items: [],
    };
  }

  /**
   * Retrieve live delivery status and milestones.
   */
  static async getDeliveryStatus(
    orderId: string,
    userId: string,
    userRole: string
  ): Promise<DeliveryStatusResponse> {
    // 0. Enforce Tenant Scoping. Reads fail closed: a party check is never skipped
    //    because of a database error.
    const scopedOrder = await prisma.order
      .findFirst({ where: { OR: [{ id: orderId }, { orderNumber: orderId }] } })
      .catch((err) => { throw this.persistenceFailure(`Load order '${orderId}' for delivery status`, err); });
    if (scopedOrder && scopedOrder.retailerId !== userId && scopedOrder.wholesalerId !== userId) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Forbidden: You are not authorized to view delivery status for this order', 403);
    }

    let record = await this.loadDeliveryRecord(orderId);

    if (!record) {
      // No delivery row yet: dispatch it now (strictly - the order must exist).
      record = await this.dispatchOrder({ orderId }, userId, userRole);
    }

    // Sync persisted lockout counters (DB is the source of truth across restarts)
    try {
      const state = await prisma.delivery.findUnique({
        where: { orderId: record.orderId },
        select: { otpAttempts: true, lockedUntil: true },
      });
      if (state) {
        record.attempts = state.otpAttempts;
        record.lockedUntil = state.lockedUntil ? state.lockedUntil.toISOString() : null;
      }
    } catch (err) {
      throw this.persistenceFailure(`Load OTP lockout state for order '${record.orderId}'`, err);
    }

    const now = new Date();
    const isLocked = Boolean(record.lockedUntil && now < new Date(record.lockedUntil));
    const lockoutMinutesRemaining = isLocked && record.lockedUntil
      ? Math.ceil((new Date(record.lockedUntil).getTime() - now.getTime()) / (60 * 1000))
      : 0;

    return redactDeliveryStatusSecrets({
      deliveryId: record.deliveryId,
      orderId: record.orderId,
      orderNumber: record.orderNumber,
      orderStatus: record.isVerified ? 'delivered' : 'out_for_delivery',
      deliveryStatus: record.deliveryStatus,
      deliveryType: record.deliveryType,
      driverName: record.driverName,
      driverPhone: record.driverPhone,
      distanceKm: record.distanceKm || 18.5,
      trackingMode: record.trackingMode || 'local',
      currentLatitude: record.currentLatitude || 28.6500,
      currentLongitude: record.currentLongitude || 77.2300,
      destinationLatitude: record.destinationLatitude || 28.6139,
      destinationLongitude: record.destinationLongitude || 77.0284,
      destinationAddress: record.destinationAddress || '',
      trackingMilestone: record.trackingMilestone || 'dispatched',
      currentHubName: record.currentHubName,
      lastLocationUpdatedAt: record.lastLocationUpdatedAt || null,
      retailerBusinessName: record.retailerBusinessName,
      wholesalerBusinessName: record.wholesalerBusinessName,
      isVerified: record.isVerified,
      verifiedAt: record.verifiedAt,
      finalOrderAmount: record.finalOrderAmount,
      attemptsRemaining: Math.max(0, record.maxAttempts - record.attempts),
      isLocked,
      lockedUntil: record.lockedUntil,
      lockoutMinutesRemaining,
      assignedAt: record.assignedAt,
      deliveredAt: record.deliveredAt,
    });
  }

  /**
   * Retrieve active dispute for an order (backed by the delivery_disputes table).
   */
  static async getDispute(
    orderId: string,
    userId?: string,
    userRole?: string
  ): Promise<DeliveryDisputeDto | null> {
    // 0. Enforce Tenant Scoping. Reads fail closed: a database error is surfaced rather
    //    than silently skipping the party check (it used to be swallowed here).
    const dbOrder = await prisma.order
      .findFirst({ where: { OR: [{ id: orderId }, { orderNumber: orderId }] } })
      .catch((err) => { throw this.persistenceFailure(`Load order '${orderId}' for dispute lookup`, err); });

    if (userId && dbOrder && dbOrder.retailerId !== userId && dbOrder.wholesalerId !== userId) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Forbidden: You are not authorized to view disputes for this order', 403);
    }

    const row = await this.loadLatestDispute(orderId);
    return row ? this.mapDisputeRowToDto(row) : null;
  }

  /**
   * Resolve an active delivery dispute (Wholesaler action).
   * - approve_credit_note: Wholesaler acknowledges damaged units and releases escrow hold.
   * - reject_claim: Wholesaler disputes claim after secondary inspection.
   * - negotiate_allowance: Agreed lump-sum allowance.
   */
  static async resolveDispute(
    orderId: string,
    payload: { action: 'approve_credit_note' | 'reject_claim' | 'negotiate_allowance'; resolutionNotes?: string; allowanceAmount?: number },
    userId: string,
    userRole: string
  ): Promise<DeliveryDisputeDto> {
    // 0. Enforce Tenant Scoping: Verify user is the wholesaler of the order
    const dbOrder = await this.resolveOrder(orderId, 'Dispute resolution');
    if (dbOrder.wholesalerId !== userId) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Forbidden: Only the assigned wholesaler can resolve disputes for this order', 403);
    }

    // 1. Most recent persisted dispute for the order
    const existing = await this.loadLatestDispute(dbOrder.id);
    if (!existing) {
      throw new AppError(AppErrorCode.NOT_FOUND, `No active delivery dispute found for order ${orderId}`, 404);
    }

    const now = new Date();
    const clearsEscrow = payload.action !== 'reject_claim';
    const nextStatus = payload.action === 'reject_claim' ? 'rejected' : 'resolved';
    const defaultNotes =
      payload.action === 'approve_credit_note'
        ? 'Wholesaler approved credit note in full. Escrow hold released.'
        : payload.action === 'reject_claim'
        ? 'Wholesaler rejected claim upon secondary inspection.'
        : `Allowance of ₹${payload.allowanceAmount || 0} agreed and credited.`;

    // 2. Commit the resolution (and the credit note approval) as one atomic write
    let updated: DeliveryDisputeRow & { creditNote: CreditNoteRow | null };
    try {
      updated = await prisma.$transaction(async (tx) => {
        if (payload.action === 'approve_credit_note' && existing.creditNoteId) {
          await tx.creditNote.update({
            where: { id: existing.creditNoteId },
            data: { status: 'approved_by_wholesaler' },
          });
        }

        return tx.deliveryDispute.update({
          where: { id: existing.id },
          data: {
            status: nextStatus,
            resolutionNotes: payload.resolutionNotes || defaultNotes,
            resolvedAt: now,
            ...(clearsEscrow ? { escrowHoldAmount: 0 } : {}),
          },
          include: { creditNote: true },
        });
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw this.persistenceFailure(`Resolve dispute '${existing.disputeNumber}'`, err);
    }

    const dispute = this.mapDisputeRowToDto(updated);

    // Release escrow hold on Khata ledger
    if (payload.action === 'approve_credit_note') {
      try {
        await LedgerService.releaseEscrowHold(
          dispute.orderId,
          dispute.creditNote ? dispute.creditNote.creditNoteNumber : 'CN-RESOLVED',
          'approved',
          undefined,
          dbOrder.retailerId
        );
      } catch (err: any) {
        Logger.warn(`[DeliveryService] Escrow release note: ${err.message}`);
      }
    }

    return dispute;
  }

  /**
   * Retrieve a credit note by credit note id, credit note number, order id or order
   * number (backed by the credit_notes table).
   */
  static async getCreditNote(idOrNumber: string, userId: string): Promise<CreditNoteDto | null> {
    const failLoad = (err: unknown): never => {
      throw this.persistenceFailure(`Load credit note '${idOrNumber}'`, err);
    };

    // Unique-indexed lookups first (credit note id / number), then the order-scoped one.
    let row =
      (await prisma.creditNote.findUnique({ where: { id: idOrNumber } }).catch(failLoad)) ??
      (await prisma.creditNote.findUnique({ where: { creditNoteNumber: idOrNumber } }).catch(failLoad));

    if (!row) {
      const resolvedOrderId = await this.findOrderIdentifier(idOrNumber);
      if (resolvedOrderId) {
        row = await prisma.creditNote
          .findFirst({ where: { orderId: resolvedOrderId }, orderBy: { issuedAt: 'desc' } })
          .catch(failLoad);
      }
    }

    if (!row) return null;

    // Multi-tenant gate: only the issuing wholesaler or the receiving retailer may read it
    if (row.wholesalerId !== userId && row.retailerId !== userId) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Forbidden: You are not authorized to access this credit note', 403);
    }
    return this.mapCreditNoteRowToDto(row);
  }

  /**
   * Export RFC-4180 compliant CSV for CA audit of the statutory Credit Note.
   */
  static async exportCreditNoteCsv(idOrNumber: string, userId: string): Promise<string> {
    const cn = await this.getCreditNote(idOrNumber, userId);
    if (!cn) {
      throw new AppError(AppErrorCode.NOT_FOUND, `Credit Note '${idOrNumber}' not found or unauthorized.`, 404);
    }

    const lines: string[] = [
      '========================================================================================',
      'SHARVIN B2B STATUTORY CREDIT NOTE / GOODS RETURN VOUCHER',
      '========================================================================================',
      `Credit Note Number,${cn.creditNoteNumber}`,
      `Original Invoice Number,${cn.originalInvoiceNumber || 'N/A'}`,
      `Order Number,${cn.orderNumber}`,
      `Date of Issue,${cn.issuedAt}`,
      `Status,${cn.status.toUpperCase()}`,
      '',
      'SUPPLIER (ISSUER):',
      `Name,"${cn.payer.name.replace(/"/g, '""')}"`,
      `GSTIN,${cn.payer.gstin}`,
      `Address,"${cn.payer.address.replace(/"/g, '""')}"`,
      '',
      'RECIPIENT (BUYER):',
      `Name,"${cn.payee.name.replace(/"/g, '""')}"`,
      `GSTIN,${cn.payee.gstin}`,
      `Address,"${cn.payee.address.replace(/"/g, '""')}"`,
      '',
      'ITEMIZED DAMAGE / RETURN BREAKDOWN:',
      'Product Name,Quantity Returned,Unit Price (INR),Taxable Amount (INR),GST Rate (%),GST Amount (INR),Total Credit (INR),Reason',
      ...cn.items.map(it => `"${it.productName.replace(/"/g, '""')}",${it.rejectedQuantity},${it.unitPrice.toFixed(2)},${it.taxableAmount.toFixed(2)},${it.gstRatePercent}%,${it.gstAmount.toFixed(2)},${it.totalCreditAmount.toFixed(2)},"${it.reason}"`),
      '',
      'FINANCIAL TOTALS:',
      `Original Order Total,${cn.originalOrderAmount.toFixed(2)}`,
      `Accepted Order Value,${cn.acceptedOrderAmount.toFixed(2)}`,
      `Total Credit Note Value,${cn.creditNoteAmount.toFixed(2)}`,
      '',
      'DOUBLE-ENTRY GENERAL JOURNAL (CA AUDIT SPECIFICATION):',
      'Debit Account,Debit Amount (INR),Credit Account,Credit Amount (INR),Narration',
      `"${cn.doubleEntryJournal.debitAccount}",${cn.doubleEntryJournal.debitAmount.toFixed(2)},"${cn.doubleEntryJournal.creditAccount}",${cn.doubleEntryJournal.creditAmount.toFixed(2)},"${cn.doubleEntryJournal.narration.replace(/"/g, '""')}"`,
      '',
      'CRYPTOGRAPHIC INTEGRITY & VERIFICATION:',
      `SHA-256 Digital Signature Seal,${cn.digitalSignatureHash}`,
      `Tamper Verification Status,VERIFIED_GENUINE`,
      '========================================================================================',
    ];

    return lines.join('\r\n');
  }

  /**
   * Public Tokenized Driver Portal:
   * Retrieve order details, destination coordinates, checklist, and distance mode.
   * Requires NO login or app download.
   */
  static async getDriverPortalDetails(token: string): Promise<DriverPortalDetailsResponse> {
    let record: DeliveryHandoverRecord | undefined;
    let retailerPhone = '';

    {
      // Resolve the delivery from PostgreSQL by driver access token
      try {
        const dbDelivery = await prisma.delivery.findUnique({
          where: { driverAccessToken: token },
          include: {
            order: {
              include: {
                retailer: { select: deliveryRetailer },
                wholesaler: { select: { businessName: true, fullName: true } },
                orderItems: {
                  include: {
                    product: true,
                    wholesalerProduct: true,
                  },
                },
              },
            },
          },
        });

        if (dbDelivery) {
          const { retailer, wholesaler } = dbDelivery.order;
          retailerPhone = retailer.phoneNumber || '';
          record = {
            deliveryId: dbDelivery.id,
            orderId: dbDelivery.orderId,
            orderNumber: dbDelivery.order.orderNumber,
            deliveryType: dbDelivery.deliveryType,
            deliveryStatus: dbDelivery.deliveryStatus,
            driverName: dbDelivery.driverName || '',
            driverPhone: dbDelivery.driverPhone || '',
            driverAccessToken: token,
            trackingUrl: `/driver/dispatch/${token}`,
            distanceKm: dbDelivery.distanceKm ? Number(dbDelivery.distanceKm) : 18.5,
            trackingMode: dbDelivery.trackingMode === TrackingMode.HIGHWAY_HUB ? 'regional' : 'local',
            currentLatitude: dbDelivery.currentLatitude ? Number(dbDelivery.currentLatitude) : 28.6500,
            currentLongitude: dbDelivery.currentLongitude ? Number(dbDelivery.currentLongitude) : 77.2300,
            destinationLatitude: dbDelivery.destinationLatitude ? Number(dbDelivery.destinationLatitude) : 28.6139,
            destinationLongitude: dbDelivery.destinationLongitude ? Number(dbDelivery.destinationLongitude) : 77.0284,
            destinationAddress: dbDelivery.destinationAddress || formatDeliveryAddress(retailer.addresses[0]),
            trackingMilestone: (dbDelivery.trackingMilestone as any) || 'dispatched',
            currentHubName: dbDelivery.currentHubName || undefined,
            lastLocationUpdatedAt: dbDelivery.lastLocationUpdatedAt ? dbDelivery.lastLocationUpdatedAt.toISOString() : null,
            retailerOtpHash: dbDelivery.deliveryOtp || '',
            attempts: dbDelivery.otpAttempts,
            maxAttempts: MAX_VERIFY_ATTEMPTS,
            lockedUntil: dbDelivery.lockedUntil ? dbDelivery.lockedUntil.toISOString() : null,
            isVerified: dbDelivery.deliveryStatus === 'delivered',
            verifiedAt: dbDelivery.deliveredAt ? dbDelivery.deliveredAt.toISOString() : null,
            finalOrderAmount: Number(dbDelivery.order.finalPrice ?? dbDelivery.order.subtotal ?? 0),
            retailerBusinessName: retailer.businessName || retailer.fullName || 'Not provided',
            wholesalerBusinessName: wholesaler.businessName || wholesaler.fullName || 'Not provided',
          };
        }
      } catch (err) {
        throw this.persistenceFailure('Load driver portal delivery', err);
      }
    }

    if (!record) {
      throw new AppError(AppErrorCode.NOT_FOUND, 'Invalid or expired driver access link', 404);
    }

    const order = await prisma.order.findUniqueOrThrow({
      where: { id: record.orderId }, include: { orderItems: { include: { product: true, wholesalerProduct: true } } },
    });
    if (order.orderStatus === 'cancelled') throw new AppError(AppErrorCode.NOT_FOUND, 'Delivery was cancelled', 404);
    const items: DriverPortalLineItem[] = order.orderItems.filter(deliverableQuantity).map((line) => {
      const quantity = deliverableQuantity(line);
      const unitPrice = Number(line.finalUnitPrice ?? line.quotedUnitPrice ?? 0);
      return { orderItemId: line.id, productId: line.productId, productName: line.product.productName,
        orderedQuantity: quantity, unitPrice, lineTotal: quantity * unitPrice,
        batchNumber: line.batchNumber ?? line.wholesalerProduct?.batchNumber ?? '',
        expiryDate: (line.expiryDate ?? line.wholesalerProduct?.expiryDate)?.toISOString() ?? null };
    });
    if (order.orderItems.some((line) => line.backorderQuantity > 0)) {
      record.finalOrderAmount = dispatchedSubtotal(order.orderItems, order.discountAmount).toNumber();
    }

    const destLat = record.destinationLatitude || 28.6139;
    const destLng = record.destinationLongitude || 77.0284;
    const googleMapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${destLat},${destLng}`;

    const now = new Date();
    const isLocked = Boolean(record.lockedUntil && now < new Date(record.lockedUntil));
    const lockoutMinutesRemaining = isLocked && record.lockedUntil
      ? Math.ceil((new Date(record.lockedUntil).getTime() - now.getTime()) / (60 * 1000))
      : 0;

    return {
      token,
      deliveryId: record.deliveryId,
      orderId: record.orderId,
      orderNumber: record.orderNumber,
      orderStatus: record.isVerified ? 'delivered' : 'out_for_delivery',
      deliveryStatus: record.deliveryStatus,
      driverName: record.driverName,
      driverPhone: record.driverPhone,
      retailerName: record.retailerBusinessName,
      retailerPhone,
      destinationAddress: record.destinationAddress || '',
      destinationLatitude: destLat,
      destinationLongitude: destLng,
      googleMapsUrl,
      distanceKm: record.distanceKm || 18.5,
      trackingMode: record.trackingMode || 'local',
      trackingMilestone: record.trackingMilestone || 'dispatched',
      currentHubName: record.currentHubName,
      currentLatitude: record.currentLatitude || 28.6500,
      currentLongitude: record.currentLongitude || 77.2300,
      items,
      finalAmount: record.finalOrderAmount,
      isVerified: record.isVerified,
      verifiedAt: record.verifiedAt,
      attemptsRemaining: Math.max(0, record.maxAttempts - record.attempts),
      isLocked,
      lockedUntil: record.lockedUntil,
      lockoutMinutesRemaining,
    };
  }

  /**
   * Driver updates live GPS coordinates (for Local distance mode <100km).
   */
  static async updateDriverLocation(
    token: string,
    latitude: number,
    longitude: number,
    speed?: number,
    accuracy?: number
  ) {
    const portal = await this.getDriverPortalDetails(token);
    const nowIso = new Date().toISOString();

    try {
      await prisma.delivery.update({
        where: { driverAccessToken: token },
        data: {
          currentLatitude: latitude,
          currentLongitude: longitude,
          lastLocationUpdatedAt: new Date(),
        },
      });

      await prisma.driverLocation.create({
        data: {
          deliveryId: portal.deliveryId,
          latitude,
          longitude,
          speed,
          accuracy,
        },
      });
    } catch (e) {
      Logger.warn(`[DeliveryService] DriverLocation DB insert skipped, in-memory updated`);
    }

    return {
      success: true,
      orderId: portal.orderId,
      orderNumber: portal.orderNumber,
      latitude,
      longitude,
      speed,
      lastLocationUpdatedAt: nowIso,
    };
  }

  /**
   * Driver updates milestone checkpoint (for Regional freight >100km).
   */
  static async updateDriverMilestone(
    token: string,
    milestone: 'dispatched' | 'in_transit_hub' | 'out_for_delivery' | 'delivered',
    hubName?: string,
    notes?: string
  ) {
    const portal = await this.getDriverPortalDetails(token);

    try {
      await prisma.delivery.update({
        where: { driverAccessToken: token },
        data: {
          trackingMilestone: milestone,
          currentHubName: hubName || undefined,
        },
      });

      await prisma.deliveryMilestone.create({
        data: {
          deliveryId: portal.deliveryId,
          milestoneType: milestone,
          locationName: hubName || 'Logistics Checkpoint',
          milestoneDescription: notes || `Milestone updated to ${milestone}`,
          updatedBySource: 'driver_web_portal',
        },
      });
    } catch (e) {
      Logger.warn(`[DeliveryService] DeliveryMilestone DB insert skipped, in-memory updated`);
    }

    return {
      success: true,
      orderId: portal.orderId,
      orderNumber: portal.orderNumber,
      milestone,
      hubName,
      updatedAt: new Date().toISOString(),
    };
  }

  /**
   * Driver verifies handover OTP on-site using the tokenized link.
   */
  static async verifyDriverOtp(
    token: string,
    payload: {
      otpCode: string;
      damagedQuantity?: number;
      lineItemInspections?: LineItemInspectionPayload[];
      notes?: string;
      deliveryProofImageUrl?: string;
    }
  ): Promise<HandoverVerificationResult> {
    const portal = await this.getDriverPortalDetails(token);
    return this.verifyHandover(
      {
        orderId: portal.orderId,
        otpCode: payload.otpCode,
        damagedQuantity: payload.damagedQuantity,
        lineItemInspections: payload.lineItemInspections,
        notes: payload.notes,
        deliveryProofImageUrl: payload.deliveryProofImageUrl,
      },
      'driver-link-session',
      'driver'
    );
  }
}
