import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { OrderLifecycleStatus } from '@prisma/client';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { OrderLifecycleService } from './order-lifecycle.service';
import { transitionOrderLifecycleSchema } from './order-lifecycle.validation';
import { LedgerService } from '../ledger/ledger.service';
import { prisma } from '../../db';
import { OrderFulfillmentService } from './order-fulfillment.service';

const zOrderId = z.string().uuid();
const cancellationReason = z.string().trim().min(3).max(500);
const cancelSchema = z.object({ reason: cancellationReason.default('Buyer cancelled before loading') });
const requestSchema = z.object({ reason: cancellationReason });
const decisionSchema = z.object({
  decision: z.enum(['approve', 'reject']), penaltyAmount: z.number().min(0).max(500_000).multipleOf(0.01).default(0),
  notes: z.string().trim().max(500).optional(),
});
const backorderSchema = z.object({ decisions: z.array(z.object({
  orderItemId: z.string().min(1), action: z.enum(['keep', 'cancel']),
})).min(1).max(500) });

function fulfillmentAction<T>(
  side: 'buyer' | 'seller',
  action: (id: string, actor: string, body: unknown) => Promise<T>,
  status = 200,
) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const user = req.user!;
      if (side === 'buyer' ? !user.canBuy : user.userType !== 'wholesaler') {
        throw new AppError(AppErrorCode.FORBIDDEN, 'This action is unavailable for your trading role', 403);
      }
      const data = await action(String(req.params.orderId), user.tenantId, req.body ?? {});
      res.status(status).json({ success: true, data });
    } catch (error) { next(error); }
  };
}

export class OrderLifecycleController {
  static tempoLoaded = fulfillmentAction('seller', (id, actor) => OrderFulfillmentService.tempoLoaded(id, actor));
  static cancel = fulfillmentAction('buyer', (id, actor, body) => OrderFulfillmentService.cancelBeforeLoading(id, actor, cancelSchema.parse(body).reason));
  static cancelRequest = fulfillmentAction('buyer', (id, actor, body) => OrderFulfillmentService.requestCancellation(id, actor, requestSchema.parse(body).reason));
  static cancelDecision = fulfillmentAction('seller', (id, actor, body) => {
    const { decision, penaltyAmount, notes } = decisionSchema.parse(body);
    return OrderFulfillmentService.decideCancellation(id, actor, decision, penaltyAmount, notes);
  });
  static backorderDecision = fulfillmentAction('buyer', (id, actor, body) => OrderFulfillmentService.decideBackorders(id, actor, backorderSchema.parse(body).decisions));
  static dispatchBackorder = fulfillmentAction('seller', (id, actor) => OrderFulfillmentService.createBackorder(id, actor), 201);

  static async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const authReq = req as AuthenticatedRequest;
      if (!authReq.user?.tenantId) throw new AppError(AppErrorCode.UNAUTHORIZED, 'Authentication is required', 401);
      const from = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0).parse(req.query.offset);
      const [total, orders] = await Promise.all([
        prisma.order.count({ where: { OR: [{ retailerId: authReq.user.tenantId }, { wholesalerId: authReq.user.tenantId }] } }),
        prisma.order.findMany({
          where: { OR: [{ retailerId: authReq.user.tenantId }, { wholesalerId: authReq.user.tenantId }] },
          include: {
            retailer: { select: { id: true, businessName: true, fullName: true, phoneNumber: true, addresses: true } },
            wholesaler: { select: { id: true, businessName: true, fullName: true } },
            orderItems: { include: { product: true, wholesalerProduct: true } },
            negotiationState: { select: { status: true, version: true, retailerConfirmed: true, wholesalerConfirmed: true,
              activeProposedPrices: true, activeProposedQuantities: true } },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: from,
          take: 100,
        }),
      ]);
      const payments = await LedgerService.orderPaymentSummaries(orders);
      const data = orders.map((order) => {
        const payment = payments.get(order.id);
        if (payment) return { ...order, ...payment };
        const confirmed = ['accepted', 'picking', 'dispatched', 'delivered', 'partially_fulfilled'].includes(order.lifecycleStatus) ||
          ['confirmed', 'deal_locked', 'price_locked', 'packing', 'ready_for_dispatch', 'in_transit', 'out_for_delivery', 'delivered'].includes(order.orderStatus);
        const total = Number(order.finalPrice ?? order.subtotal ?? 0);
        return confirmed && total > 0 ? { ...order, paymentStatus: 'UNPAID', orderTotal: total, paidAmount: 0,
          remainingDue: total, sellerId: order.wholesalerId } : order;
      });
      res.status(200).json({ success: true, data, total, nextOffset: from + orders.length < total && orders.length ? from + orders.length : null, error: null });
    } catch (error) { next(error); }
  }

  static async transition(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const authReq = req as AuthenticatedRequest;
      if (!authReq.user) {
        throw new AppError(AppErrorCode.UNAUTHORIZED, 'Authentication is required', 401);
      }

      const orderId = Array.isArray(req.params.orderId)
        ? req.params.orderId[0]
        : String(req.params.orderId);
      const parsedOrderId = zOrderId.safeParse(orderId);
      if (!parsedOrderId.success) {
        throw new AppError(AppErrorCode.BAD_REQUEST, 'A valid order ID is required', 400);
      }

      const input = transitionOrderLifecycleSchema.parse(req.body);
      const result = await OrderLifecycleService.transition({
        orderId: parsedOrderId.data,
        toStatus: input.toStatus as OrderLifecycleStatus,
        ...(input.expectedFromStatus ? { expectedFromStatus: input.expectedFromStatus as OrderLifecycleStatus } : {}),
        actorUserId: authReq.user.tenantId,
        actorRole: authReq.user.userType,
        actorReference: authReq.user.principalKind === 'owner' ? undefined : authReq.user.principalId,
        reason: input.reason,
      });

      res.status(200).json({ success: true, data: result, error: null });
    } catch (error) {
      next(error);
    }
  }
}
