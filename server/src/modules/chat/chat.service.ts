import { prisma } from '../../db';
import { transitionOrderLifecycleInTransaction } from '../orders/order-lifecycle.service';
import { snapshotUnitFactor, toBaseQuantity } from '../inventory/unit-batch.service';
import { InvoiceService } from '../invoice/invoice.service';
import { SchemeService, SchemeSummary } from '../schemes/scheme.service';
import { LedgerService } from '../ledger/ledger.service';
import { SenderUserType, MessageType, Prisma } from '@prisma/client';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { 
  ChatMessageDto, 
  LineItemRateProposal, 
  RateProposalResult, 
  RateProposalItemDetail, 
  OrderPriceHistoryDto,
  RateLockResult,
  RateLockItemSnapshot,
  NegotiationStatusResult
} from './chat.types';

function mapState(state: { activeProposedPrices: Prisma.JsonValue; activeProposedQuantities: Prisma.JsonValue }) {
  return {
    activeProposedPrices: (state.activeProposedPrices as Record<string, number> | null) ?? {},
    activeProposedQuantities: (state.activeProposedQuantities as Record<string, number> | null) ?? {},
  };
}

function checkVersion(clientVersion: number | undefined, state: { version: number; status: string }) {
  if (clientVersion !== undefined && clientVersion !== state.version) {
    throw new AppError(AppErrorCode.OPTIMISTIC_LOCK_ERROR, 'Partner just updated the price. Load the latest offer before trying again.', 409,
      { currentVersion: state.version, currentStatus: state.status });
  }
}

async function getLockedConfirmationState(tx: Prisma.TransactionClient, orderId: string) {
  // Concurrent first offers can both see no state before either inserts it.
  await tx.negotiationState.createMany({ data: [{ orderId }], skipDuplicates: true });
  await tx.$queryRaw`SELECT state_id FROM negotiation_states WHERE order_id = ${orderId} FOR UPDATE`;
  const state = await tx.negotiationState.findUniqueOrThrow({ where: { orderId } });
  return { ...state, ...mapState(state) };
}

export class ChatService {
  /**
   * Helper to format standard Socket.io room name for an order channel.
   */
  static getOrderRoomName(orderId: string): string {
    return `order:${orderId}`;
  }

  /**
   * Verify if a user is an authorized participant (either retailer or wholesaler) on an order.
   */
  static async verifyOrderParticipant(orderId: string, userId: string, client: Prisma.TransactionClient = prisma) {
    const order = await client.order.findFirst({
      where: { OR: [{ id: orderId }, { orderNumber: orderId }] },
      include: {
        retailer: { select: { businessName: true, phoneNumber: true } },
        wholesaler: { select: { businessName: true, phoneNumber: true } },
      },
    });

    if (!order) throw new AppError(AppErrorCode.NOT_FOUND, 'Order not found', 404);
    const isRetailer = order.retailerId === userId;
    const isWholesaler = order.wholesalerId === userId;

    return {
      isAuthorized: isRetailer || isWholesaler,
      orderId: order.id,
      orderNumber: order.orderNumber,
      connectionId: order.connectionId,
      orderStatus: order.orderStatus,
      role: isRetailer ? ('retailer' as const) : ('wholesaler' as const),
      isRetailer,
      isWholesaler,
      retailerName: order.retailer.businessName || order.retailer.phoneNumber,
      wholesalerName: order.wholesaler.businessName || order.wholesaler.phoneNumber,
    };
  }

  static async saveMessage(params: {
    orderId: string;
    senderUserId: string;
    senderUserType: SenderUserType;
    senderName?: string;
    messageText: string;
    messageType?: MessageType;
    fileAttachments?: any;
  }, tx?: Prisma.TransactionClient): Promise<ChatMessageDto> {
    const { orderId, senderUserId, senderName, messageText, messageType = 'text', fileAttachments } = params;
    const client = tx ?? prisma;
    const verification = await this.verifyOrderParticipant(orderId, senderUserId, client);
    if (!verification.isAuthorized) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'User is not an authorized sender for this order', 403);
    }
    const created = await client.chatMessage.create({
      data: {
        orderId: verification.orderId,
        connectionId: verification.connectionId,
        senderUserId,
        senderUserType: verification.role,
        messageType,
        messageText,
        fileAttachments: fileAttachments || null,
        isDelivered: true,
        deliveredAt: new Date(),
        createdAt: new Date(),
      },
      include: { senderUser: { select: { businessName: true } } },
    });
    return {
      id: created.id,
      orderId: verification.orderId,
      connectionId: created.connectionId,
      senderUserId: created.senderUserId,
      senderUserType: created.senderUserType,
      senderName: created.senderUser?.businessName || senderName || 'User',
      messageType: created.messageType,
      messageText: created.messageText || '',
      fileAttachments: created.fileAttachments,
      isDelivered: created.isDelivered,
      deliveredAt: created.deliveredAt?.toISOString() ?? null,
      createdAt: created.createdAt.toISOString(),
    };
  }

  /**
   * Submit a bilateral rate proposal or counter-offer with minimum margin validation.
   */
  static async proposeRate(params: {
    orderId: string;
    userId: string;
    userType: SenderUserType;
    userName?: string;
    items: LineItemRateProposal[];
    proposedDiscountPercent?: number;
    clientVersion?: number;
    isFinalOffer?: boolean;
    notes?: string;
  }): Promise<RateProposalResult> {
    const { orderId, userId, userName, items, notes } = params;

    // 1. Verify participant
    const verification = await this.verifyOrderParticipant(orderId, userId);
    if (!verification.isAuthorized) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Unauthorized: User is not a participant in this order', 403);
    }
  
    const userType = verification.role;
  
    const resolvedOrderId = verification.orderId;
  
    return await prisma.$transaction(async (tx) => {
      const proposalId = `prop-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
      const state = await getLockedConfirmationState(tx, resolvedOrderId);
      checkVersion(params.clientVersion, state);
      const order = await tx.order.findUniqueOrThrow({
        where: { id: resolvedOrderId }, select: { orderStatus: true, lifecycleStatus: true, wholesalerId: true, connectionId: true },
      });
      if (order.orderStatus !== 'negotiating' || ['cancelled', 'rejected', 'dispatched', 'delivered', 'partially_fulfilled'].includes(order.lifecycleStatus)) {
        throw new AppError(AppErrorCode.CONFLICT, 'This order is no longer open for negotiation', 409);
      }
  
      // Precondition 1: Cannot propose rate if order is already locked
      if (state.status === 'deal_locked') {
        throw new AppError(AppErrorCode.CONFLICT, 'Order pricing is already locked into an immutable contract', 409);
      }
  
      // Precondition 2: If final offer was previously locked, no further proposals allowed
      if (state.isFinalOffer) {
        throw new AppError(
          AppErrorCode.CONFLICT,
          'Final offer has been locked for this order. No further counter-offers or rate changes are permitted.',
          409
        );
      }
  
      // Synchronously increment version to block concurrent race-condition requests
      state.version += 1;
  
      const persistedItems = await tx.orderItem.findMany({
        where: { orderId: resolvedOrderId },
        include: { product: true, wholesalerProduct: true },
      });
      if (!persistedItems.length) {
        throw new AppError(AppErrorCode.CONFLICT, 'Order has no items to negotiate', 409);
      }
      const orderItemsData = persistedItems.map((item) => {
        const listing = item.wholesalerProduct;
        const factor = snapshotUnitFactor(item);
        return {
          id: item.id,
          productId: item.productId,
          productName: item.product.productName,
          factor,
          quantity: item.quantity,
          quotedUnitPrice: Number(item.quotedUnitPrice ?? (Number(listing?.basePrice ?? 0) * factor)),
          marginFloor: listing ? Number(listing.marginFloorPrice ?? Math.round(Number(listing.basePrice) * 70) / 100) * factor : undefined,
          moq: Math.ceil((listing?.minimumOrderQuantity ?? 10) / factor),
          godownStock: listing?.stockQuantity == null ? undefined : Math.floor(listing.stockQuantity / factor),
        };
      });

    // 3. Margin Guardrail & MOQ & Stock Validation & Item Proposals Compilation
    let totalOrderOriginalSubtotal = 0;
    let totalOrderProposedSubtotal = 0;
    let hasStockExhausted = false;
    let stockWarningMsg: string | null = null;
    const proposalItemDetails: RateProposalItemDetail[] = [];
    const contestedItemIds = new Set<string>();

    for (const proposalItem of items) {
      const found = orderItemsData.find((oi) => oi.id === proposalItem.orderItemId || oi.productId === proposalItem.orderItemId);
      if (!found) {
        throw new AppError(AppErrorCode.NOT_FOUND, `Order item "${proposalItem.orderItemId}" not found in this restock order`, 404);
      }
      if (contestedItemIds.has(found.id)) {
        throw new AppError(AppErrorCode.BAD_REQUEST, 'An order line can only be proposed once', 400);
      }
      contestedItemIds.add(found.id);

      const originalUnitPrice = found.quotedUnitPrice;
      const previousPrice = state.activeProposedPrices[found.id] ?? originalUnitPrice;
      const proposedUnitPrice = Number(proposalItem.proposedUnitPrice);

      // Edge Case 3: Invalid Price Boundaries (zero or negative)
      if (!Number.isFinite(proposedUnitPrice) || proposedUnitPrice <= 0) {
        throw new AppError(
          AppErrorCode.UNPROCESSABLE_ENTITY,
          `InvalidPriceError: Proposed unit price for "${found.productName}" must be strictly greater than zero (received ₹${proposalItem.proposedUnitPrice})`,
          422
        );
      }

      // Edge Case 3: Margin Floor Enforcement
      const marginFloor = found.marginFloor ?? Math.round(originalUnitPrice * 0.65 * 100) / 100;
      if (proposedUnitPrice < marginFloor) {
        throw new AppError(
          AppErrorCode.MARGIN_FLOOR_BREACH,
          `MarginFloorBreachError: Proposed rate ₹${proposedUnitPrice.toFixed(2)} for "${found.productName}" breaches the wholesaler margin floor of ₹${marginFloor.toFixed(2)}.`,
          422
        );
      }

      // Edge Case 8: MOQ (Minimum Order Quantity) Enforcement
      if (proposalItem.proposedQuantity !== undefined) {
        const proposedQty = proposalItem.proposedQuantity;
        const minMoq = found.moq ?? 10;
        if (!Number.isSafeInteger(proposedQty) || proposedQty < minMoq) {
          throw new AppError(
            AppErrorCode.MOQ_BREACH,
            `MoqBreachError: Proposed quantity (${proposedQty}) breaches minimum order quantity (MOQ: ${minMoq} units) for "${found.productName}".`,
            422
          );
        }
        found.quantity = proposedQty;
        state.activeProposedQuantities[found.id] = proposedQty;
      }

      // Edge Case 2: Stock Reservation Depletion Check
      const effectiveQty = state.activeProposedQuantities[found.id] ?? found.quantity;
      const godownAvailable = found.godownStock;
      const isStockSufficient = godownAvailable === undefined || godownAvailable >= effectiveQty;

      if (!isStockSufficient) {
        hasStockExhausted = true;
        stockWarningMsg = `Stock Exhausted: Wholesaler warehouse stock for "${found.productName}" is only ${godownAvailable} units (Requested: ${effectiveQty} units). Accept action is locked until stock is replenished.`;
      }

      const originalLineTotal = originalUnitPrice * effectiveQty;
      const proposedLineTotal = proposedUnitPrice * effectiveQty;
      const unitPriceDiff = originalUnitPrice - proposedUnitPrice;
      const lineSavings = originalLineTotal - proposedLineTotal;

      totalOrderOriginalSubtotal += originalLineTotal;
      totalOrderProposedSubtotal += proposedLineTotal;

      proposalItemDetails.push({
        orderItemId: found.id,
        productId: found.productId,
        productName: found.productName,
        quantity: effectiveQty,
        originalUnitPrice,
        proposedUnitPrice,
        originalLineTotal,
        proposedLineTotal,
        unitPriceDiff,
        lineSavings,
        isContested: true,
        status: 'contested',
        godownStock: godownAvailable,
        isStockSufficient,
        moq: found.moq,
      });

      // Update active proposed price in state
      state.activeProposedPrices[found.id] = proposedUnitPrice;

      await tx.orderPriceHistory.create({
        data: {
          orderId: resolvedOrderId,
          orderItemId: found.id,
          changedByUserId: userId,
          changeType: params.isFinalOffer ? 'final_offer_locked' : userType === 'retailer' ? 'retailer_counter_offer' : 'wholesaler_rate_proposal',
          previousPrice,
          newPrice: proposedUnitPrice,
          notes: proposalItem.reason || notes || null,
        },
      });
    }

    // Process uncontested items: they remain locked at their current active or quoted price
    for (const oi of orderItemsData) {
      if (!contestedItemIds.has(oi.id)) {
        const lockedUnitPrice = state.activeProposedPrices[oi.id] ?? oi.quotedUnitPrice;
        const effectiveQty = state.activeProposedQuantities[oi.id] ?? oi.quantity;
        const originalUnitPrice = oi.quotedUnitPrice;
        const originalLineTotal = originalUnitPrice * effectiveQty;
        const proposedLineTotal = lockedUnitPrice * effectiveQty;
        const lineSavings = originalLineTotal - proposedLineTotal;

        totalOrderOriginalSubtotal += originalLineTotal;
        totalOrderProposedSubtotal += proposedLineTotal;

        const isStockSufficient = oi.godownStock === undefined || oi.godownStock >= effectiveQty;
        if (!isStockSufficient) {
          hasStockExhausted = true;
          stockWarningMsg ??= `Stock Exhausted: Warehouse stock is insufficient for "${oi.productName}".`;
        }

        proposalItemDetails.push({
          orderItemId: oi.id,
          productId: oi.productId,
          productName: oi.productName,
          quantity: effectiveQty,
          originalUnitPrice,
          proposedUnitPrice: lockedUnitPrice,
          originalLineTotal,
          proposedLineTotal,
          unitPriceDiff: originalUnitPrice - lockedUnitPrice,
          lineSavings,
          isContested: false,
          status: 'locked',
          godownStock: oi.godownStock,
          isStockSufficient,
          moq: oi.moq,
        });
      }
    }

    const previousSubtotal = totalOrderOriginalSubtotal;
    const proposedSubtotal = totalOrderProposedSubtotal;
    const originalById = new Map(orderItemsData.map((line) => [line.id, line]));
    const schemeSummary = await SchemeService.evaluateOrderSchemes(tx, order.wholesalerId, order.connectionId,
      proposalItemDetails.map((line) => ({
        id: line.orderItemId, productId: line.productId, quantity: line.quantity,
        baseUnitQuantity: toBaseQuantity(line.quantity, originalById.get(line.orderItemId)!.factor), unitPrice: line.proposedUnitPrice,
      })));
    const totalSavings = previousSubtotal - proposedSubtotal;
    const contestedItemsCount = items.length;
    const uncontestedItemsCount = orderItemsData.length - items.length;

    // Requirement 1: State Machine Transition (DO NOT AUTO-LOCK!)
    state.status = (params.isFinalOffer ? 'final_offer_locked' : 'rate_proposed') as any;
    state.isFinalOffer = Boolean(params.isFinalOffer);
    state.lastProposerUserId = userId;
  
    // Proposer accepts their own offer; counterparty must explicitly choose to Accept or Counter
    if (userType === 'retailer') {
      state.retailerConfirmed = true;
      state.wholesalerConfirmed = false;
    } else {
      state.wholesalerConfirmed = true;
      state.retailerConfirmed = false;
    }
  
    await tx.negotiationState.update({
      where: { orderId: resolvedOrderId },
      data: {
        version: state.version,
        status: state.status,
        isFinalOffer: state.isFinalOffer,
        lastProposerUserId: state.lastProposerUserId,
        retailerConfirmed: state.retailerConfirmed,
        wholesalerConfirmed: state.wholesalerConfirmed,
        activeProposedPrices: state.activeProposedPrices,
        activeProposedQuantities: state.activeProposedQuantities,
      },
    });
  
    const senderDisplayName: string = userName || (userType === 'retailer' ? verification.retailerName : verification.wholesalerName) || (userType === 'retailer' ? 'Retailer' : 'Wholesaler');
  
    // Generate structured system Chat Message
    const offerLabel = params.isFinalOffer ? '🔒 FINAL TAKE-IT-OR-LEAVE-IT OFFER' : 'proposed a counter-offer';
    const contestedNames = items.map(pi => {
      const it = orderItemsData.find(oi => oi.id === pi.orderItemId || oi.productId === pi.orderItemId);
      return it ? it.productName.split(' ')[0] : 'Item';
    }).join(' & ');
  
    const summaryText = uncontestedItemsCount > 0
      ? `${senderDisplayName} ${offerLabel} on ${contestedItemsCount} item(s) [${contestedNames}] while ${uncontestedItemsCount} item(s) remain locked. Recalculated Order Total: ₹${proposedSubtotal.toLocaleString('en-IN')} (saves ₹${totalSavings.toLocaleString('en-IN')}). Pending response.`
      : `${senderDisplayName} ${offerLabel} across all ${contestedItemsCount} items. Recalculated Order Total: ₹${proposedSubtotal.toLocaleString('en-IN')} (saves ₹${totalSavings.toLocaleString('en-IN')}). Pending response.`;
  
    const systemMessage = await this.saveMessage({
      orderId: resolvedOrderId,
      senderUserId: userId,
      senderUserType: userType,
      senderName: senderDisplayName,
      messageType: 'system',
      messageText: summaryText,
      fileAttachments: {
        type: 'rate_proposal',
        proposalId,
        version: state.version,
        isFinalOffer: state.isFinalOffer,
        proposerUserId: userId,
        proposerName: senderDisplayName,
        proposerRole: userType,
        items: proposalItemDetails,
        previousSubtotal,
        proposedSubtotal,
        totalSavings,
        contestedItemsCount,
        uncontestedItemsCount,
        stockWarning: stockWarningMsg,
        stockExhausted: hasStockExhausted,
        notes: notes || null,
        status: state.status as any,
        timestamp: new Date().toISOString(),
      },
    }, tx);
  
    return {
      schemeSummary,
      proposalId,
      orderId: resolvedOrderId,
      orderNumber: verification.orderNumber,
      version: state.version,
      status: state.status as any,
      isFinalOffer: state.isFinalOffer,
      proposerUserId: userId,
      proposerName: senderDisplayName,
      proposerRole: userType,
      items: proposalItemDetails,
      previousSubtotal,
      proposedSubtotal,
      totalSavings,
      orderTotalAmount: proposedSubtotal,
      contestedItemsCount,
      uncontestedItemsCount,
      stockWarning: stockWarningMsg,
      stockExhausted: hasStockExhausted,
      notes: notes || undefined,
      createdAt: new Date().toISOString(),
      systemMessage,
    };
  });
}

  /**
   * Mutual Bilateral Rate Confirmation & Deal Locking Mechanism.
   * Requires matching confirmation from both retailer and wholesaler.
   * Implements Row-Level Locking to prevent race conditions during deal lock.
   */
  static async confirmRate(params: {
    orderId: string;
    userId: string;
    userType: SenderUserType;
    userName?: string;
    clientVersion?: number;
    notes?: string;
  }): Promise<RateLockResult> {
    const { orderId, userId, userName, notes } = params;
  
    // 1. Verify participant (Read-only, outside transaction)
    const verification = await this.verifyOrderParticipant(orderId, userId);
    if (!verification.isAuthorized) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Unauthorized: User is not a participant in this order', 403);
    }
  
    const userType = verification.role;
    const resolvedOrderId = verification.orderId;
  
    return await prisma.$transaction(async (tx) => {
      // 2. Lock the negotiation state row to prevent concurrent confirms
      const state = await getLockedConfirmationState(tx, resolvedOrderId);
      checkVersion(params.clientVersion, state);
  
      if (state.status === 'deal_locked') {
        throw new AppError(AppErrorCode.CONFLICT, 'Order pricing is already locked into an immutable contract', 409);
      }
  
      
      const lifecycle = await tx.order.findUniqueOrThrow({
        where: { id: resolvedOrderId },
        select: { orderStatus: true, lifecycleStatus: true, wholesalerId: true, connectionId: true },
      });
      if (lifecycle.orderStatus !== 'negotiating' || ['dispatched', 'delivered', 'partially_fulfilled', 'cancelled', 'rejected'].includes(lifecycle.lifecycleStatus)) {
        throw new AppError(AppErrorCode.CONFLICT, 'This order is no longer open for negotiation', 409);
      }
      state.version += 1;

      const persistedItems = await tx.orderItem.findMany({
        where: { orderId: resolvedOrderId },
        include: { product: true, wholesalerProduct: true },
      });
      if (!persistedItems.length) {
        throw new AppError(AppErrorCode.CONFLICT, 'Order has no items to negotiate', 409);
      }
      const orderItemsData = persistedItems.map((item) => {
        const factor = snapshotUnitFactor(item);
        const quantity = state.activeProposedQuantities[item.id] ?? item.quantity;
        const godownStock = item.wholesalerProduct?.stockQuantity;
        return {
          id: item.id,
          productId: item.productId,
          productName: item.product.productName,
          quantity,
          baseUnitQuantity: toBaseQuantity(quantity, factor),
          quotedUnitPrice: state.activeProposedPrices[item.id] ?? Number(item.quotedUnitPrice ?? (Number(item.wholesalerProduct?.basePrice ?? 0) * factor)),
          godownStock: godownStock == null ? null : Math.floor(godownStock / factor),
        };
      });

      for (const item of orderItemsData) {
        if (item.godownStock != null && item.godownStock < item.quantity) {
          throw new AppError(
            AppErrorCode.STOCK_EXHAUSTED,
            `StockExhaustedError: Cannot accept offer for "${item.productName}" (Available: ${item.godownStock}, Requested: ${item.quantity}).`,
            409,
          );
        }
      }

      const lockedItemSnapshots: RateLockItemSnapshot[] = orderItemsData.map((item) => ({
        orderItemId: item.id,
        productName: item.productName,
        quantity: item.quantity,
        finalUnitPrice: item.quotedUnitPrice,
        lineTotal: item.quotedUnitPrice * item.quantity,
      }));
  
      const schemeSummary = await SchemeService.evaluateOrderSchemes(tx, lifecycle.wholesalerId, lifecycle.connectionId,
        orderItemsData.map((line) => ({ ...line, unitPrice: line.quotedUnitPrice })));
      const finalPrice = schemeSummary.netPayableBeforeGst;
  
      // 4. Mark current participant's confirmation
      if (userType === 'retailer') {
        state.retailerConfirmed = true;
      } else {
        state.wholesalerConfirmed = true;
      }
  
      await tx.negotiationState.update({
        where: { orderId: resolvedOrderId },
        data: {
          version: state.version,
          retailerConfirmed: state.retailerConfirmed,
          wholesalerConfirmed: state.wholesalerConfirmed,
        },
      });

      const senderDisplayName: string = userName || (userType === 'retailer' ? verification.retailerName : verification.wholesalerName) || (userType === 'retailer' ? 'Retailer' : 'Wholesaler');
  
      // 5. Check if Bilateral Agreement is reached (BOTH confirmed)
      const isBothConfirmed = state.retailerConfirmed && state.wholesalerConfirmed;
  
      if (isBothConfirmed) {
        state.status = 'deal_locked';
        const lockedAt = new Date().toISOString();
  
        await tx.negotiationState.update({
          where: { orderId: resolvedOrderId },
          data: { status: 'deal_locked' },
        });
        await tx.order.update({
          where: { id: resolvedOrderId },
          data: { orderStatus: 'deal_locked', finalPrice, discountAmount: schemeSummary.totalSchemeDiscount,
            finalPriceEnteredAt: new Date(), finalPriceAcceptedAt: new Date() },
        });
        for (const item of lockedItemSnapshots) {
          const line = orderItemsData.find((entry) => entry.id === item.orderItemId)!;
          await tx.orderItem.update({
            where: { id: item.orderItemId },
            data: {
              quantity: line.quantity, baseUnitQuantity: line.baseUnitQuantity,
              finalUnitPrice: item.finalUnitPrice, lineTotal: item.lineTotal, priceLockedAt: new Date(),
            },
          });
        }
        await tx.orderPriceHistory.create({
          data: {
            orderId: resolvedOrderId,
            changedByUserId: userId,
            changeType: 'deal_locked',
            newPrice: finalPrice,
            notes: notes || 'Bilateral Rate Locked by mutual confirmation',
          },
        });

        // Celebratory System Message
        const systemMessage = await this.saveMessage({
          orderId: resolvedOrderId,
          senderUserId: userId,
          senderUserType: userType,
          senderName: senderDisplayName,
          messageType: 'system',
          messageText: `🤝 BILATERAL RATE LOCKED! Both parties confirmed agreed rates. Order total: ₹${finalPrice.toLocaleString('en-IN')}. Frozen for delivery dispatch.`,
          fileAttachments: {
            type: 'deal_locked',
            finalPrice,
            lockedAt: lockedAt,
            lockedItems: lockedItemSnapshots,
            schemeSummary,
            appliedSchemes: schemeSummary.appliedSchemes,
            eligibleCashDiscount: schemeSummary.eligibleCashDiscount,
            notes: notes || null,
          },
        }, tx);
  
        if (lifecycle.lifecycleStatus === 'submitted' && (userType === 'retailer' || userType === 'wholesaler')) {
          await transitionOrderLifecycleInTransaction(tx, {
            orderId: resolvedOrderId,
            toStatus: 'accepted',
            actorUserId: userId,
            actorRole: userType,
            reason: { code: 'bilateral_rate_locked', message: 'Both trading parties confirmed the negotiated order prices' },
            expectedFromStatus: 'submitted',
          });
        } else {
          await LedgerService.checkOrderCreditInTransaction(tx, resolvedOrderId, new Prisma.Decimal(finalPrice), 'lock');
        }
        return {
          schemeSummary,
          orderId: resolvedOrderId,
          orderNumber: verification.orderNumber,
          version: state.version,
          orderStatus: 'deal_locked',
          isDealLocked: true,
          retailerConfirmed: state.retailerConfirmed,
          wholesalerConfirmed: state.wholesalerConfirmed,
          finalPrice,
          lockedAt,
          confirmedBy: {
            userId,
            role: userType,
            name: senderDisplayName,
          },
          lockedItems: lockedItemSnapshots,
          systemMessage,
        };
      }

      // Pending counterparty confirmation
      const counterpartRole = userType === 'retailer' ? 'wholesaler' : 'retailer';
      const pendingSystemMessage = await this.saveMessage({
        orderId: resolvedOrderId,
        senderUserId: userId,
        senderUserType: userType,
        senderName: senderDisplayName,
        messageType: 'system',
        messageText: `✍️ ${senderDisplayName} confirmed agreed rate (₹${finalPrice.toLocaleString('en-IN')}). Awaiting ${counterpartRole} confirmation to seal the deal.`,
        fileAttachments: {
          type: 'rate_confirmation_pending',
          proposerRole: userType,
          finalPrice,
          retailerConfirmed: state.retailerConfirmed,
          wholesalerConfirmed: state.wholesalerConfirmed,
        },
      }, tx);

      return {
        schemeSummary,
        orderId: resolvedOrderId,
        orderNumber: verification.orderNumber,
        version: state.version,
        orderStatus: 'negotiating',
        isDealLocked: false,
        retailerConfirmed: state.retailerConfirmed,
        wholesalerConfirmed: state.wholesalerConfirmed,
        finalPrice,
        lockedAt: null,
        confirmedBy: {
          userId,
          role: userType,
          name: senderDisplayName,
        },
        lockedItems: lockedItemSnapshots,
        systemMessage: pendingSystemMessage,
      };
    }, { maxWait: 5_000, timeout: 15_000 });
  }

  /**
   * Retrieve current live negotiation state, items, and confirmation status.
   */
  static async getNegotiationStatus(orderId: string, userId: string): Promise<NegotiationStatusResult> {
    const verification = await this.verifyOrderParticipant(orderId, userId);
    if (!verification.isAuthorized) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'User is not a participant in this order', 403);
    }
    const resolvedOrderId = verification.orderId;
    const dbOrder = await prisma.order.findUniqueOrThrow({
      where: { id: resolvedOrderId },
      include: { negotiationState: true, orderItems: { include: { product: true, wholesalerProduct: true } } },
    });
    const persisted = dbOrder.negotiationState;
    const state = {
      version: persisted?.version ?? 1,
      status: persisted?.status ?? (dbOrder.orderStatus === 'deal_locked' ? 'deal_locked' : 'quoted'),
      isFinalOffer: persisted?.isFinalOffer ?? false,
      retailerConfirmed: persisted?.retailerConfirmed ?? false,
      wholesalerConfirmed: persisted?.wholesalerConfirmed ?? false,
      ...mapState(persisted ?? { activeProposedPrices: null, activeProposedQuantities: null }),
    };
    const rawItems = dbOrder.orderItems.map((item) => ({
      id: item.id,
      productId: item.productId,
      productName: item.product.productName,
      quantity: state.status === 'deal_locked' ? item.quantity : state.activeProposedQuantities[item.id] ?? item.quantity,
      factor: snapshotUnitFactor(item),
      unitName: item.unitName,
      lockedPrice: item.finalUnitPrice?.toNumber(),
      quotedUnitPrice: Number(item.quotedUnitPrice ?? Number(item.wholesalerProduct?.basePrice ?? 0) * snapshotUnitFactor(item)),
    }));

    let catalogSubtotal = 0;
    let currentSubtotal = 0;

    const items = rawItems.map((item) => {
      const catalogPrice = item.quotedUnitPrice;
      const activePrice = state.status === 'deal_locked'
        ? item.lockedPrice ?? state.activeProposedPrices[item.id] ?? catalogPrice
        : state.activeProposedPrices[item.id] ?? catalogPrice;
      const isPriceModified = activePrice !== catalogPrice;

      catalogSubtotal += catalogPrice * item.quantity;
      currentSubtotal += activePrice * item.quantity;

      return {
        orderItemId: item.id,
        productName: item.productName,
        quantity: item.quantity,
        quotedUnitPrice: catalogPrice,
        activeProposedPrice: activePrice,
        unitName: item.unitName,
        baseUnitQuantity: toBaseQuantity(item.quantity, item.factor),
        lineTotal: activePrice * item.quantity,
        isPriceModified,
        gstRate: InvoiceService.getHsnAndGstRate(item.productName).gstRate,
      };
    });

    let schemeSummary: SchemeSummary;
    if (state.status === 'deal_locked') {
      schemeSummary = await SchemeService.getLockedSummary(dbOrder.id, dbOrder.finalPriceAcceptedAt) ??
        SchemeService.historicalSummary(Number(dbOrder.finalPrice ?? currentSubtotal));
    } else {
      schemeSummary = await SchemeService.evaluateOrderSchemes(prisma, dbOrder.wholesalerId, dbOrder.connectionId, rawItems.map((line) => ({
        id: line.id, productId: line.productId, quantity: line.quantity,
        baseUnitQuantity: toBaseQuantity(line.quantity, line.factor), unitPrice: state.activeProposedPrices[line.id] ?? line.quotedUnitPrice,
      })));
    }
    return {
      schemeSummary,
      viewerRole: verification.role,
      orderId: resolvedOrderId,
      orderNumber: verification.orderNumber,
      version: state.version,
      status: state.status as any,
      isFinalOffer: state.isFinalOffer,
      orderStatus: ['cancelled', 'rejected'].includes(dbOrder.lifecycleStatus)
        ? dbOrder.lifecycleStatus : state.status === 'deal_locked' ? 'deal_locked' : dbOrder.orderStatus,
      retailerConfirmed: state.retailerConfirmed,
      wholesalerConfirmed: state.wholesalerConfirmed,
      isDealLocked: state.status === 'deal_locked',
      currentSubtotal,
      catalogSubtotal,
      finalPrice: dbOrder.finalPrice == null ? null : Number(dbOrder.finalPrice),
      lockedAt: dbOrder?.finalPriceAcceptedAt?.toISOString() || null,
      retailerName: verification.retailerName || 'Retailer',
      wholesalerName: verification.wholesalerName || 'Wholesaler',
      items,
    };
  }

  /**
   * Retrieve price negotiation history / audit trail for an order.
   */
  static async getOrderPriceHistory(orderId: string): Promise<OrderPriceHistoryDto[]> {
    const records = await prisma.orderPriceHistory.findMany({
      where: { orderId },
      include: { orderItem: { include: { product: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return records.map((record) => ({
      id: record.id,
      orderId: record.orderId,
      orderItemId: record.orderItemId,
      productName: record.orderItem?.product.productName ?? null,
      changedByUserId: record.changedByUserId,
      changeType: record.changeType,
      previousPrice: record.previousPrice == null ? null : Number(record.previousPrice),
      newPrice: record.newPrice == null ? null : Number(record.newPrice),
      notes: record.notes,
      createdAt: record.createdAt.toISOString(),
    }));
  }

  static async getOrderMessages(orderId: string, limit = 50, before?: string): Promise<ChatMessageDto[]> {
    const messages = await prisma.chatMessage.findMany({
      where: { orderId, createdAt: before ? { lt: new Date(before) } : undefined },
      include: { senderUser: { select: { businessName: true } } },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return messages.reverse().map((message) => ({
      id: message.id,
      orderId: message.orderId ?? orderId,
      connectionId: message.connectionId,
      senderUserId: message.senderUserId,
      senderUserType: message.senderUserType,
      senderName: message.senderUser?.businessName || (message.senderUserType === 'retailer' ? 'Retailer' : 'Wholesaler'),
      messageType: message.messageType,
      messageText: message.messageText ?? '',
      fileAttachments: message.fileAttachments,
      isDelivered: message.isDelivered,
      deliveredAt: message.deliveredAt?.toISOString() ?? null,
      createdAt: message.createdAt.toISOString(),
    }));
  }
}
