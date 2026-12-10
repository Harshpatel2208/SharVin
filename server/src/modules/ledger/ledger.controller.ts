import { prisma as payoutDb } from '../../db';
import { payoutDetailsSchema, directSettlementSchema } from './ledger.validation';
import { Response, NextFunction } from 'express';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { z } from 'zod';
import { AuthenticatedRequest } from '../../types/auth.types';
import { LedgerService } from './ledger.service';
import { Logger } from '../../utils/logger';
import { 
  recordPaymentSchema, 
  postOrderSchema,
  updateCreditTermsSchema,
  creditOverrideSchema,
  demandPaymentSchema,
  splitSettlementSchema,
  offlinePaymentSchema, verifyPaymentSchema, rejectPaymentSchema,
} from './ledger.validation';

function parseBody<T>(schema: z.ZodType<T>, body: unknown) {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AppError(AppErrorCode.BAD_REQUEST, parsed.error.issues[0].message, 400);
  return parsed.data;
}

const payoutSelect = {
  bankAccountHolderName: true, bankAccountNumber: true, bankIfscCode: true, bankName: true, bankBranch: true, upiId: true,
  user: { select: { businessName: true, fullName: true } },
} as const;

async function getPayout(tenantId: string) {
  const result = await payoutDb.wholesalerProfile.findUnique({ where: { userId: tenantId }, select: payoutSelect });
  return {
    businessName: result?.user.businessName || result?.user.fullName || '',
    bankAccountName: result?.bankAccountHolderName ?? null, bankAccountNumber: result?.bankAccountNumber ?? null,
    bankIfsc: result?.bankIfscCode ?? null, bankName: result?.bankName ?? null, bankBranch: result?.bankBranch ?? null,
    upiId: result?.upiId ?? null, hasUpi: !!result?.upiId,
    hasBankDetails: !!(result?.bankAccountHolderName && result.bankAccountNumber && result.bankIfscCode),
  };
}

type DirectResult = Awaited<ReturnType<typeof LedgerService.submitDirectSettlement>>;
const ledgerParties = { retailerId: true, wholesalerId: true } as const;
type LedgerParties = { retailerId: string; wholesalerId: string };

function ledgerRooms({ retailerId, wholesalerId }: LedgerParties, orderId?: string) {
  const rooms = [`tenant-ledger:${retailerId}`, `tenant-ledger:${wholesalerId}`];
  if (orderId) rooms.push(`order:${orderId}`);
  return rooms;
}

function orderRooms(orderId: string, { retailerId, wholesalerId }: LedgerParties) {
  return [`order:${orderId}`, `tenant-order-updates:${retailerId}`, `tenant-order-updates:${wholesalerId}`];
}

function findOrderParties(orderId: string) {
  return payoutDb.order.findUnique({ where: { id: orderId }, select: ledgerParties });
}

function replyDirect(req: AuthenticatedRequest, res: Response, result: DirectResult) {
  const { payment, voucherId } = result;
  const data = { paymentId: payment.id, paymentStatus: payment.paymentStatus, voucherId };
  const room = req.app.get('io')?.to([`tenant-ledger:${payment.retailerId}`, `tenant-ledger:${payment.wholesalerId}`]);
  room?.emit(payment.paymentStatus === 'pending' ? 'ledger:settlement_pending' :
    payment.paymentStatus === 'verified' ? 'ledger:settlement_confirmed' : 'ledger:settlement_rejected', data);
  res.json({ success: true, data });
}

export class LedgerController {
  static async ownPayout(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try { res.set('Cache-Control', 'no-store').json({ success: true, data: await getPayout(req.user!.tenantId) }); }
    catch (error) { next(error); }
  }

  static async updatePayout(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const input = parseBody(payoutDetailsSchema, req.body);
      const updated = await payoutDb.wholesalerProfile.updateMany({ where: { userId: req.user!.tenantId, user: { canSell: true } }, data: {
        bankAccountHolderName: input.bankAccountName, bankAccountNumber: input.bankAccountNumber, bankIfscCode: input.bankIfsc,
        bankName: input.bankName, bankBranch: input.bankBranch, upiId: input.upiId,
      } });
      if (!updated.count) throw new AppError(AppErrorCode.FORBIDDEN, 'Only seller businesses can configure payout details', 403);
      res.set('Cache-Control', 'no-store').json({ success: true, data: await getPayout(req.user!.tenantId) });
    } catch (error) { next(error); }
  }

  static async partnerPayout(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const id = String(req.params.partnerId);
      const connection = await payoutDb.retailerWholesalerConnection.findFirst({ where: {
        retailerId: req.user!.tenantId, connectionStatus: 'active', OR: [{ id }, { wholesalerId: id }],
      }, select: { wholesalerId: true } });
      if (!connection) throw new AppError(AppErrorCode.FORBIDDEN, 'An active supplier relationship is required', 403);
      res.set('Cache-Control', 'no-store').json({ success: true, data: await getPayout(connection.wholesalerId) });
    } catch (error) { next(error); }
  }

  static async submitDirect(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const actor = req.user!;
      const canManage = (actor.permissions ?? []).some((permission) => permission === '*' || permission === 'ledger.manage');
      replyDirect(req, res, await LedgerService.submitDirectSettlement(actor.tenantId, parseBody(directSettlementSchema, req.body), canManage));
    }
    catch (error) { next(error); }
  }

  static async pendingDirect(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try { res.json({ success: true, data: await LedgerService.pendingDirectSettlements(req.user!.tenantId, String(req.params.partnerId)) }); }
    catch (error) { next(error); }
  }

  static async confirmDirect(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try { replyDirect(req, res, await LedgerService.decideDirectSettlement(req.user!.tenantId, String(req.params.paymentId))); }
    catch (error) { next(error); }
  }

  static async rejectDirect(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { reason } = parseBody(rejectPaymentSchema, req.body);
      replyDirect(req, res, await LedgerService.decideDirectSettlement(req.user!.tenantId, String(req.params.paymentId), reason));
    } catch (error) { next(error); }
  }

  static async listRelationships(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try { res.json({ success: true, data: await LedgerService.listRelationships(req.user!.tenantId) }); }
    catch (error) { next(error); }
  }

  static async sendReminder(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      await LedgerService.sendCreditReminder(req.user!.tenantId, String(req.params.partnerId));
      res.json({ success: true, data: { sent: true } });
    } catch (error) { next(error); }
  }

  static async initiateOffline(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    res.set('Cache-Control', 'private, no-store');
    try {
      const data = await LedgerService.initiateOfflinePayment(req.user!.tenantId, parseBody(offlinePaymentSchema, req.body));
      res.status(201).json({ success: true, data });
    } catch (error) { next(error); }
  }

  static async pendingOffline(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    res.set('Cache-Control', 'private, no-store');
    try { res.json({ success: true, data: await LedgerService.pendingOfflinePayments(req.user!.tenantId, String(req.params.partnerId)) }); }
    catch (error) { next(error); }
  }

  static async verifyOffline(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    res.set('Cache-Control', 'private, no-store');
    try {
      const { otp, settlementCycle } = parseBody(verifyPaymentSchema, req.body);
      const data = await LedgerService.verifyOfflinePayment(req.user!.tenantId, String(req.params.paymentId), otp, settlementCycle);
      if (!data.replayed) {
        req.app.get('io')?.to([`tenant-ledger:${data.payment.retailerId}`, `tenant-ledger:${data.payment.wholesalerId}`])
          .emit('ledger_updated', { type: 'payment_received', ledgerId: data.ledgerSummary.ledgerId, paymentId: data.payment.paymentId });
      }
      res.json({ success: true, data });
    } catch (error) { next(error); }
  }

  static async rejectOffline(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { reason } = parseBody(rejectPaymentSchema, req.body);
      res.json({ success: true, data: await LedgerService.rejectOfflinePayment(req.user!.tenantId, String(req.params.paymentId), reason) });
    } catch (error) { next(error); }
  }
  /**
   * GET /api/v1/ledger/accounts/:partnerId
   * Retrieve active ledger account summary, outstanding balance, and credit terms.
   */
  static async getLedgerAccount(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const partnerId = Array.isArray(req.params.partnerId) ? req.params.partnerId[0] : String(req.params.partnerId);
      const user = req.user!;

      const summary = await LedgerService.getLedgerAccount(
        partnerId,
        user.tenantId,
        user.userType
      );

      res.status(200).json({
        success: true,
        data: summary,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to retrieve ledger account',
      });
    }
  }

  /**
   * GET /api/v1/ledger/transactions/:partnerId
   * Retrieve chronological statement of ledger debits and credits.
   */
  static async getLedgerTransactions(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const partnerId = Array.isArray(req.params.partnerId) ? req.params.partnerId[0] : String(req.params.partnerId);
      const user = req.user!;
      const limit = req.query.limit ? Number(req.query.limit) : 50;

      const transactions = await LedgerService.getLedgerTransactions(
        partnerId,
        user.tenantId,
        user.userType,
        limit
      );

      res.status(200).json({
        success: true,
        data: transactions,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to retrieve ledger transactions',
      });
    }
  }

  /**
   * POST /api/v1/ledger/payments
   * Record a payment settlement (Cash, UPI, Bank Transfer, Cheque) against outstanding balance.
   */
  static async recordPayment(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      const validatedInput = recordPaymentSchema.parse(req.body);

      const result = await LedgerService.recordPaymentSettlement(
        validatedInput,
        user.userId,
        user.userType
      );

      // Broadcast realtime event if Socket.io is attached
      const io = req.app.get('io');
      if (io) {
        const orderRoom = validatedInput.orderId ? `order:${validatedInput.orderId}` : null;
        const parties = await payoutDb.ledgerAccount.findUnique({
          where: { id: result.ledgerId },
          select: ledgerParties,
        }).catch((error) => {
          Logger.warn('Unable to resolve payment socket recipients', error);
          return null;
        });

        const eventPayload = {
          type: 'payment_received',
          amount: result.amount,
          paymentMethod: result.paymentMethod,
          receiptNumber: result.receiptNumber,
          newBalance: result.newBalance,
          timestamp: result.paymentDate,
        };

        if (parties) io.to(ledgerRooms(parties, validatedInput.orderId)).emit('ledger_updated', eventPayload);
        if (orderRoom) {
          io.to(orderRoom).emit('new_message', {
            id: `sys-msg-${Date.now()}`,
            orderId: validatedInput.orderId,
            connectionId: 'conn-system',
            senderUserId: user.userId,
            senderUserType: user.userType,
            senderName: user.businessName || 'System',
            messageType: 'system',
            messageText: `💰 Payment of ₹${result.amount.toLocaleString('en-IN')} received via ${result.paymentMethod.toUpperCase()} (Receipt: ${result.receiptNumber}). Net balance: ₹${result.newBalance.toLocaleString('en-IN')}.`,
            fileAttachments: {
              type: 'ledger_settlement',
              receiptNumber: result.receiptNumber,
              amount: result.amount,
              paymentMethod: result.paymentMethod,
              newBalance: result.newBalance,
            },
            isDelivered: true,
            createdAt: new Date().toISOString(),
          });
        }
      }

      res.status(201).json({
        success: true,
        message: result.message,
        data: result,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      if (error.name === 'ZodError') {
        res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: error.errors,
        });
        return;
      }

      res.status(400).json({
        success: false,
        error: error.message || 'Failed to record payment settlement',
      });
    }
  }

  /**
   * POST /api/v1/ledger/orders/:orderId/post
   * Explicitly post delivered order to B2B ledger.
   */
  static async postOrderToLedger(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const orderId = Array.isArray(req.params.orderId) ? req.params.orderId[0] : String(req.params.orderId);
      const validatedInput = postOrderSchema.parse({
        ...req.body,
        orderId,
      });

      const result = await LedgerService.postDeliveredOrderToLedger(
        validatedInput.orderId,
        validatedInput.notes
      );

      res.status(200).json({
        success: true,
        message: 'Order posted to ledger successfully',
        data: result,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(400).json({
        success: false,
        error: error.message || 'Failed to post order to ledger',
      });
    }
  }

  /**
   * POST /api/v1/ledger/orders/:orderId/rollback
   * Reverse ledger debits and update running credit balances when order is cancelled or rejected (Edge Case 7).
   */
  static async rollbackCancelledOrder(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const orderId = Array.isArray(req.params.orderId) ? req.params.orderId[0] : String(req.params.orderId);
      const user = req.user!;
      const { partnerId, reason, amount } = req.body || {};
      const io = req.app.get('io');
      const parties = io ? await findOrderParties(orderId) : null;

      const result = await LedgerService.rollbackCancelledOrder(
        { orderId, partnerId, reason, amount: amount ? Number(amount) : undefined },
        user.userId,
        user.userType
      );

      // Realtime notification via Socket.io
      if (io && parties) {
        const payload = {
          type: 'ledger_rollback',
          orderId,
          reversedAmount: result.reversedAmount,
          newBalance: result.newBalance,
          reason: reason || 'Counter rejection / transit cancellation',
          timestamp: new Date().toISOString(),
        };

        io.to(ledgerRooms(parties, orderId)).emit('ledger_updated', payload);
      }

      res.status(200).json({
        success: true,
        message: result.message,
        data: result,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(400).json({
        success: false,
        error: error.message || 'Failed to rollback cancelled order in ledger',
      });
    }
  }

  /**
   * POST /api/v1/ledger/orders/:orderId/settle-split
   * Settle delivery with partial cash payment and remainder on Khata credit.
   */
  static async settleSplitPayment(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const orderId = Array.isArray(req.params.orderId) ? req.params.orderId[0] : String(req.params.orderId);
      const validatedInput = splitSettlementSchema.parse(req.body);
      const user = req.user!;
      const io = req.app.get('io');
      const parties = io ? await findOrderParties(orderId) : null;

      const result = await LedgerService.settleOrderDeliverySplitPayment(
        {
          orderId,
          ...validatedInput,
        },
        user.userId,
        user.userType
      );

      // Realtime notification via Socket.io
      if (io && parties) {
        const payload = {
          type: 'split_payment_settled',
          orderId,
          totalOrderAmount: result.totalOrderAmount,
          cashPaid: result.cashPaid,
          creditAddedToKhata: result.creditAddedToKhata,
          newBalance: result.newBalance,
          receiptNumber: result.receiptNumber,
          timestamp: new Date().toISOString(),
        };

        io.to(ledgerRooms(parties, orderId)).emit('ledger_updated', payload);
      }

      res.status(200).json({
        success: true,
        message: result.message,
        data: result,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(400).json({
        success: false,
        error: error.message || 'Failed to settle split payment in ledger',
      });
    }
  }

  /**
   * GET /api/v1/ledger/vouchers/:id
   * Retrieve official B2B Khata Settlement Voucher with CA Double-Entry Audit details.
   */
  static async getSettlementVoucher(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const voucherIdOrNumber = Array.isArray(req.params.id) ? req.params.id[0] : String(req.params.id);
      const voucher = await LedgerService.getSettlementVoucher(voucherIdOrNumber, req.user!.tenantId);

      res.status(200).json({
        success: true,
        data: voucher,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(404).json({
        success: false,
        error: error.message || 'Settlement voucher not found',
      });
    }
  }

  /**
   * GET /api/v1/ledger/vouchers/:id/csv
   * Download official B2B Khata Settlement Voucher in RFC-4180 CSV format for CA records.
   */
  static async exportVoucherCsv(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const voucherIdOrNumber = Array.isArray(req.params.id) ? req.params.id[0] : String(req.params.id);
      const csv = await LedgerService.exportVoucherCsv(voucherIdOrNumber, req.user!.tenantId);

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename=Khata-Voucher-${voucherIdOrNumber}.csv`);
      res.status(200).send(csv);
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(404).json({
        success: false,
        error: error.message || 'Failed to export settlement voucher CSV',
      });
    }
  }

  /**
   * GET /api/v1/ledger/credit-profile/:partnerId
   * Retrieve comprehensive credit assessment: utilization, limit, overdue invoices, and freeze status.
   */
  static async getCreditProfile(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const partnerId = Array.isArray(req.params.partnerId) ? req.params.partnerId[0] : String(req.params.partnerId);
      const user = req.user!;
      const cartTotal = req.query.cartTotal ? Number(req.query.cartTotal) : undefined;
      const orderId = req.query.orderId ? String(req.query.orderId) : undefined;
      const simulateOverdue = req.query.simulateOverdue === 'true';
      const simulateCreditExceeded = req.query.simulateCreditExceeded === 'true';

      const creditProfile = await LedgerService.getCreditProfile(
        partnerId,
        user.userId,
        user.userType,
        {
          cartTotal,
          orderId,
          simulateOverdue,
          simulateCreditExceeded,
        }
      );

      res.status(200).json({
        success: true,
        data: creditProfile,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to evaluate credit profile',
      });
    }
  }

  /**
   * PATCH /api/v1/ledger/credit-terms/:partnerId
   * Wholesaler sets/updates credit limit and payment term days.
   */
  static async updateCreditTerms(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const partnerId = Array.isArray(req.params.partnerId) ? req.params.partnerId[0] : String(req.params.partnerId);
      const user = req.user!;
      const validation = updateCreditTermsSchema.safeParse({ ...req.body, partnerId });

      if (!validation.success) {
        res.status(400).json({
          success: false,
          error: validation.error.issues[0]?.message || 'Invalid credit terms parameters',
        });
        return;
      }

      const { creditLimit, paymentTermDays, overduePolicy, cashDiscountPercent, cashDiscountDays } = validation.data;
      const result = await LedgerService.updateCreditTerms(
        partnerId,
        creditLimit,
        paymentTermDays,
        user.tenantId,
        { overduePolicy, cashDiscountPercent, cashDiscountDays },
      );

      const io = req.app.get('io');
      if (io) {
        io.to([`tenant-ledger:${result.retailerId}`, `tenant-ledger:${result.wholesalerId}`]).emit('credit_terms_updated', {
          partnerId,
          creditLimit,
          paymentTermDays,
          updatedBy: user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      res.status(200).json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to update credit terms',
      });
    }
  }

  /**
   * POST /api/v1/ledger/orders/:orderId/credit-override
   * Wholesaler overrides credit block or overdue freeze for an order.
   */
  static async overrideOrderCredit(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const orderId = Array.isArray(req.params.orderId) ? req.params.orderId[0] : String(req.params.orderId);
      const user = req.user!;
      const validation = creditOverrideSchema.safeParse({ ...req.body, orderId });

      if (!validation.success) {
        res.status(400).json({
          success: false,
          error: validation.error.issues[0]?.message || 'Invalid override payload',
        });
        return;
      }

      const { reason } = validation.data;
      const io = req.app.get('io');
      const parties = io ? await findOrderParties(orderId) : null;
      const result = await LedgerService.overrideOrderCredit(orderId, reason, user.userId, user.userType);

      if (io && parties) {
        io.to(orderRooms(orderId, parties)).emit('order_credit_overridden', {
          orderId,
          reason,
          overriddenBy: user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      res.status(200).json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to override credit limit',
      });
    }
  }

  /**
   * POST /api/v1/ledger/orders/:orderId/demand-payment
   * Wholesaler freezes deal and demands payment before dispatch.
   */
  static async demandPayment(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const orderId = Array.isArray(req.params.orderId) ? req.params.orderId[0] : String(req.params.orderId);
      const user = req.user!;
      const validation = demandPaymentSchema.safeParse({ ...req.body, orderId });

      if (!validation.success) {
        res.status(400).json({
          success: false,
          error: validation.error.issues[0]?.message || 'Invalid demand payment payload',
        });
        return;
      }

      const io = req.app.get('io');
      const parties = await findOrderParties(orderId);
      if (!parties || parties.wholesalerId !== user.tenantId) {
        throw new AppError(AppErrorCode.NOT_FOUND, 'Order not found for this wholesaler', 404);
      }
      const result = await LedgerService.demandPayment(orderId, user.userId, validation.data.notes);

      if (io) {
        io.to(orderRooms(orderId, parties)).emit('payment_demanded', {
          orderId,
          notes: validation.data.notes,
          demandedBy: user.userId,
          timestamp: new Date().toISOString(),
        });
      }

      res.status(200).json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to issue payment demand',
      });
    }
  }

  /**
   * POST /api/v1/ledger/simulate-overdue
   * Testing & demo helper to trigger overdue invoice scenario.
   */
  static async simulateOverdue(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const { partnerId, daysOverdue, amount, clear } = req.body;
      const targetPartner = partnerId || 'demo-retailer-01';

      if (clear) {
        LedgerService.clearOverdueSimulation(targetPartner);
        res.status(200).json({ success: true, message: `Overdue simulation cleared for ${targetPartner}` });
        return;
      }

      LedgerService.simulateOverdue(targetPartner, Number(daysOverdue) || 7, Number(amount) || 14500.00);
      res.status(200).json({
        success: true,
        message: `Simulated overdue invoice for ${targetPartner} (${daysOverdue || 7} days overdue, ₹${amount || 14500})`,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(500).json({ success: false, error: error.message });
    }
  }
}

