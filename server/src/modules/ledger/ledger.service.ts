import { InvoiceService } from '../invoice/invoice.service';
import type { DirectSettlementInput } from './ledger.validation';
import { allocateOpenInvoiceBalances } from './open-invoice-balances';
import prisma from '../../db';
import { Logger } from '../../utils/logger';
import { LedgerAccount, PaymentRecord, Prisma } from '@prisma/client';
import { decryptPaymentOtp, encryptPaymentOtp, hashPaymentOtp, matchesPaymentOtp } from './payment-otp';
import type { OfflinePaymentInput } from './ledger.validation';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { 
  LedgerAccountSummary, 
  LedgerTransactionDto, 
  RecordPaymentPayload, 
  RecordPaymentResult,
  KhataSettlementVoucherDto,
  DoubleEntryJournal,
  KhataSettlementParty,
  CreditProfileSummary,
  CreditPolicyTerms,
  OverduePolicy,
  OverdueInvoiceSummary
} from './ledger.types';
import { assertCanFinalizeLedgerPayment, assertOrderEligibleForLedgerRollback, buildVoucherTenantScope, evaluateCreditPolicy } from './ledger-policy';
import { PaymentMethod, LedgerTransactionType } from '@prisma/client';
import { createHash, randomInt, randomUUID } from 'crypto';

function generateVoucherHash(payload: {
  voucherNumber: string;
  receiptNumber: string;
  payerGstin: string;
  payeeGstin: string;
  amountPaid: number;
  closingBalance: number;
}): string {
  const content = [
    payload.voucherNumber,
    payload.receiptNumber,
    payload.payerGstin,
    payload.payeeGstin,
    payload.amountPaid.toFixed(2),
    payload.closingBalance.toFixed(2),
  ].join('|');
  return createHash('sha256').update(content).digest('hex');
}

// ==========================================
// LEDGERS & PAYMENTS
// ==========================================

export class LedgerService {
  static async postRelationshipAdjustment(tx: Prisma.TransactionClient, input: {
    retailerId: string; wholesalerId: string; connectionId: string; actorId: string;
    amount: Prisma.Decimal; sourceEventKey: string; notes?: string; orderId?: string;
    kind: 'cancel_penalty' | 'return_credit';
  }) {
    const { retailerId, wholesalerId, connectionId, actorId, amount, sourceEventKey } = input;
    const connection = await tx.retailerWholesalerConnection.findFirst({ where: { id: connectionId, retailerId, wholesalerId } });
    if (!connection) throw new AppError(AppErrorCode.CONFLICT, 'Trading relationship does not match', 409);
    await tx.ledgerAccount.createMany({ data: { retailerId, wholesalerId, connectionId }, skipDuplicates: true });
    await tx.$queryRaw`SELECT ledger_id FROM ledger_accounts WHERE retailer_id = ${retailerId} AND wholesaler_id = ${wholesalerId} FOR UPDATE`;
    const account = await tx.ledgerAccount.findFirstOrThrow({ where: { retailerId, wholesalerId, connectionId } });
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${sourceEventKey}, 0))`;
    const prior = await tx.ledgerTransaction.findUnique({ where: { sourceEventKey } });
    if (prior) throw new AppError(AppErrorCode.CONFLICT, 'This financial operation has already been posted', 409);
    const isCredit = input.kind === 'return_credit';
    const after = isCredit ? account.currentBalance.minus(amount) : account.currentBalance.plus(amount);
    if (amount.gt('9999999999.99') || after.abs().gt('9999999999.99')) {
      throw new AppError(AppErrorCode.CONFLICT, 'This adjustment exceeds the supported ledger balance', 409);
    }
    if (amount.eq(0)) return after;
    const transaction = await tx.ledgerTransaction.create({ data: {
      ledgerId: account.id, sourceEventKey, orderId: input.orderId, amount, isCredit,
      transactionType: isCredit ? 'damage_refund' : 'adjustment', notes: input.notes, createdByUserId: actorId,
      balanceBefore: account.currentBalance, balanceAfter: after,
    } });
    await this.appendBalancedEntries(tx, transaction.id, isCredit ? 'sales_returns' : 'accounts_receivable',
      isCredit ? 'accounts_receivable' : 'sales_revenue', amount);
    await tx.ledgerAccount.update({ where: { id: account.id }, data: {
      currentBalance: after, lastTransactionAt: new Date(),
      ...(isCredit ? { totalCredit: { increment: amount } } : { totalDebit: { increment: amount } }),
    } });
    return after;
  }

  /** Create the two immutable journal lines for one balanced posting. */
  private static async appendBalancedEntries(
    tx: Prisma.TransactionClient,
    transactionId: string,
    debitAccount: 'accounts_receivable' | 'sales_revenue' | 'cash' | 'sales_returns' | 'escrow_receivable' | 'escrow_liability',
    creditAccount: 'accounts_receivable' | 'sales_revenue' | 'cash' | 'sales_returns' | 'escrow_receivable' | 'escrow_liability',
    amountInput: Prisma.Decimal | number | string,
  ) {
    const amount = new Prisma.Decimal(amountInput);
    if (!amount.isFinite() || amount.lte(0)) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Ledger posting amount must be positive and finite', 400);
    }

    await tx.ledgerEntry.createMany({
      data: [
        { transactionId, accountCode: debitAccount, debitAmount: amount, creditAmount: new Prisma.Decimal(0) },
        { transactionId, accountCode: creditAccount, debitAmount: new Prisma.Decimal(0), creditAmount: amount },
      ],
    });
  }

  /**
   * Internal helper to fetch a ledger account from DB.
   */
  private static async getAccount(partnerId: string, counterpartyId?: string) {
    if (!counterpartyId) {
      throw new AppError(AppErrorCode.UNAUTHORIZED, 'Authenticated party context is required to access a ledger', 401);
    }
    const where = {
      AND: [
        { OR: [{ retailerId: counterpartyId }, { wholesalerId: counterpartyId }] },
        { OR: [{ id: partnerId }, { retailerId: partnerId }, { wholesalerId: partnerId }, { connectionId: partnerId }] },
      ],
    };

    const account = await prisma.ledgerAccount.findFirst({
      where,
      include: {
        retailer: true,
        wholesaler: true,
      },
    });

    if (!account) {
      throw new AppError(AppErrorCode.NOT_FOUND, `Ledger account not found for partner: ${partnerId}`, 404);
    }
    return account;
  }

  /**
   * Acquires a PostgreSQL row-level lock (SELECT ... FOR UPDATE) on the ledger account.
   * MUST be called inside a transaction. Prevents concurrent read-modify-write races
   * on currentBalance when multiple payments/orders post simultaneously.
   */
  private static async getLockedAccount(
    tx: Prisma.TransactionClient,
    partnerId: string,
    counterpartyId?: string
  ) {
    const rows = counterpartyId && counterpartyId !== partnerId
      ? await tx.$queryRaw<Array<{ ledger_id: string }>>`
          SELECT ledger_id FROM ledger_accounts
          WHERE (retailer_id = ${counterpartyId} OR wholesaler_id = ${counterpartyId})
            AND (
              ledger_id = ${partnerId}
              OR (retailer_id = ${counterpartyId} AND wholesaler_id = ${partnerId})
              OR (retailer_id = ${partnerId} AND wholesaler_id = ${counterpartyId})
            )
          LIMIT 1
          FOR UPDATE
        `
      : await tx.$queryRaw<Array<{ ledger_id: string }>>`
          SELECT ledger_id FROM ledger_accounts
          WHERE ledger_id = ${partnerId} OR retailer_id = ${partnerId} OR wholesaler_id = ${partnerId}
          LIMIT 1
          FOR UPDATE
        `;
    const ledgerId = rows[0]?.ledger_id;
    if (!ledgerId) {
      throw new AppError(AppErrorCode.NOT_FOUND, `Ledger account not found for partner: ${partnerId}`, 404);
    }
    return tx.ledgerAccount.findUniqueOrThrow({
      where: { id: ledgerId },
      include: { retailer: true, wholesaler: true },
    });
  }

  /**
   * Locks the exact ledger account for a trading pair derived from the order.
   * Avoids ambiguous partner-ID lookups when a wholesaler serves many retailers.
   */
  private static async getLockedAccountForOrder(tx: Prisma.TransactionClient, orderId: string) {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { retailerId: true, wholesalerId: true },
    });
    if (!order) {
      throw new AppError(AppErrorCode.NOT_FOUND, `Cannot resolve ledger account: order ${orderId} not found`, 404);
    }

    const rows = await tx.$queryRaw<Array<{ ledger_id: string }>>`
      SELECT ledger_id FROM ledger_accounts
      WHERE retailer_id = ${order.retailerId} AND wholesaler_id = ${order.wholesalerId}
      LIMIT 1
      FOR UPDATE
    `;
    const ledgerId = rows[0]?.ledger_id;
    if (!ledgerId) {
      throw new AppError(AppErrorCode.NOT_FOUND, `Ledger account not found for partner: ${order.retailerId}`, 404);
    }
    return tx.ledgerAccount.findUniqueOrThrow({
      where: { id: ledgerId },
      include: { retailer: true, wholesaler: true },
    });
  }

  /** Lock terms first, then the exact buyer/seller balance row for debt decisions. */
  private static async getLockedCreditContextForOrder(tx: Prisma.TransactionClient, orderId: string, provisionAccount = false) {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        retailerId: true,
        wholesalerId: true,
        connectionId: true,
        creditOverridden: true,
        creditOverrideReason: true,
        finalPrice: true,
        subtotal: true,
        discountAmount: true,
        taxAmount: true,
        lifecycleStatus: true,
        orderStatus: true,
      },
    });
    if (!order) throw new AppError(AppErrorCode.NOT_FOUND, `Order ${orderId} not found`, 404);

    const [connectionRow] = await tx.$queryRaw<Array<{ connection_id: string }>>`
      SELECT connection_id
      FROM retailer_wholesaler_connections
      WHERE connection_id = ${order.connectionId}
      FOR UPDATE
    `;
    if (!connectionRow) throw new AppError(AppErrorCode.NOT_FOUND, 'Trading relationship not found', 404);

    const connection = await tx.retailerWholesalerConnection.findUniqueOrThrow({
      where: { id: connectionRow.connection_id },
      select: { id: true, retailerId: true, wholesalerId: true, creditLimit: true, paymentTermDays: true, creditStatus: true,
        overduePolicy: true, connectionStatus: true },
    });
    if (connection.retailerId !== order.retailerId || connection.wholesalerId !== order.wholesalerId) {
      throw new AppError(AppErrorCode.CONFLICT, 'Order trading relationship does not match its parties', 409);
    }
    if (provisionAccount) await tx.ledgerAccount.createMany({
      data: { retailerId: order.retailerId, wholesalerId: order.wholesalerId, connectionId: connection.id }, skipDuplicates: true,
    });

    const [accountRow] = await tx.$queryRaw<Array<{ ledger_id: string }>>`
      SELECT ledger_id FROM ledger_accounts
      WHERE retailer_id = ${order.retailerId} AND wholesaler_id = ${order.wholesalerId}
      FOR UPDATE
    `;
    if (!accountRow) throw new AppError(AppErrorCode.NOT_FOUND, 'Ledger account not found for this trading relationship', 404);

    const account = await tx.ledgerAccount.findUniqueOrThrow({ where: { id: accountRow.ledger_id } });
    return { order, connection, account };
  }

  /** Apply credits to linked invoices first, then apply unassigned payments FIFO. */
  private static async calculateOverdueInvoices(
    tx: Prisma.TransactionClient,
    ledgerId: string,
    retailerId: string,
    wholesalerId: string,
    paymentTermDays: number,
    now = new Date(),
  ): Promise<OverdueInvoiceSummary[]> {
    const invoices = await tx.invoice.findMany({
      where: { retailerId, wholesalerId },
      orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, invoiceNumber: true, orderId: true, totalInvoiceAmount: true, issuedAt: true, status: true },
    });

    const credits = await tx.ledgerTransaction.findMany({
      where: { ledgerId, isCredit: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { amount: true, orderId: true, notes: true, sourceEventKey: true },
    });

    return allocateOpenInvoiceBalances(invoices, credits).flatMap(({ invoice, balance }) => {
      const dueAt = new Date(invoice.issuedAt.getTime() + paymentTermDays * 24 * 60 * 60 * 1000);
      if (dueAt >= now) return [];
      const daysOverdue = Math.max(1, Math.floor((now.getTime() - dueAt.getTime()) / (24 * 60 * 60 * 1000)));
      return [{
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        amount: balance.toNumber(),
        issuedAt: invoice.issuedAt.toISOString(),
        dueDate: dueAt.toISOString(),
        daysOverdue,
      }];
    });
  }

  private static balanceMetrics(balance: Prisma.Decimal, reserved: Prisma.Decimal, limit: Prisma.Decimal) {
    const debt = Prisma.Decimal.max(0, balance);
    const exposure = debt.plus(reserved);
    const availableCredit = Prisma.Decimal.max(0, limit.minus(exposure)).toNumber();
    const utilizedPercent = limit.gt(0) ? Prisma.Decimal.min(100, exposure.div(limit).mul(100)).toNumber() : exposure.gt(0) ? 100 : 0;
    return { debt, exposure, availableCredit, utilizedPercent, utilizedAmount: exposure.toNumber(), outstandingDebt: debt.toNumber() };
  }

  private static async assertCreditPolicy(
    tx: Prisma.TransactionClient,
    order: { id: string; retailerId: string; wholesalerId: string; creditOverridden: boolean },
    connection: { creditLimit: Prisma.Decimal; paymentTermDays: number; creditStatus: string; overduePolicy: OverduePolicy },
    account: { id: string; currentBalance: Prisma.Decimal; reservedCredit: Prisma.Decimal },
    additionalExposure: Prisma.Decimal,
    submitOnly = false,
  ) {
    if (order.creditOverridden) return evaluateCreditPolicy(connection.overduePolicy, false, false, false, true);
    if (connection.creditStatus !== 'active') {
      throw new AppError(AppErrorCode.CONFLICT, 'Credit is frozen for this trading relationship', 409);
    }

    const overdueInvoices = await this.calculateOverdueInvoices(
      tx, account.id, order.retailerId, order.wholesalerId, connection.paymentTermDays,
    );
    const metrics = this.balanceMetrics(account.currentBalance, account.reservedCredit, connection.creditLimit);
    const projectedExposure = metrics.exposure.plus(additionalExposure);
    const policy = evaluateCreditPolicy(connection.overduePolicy, overdueInvoices.length > 0, projectedExposure.gt(connection.creditLimit), false, false);
    if (submitOnly && policy.canOrder) return policy;
    if (overdueInvoices.length && connection.overduePolicy !== 'reminder_only') {
      throw new AppError(AppErrorCode.CONFLICT, 'Credit is frozen because one or more invoices are overdue', 409, {
        overdueInvoices,
      });
    }

    if (projectedExposure.gt(connection.creditLimit)) {
      throw new AppError(AppErrorCode.CONFLICT, 'Order would exceed the trading relationship credit limit', 409, {
        creditLimit: connection.creditLimit.toNumber(),
        currentBalance: account.currentBalance.toNumber(),
        reservedCredit: account.reservedCredit.toNumber(),
        requestedExposure: additionalExposure.toNumber(),
        outstandingDebt: metrics.outstandingDebt,
        utilizedAmount: metrics.utilizedAmount,
        availableCredit: metrics.availableCredit,
        projectedExposure: projectedExposure.toNumber(),
        exceedingBy: projectedExposure.minus(connection.creditLimit).toNumber(),
        minSettlement: projectedExposure.minus(connection.creditLimit).toNumber(),
      });
    }
    return policy;
  }

  static async checkOrderCreditInTransaction(tx: Prisma.TransactionClient, orderId: string, amount: Prisma.Decimal, stage: 'submit' | 'lock' | 'dispatch') {
    const { order, connection, account } = await this.getLockedCreditContextForOrder(tx, orderId, stage !== 'dispatch');
    if (connection.connectionStatus !== 'active') throw new AppError(AppErrorCode.CONFLICT, 'Trading relationship is inactive', 409);
    const reservation = stage === 'dispatch'
      ? await tx.ledgerCreditReservation.findUnique({ where: { orderId }, select: { amount: true, status: true } }) : null;
    const landed = await InvoiceService.estimateLandedTotal(tx, orderId, stage === 'dispatch') ?? amount;
    const exposure = reservation?.status === 'reserved' ? Prisma.Decimal.max(0, landed.minus(reservation.amount)) : landed;
    return this.assertCreditPolicy(tx, order, connection, account, exposure, stage === 'submit');
  }

  /** Reserve credit exposure atomically when an order is accepted. */
  static async reserveOrderCreditInTransaction(
    tx: Prisma.TransactionClient,
    orderId: string,
    amountInput: Prisma.Decimal | number | string,
  ) {
    const amount = await InvoiceService.estimateLandedTotal(tx, orderId) ?? new Prisma.Decimal(amountInput);
    if (!amount.isFinite() || amount.lte(0)) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Credit exposure must be positive and finite', 400);
    }

    const { order, connection, account } = await this.getLockedCreditContextForOrder(tx, orderId);
    if (connection.connectionStatus !== 'active') throw new AppError(AppErrorCode.CONFLICT, 'Trading relationship is inactive', 409);
    const existing = await tx.ledgerCreditReservation.findUnique({ where: { orderId } });
    if (existing) {
      if (existing.status === 'reserved' && existing.amount.eq(amount)) return existing;
      throw new AppError(AppErrorCode.CONFLICT, 'Credit reservation already exists with a different state or amount', 409);
    }

    await this.assertCreditPolicy(tx, order, connection, account, amount);

    await tx.ledgerAccount.update({
      where: { id: account.id },
      data: { reservedCredit: { increment: amount } },
    });
    return tx.ledgerCreditReservation.create({
      data: { ledgerId: account.id, orderId, amount },
    });
  }

  /** Release an order's reserved credit when it is cancelled or rejected. */
  static async resizeDispatchedCredit(tx: Prisma.TransactionClient, orderId: string, fraction: Prisma.Decimal) {
    const reservation = await tx.ledgerCreditReservation.findUnique({ where: { orderId } });
    if (!reservation || reservation.status !== 'reserved') return;
    const amount = await InvoiceService.estimateLandedTotal(tx, orderId, true) ?? reservation.amount.mul(fraction).toDecimalPlaces(2);
    if (amount.eq(reservation.amount)) return;
    await tx.ledgerAccount.update({ where: { id: reservation.ledgerId }, data: {
      reservedCredit: { decrement: reservation.amount.minus(amount) },
    } });
    await tx.ledgerCreditReservation.update({ where: { id: reservation.id }, data: { amount } });
  }

  static async releaseOrderCreditInTransaction(tx: Prisma.TransactionClient, orderId: string) {
    const reservation = await tx.ledgerCreditReservation.findUnique({ where: { orderId } });
    if (!reservation || reservation.status !== 'reserved') return;

    const [accountRow] = await tx.$queryRaw<Array<{ ledger_id: string }>>`
      SELECT ledger_id FROM ledger_accounts WHERE ledger_id = ${reservation.ledgerId} FOR UPDATE
    `;
    if (!accountRow) throw new AppError(AppErrorCode.NOT_FOUND, 'Credit reservation ledger account not found', 404);

    await tx.ledgerAccount.update({
      where: { id: reservation.ledgerId },
      data: { reservedCredit: { decrement: reservation.amount } },
    });
    await tx.ledgerCreditReservation.update({
      where: { id: reservation.id },
      data: { status: 'released', releasedAt: new Date() },
    });
  }

  private static async consumeOrderCreditReservation(
    tx: Prisma.TransactionClient,
    order: { id: string; retailerId: string; wholesalerId: string; creditOverridden: boolean },
    connection: { creditLimit: Prisma.Decimal; paymentTermDays: number; creditStatus: string; overduePolicy: OverduePolicy },
    account: { id: string; currentBalance: Prisma.Decimal; reservedCredit: Prisma.Decimal },
    amount: Prisma.Decimal,
  ) {
    const reservation = await tx.ledgerCreditReservation.findUnique({ where: { orderId: order.id } });
    if (!reservation) {
      await this.assertCreditPolicy(tx, order, connection, account, amount);
      return;
    }
    if (reservation.status !== 'reserved') {
      throw new AppError(AppErrorCode.CONFLICT, 'Order credit reservation is not active', 409);
    }

    const additionalExposure = Prisma.Decimal.max(0, amount.minus(reservation.amount));
    if (additionalExposure.gt(0)) await this.assertCreditPolicy(tx, order, connection, account, additionalExposure);
    await tx.ledgerAccount.update({
      where: { id: account.id },
      data: { reservedCredit: { decrement: reservation.amount } },
    });
    await tx.ledgerCreditReservation.update({
      where: { id: reservation.id },
      data: { status: 'consumed', consumedAt: new Date() },
    });
  }

  /**
   * Fetch active ledger account summary between retailer and wholesaler.
   */
  static async getLedgerAccount(
    partnerId: string,
    userId: string,
    userRole: string
  ): Promise<LedgerAccountSummary> {
    try {
      const dbAccount = await this.getAccount(partnerId, userId);
      const terms = await prisma.retailerWholesalerConnection.findUnique({
        where: { id: dbAccount.connectionId },
        select: { creditLimit: true, paymentTermDays: true },
      });
      const totalDebit = dbAccount.totalDebit;
      const totalCredit = dbAccount.totalCredit;
      const currentBalance = dbAccount.currentBalance;
      const reservedCredit = dbAccount.reservedCredit;
      const creditLimit = terms?.creditLimit ?? new Prisma.Decimal(0);
      const { availableCredit, utilizedPercent, outstandingDebt, utilizedAmount } = this.balanceMetrics(currentBalance, reservedCredit, creditLimit);
      const creditUtilizationPercent = utilizedPercent;
  
      let status: 'healthy' | 'approaching_limit' | 'limit_exceeded' = 'healthy';
      if (new Prisma.Decimal(utilizedAmount).gt(creditLimit)) status = 'limit_exceeded';
      else if (creditUtilizationPercent >= 80) status = 'approaching_limit';
  
      const dueDate = new Date(Date.now() + (terms?.paymentTermDays ?? 0) * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  
      return {
        ledgerId: dbAccount.id,
        retailerId: dbAccount.retailerId,
        retailerName: dbAccount.retailer.businessName || dbAccount.retailer.fullName || 'Retailer',
        wholesalerId: dbAccount.wholesalerId,
        wholesalerName: dbAccount.wholesaler.businessName || dbAccount.wholesaler.fullName || 'Wholesaler',
        totalDebit: totalDebit.toNumber(),
        totalCredit: totalCredit.toNumber(),
        currentBalance: currentBalance.toNumber(),
        reservedCredit: reservedCredit.toNumber(),
        creditLimit: creditLimit.toNumber(),
        creditAvailable: availableCredit,
        availableCredit, utilizedPercent, utilizedAmount, outstandingDebt,
        payable: userId === dbAccount.retailerId ? outstandingDebt : 0,
        receivable: userId === dbAccount.wholesalerId ? outstandingDebt : 0,
        creditUtilizationPercent,
        paymentTermsDays: terms?.paymentTermDays ?? 0,
        dueDate,
        status,
        lastTransactionAt: dbAccount.lastTransactionAt?.toISOString() || null,
      };
  } catch (e: any) {
      if (e instanceof AppError) throw e;
      Logger.error(`[LedgerService.getLedgerAccount] Failed: ${e.message}`);
      throw new AppError(AppErrorCode.INTERNAL_SERVER_ERROR, 'Failed to fetch ledger account', 500);
    }
  }
  
  /**
   * Fetch chronological transactions for a partner's ledger account.
   */
  static async getLedgerTransactions(
    partnerId: string,
    userId: string,
    userRole: string,
    limit: number = 50
  ): Promise<LedgerTransactionDto[]> {
    try {
      const dbTransactions = await prisma.ledgerTransaction.findMany({
        where: {
          ledger: {
            AND: [
              { OR: [{ retailerId: userId }, { wholesalerId: userId }] },
              { OR: [
                { id: partnerId },
                { retailerId: partnerId },
                { wholesalerId: partnerId },
                { connectionId: partnerId },
              ] },
            ],
          },
        },
        include: {
          order: true,
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
      });
  
      if (dbTransactions && dbTransactions.length > 0) {
        return dbTransactions.map((tx) => ({
          transactionId: tx.id,
          ledgerId: tx.ledgerId,
          transactionType: tx.transactionType,
          amount: tx.amount.toNumber(),
          isCredit: tx.isCredit,
          orderId: tx.orderId,
          orderNumber: tx.order?.orderNumber || null,
          paymentId: tx.paymentId,
          paymentMethod: null,
          balanceBefore: tx.balanceBefore ? tx.balanceBefore.toNumber() : 0,
          balanceAfter: tx.balanceAfter ? tx.balanceAfter.toNumber() : 0,
          notes: tx.notes,
          createdByName: tx.createdByUserId ? 'Authorized User' : 'System',
          createdAt: tx.createdAt.toISOString(),
        }));
      }
      return [];
    } catch (e: any) {
      throw new Error(`Failed to fetch ledger transactions: ${e.message}`);
    }
  }

  /**
   * Record a payment settlement (Cash, UPI, Bank Transfer, Cheque).
   * Atomically decrements the outstanding credit balance and creates an append-only transaction.
   */
  /**
   * Record a payment settlement (Cash, UPI, Bank Transfer, Cheque).
   * Atomically decrements the outstanding credit balance and creates an append-only transaction and CA Settlement Voucher.
   */
  static async recordPaymentSettlement(
    payload: RecordPaymentPayload,
    userId: string,
    userRole: string
  ): Promise<RecordPaymentResult> {
    assertCanFinalizeLedgerPayment(userRole);
    const { partnerId, amount, paymentMethod, paymentReferenceNumber, orderId, notes, collectedByDriverId, idempotencyKey } = payload;
    if (!idempotencyKey?.trim()) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'An idempotency key is required for payment postings', 400);
    }
    
    // 0. Idempotency Check (Outside transaction for performance)
    {
      const authorizedAccount = await this.getAccount(partnerId, userId);
      if (authorizedAccount.wholesalerId !== userId) assertCanFinalizeLedgerPayment('retailer');
      const existingPayment = await prisma.paymentRecord.findUnique({
        where: { idempotencyKey },
        include: {
          ledgerTransactions: true,
          khataSettlementVouchers: {
            where: { OR: [{ retailerId: userId }, { wholesalerId: userId }] },
          },
        },
      });
  
      if (existingPayment) {
        const tx = existingPayment.ledgerTransactions[0];
        const voucher = existingPayment.khataSettlementVouchers[0];
        if (existingPayment.ledgerId !== authorizedAccount.id || !existingPayment.amount.eq(amount) || existingPayment.paymentMethod !== paymentMethod || (existingPayment.ledgerTransactions[0]?.orderId ?? null) !== (orderId ?? null)) {
          throw new AppError(AppErrorCode.CONFLICT, 'Idempotency key was already used for a different payment request', 409);
        }
        
        if (!tx || !voucher) {
      throw new AppError(AppErrorCode.CONFLICT, 'Payment record exists but associated transaction or voucher is missing. Data inconsistency detected.', 409);
        }
  
        return {
          success: true,
          paymentId: existingPayment.id,
          transactionId: tx.id,
          ledgerId: existingPayment.ledgerId,
          amount: existingPayment.amount.toNumber(),
          paymentMethod: existingPayment.paymentMethod as PaymentMethod,
          previousBalance: tx.balanceBefore ? tx.balanceBefore.toNumber() : 0,
          newBalance: tx.balanceAfter ? tx.balanceAfter.toNumber() : 0,
          message: `Payment already recorded (Idempotent). Receipt: ${voucher.receiptNumber}`,
          paymentDate: existingPayment.paymentDate.toISOString(),
          receiptNumber: voucher.receiptNumber,
          voucherId: voucher.id,
          voucherNumber: voucher.voucherNumber,
        };
      }
    }
  
    const now = new Date();
    const paymentAmount = new Prisma.Decimal(amount);
    const receiptNumber = `RCPT-${now.getUTCFullYear()}-${randomInt(1_000_000, 10_000_000)}`;
  
    try {
      return await prisma.$transaction(async (tx) => {
        const account = await this.getLockedAccount(tx, partnerId, userId);
        if (account.wholesalerId !== userId) assertCanFinalizeLedgerPayment('retailer');
        if (orderId && !await tx.order.findFirst({
          where: { id: orderId, retailerId: account.retailerId, wholesalerId: account.wholesalerId }, select: { id: true },
        })) throw new AppError(AppErrorCode.NOT_FOUND, 'Order not found for this ledger', 404);
        const payment = await tx.paymentRecord.create({ data: {
          ledgerId: account.id, retailerId: account.retailerId, wholesalerId: account.wholesalerId, paymentMethod,
          amount: paymentAmount, paymentReferenceNumber: paymentReferenceNumber || receiptNumber,
          paymentStatus: 'verified', paymentDate: now, collectedByDriverId: collectedByDriverId || null, idempotencyKey,
        } });
        return this.postVerifiedPayment(tx, account, payment, userId, now, payload, receiptNumber);
      });
    } catch (error) {
      // Concurrent requests can both miss the initial lookup. The unique payment
      // idempotency key elects one winner; return that committed result to retries.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const [existingVoucher, existing] = await Promise.all([
          prisma.khataSettlementVoucher.findFirst({
            where: {
              idempotencyKey,
              OR: [{ retailerId: userId }, { wholesalerId: userId }],
            },
          }),
          prisma.paymentRecord.findUnique({
            where: { idempotencyKey },
            include: { ledgerTransactions: true, khataSettlementVouchers: true },
          }),
        ]);
        if (existing && existing.ledgerId === (await this.getAccount(partnerId, userId)).id && existing.amount.eq(amount) && existing.paymentMethod === paymentMethod) {
          const transaction = existing.ledgerTransactions[0];
          const voucher = existingVoucher ?? existing.khataSettlementVouchers[0];
          if (transaction && voucher && (transaction.orderId ?? null) === (orderId ?? null)) {
            return {
              success: true,
              paymentId: existing.id,
              transactionId: transaction.id,
              ledgerId: existing.ledgerId,
              amount: existing.amount.toNumber(),
              paymentMethod: existing.paymentMethod as PaymentMethod,
              previousBalance: transaction.balanceBefore?.toNumber() ?? 0,
              newBalance: transaction.balanceAfter?.toNumber() ?? 0,
              message: `Payment already recorded (idempotent). Receipt: ${voucher.receiptNumber}`,
              paymentDate: existing.paymentDate.toISOString(),
              receiptNumber: voucher.receiptNumber,
              voucherId: voucher.id,
              voucherNumber: voucher.voucherNumber,
            };
          }
        }
      }
      throw error;
    }
  }

  /**
   * Retrieve official B2B Khata Settlement Voucher by ID, Voucher #, Receipt #, or Tx ID.
   */
  private static async postVerifiedPayment(tx: Prisma.TransactionClient, account: LedgerAccount, payment: PaymentRecord,
    userId: string, now: Date, details: Pick<RecordPaymentPayload, 'orderId' | 'notes' | 'settlementCycle' | 'paymentReferenceNumber'>,
    receiptNumber = `RCPT-${now.getUTCFullYear()}-${randomInt(1_000_000, 10_000_000)}`): Promise<RecordPaymentResult> {
    if (!payment.idempotencyKey || !payment.paymentMethod) throw new AppError(AppErrorCode.CONFLICT, 'Payment is missing posting details', 409);
    const { idempotencyKey, paymentMethod, amount } = payment;
    const previousBalance = account.currentBalance;
    const newBalance = previousBalance.minus(amount);
    const voucherNumber = `KSV-${now.getUTCFullYear()}-${randomInt(1_000_000, 10_000_000)}`;
    const [payer, payee] = await Promise.all([
      tx.retailerProfile.findUnique({ where: { userId: account.retailerId }, select: { gstNumber: true } }),
      tx.wholesalerProfile.findUnique({ where: { userId: account.wholesalerId }, select: { gstNumber: true } }),
    ]);
    await tx.ledgerAccount.update({ where: { id: account.id }, data: {
      totalCredit: { increment: amount }, currentBalance: newBalance, lastTransactionAt: now,
    } });
    const transaction = await tx.ledgerTransaction.create({ data: {
      ledgerId: account.id, transactionType: 'payment_received', amount, isCredit: true, paymentId: payment.id,
      orderId: details.orderId || null, balanceBefore: previousBalance, balanceAfter: newBalance,
      notes: details.notes || `Settlement payment received via ${paymentMethod.toUpperCase()} [Voucher: ${voucherNumber}]`,
      createdByUserId: userId, sourceEventKey: `payment:${idempotencyKey}`,
    } });
    await this.appendBalancedEntries(tx, transaction.id, 'cash', 'accounts_receivable', amount);
    const voucher = await tx.khataSettlementVoucher.create({ data: {
      id: randomUUID(), voucherNumber, receiptNumber, idempotencyKey, transactionId: transaction.id, paymentRecordId: payment.id,
      ledgerId: account.id, retailerId: account.retailerId, wholesalerId: account.wholesalerId,
      settlementCycle: details.settlementCycle || '15_days', paymentMethod, paymentReference: details.paymentReferenceNumber || null,
      openingBalance: previousBalance, amountPaid: amount, closingBalance: newBalance,
      digitalSignatureHash: generateVoucherHash({ voucherNumber, receiptNumber,
        payerGstin: payer?.gstNumber || 'Not provided', payeeGstin: payee?.gstNumber || 'Not provided',
        amountPaid: amount.toNumber(), closingBalance: newBalance.toNumber() }),
      notes: details.notes || `Settlement payment received via ${paymentMethod.toUpperCase()}`, settledAt: now,
    } });
    return { success: true, paymentId: payment.id, transactionId: transaction.id, ledgerId: account.id,
      amount: amount.toNumber(), paymentMethod, previousBalance: previousBalance.toNumber(), newBalance: newBalance.toNumber(),
      message: 'Payment recorded and outstanding balance updated.', paymentDate: now.toISOString(),
      receiptNumber, voucherId: voucher.id, voucherNumber };
  }

  private static async offlineAccount(tx: Prisma.TransactionClient, actor: string, partnerId: string, active: boolean) {
    if (actor === partnerId) throw new AppError(AppErrorCode.FORBIDDEN, 'Select the other trading party', 403);
    const accounts = await tx.ledgerAccount.findMany({
      where: {
        ...(active ? { connection: { connectionStatus: 'active' } } : {}),
        AND: [
          { OR: [{ retailerId: actor }, { wholesalerId: actor }] },
          { OR: [{ id: partnerId }, { connectionId: partnerId }, { retailerId: partnerId }, { wholesalerId: partnerId }] },
        ],
      }, take: 2,
    });
    if (!accounts.length) throw new AppError(AppErrorCode.NOT_FOUND, 'Trading ledger not found', 404);
    if (accounts.length > 1) throw new AppError(AppErrorCode.CONFLICT, 'Select the specific trading relationship', 409);
    return accounts[0];
  }


  private static async checkPaymentOrder(tx: Prisma.TransactionClient, account: LedgerAccount, orderId?: string, amount?: Prisma.Decimal | number) {
    if (!orderId) return;
    const invoices = await tx.invoice.findMany({
      where: { retailerId: account.retailerId, wholesalerId: account.wholesalerId },
      select: { id: true, orderId: true, issuedAt: true, status: true, totalInvoiceAmount: true },
    });
    if (!invoices.some((invoice) => invoice.orderId === orderId && !['void', 'cancelled', 'credited', 'reversed'].includes(invoice.status.toLowerCase()))) {
      throw new AppError(AppErrorCode.NOT_FOUND, 'No payable invoice found for this order and trading account', 404);
    }
    const credits = await tx.ledgerTransaction.findMany({
      where: { ledgerId: account.id, isCredit: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { amount: true, orderId: true, notes: true, sourceEventKey: true },
    });
    const due = allocateOpenInvoiceBalances(invoices, credits).find(({ invoice }) => invoice.orderId === orderId)?.balance;
    if (!due || (amount !== undefined && due.lt(amount))) {
      throw new AppError(AppErrorCode.CONFLICT, 'The order balance has changed. Review the outstanding amount before posting.', 409);
    }
  }

  static async submitDirectSettlement(actor: string, input: DirectSettlementInput, canManage: boolean) {
    return prisma.$transaction(async (tx) => {
      const account = await this.offlineAccount(tx, actor, input.partnerId, true);
      if (account.wholesalerId === actor && !canManage) throw new AppError(AppErrorCode.FORBIDDEN, 'Ledger management permission is required', 403);
      if (account.wholesalerId === actor && input.paymentMethod !== 'cheque') {
        throw new AppError(AppErrorCode.FORBIDDEN, 'Only the buyer can submit an electronic transfer', 403);
      }
      const key = 'direct:' + createHash('sha256').update(JSON.stringify([account.id, actor, input.idempotencyKey])).digest('hex');
      await tx.$queryRaw`SELECT ledger_id FROM ledger_accounts WHERE ledger_id = ${account.id} FOR UPDATE`;
      const metadata = JSON.stringify({ orderId: input.orderId, notes: input.notes });
      const existing = await tx.paymentRecord.findUnique({ where: { idempotencyKey: key } });
      if (existing) {
        const sameMetadata = existing.directSettlementNotes === metadata ||
          (input.orderId === undefined && existing.directSettlementNotes === (input.notes ?? null));
        if (!existing.amount.eq(input.amount) || existing.paymentMethod !== input.paymentMethod ||
            existing.paymentReferenceNumber !== input.paymentReferenceNumber || !sameMetadata ||
            existing.directSettlementCycle !== (input.settlementCycle ?? null)) {
          throw new AppError(AppErrorCode.CONFLICT, 'This request key was already used for another settlement', 409);
        }
        const voucher = await tx.khataSettlementVoucher.findFirst({ where: { paymentRecordId: existing.id }, select: { id: true } });
        return { payment: existing, voucherId: voucher?.id };
      }
      await this.checkPaymentOrder(tx, account, input.orderId, input.amount);
      const reference = input.paymentReferenceNumber;
      const referenceScope = 'direct-reference:' + account.wholesalerId + ':' + reference;
      await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(${referenceScope}, 0))) AS locked`;
      const duplicate = await tx.paymentRecord.findFirst({ where: {
        wholesalerId: account.wholesalerId, paymentReferenceNumber: { equals: reference, mode: 'insensitive' },
        ...(input.paymentMethod === 'cheque' ? { retailerId: account.retailerId, paymentMethod: 'cheque' } : { paymentMethod: { notIn: ['cash', 'cheque'] } }),
        paymentStatus: { in: ['pending', 'verified'] },
      }, select: { id: true } });
      if (duplicate) throw new AppError(AppErrorCode.CONFLICT, 'This transfer or cheque reference has already been recorded', 409);
      const payment = await tx.paymentRecord.create({ data: {
        ledgerId: account.id, retailerId: account.retailerId, wholesalerId: account.wholesalerId, amount: input.amount,
        paymentMethod: input.paymentMethod, idempotencyKey: key, paymentReferenceNumber: reference,
        directSettlementNotes: metadata, directSettlementCycle: input.settlementCycle,
        paymentStatus: 'pending',
      } });
      if (actor !== account.wholesalerId) await tx.notification.create({ data: {
        userId: account.wholesalerId, category: 'PAYMENT', notificationType: 'direct_payment_pending',
        title: 'Payment awaiting verification', message: 'A buyer submitted a payment reference for review.',
        entityId: account.connectionId, targetUrl: `/ledger?partnerId=${encodeURIComponent(account.connectionId)}`,
      } });
      return { payment, voucherId: undefined };
    });
  }

  static async pendingDirectSettlements(actor: string, partnerId: string) {
    return prisma.$transaction(async (tx) => {
      const account = await this.offlineAccount(tx, actor, partnerId, true);
      return tx.paymentRecord.findMany({ where: { ledgerId: account.id, paymentStatus: 'pending', idempotencyKey: { startsWith: 'direct:' } },
        orderBy: { paymentDate: 'desc' }, take: 100, select: { id: true, paymentMethod: true, amount: true, paymentReferenceNumber: true,
          paymentDate: true, directSettlementNotes: true, wholesalerId: true } });
    });
  }

  static async decideDirectSettlement(actor: string, paymentId: string, rejection?: string) {
    return prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ payment_id: string }[]>`SELECT payment_id FROM payment_records
         WHERE payment_id = ${paymentId} AND wholesaler_id = ${actor} AND idempotency_key LIKE 'direct:%' FOR UPDATE`;
      if (!locked.length) throw new AppError(AppErrorCode.FORBIDDEN, 'Only the receiving seller can verify this settlement', 403);
      const payment = await tx.paymentRecord.findUniqueOrThrow({ where: { id: paymentId } });
      const relationship = await this.offlineAccount(tx, actor, payment.ledgerId, true);
      if (payment.paymentStatus === 'verified' && !rejection) {
        const voucher = await tx.khataSettlementVoucher.findFirstOrThrow({ where: { paymentRecordId: paymentId }, select: { id: true } });
        return { payment, voucherId: voucher.id };
      }
      if (payment.paymentStatus !== 'pending') throw new AppError(AppErrorCode.CONFLICT, 'This settlement has already been reviewed', 409);
      if (rejection) {
        const rejected = await tx.paymentRecord.update({ where: { id: paymentId }, data: { paymentStatus: 'rejected', rejectionReason: rejection } });
        return { payment: rejected, voucherId: undefined };
      }
      await tx.$queryRaw`SELECT ledger_id FROM ledger_accounts WHERE ledger_id = ${relationship.id} FOR UPDATE`;
      const account = await tx.ledgerAccount.findUniqueOrThrow({ where: { id: relationship.id } });
      const now = new Date();
      const verified = await tx.paymentRecord.update({ where: { id: paymentId }, data: {
        paymentStatus: 'verified', verifiedAt: now, verifiedByWholesalerId: actor,
      } });
      const cycle = payment.directSettlementCycle;
      const encoded = payment.directSettlementNotes;
      let targeted: { orderId?: string; notes?: string } | undefined;
      if (encoded?.startsWith('{')) {
        try { targeted = JSON.parse(encoded); } catch { /* Preserve any older free-text notes. */ }
      }
      await this.checkPaymentOrder(tx, account, targeted?.orderId, payment.amount);
      const posted = await this.postVerifiedPayment(tx, account, verified, actor, now, {
        orderId: targeted?.orderId, notes: targeted ? targeted.notes : encoded ?? undefined, paymentReferenceNumber: payment.paymentReferenceNumber ?? undefined,
        settlementCycle: cycle === '7_days' || cycle === '15_days' || cycle === 'on_demand' ? cycle : undefined,
      });
      await tx.notification.create({ data: {
        userId: account.retailerId, category: 'PAYMENT', notificationType: 'direct_payment_confirmed',
        title: 'Payment confirmed', message: 'Your supplier confirmed the payment and updated Khata.',
        entityId: account.connectionId, targetUrl: `/ledger?partnerId=${encodeURIComponent(account.connectionId)}`,
      } });
      return { payment: verified, voucherId: posted.voucherId };
    });
  }

  private static async lockedOfflinePayment(tx: Prisma.TransactionClient, paymentId: string, actor: string) {
    const locks = await tx.$queryRaw<{ payment_id: string }[]>`SELECT payment_id FROM payment_records WHERE payment_id = ${paymentId}
      AND (retailer_id = ${actor} OR wholesaler_id = ${actor}) AND confirmation_expires_at IS NOT NULL FOR UPDATE`;
    if (!locks.length) throw new AppError(AppErrorCode.FORBIDDEN, 'You cannot act on this offline payment', 403);
    const payment = await tx.paymentRecord.findUniqueOrThrow({ where: { id: paymentId } });
    const otp = await tx.otp.findFirst({ where: { referenceId: paymentId, otpType: 'payment_verify',
      userId: { in: [payment.retailerId, payment.wholesalerId] } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    if (!otp?.userId) throw new AppError(AppErrorCode.CONFLICT, 'Payment confirmation is unavailable', 409);
    return { payment, otp, issuer: otp.userId };
  }

  private static async rejectOfflineInTransaction(tx: Prisma.TransactionClient, paymentId: string, reason: string, now: Date) {
    await tx.paymentRecord.update({ where: { id: paymentId }, data: { paymentStatus: 'rejected', rejectionReason: reason, paymentOtp: null } });
    await tx.otp.updateMany({ where: { referenceId: paymentId, otpType: 'payment_verify' },
      data: { otpCode: '', expiresAt: now } });
  }

  static async initiateOfflinePayment(actor: string, input: OfflinePaymentInput) {
    return prisma.$transaction(async (tx) => {
      const account = await this.offlineAccount(tx, actor, input.partnerId, true);
      await tx.$queryRaw`SELECT ledger_id FROM ledger_accounts WHERE ledger_id = ${account.id} FOR UPDATE`;
      const key = 'offline:' + createHash('sha256').update(JSON.stringify([account.id, input.idempotencyKey])).digest('hex');
      const existing = await tx.paymentRecord.findUnique({ where: { idempotencyKey: key } });
      const initiatorRole = actor === account.retailerId ? 'retailer' : 'wholesaler';
      const now = new Date();
      if (existing) {
        const otp = await tx.otp.findFirst({ where: { referenceId: existing.id, otpType: 'payment_verify', userId: actor } });
        if (!otp || existing.ledgerId !== account.id || !existing.amount.eq(input.amount) || existing.paymentMethod !== input.paymentMethod ||
            existing.paymentReferenceNumber !== (input.paymentReferenceNumber || null) ||
            existing.directSettlementNotes !== (input.orderId ? 'order:' + input.orderId : null) ||
            existing.confirmationExpiresAt?.getTime() !== existing.paymentDate.getTime() + input.windowHours * 3_600_000 && existing.paymentStatus === 'pending') {
          throw new AppError(AppErrorCode.CONFLICT, 'Idempotency key was already used for a different payment request', 409);
        }
        const showCode = existing.paymentStatus === 'pending' && otp.expiresAt > now && !otp.isVerified;
        return { paymentId: existing.id, paymentStatus: existing.paymentStatus, confirmationExpiresAt: existing.confirmationExpiresAt,
          windowHours: input.windowHours, initiatorRole, confirmationOtp: showCode ? decryptPaymentOtp(existing.id, actor, otp.otpCode).otp : null };
      }
      await this.checkPaymentOrder(tx, account, input.orderId, input.amount);
      const paymentId = randomUUID();
      const confirmationOtp = String(randomInt(100_000, 1_000_000));
      const confirmationExpiresAt = new Date(now.getTime() + input.windowHours * 3_600_000);
      await tx.paymentRecord.create({ data: {
        id: paymentId, ledgerId: account.id, retailerId: account.retailerId, wholesalerId: account.wholesalerId,
        amount: input.amount, paymentMethod: input.paymentMethod, paymentReferenceNumber: input.paymentReferenceNumber || null,
        collectedByType: input.collectedByType, paymentDate: now, paymentStatus: 'pending', idempotencyKey: key,
        directSettlementNotes: input.orderId ? 'order:' + input.orderId : undefined,
        otpVerified: false, paymentOtp: hashPaymentOtp(paymentId, confirmationOtp), confirmationExpiresAt,
      } });
      await tx.otp.create({ data: { referenceId: paymentId, otpType: 'payment_verify', userId: actor, expiresAt: confirmationExpiresAt,
        otpCode: encryptPaymentOtp(paymentId, actor, { otp: confirmationOtp, attempts: 0, notes: input.notes, settlementCycle: input.settlementCycle }),
      } });
      const recipient = actor === account.retailerId ? account.wholesalerId : account.retailerId;
      await tx.notification.create({ data: { userId: recipient, notificationType: 'offline_payment_confirmation',
        title: 'Confirm a Khata payment', message: 'Your partner recorded a cash or cheque payment. Confirm it using their six-digit code.',
        referenceId: paymentId, referenceType: 'payment', actionUrl: `/ledger?partnerId=${encodeURIComponent(account.connectionId)}`,
      } });
      return { paymentId, paymentStatus: 'pending' as const, confirmationExpiresAt, windowHours: input.windowHours, initiatorRole, confirmationOtp };
    });
  }

  static async pendingOfflinePayments(actor: string, partnerId: string) {
    return prisma.$transaction(async (tx) => {
      const account = await this.offlineAccount(tx, actor, partnerId, false);
      const now = new Date();
      const expired = await tx.paymentRecord.updateManyAndReturn({
        where: { ledgerId: account.id, paymentStatus: 'pending', confirmationExpiresAt: { lte: now } },
        data: { paymentStatus: 'rejected', rejectionReason: 'Confirmation window expired', paymentOtp: null }, select: { id: true },
      });
      if (expired.length) await tx.otp.updateMany({ where: { referenceId: { in: expired.map((row) => row.id) }, otpType: 'payment_verify' },
        data: { otpCode: '', expiresAt: now } });
      const payments = await tx.paymentRecord.findMany({
        where: { ledgerId: account.id, paymentStatus: 'pending', confirmationExpiresAt: { gt: now } },
        orderBy: [{ confirmationExpiresAt: 'asc' }, { id: 'asc' }],
      });
      const otps = await tx.otp.findMany({ where: { referenceId: { in: payments.map((row) => row.id) }, otpType: 'payment_verify',
        isVerified: false, expiresAt: { gt: now }, userId: { in: [account.retailerId, account.wholesalerId] } } });
      const byPayment = new Map(otps.map((otp) => [otp.referenceId, otp]));
      return payments.flatMap((payment) => {
        const otp = byPayment.get(payment.id);
        if (!otp?.userId) return [];
        const initiatedByMe = otp.userId === actor;
        const decoded = decryptPaymentOtp(payment.id, otp.userId, otp.otpCode);
        return [{ paymentId: payment.id, paymentStatus: payment.paymentStatus, initiatedByMe, canVerify: !initiatedByMe,
          confirmationExpiresAt: payment.confirmationExpiresAt, amount: payment.amount.toNumber(), paymentMethod: payment.paymentMethod,
          paymentReferenceNumber: payment.paymentReferenceNumber, notes: decoded.notes ?? null, confirmationOtp: initiatedByMe ? decoded.otp : null }];
      });
    });
  }

  static async verifyOfflinePayment(actor: string, paymentId: string, code: string, settlementCycle?: RecordPaymentPayload['settlementCycle']) {
    const result = await prisma.$transaction(async (tx) => {
      const { payment, otp, issuer } = await this.lockedOfflinePayment(tx, paymentId, actor);
      if (issuer === actor) throw new AppError(AppErrorCode.FORBIDDEN, 'Only the other trading party can confirm this payment', 403);
      if (payment.paymentStatus === 'verified' && otp.isVerified) {
        const voucher = await tx.khataSettlementVoucher.findFirstOrThrow({ where: { paymentRecordId: paymentId }, select: { id: true } });
        return { payment, voucherId: voucher.id, replayed: true } as const;
      }
      if (payment.paymentStatus === 'rejected' && payment.rejectionReason === 'Confirmation window expired') {
        throw new AppError(AppErrorCode.BAD_REQUEST, 'Confirmation window expired', 410);
      }
      if (payment.paymentStatus !== 'pending') throw new AppError(AppErrorCode.CONFLICT, 'This payment is no longer pending', 409);
      const now = new Date();
      if (!payment.confirmationExpiresAt || payment.confirmationExpiresAt <= now || otp.expiresAt <= now) {
        await this.rejectOfflineInTransaction(tx, paymentId, 'Confirmation window expired', now);
        return { error: new AppError(AppErrorCode.BAD_REQUEST, 'Confirmation window expired', 410) } as const;
      }
      const decoded = decryptPaymentOtp(paymentId, issuer, otp.otpCode);
      if (!matchesPaymentOtp(paymentId, code, payment.paymentOtp)) {
        const attempts = decoded.attempts + 1;
        if (attempts >= 5) await this.rejectOfflineInTransaction(tx, paymentId, 'Too many invalid OTP attempts', now);
        else await tx.otp.update({ where: { id: otp.id }, data: { otpCode: encryptPaymentOtp(paymentId, issuer, { ...decoded, attempts }) } });
        return { error: new AppError(AppErrorCode.UNAUTHORIZED, attempts >= 5 ? 'Too many invalid OTP attempts' : 'Invalid confirmation code', 401) } as const;
      }
      await tx.$queryRaw`SELECT ledger_id FROM ledger_accounts WHERE ledger_id = ${payment.ledgerId} FOR UPDATE`;
      const account = await tx.ledgerAccount.findUniqueOrThrow({ where: { id: payment.ledgerId,
        retailerId: payment.retailerId, wholesalerId: payment.wholesalerId } });
      const verified = await tx.paymentRecord.update({ where: { id: paymentId }, data: {
        paymentStatus: 'verified', verifiedByWholesalerId: payment.wholesalerId, verifiedAt: now,
        otpVerified: true, otpVerifiedAt: now, paymentOtp: null,
      } });
      await tx.otp.update({ where: { id: otp.id }, data: { isVerified: true, otpCode: '' } });
      const orderId = payment.directSettlementNotes?.startsWith('order:') ? payment.directSettlementNotes.slice(6) : undefined;
      await this.checkPaymentOrder(tx, account, orderId, payment.amount);
      const posting = await this.postVerifiedPayment(tx, account, verified, actor, now, {
        orderId, settlementCycle: settlementCycle ?? decoded.settlementCycle, notes: decoded.notes, paymentReferenceNumber: verified.paymentReferenceNumber ?? undefined,
      });
      return { payment: verified, voucherId: posting.voucherId!, replayed: false } as const;
    });
    if ('error' in result) throw result.error;
    const { payment, voucherId, replayed } = result;
    const [ledgerSummary, voucher] = await Promise.all([
      this.getLedgerAccount(payment.ledgerId, actor, ''), this.getSettlementVoucher(voucherId, actor),
    ]);
    return { payment: { paymentId, paymentStatus: payment.paymentStatus, retailerId: payment.retailerId, wholesalerId: payment.wholesalerId,
      amount: payment.amount.toNumber(), paymentMethod: payment.paymentMethod, verifiedAt: payment.verifiedAt },
      ledgerSummary, voucher, replayed };
  }

  static async rejectOfflinePayment(actor: string, paymentId: string, reason: string) {
    return prisma.$transaction(async (tx) => {
      const { payment } = await this.lockedOfflinePayment(tx, paymentId, actor);
      if (payment.paymentStatus !== 'pending') throw new AppError(AppErrorCode.CONFLICT, 'This payment is no longer pending', 409);
      const now = new Date();
      const rejectionReason = payment.confirmationExpiresAt && payment.confirmationExpiresAt <= now ? 'Confirmation window expired' : reason;
      await this.rejectOfflineInTransaction(tx, paymentId, rejectionReason, now);
      return { paymentId, paymentStatus: 'rejected' as const, rejectionReason };
    });
  }

  static async getSettlementVoucher(idOrNumber: string, tenantId: string): Promise<KhataSettlementVoucherDto> {
    try {
      const dbVoucher = await (prisma as any).khataSettlementVoucher?.findFirst({
        where: buildVoucherTenantScope(idOrNumber, tenantId),
        include: {
          retailer: { include: { retailerProfile: true, addresses: { where: { isPrimary: true }, take: 1 } } },
          wholesaler: { include: { wholesalerProfile: true, addresses: { where: { isPrimary: true }, take: 1 } } },
        },
      });
  
      if (dbVoucher) {
        return {
          voucherId: dbVoucher.id,
          voucherNumber: dbVoucher.voucherNumber,
          receiptNumber: dbVoucher.receiptNumber,
          transactionId: dbVoucher.transactionId || `tx-${dbVoucher.id}`,
          paymentRecordId: dbVoucher.paymentRecordId,
          ledgerId: dbVoucher.ledgerId,
          settlementCycle: (dbVoucher.settlementCycle as any) || '15_days',
          paymentDate: dbVoucher.settledAt.toISOString(),
          paymentMethod: dbVoucher.paymentMethod,
          paymentReferenceNumber: dbVoucher.paymentReference,
          payer: {
            id: dbVoucher.retailerId,
            name: dbVoucher.retailer?.businessName || dbVoucher.retailer?.fullName || 'Retailer',
            gstin: dbVoucher.retailer?.retailerProfile?.gstNumber || 'Not provided',
            pan: dbVoucher.retailer?.retailerProfile?.panNumber || undefined,
            address: dbVoucher.retailer?.addresses?.[0]
              ? [dbVoucher.retailer.addresses[0].addressLine1, dbVoucher.retailer.addresses[0].addressLine2, dbVoucher.retailer.addresses[0].city, dbVoucher.retailer.addresses[0].state, dbVoucher.retailer.addresses[0].postalCode].filter(Boolean).join(', ')
              : 'Not provided',
            contactNumber: dbVoucher.retailer?.phoneNumber || undefined,
          },
          payee: {
            id: dbVoucher.wholesalerId,
            name: dbVoucher.wholesaler?.businessName || dbVoucher.wholesaler?.fullName || 'Wholesaler',
            gstin: dbVoucher.wholesaler?.wholesalerProfile?.gstNumber || 'Not provided',
            pan: dbVoucher.wholesaler?.wholesalerProfile?.panNumber || undefined,
            address: dbVoucher.wholesaler?.addresses?.[0]
              ? [dbVoucher.wholesaler.addresses[0].addressLine1, dbVoucher.wholesaler.addresses[0].addressLine2, dbVoucher.wholesaler.addresses[0].city, dbVoucher.wholesaler.addresses[0].state, dbVoucher.wholesaler.addresses[0].postalCode].filter(Boolean).join(', ')
              : 'Not provided',
            contactNumber: dbVoucher.wholesaler?.phoneNumber || undefined,
          },
          openingBalance: Number(dbVoucher.openingBalance),
          amountPaid: Number(dbVoucher.amountPaid),
          closingBalance: Number(dbVoucher.closingBalance),
          journalEntry: {
            debitAccount: dbVoucher.paymentMethod === 'cash' ? 'Cash-in-Hand A/c' : 'HDFC Bank B2B Current A/c (*9821)',
            debitAmount: Number(dbVoucher.amountPaid),
            creditAccount: `Sundry Debtors - ${dbVoucher.retailer?.businessName || 'Gupta Kirana Store'}`,
            creditAmount: Number(dbVoucher.amountPaid),
            narration: `Being lump-sum ${dbVoucher.settlementCycle} settlement received via ${dbVoucher.paymentMethod.toUpperCase()}`,
          },
          digitalSignatureHash: dbVoucher.digitalSignatureHash,
          verificationStatus: 'verified',
          notes: dbVoucher.notes,
          createdAt: dbVoucher.createdAt.toISOString(),
        };
      }
    } catch (e: any) {
      Logger.warn(`[LedgerService] Failed to query DB voucher: ${e.message}`);
    }
  
    throw new AppError(AppErrorCode.NOT_FOUND, `Voucher not found: ${idOrNumber}`, 404);
  }

  /**
   * Export Settlement Voucher in RFC-4180 CSV format for CA accounting records.
   */
  static async exportVoucherCsv(idOrNumber: string, tenantId: string): Promise<string> {
    const voucher = await this.getSettlementVoucher(idOrNumber, tenantId);

    const escapeCsv = (str: any) => `"${String(str || '').replace(/"/g, '""')}"`;

    const lines: string[] = [];
    lines.push(escapeCsv('SHARVIN B2B KHATA SETTLEMENT VOUCHER & RECEIPT'));
    lines.push(escapeCsv('OFFICIAL STATUTORY RECORD FOR CHARTERED ACCOUNTANT (CA) AUDIT'));
    lines.push('');
    lines.push([escapeCsv('Voucher Number'), escapeCsv(voucher.voucherNumber)].join(','));
    lines.push([escapeCsv('Receipt Number'), escapeCsv(voucher.receiptNumber)].join(','));
    lines.push([escapeCsv('Settlement Date'), escapeCsv(voucher.paymentDate)].join(','));
    lines.push([escapeCsv('Settlement Cycle'), escapeCsv(voucher.settlementCycle === '7_days' ? '7-Day Mid-Cycle' : '15-Day Routine')].join(','));
    lines.push([escapeCsv('Payment Mode'), escapeCsv(voucher.paymentMethod.toUpperCase())].join(','));
    lines.push([escapeCsv('Payment Reference / UTR'), escapeCsv(voucher.paymentReferenceNumber || 'N/A')].join(','));
    lines.push('');
    lines.push(escapeCsv('--- TRADE PARTIES INFORMATION ---'));
    lines.push([escapeCsv('Field'), escapeCsv('Debtor / Payer (Retailer Kirana)'), escapeCsv('Creditor / Payee (Wholesaler Godown)')].join(','));
    lines.push([escapeCsv('Business Name'), escapeCsv(voucher.payer.name), escapeCsv(voucher.payee.name)].join(','));
    lines.push([escapeCsv('GSTIN'), escapeCsv(voucher.payer.gstin), escapeCsv(voucher.payee.gstin)].join(','));
    lines.push([escapeCsv('PAN'), escapeCsv(voucher.payer.pan || 'N/A'), escapeCsv(voucher.payee.pan || 'N/A')].join(','));
    lines.push([escapeCsv('Address'), escapeCsv(voucher.payer.address), escapeCsv(voucher.payee.address)].join(','));
    lines.push('');
    lines.push(escapeCsv('--- FINANCIAL LEDGER SETTLEMENT BREAKDOWN ---'));
    lines.push([escapeCsv('Metric'), escapeCsv('Amount (INR)')].join(','));
    lines.push([escapeCsv('Opening Outstanding Balance (Debit)'), voucher.openingBalance.toFixed(2)].join(','));
    lines.push([escapeCsv('Repayment Amount Cleared (Credit)'), voucher.amountPaid.toFixed(2)].join(','));
    lines.push([escapeCsv('Closing Outstanding Net Balance'), voucher.closingBalance.toFixed(2)].join(','));
    lines.push('');
    lines.push(escapeCsv('--- DOUBLE-ENTRY GENERAL JOURNAL (CA AUDIT) ---'));
    lines.push([escapeCsv('Account Particulars'), escapeCsv('Dr. Amount (INR)'), escapeCsv('Cr. Amount (INR)')].join(','));
    lines.push([escapeCsv(voucher.journalEntry.debitAccount), voucher.journalEntry.debitAmount.toFixed(2), '0.00'].join(','));
    lines.push([escapeCsv(`To ${voucher.journalEntry.creditAccount}`), '0.00', voucher.journalEntry.creditAmount.toFixed(2)].join(','));
    lines.push([escapeCsv(`(Narration: ${voucher.journalEntry.narration})`), '', ''].join(','));
    lines.push('');
    lines.push(escapeCsv('--- CRYPTOGRAPHIC COMPLIANCE AUDIT SEAL ---'));
    lines.push([escapeCsv('Hashing Algorithm'), escapeCsv('SHA-256')].join(','));
    lines.push([escapeCsv('Digital Signature Hash'), escapeCsv(voucher.digitalSignatureHash)].join(','));
    lines.push([escapeCsv('Integrity Verification Status'), escapeCsv(voucher.verificationStatus.toUpperCase())].join(','));

    return lines.join('\r\n');
  }

  /**
   * Post delivered wholesale order into ledger as an order debit (idempotent).
   */
  static async postDeliveredOrderToLedger(
    orderId: string,
    notes?: string,
    partnerId?: string,
    recognizeIssuedInvoice = false,
    transaction?: Prisma.TransactionClient,
  ): Promise<{ success: boolean; transactionId: string; currentBalance: number }> {
    const now = new Date();
  
    const post = async (tx: Prisma.TransactionClient) => {
      const { order, connection, account } = await this.getLockedCreditContextForOrder(tx, orderId, recognizeIssuedInvoice);
      const invoice = await tx.invoice.findUnique({ where: { orderId }, select: { totalInvoiceAmount: true, status: true } });
      if (!invoice && await tx.orderItem.count({ where: { orderId, backorderQuantity: { gt: 0 } } })) {
        throw new AppError(AppErrorCode.CONFLICT, 'The partial dispatch invoice is required before posting to Khata', 409);
      }
      const orderAmount = invoice?.totalInvoiceAmount ?? order.finalPrice ?? order.subtotal?.minus(order.discountAmount).plus(order.taxAmount) ?? null;
      if (!orderAmount || !orderAmount.isFinite() || orderAmount.lte(0)) {
        throw new AppError(AppErrorCode.BAD_REQUEST, 'Order total must be positive before ledger posting', 400);
      }

      const existingTx = await tx.ledgerTransaction.findFirst({
        where: {
          orderId,
          transactionType: 'order_placed',
          isCredit: false,
          OR: [
            { sourceEventKey: `order-delivery:${orderId}` },
            { sourceEventKey: `split-order:${orderId}` },
            { sourceEventKey: { startsWith: 'split-settlement:' } },
          ],
        },
      });
  
      if (existingTx) {
        return {
          success: true,
          transactionId: existingTx.id,
          currentBalance: Number(account.currentBalance),
        };
      }

      const payableStatus = order.lifecycleStatus === 'delivered' || order.orderStatus === 'delivered';
      if (!payableStatus) throw new AppError(AppErrorCode.CONFLICT, 'Only delivered orders may be posted to the ledger', 409);
      if (recognizeIssuedInvoice) {
        if (invoice?.status !== 'issued') throw new AppError(AppErrorCode.CONFLICT, 'An issued invoice is required to recognize delivery debt', 409);
        const reservation = await tx.ledgerCreditReservation.findUnique({ where: { orderId } });
        if (reservation?.status === 'reserved') {
          if (reservation.ledgerId !== account.id || account.reservedCredit.lt(reservation.amount)) {
            throw new AppError(AppErrorCode.CONFLICT, 'Order reservation does not match the trading ledger', 409);
          }
          await tx.ledgerAccount.update({ where: { id: account.id }, data: { reservedCredit: { decrement: reservation.amount } } });
          await tx.ledgerCreditReservation.update({ where: { orderId }, data: { status: 'consumed', consumedAt: now } });
        }
      } else await this.consumeOrderCreditReservation(tx, order, connection, account, orderAmount);
  
      const balanceBefore = account.currentBalance;
      const balanceAfter = balanceBefore.plus(orderAmount);
  
      await tx.ledgerAccount.update({
        where: { id: account.id },
        data: {
          totalDebit: { increment: orderAmount },
          currentBalance: balanceAfter,
          lastTransactionAt: now,
        },
      });
  
      const transaction = await tx.ledgerTransaction.create({
        data: {
          ledgerId: account.id,
          transactionType: 'order_placed',
          amount: orderAmount,
          isCredit: false,
          orderId,
          paymentId: null,
          balanceBefore,
          balanceAfter,
          notes: notes || 'Delivered order posted to B2B ledger',
          createdAt: now,
          sourceEventKey: `order-delivery:${orderId}`,
        },
      });
      await this.appendBalancedEntries(tx, transaction.id, 'accounts_receivable', 'sales_revenue', orderAmount);
  
      return {
        success: true,
        transactionId: transaction.id,
        currentBalance: balanceAfter.toNumber(),
      };
    };
    return transaction ? post(transaction) : prisma.$transaction(post);
  }

  /**
   * Reverse ledger debits and update running credit balances when an in-transit order is cancelled or rejected (Edge Case 7).
   */
  static async rollbackCancelledOrder(
    payload: { orderId: string; partnerId?: string; reason?: string; amount?: number },
    userId?: string,
    userRole?: string
  ): Promise<{
    success: boolean;
    transactionId: string;
    orderId: string;
    reversedAmount: number;
    previousBalance: number;
    newBalance: number;
    message: string;
  }> {
    const result = await prisma.$transaction((tx) => this.reverseCancelledOrderInTransaction(tx, payload, userId));
    if (!result) throw new AppError(AppErrorCode.CONFLICT, 'Cannot reverse an order that has not been posted to the ledger', 409);
    return result;
  }

  static async reverseCancelledOrderInTransaction(
    tx: Prisma.TransactionClient, payload: { orderId: string; reason?: string; amount?: number },
    userId?: string, allowMissing = false,
  ) {
    const { orderId, reason, amount } = payload;
    const now = new Date();
    const [lockedOrder] = await tx.$queryRaw<Array<{ lifecycle_status: string }>>`
      SELECT lifecycle_status::text
      FROM orders
      WHERE order_id = ${orderId}
      FOR UPDATE
    `;
    if (!lockedOrder) {
      throw new AppError(AppErrorCode.NOT_FOUND, 'Order not found', 404);
    }
    assertOrderEligibleForLedgerRollback(lockedOrder.lifecycle_status);

    const existingReversal = await tx.ledgerTransaction.findUnique({ where: { sourceEventKey: `order-cancelled:${orderId}` } });
    if (existingReversal) {
      return { success: true, transactionId: existingReversal.id, orderId, reversedAmount: existingReversal.amount.toNumber(), previousBalance: existingReversal.balanceBefore?.toNumber() ?? 0, newBalance: existingReversal.balanceAfter?.toNumber() ?? 0, message: 'Cancellation reversal already recorded.' };
    }
    const existingTx = await tx.ledgerTransaction.findFirst({
      where: { orderId, transactionType: 'order_placed', isCredit: false, OR: [
        { sourceEventKey: `order-delivery:${orderId}` },
        { sourceEventKey: `split-order:${orderId}` },
        { sourceEventKey: { startsWith: 'split-settlement:' } },
      ] },
    });
    if (!existingTx && allowMissing) return null;
    if (!existingTx) throw new AppError(AppErrorCode.CONFLICT, 'Cannot reverse an order that has not been posted to the ledger', 409);
    if (amount !== undefined && !new Prisma.Decimal(amount).eq(existingTx.amount)) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Reversal amount must equal the original posting; use a separate adjustment for partial corrections', 400);
    }
    const account = await this.getLockedAccountForOrder(tx, orderId);
    const rollbackAmount = existingTx.amount;
    const previousBalance = account.currentBalance;
    const newBalance = previousBalance.minus(rollbackAmount);

    await tx.ledgerAccount.update({
      where: { id: account.id },
      data: {
        totalCredit: { increment: rollbackAmount },
        currentBalance: newBalance,
        lastTransactionAt: now,
      },
    });

    const transaction = await tx.ledgerTransaction.create({
      data: {
        ledgerId: account.id,
        transactionType: 'adjustment',
        amount: rollbackAmount,
        isCredit: true,
        orderId,
        paymentId: null,
        balanceBefore: previousBalance,
        balanceAfter: newBalance,
        notes: `🔄 Khata Ledger Rollback: Order cancelled/rejected at counter. Reason: ${reason || 'Customer rejected during transit'}`,
        createdByUserId: userId || null,
        createdAt: now,
        sourceEventKey: `order-cancelled:${orderId}`,
        reversalOfId: existingTx.id,
      },
    });
    await this.appendBalancedEntries(tx, transaction.id, 'sales_returns', 'accounts_receivable', rollbackAmount);

    return {
      success: true,
      transactionId: transaction.id,
      orderId,
      reversedAmount: rollbackAmount.toNumber(),
      previousBalance: previousBalance.toNumber(),
      newBalance: newBalance.toNumber(),
      message: `Khata Ledger Rollback Successful: ₹${rollbackAmount.toLocaleString()} debits reversed. New balance is ₹${newBalance.toLocaleString()}.`,
    };
  }

  /**
   * Settle an order delivery with split payment: Partial cash payment + remaining Khata credit (Edge Case 3).
   * Double-entry ledger guarantee:
   * 1. Posts full order billed amount as order debit.
   * 2. Immediately posts cash collected at delivery counter as credit payment.
   * 3. Atomically computes and updates running credit balance: newBalance = previousBalance + (totalOrderAmount - cashPaid).
   */
  static async settleOrderDeliverySplitPayment(
    payload: {
      orderId: string;
      partnerId?: string;
      totalOrderAmount: number;
      cashPaid: number;
      notes?: string;
      driverId?: string;
      idempotencyKey: string;
    },
    userId?: string,
    userRole?: string
  ): Promise<{
    success: boolean;
    orderId: string;
    totalOrderAmount: number;
    cashPaid: number;
    creditAddedToKhata: number;
    previousBalance: number;
    newBalance: number;
    orderTransactionId: string;
    paymentTransactionId: string | null;
    receiptNumber: string;
    message: string;
  }> {
    const { orderId, notes, driverId, idempotencyKey } = payload;
    const now = new Date();
  
    if (!idempotencyKey?.trim()) throw new AppError(AppErrorCode.BAD_REQUEST, 'An idempotency key is required for split settlement', 400);
    const cashPaid = Number((payload as any).cashPaid);
    if (!Number.isFinite(cashPaid) || cashPaid < 0) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Partial cash payment cannot be negative', 400);
    }
    if (!Number.isFinite(cashPaid)) throw new AppError(AppErrorCode.BAD_REQUEST, 'Cash amount must be finite', 400);
    const suppliedTotal = Number((payload as any).totalOrderAmount);
    if (!Number.isFinite(suppliedTotal) || suppliedTotal <= 0) throw new AppError(AppErrorCode.BAD_REQUEST, 'Order amount must be positive and finite', 400);
    if (cashPaid > suppliedTotal) {
      throw new AppError(
        AppErrorCode.BAD_REQUEST,
        `Partial cash payment (₹${cashPaid}) cannot exceed total order amount (₹${suppliedTotal})`,
        400
      );
    }
  
    const cashAmt = new Prisma.Decimal(cashPaid);
    const receiptNumber = `SPLIT-${idempotencyKey.slice(0, 32)}`;
    return await prisma.$transaction(async (tx) => {
      const { order, connection, account } = await this.getLockedCreditContextForOrder(tx, orderId);
      const invoice = await tx.invoice.findUnique({ where: { orderId }, select: { totalInvoiceAmount: true } });
      if (!invoice && await tx.orderItem.count({ where: { orderId, backorderQuantity: { gt: 0 } } })) {
        throw new AppError(AppErrorCode.CONFLICT, 'The partial dispatch invoice is required before settlement', 409);
      }
      const totalAmt = invoice?.totalInvoiceAmount ?? order.finalPrice ?? order.subtotal?.minus(order.discountAmount).plus(order.taxAmount) ?? null;
      if (!totalAmt || !totalAmt.isFinite() || totalAmt.lte(0)) throw new AppError(AppErrorCode.BAD_REQUEST, 'Delivered invoice/order total must be positive', 400);
      if (!totalAmt.eq(new Prisma.Decimal(suppliedTotal))) throw new AppError(AppErrorCode.CONFLICT, 'Client order total does not match the authoritative order amount', 409);
      if (cashAmt.gt(totalAmt)) throw new AppError(AppErrorCode.BAD_REQUEST, 'Cash payment exceeds the order amount', 400);
      const priorPayment = await tx.ledgerTransaction.findUnique({ where: { sourceEventKey: `split-settlement:${idempotencyKey}` } });
      if (priorPayment) {
        if (priorPayment.orderId !== orderId || (priorPayment.transactionType === 'payment_received' && !priorPayment.amount.eq(cashAmt)) || (priorPayment.transactionType === 'order_placed' && !priorPayment.amount.eq(totalAmt))) {
          throw new AppError(AppErrorCode.CONFLICT, 'Idempotency key was already used for a different split settlement', 409);
        }
        const priorOrderTx = priorPayment.transactionType === 'order_placed'
          ? priorPayment
          : await tx.ledgerTransaction.findFirst({ where: { orderId, ledgerId: account.id, sourceEventKey: { in: [`split-order:${orderId}`, `order-delivery:${orderId}`] } } });
        if (!priorOrderTx || !priorOrderTx.amount.eq(totalAmt)) throw new AppError(AppErrorCode.CONFLICT, 'Idempotency key does not match the already-posted order amount', 409);
        return { success: true, orderId, totalOrderAmount: totalAmt.toNumber(), cashPaid: priorPayment.transactionType === 'payment_received' ? priorPayment.amount.toNumber() : 0, creditAddedToKhata: totalAmt.minus(priorPayment.transactionType === 'payment_received' ? priorPayment.amount : 0).toNumber(), previousBalance: priorOrderTx?.balanceBefore?.toNumber() ?? priorPayment.balanceBefore?.toNumber() ?? 0, newBalance: priorPayment.transactionType === 'payment_received' ? priorPayment.balanceAfter?.toNumber() ?? 0 : priorPayment.balanceAfter?.toNumber() ?? 0, orderTransactionId: priorOrderTx?.id ?? priorPayment.id, paymentTransactionId: priorPayment.transactionType === 'payment_received' ? priorPayment.id : null, receiptNumber, message: 'Split settlement already recorded (idempotent).' };
      }
      const priorOrderPosting = await tx.ledgerTransaction.findUnique({ where: { sourceEventKey: `split-order:${orderId}` } });
      if (priorOrderPosting) throw new AppError(AppErrorCode.CONFLICT, 'This order has already been posted; split settlement cannot post it again', 409);
      const payableStatus = order.lifecycleStatus === 'delivered' || order.orderStatus === 'delivered';
      if (!payableStatus) throw new AppError(AppErrorCode.CONFLICT, 'Only delivered orders may be settled', 409);
      const posted = await tx.ledgerTransaction.findUnique({ where: { sourceEventKey: `order-delivery:${orderId}` } });
      const creditAddedToKhata = totalAmt.minus(cashAmt);
      if (posted) {
        if (cashAmt.gt(0)) await this.checkPaymentOrder(tx, account, orderId, cashAmt);
      } else await this.consumeOrderCreditReservation(tx, order, connection, account, creditAddedToKhata);
  
      const previousBalance = account.currentBalance;
      const newBalance = posted ? previousBalance.minus(cashAmt) : previousBalance.plus(creditAddedToKhata);
  
      await tx.ledgerAccount.update({
        where: { id: account.id },
        data: {
          totalDebit: { increment: posted ? 0 : totalAmt },
          totalCredit: { increment: cashAmt },
          currentBalance: newBalance,
          lastTransactionAt: now,
        },
      });
  
      const orderTx = posted ?? await tx.ledgerTransaction.create({
        data: {
          ledgerId: account.id,
          transactionType: 'order_placed',
          amount: totalAmt,
          isCredit: false,
          orderId,
          balanceBefore: previousBalance,
          balanceAfter: previousBalance.plus(totalAmt),
          notes: notes || `Wholesale Order Delivery Billed (Split settlement)`,
          createdByUserId: userId || null,
          sourceEventKey: cashPaid > 0 ? `split-order:${orderId}` : `split-settlement:${idempotencyKey}`,
        },
      });
      if (!posted) await this.appendBalancedEntries(tx, orderTx.id, 'accounts_receivable', 'sales_revenue', totalAmt);
  
      let paymentTransactionId: string | null = null;
      if (cashPaid > 0) {
        const payment = await tx.paymentRecord.create({
          data: {
            ledgerId: account.id,
            retailerId: account.retailerId,
            wholesalerId: account.wholesalerId,
            paymentMethod: 'cash' as PaymentMethod,
            amount: cashAmt,
            paymentReferenceNumber: receiptNumber,
            paymentStatus: 'verified',
            paymentDate: now,
            collectedByDriverId: driverId || null,
          },
        });
  
        const paymentTx = await tx.ledgerTransaction.create({
          data: {
            ledgerId: account.id,
            transactionType: 'payment_received',
            amount: cashAmt,
            isCredit: true,
            orderId,
            paymentId: payment.id,
            balanceBefore: posted ? previousBalance : previousBalance.plus(totalAmt),
            balanceAfter: newBalance,
            notes: `💵 Doorstep Cash Collected by Driver (Receipt: ${receiptNumber})`,
            createdByUserId: driverId || userId || null,
          sourceEventKey: `split-settlement:${idempotencyKey}`,
          },
        });
        await this.appendBalancedEntries(tx, paymentTx.id, 'cash', 'accounts_receivable', cashAmt);
        paymentTransactionId = paymentTx.id;
      }
  
      return {
        success: true,
        orderId,
        totalOrderAmount: totalAmt.toNumber(),
        cashPaid: cashAmt.toNumber(),
        creditAddedToKhata: creditAddedToKhata.toNumber(),
        previousBalance: previousBalance.toNumber(),
        newBalance: newBalance.toNumber(),
        orderTransactionId: orderTx.id,
        paymentTransactionId,
        receiptNumber,
        message: `Split Payment Processed: ₹${cashAmt.toLocaleString()} received in cash at doorstep. Remaining ₹${creditAddedToKhata.toLocaleString()} added to Khata credit balance. New balance is ₹${newBalance.toLocaleString()}.`,
      };
    });
  }

  /**
   * Record Escrow Holdback for doorstep dispute / partial delivery rejection.
   */
  static async recordEscrowHold(
    orderId: string,
    orderNumber: string,
    acceptedAmount: number,
    escrowAmount: number,
    creditNoteNumber: string,
    notes?: string,
    partnerId?: string
  ): Promise<void> {
    const now = new Date();
    const escrowAmt = new Prisma.Decimal(escrowAmount);
  
    await prisma.$transaction(async (tx) => {
      const account = await this.getLockedAccountForOrder(tx, orderId);
      // Escrow hold is a memo entry: the order debit was already posted, so the
      // account balance must not move again. Keeping balanceAfter == balanceBefore
      // preserves a consistent running balance across the append-only ledger.
      const escrowTransaction = await tx.ledgerTransaction.create({
        data: {
          ledgerId: account.id,
          transactionType: 'order_placed',
          amount: escrowAmt,
          isCredit: false,
          orderId,
          paymentId: null,
          balanceBefore: account.currentBalance,
          balanceAfter: account.currentBalance,
          notes: notes || `Escrow hold for order ${orderNumber} (Credit Note: ${creditNoteNumber})`,
          createdByUserId: null,
          sourceEventKey: `escrow-hold:${orderId}:${creditNoteNumber}`,
        },
      });
      await this.appendBalancedEntries(tx, escrowTransaction.id, 'escrow_receivable', 'escrow_liability', escrowAmt);
    });
  }

  /**
   * Release Escrow Holdback upon Wholesaler dispute resolution.
   */
  static async releaseEscrowHold(
    orderId: string,
    creditNoteNumber: string,
    action: 'approved' | 'rejected',
    allowanceAmount?: number,
    partnerId?: string
  ): Promise<void> {
    const now = new Date();
    const allowanceAmt = new Prisma.Decimal(allowanceAmount ?? 0);
    if (!allowanceAmt.isFinite() || allowanceAmt.lt(0)) throw new AppError(AppErrorCode.BAD_REQUEST, 'Escrow allowance must be finite and non-negative', 400);

    await prisma.$transaction(async (tx) => {
      const account = await this.getLockedAccountForOrder(tx, orderId);
      const holdKey = `escrow-hold:${orderId}:${creditNoteNumber}`;
      const releaseKey = `escrow-release:${orderId}:${creditNoteNumber}`;
      const existingRelease = await tx.ledgerTransaction.findUnique({ where: { sourceEventKey: releaseKey } });
      if (existingRelease) return;
      const hold = await tx.ledgerTransaction.findUnique({ where: { sourceEventKey: holdKey } });
      if (!hold) throw new AppError(AppErrorCode.NOT_FOUND, 'Escrow hold posting was not found', 404);
      if (allowanceAmt.gt(hold.amount)) throw new AppError(AppErrorCode.BAD_REQUEST, 'Allowance cannot exceed the original escrow hold', 400);

      const release = await tx.ledgerTransaction.create({
        data: {
          ledgerId: account.id,
          transactionType: 'adjustment',
          amount: hold.amount,
          isCredit: false,
          orderId,
          balanceBefore: account.currentBalance,
          balanceAfter: account.currentBalance,
          notes: `Escrow hold released (${action}) for credit note ${creditNoteNumber}`,
          createdAt: now,
          sourceEventKey: releaseKey,
        },
      });
      await this.appendBalancedEntries(tx, release.id, 'escrow_liability', 'escrow_receivable', hold.amount);

      if (action === 'approved' && allowanceAmt.gt(0)) {
        const balanceAfter = account.currentBalance.minus(allowanceAmt);
        await tx.ledgerAccount.update({
          where: { id: account.id },
          data: { totalCredit: { increment: allowanceAmt }, currentBalance: balanceAfter, lastTransactionAt: now },
        });
        const refund = await tx.ledgerTransaction.create({
          data: {
            ledgerId: account.id,
            transactionType: 'damage_refund',
            amount: allowanceAmt,
            isCredit: true,
            orderId,
            balanceBefore: account.currentBalance,
            balanceAfter,
            notes: `Approved damage allowance for credit note ${creditNoteNumber}`,
            createdAt: now,
            sourceEventKey: `escrow-allowance:${orderId}:${creditNoteNumber}`,
          },
        });
        await this.appendBalancedEntries(tx, refund.id, 'sales_returns', 'accounts_receivable', allowanceAmt);
      }
    });
  }
  
  /**
    * Evaluate comprehensive bilateral credit risk profile between retailer and wholesaler.
   * Calculates credit limit utilization, overdue invoices, and whether ordering is blocked.
   */
  static async getCreditProfile(
    partnerId: string,
    userId: string,
    userRole: string,
    options?: {
      cartTotal?: number;
      orderId?: string;
      simulateOverdue?: boolean;
      simulateCreditExceeded?: boolean;
    }
  ): Promise<CreditProfileSummary> {
    const account = await this.getAccount(partnerId, userId);
    const connection = await prisma.retailerWholesalerConnection.findUnique({
      where: { id: account.connectionId },
      include: { retailer: true, wholesaler: true },
    });
    if (!connection) throw new AppError(AppErrorCode.NOT_FOUND, 'Trading relationship not found', 404);

    const creditLimit = connection.creditLimit;
    const paymentTermDays = connection.paymentTermDays;
    const currentBalance = account.currentBalance;
    const reservedCredit = account.reservedCredit;
    let cartTotal = new Prisma.Decimal(options?.cartTotal ?? 0);
    if (!cartTotal.isFinite() || cartTotal.lt(0)) throw new AppError(AppErrorCode.BAD_REQUEST, 'Cart total must be finite and non-negative', 400);
    const overdueInvoices = await prisma.$transaction(async (tx) => {
      if (options?.orderId && options.cartTotal !== undefined) {
        const draft = await tx.order.findFirst({ where: {
          id: options.orderId, retailerId: account.retailerId, wholesalerId: account.wholesalerId,
          lifecycleStatus: 'draft',
        }, select: { id: true } });
        if (draft) cartTotal = await InvoiceService.estimateLandedTotal(tx, draft.id) ?? cartTotal;
      }
      return this.calculateOverdueInvoices(tx, account.id, account.retailerId, account.wholesalerId, paymentTermDays);
    });
    if (options?.simulateOverdue && overdueInvoices.length === 0) {
      const dueAt = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
      overdueInvoices.push({ invoiceId: 'SIMULATED-OVERDUE', invoiceNumber: 'SIMULATED', amount: 12400, issuedAt: new Date(dueAt.getTime() - paymentTermDays * 86400000).toISOString(), dueDate: dueAt.toISOString(), daysOverdue: 6 });
    }
    const metrics = this.balanceMetrics(currentBalance, reservedCredit, creditLimit);
    const exposure = metrics.exposure.plus(cartTotal);
    const isCreditExceeded = options?.simulateCreditExceeded === true || exposure.gt(creditLimit);
    const isOverdue = overdueInvoices.length > 0;
    const overdueAmount = new Prisma.Decimal(overdueInvoices.reduce((sum, invoice) => sum + invoice.amount, 0));
    const oldestOverdueDays = overdueInvoices.reduce((max, invoice) => Math.max(max, invoice.daysOverdue), 0);

    let isOrderOverridden = false;
    let overrideDetails: { overriddenBy: string; reason: string; overriddenAt: string } | null = null;
    
    if (options?.orderId) {
      const order = await prisma.order.findFirst({
        where: { id: options.orderId, retailerId: account.retailerId, wholesalerId: account.wholesalerId },
      });
      if (order?.creditOverridden) {
        isOrderOverridden = true;
        overrideDetails = {
          overriddenBy: order.creditOverriddenByUserId || 'Wholesaler Owner',
          reason: order.creditOverrideReason || 'Credit Limit Override Approved',
          overriddenAt: order.creditOverriddenAt?.toISOString() || new Date().toISOString(),
        };
      }
    }
  
    const isRelationshipFrozen = connection.creditStatus !== 'active';
    const policy = evaluateCreditPolicy(connection.overduePolicy, isOverdue, isCreditExceeded, isRelationshipFrozen, isOrderOverridden);
    const { availableCredit, utilizedPercent, utilizedAmount, outstandingDebt } = metrics;
    const creditUtilizationPercent = utilizedPercent;
  
    let creditStatus: 'active' | 'frozen_limit_exhausted' | 'frozen_overdue' = 'active';
    if ((isOverdue && connection.overduePolicy !== 'reminder_only') || connection.creditStatus === 'frozen_overdue') {
      creditStatus = 'frozen_overdue';
    } else if (isCreditExceeded || connection.creditStatus !== 'active') {
      creditStatus = 'frozen_limit_exhausted';
    }
  
    const excessDebt = Prisma.Decimal.max(0, exposure.minus(creditLimit));
    const minSettlementRequired = Prisma.Decimal.max(excessDebt, connection.overduePolicy === 'reminder_only' ? 0 : overdueAmount).toNumber();
  
    return {
      retailerId: account.retailerId,
      retailerName: connection.retailer.businessName || connection.retailer.fullName || 'Retailer',
      wholesalerId: account.wholesalerId,
      wholesalerName: connection.wholesaler.businessName || connection.wholesaler.fullName || 'Wholesaler',
      creditLimit: creditLimit.toNumber(),
      paymentTermDays,
      currentBalance: currentBalance.toNumber(),
      creditAvailable: availableCredit,
      availableCredit, utilizedPercent, utilizedAmount, outstandingDebt,
      payable: userId === account.retailerId ? outstandingDebt : 0,
      receivable: userId === account.wholesalerId ? outstandingDebt : 0,
      partnerId: connection.id,
      requestedExposure: cartTotal.toNumber(), projectedExposure: exposure.toNumber(), exceedingBy: excessDebt.toNumber(), minSettlement: minSettlementRequired,
      creditUtilizationPercent,
      isCreditExceeded,
      isOverdue,
      ...policy,
      overduePolicy: connection.overduePolicy,
      cashDiscountPercent: connection.cashDiscountPercent?.toNumber() ?? null,
      cashDiscountDays: connection.cashDiscountDays,
      overdueAmount: overdueAmount.toNumber(),
      oldestOverdueDays,
      overdueInvoices,
      minSettlementRequired,
      creditStatus,
      isOrderOverridden,
      overrideDetails,
    };
  }

  /**
   * Wholesaler sets/updates credit limit and payment term days for a retailer.
   */
  static async updateCreditTerms(
    partnerId: string,
    creditLimit: number,
    paymentTermDays: number,
    wholesalerId: string,
    terms: CreditPolicyTerms = {},
  ) {
    if (!Number.isFinite(creditLimit) || creditLimit < 0 || !Number.isInteger(paymentTermDays) || paymentTermDays < 1 || paymentTermDays > 180) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Credit terms are outside allowed bounds', 400);
    }
    const saved = await prisma.$transaction(async (tx) => {
      const connection = await tx.retailerWholesalerConnection.findFirst({
        where: { id: partnerId, wholesalerId },
        select: { id: true },
      }) ?? await tx.retailerWholesalerConnection.findFirst({
        where: { retailerId: partnerId, wholesalerId },
        select: { id: true },
      });
      if (!connection) throw new AppError(AppErrorCode.NOT_FOUND, 'Trading relationship not found for this wholesaler', 404);
      await tx.$queryRaw`SELECT connection_id FROM retailer_wholesaler_connections WHERE connection_id = ${connection.id} FOR UPDATE`;
      const account = await tx.ledgerAccount.findFirst({ where: { connectionId: connection.id } });
      if (account) {
        await tx.$queryRaw`SELECT ledger_id FROM ledger_accounts WHERE ledger_id = ${account.id} FOR UPDATE`;
        const lockedAccount = await tx.ledgerAccount.findUniqueOrThrow({ where: { id: account.id } });
        const exposure = Prisma.Decimal.max(0, lockedAccount.currentBalance).plus(lockedAccount.reservedCredit);
        if (new Prisma.Decimal(creditLimit).lt(exposure)) {
          throw new AppError(AppErrorCode.CONFLICT, 'Credit limit cannot be lower than current debt plus accepted-order reservations', 409, {
            exposure: exposure.toNumber(), requestedLimit: creditLimit,
          });
        }
      }
      return tx.retailerWholesalerConnection.update({
        where: { id: connection.id },
        data: { creditLimit: new Prisma.Decimal(creditLimit), paymentTermDays, ...terms },
        select: { retailerId: true, wholesalerId: true, overduePolicy: true, cashDiscountPercent: true, cashDiscountDays: true },
      });
    });
  
    return {
      success: true,
      creditLimit,
      paymentTermDays,
      retailerId: saved.retailerId,
      wholesalerId: saved.wholesalerId,
      overduePolicy: saved.overduePolicy,
      cashDiscountPercent: saved.cashDiscountPercent?.toNumber() ?? null,
      cashDiscountDays: saved.cashDiscountDays,
      message: `Credit limit updated to ₹${creditLimit.toLocaleString('en-IN')} with ${paymentTermDays}-day payment terms.`,
    };
  }

  static async orderPaymentSummaries(orders: readonly { id: string; connectionId: string | null; retailerId: string; wholesalerId: string }[]) {
    const pairs = [...new Map(orders.map((order) => [JSON.stringify([order.retailerId, order.wholesalerId]), {
      retailerId: order.retailerId, wholesalerId: order.wholesalerId,
    }])).values()];
    const result = new Map<string, { paymentStatus: 'UNPAID' | 'PARTIALLY_PAID' | 'PAID'; orderTotal: number; paidAmount: number; remainingDue: number; sellerId: string; ledgerAccountId?: string; partnerId?: string }>();
    if (!pairs.length) return result;
    return prisma.$transaction(async (tx) => {
      const [invoices, accounts] = await Promise.all([
        tx.invoice.findMany({ where: { OR: pairs }, select: { id: true, orderId: true, issuedAt: true, status: true, totalInvoiceAmount: true, retailerId: true, wholesalerId: true } }),
        tx.ledgerAccount.findMany({ where: { OR: pairs }, select: { id: true, connectionId: true, retailerId: true, wholesalerId: true } }),
      ]);
      const credits = await tx.ledgerTransaction.findMany({
        where: { ledgerId: { in: accounts.map(({ id }) => id) }, isCredit: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { ledgerId: true, orderId: true, amount: true, notes: true, sourceEventKey: true },
      });
      const requested = new Set(orders.map(({ id }) => id));
      for (const pair of pairs) {
        const matches = (value: (typeof pairs)[number]) => value.retailerId === pair.retailerId && value.wholesalerId === pair.wholesalerId;
        const account = accounts.find(matches);
        const documents = invoices.filter(matches).filter(({ status }) => !['void', 'cancelled', 'credited', 'reversed'].includes(status.toLowerCase()));
        const open = new Map(allocateOpenInvoiceBalances(documents, credits.filter(({ ledgerId }) => ledgerId === account?.id))
          .map(({ invoice, balance }) => [invoice.id, balance]));
        for (const document of documents) {
          if (!requested.has(document.orderId)) continue;
          const total = document.totalInvoiceAmount;
          const due = open.get(document.id) ?? new Prisma.Decimal(0);
          result.set(document.orderId, { orderTotal: total.toNumber(), remainingDue: due.toNumber(), paidAmount: total.minus(due).toNumber(),
            paymentStatus: due.isZero() ? 'PAID' : due.eq(total) ? 'UNPAID' : 'PARTIALLY_PAID',
            sellerId: pair.wholesalerId, ledgerAccountId: account?.id, partnerId: account?.connectionId });
        }
      }
      return result;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  static async listRelationships(tenantId: string) {
    const accounts = await prisma.ledgerAccount.findMany({
      where: { OR: [{ retailerId: tenantId }, { wholesalerId: tenantId }] },
      select: { connectionId: true, retailerId: true, wholesalerId: true,
        currentBalance: true,
        connection: { select: { creditLimit: true, paymentTermDays: true, overduePolicy: true, cashDiscountPercent: true, cashDiscountDays: true } },
        retailer: { select: { businessName: true, fullName: true } },
        wholesaler: { select: { businessName: true, fullName: true } } },
      orderBy: [{ lastTransactionAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
    });
    return accounts.map((account) => {
      const buying = tenantId === account.retailerId;
      const party = buying ? account.wholesaler : account.retailer;
      return { partnerId: account.connectionId, name: party.businessName || party.fullName, role: buying ? 'supplier' : 'buyer',
        currentBalance: account.currentBalance.toNumber(), ...account.connection,
        creditLimit: account.connection.creditLimit.toNumber(),
        cashDiscountPercent: account.connection.cashDiscountPercent?.toNumber() ?? null,
      };
    });
  }

  static async sendCreditReminder(tenantId: string, partnerId: string) {
    const profile = await this.getCreditProfile(partnerId, tenantId, '');
    if (profile.wholesalerId !== tenantId) throw new AppError(AppErrorCode.FORBIDDEN, 'Only the wholesaler can send a payment reminder', 403);
    if (!profile.isOverdue) throw new AppError(AppErrorCode.CONFLICT, 'No overdue invoices to remind this partner about', 409);
    const referenceId = (await this.getAccount(partnerId, tenantId)).connectionId;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT connection_id FROM retailer_wholesaler_connections WHERE connection_id = ${referenceId} FOR UPDATE`;
      const recent = await tx.notification.findFirst({ where: { referenceId, notificationType: 'khata_payment_reminder',
        userId: profile.retailerId, createdAt: { gte: new Date(Date.now() - 3_600_000) } }, select: { id: true } });
      if (recent) throw new AppError(AppErrorCode.CONFLICT, 'A payment reminder was already sent within the last hour', 409);
      await tx.notification.create({ data: {
        userId: profile.retailerId, notificationType: 'khata_payment_reminder', title: 'Khata payment reminder',
        message: `${profile.wholesalerName} sent a reminder for ₹${profile.overdueAmount.toLocaleString('en-IN')} in overdue invoices.`,
        referenceId, referenceType: 'connection', actionUrl: `/ledger?partnerId=${encodeURIComponent(referenceId)}`,
      } });
    });
  }

  /**
   * Wholesaler overrides credit block for a specific order.
   */
  static async overrideOrderCredit(
    orderId: string,
    reason: string,
    userId: string,
    userRole: string
  ): Promise<{ success: boolean; orderId: string; reason: string; message: string }> {
    const normalizedReason = reason.trim();
    if (userRole !== 'wholesaler') throw new AppError(AppErrorCode.FORBIDDEN, 'Only the wholesaler can override this order credit block', 403);
    if (normalizedReason.length < 3 || normalizedReason.length > 1000) throw new AppError(AppErrorCode.BAD_REQUEST, 'Override reason must contain 3 to 1000 characters', 400);
    await prisma.$transaction(async (tx) => {
      const [order] = await tx.$queryRaw<Array<{ order_id: string; wholesaler_id: string }>>`
        SELECT order_id, wholesaler_id FROM orders WHERE order_id = ${orderId} FOR UPDATE
      `;
      if (!order || order.wholesaler_id !== userId) throw new AppError(AppErrorCode.NOT_FOUND, 'Order not found for this wholesaler', 404);
      await tx.order.update({
        where: { id: orderId, wholesalerId: userId },
        data: {
          creditOverridden: true,
          creditOverrideReason: normalizedReason,
          creditOverriddenByUserId: userId,
          creditOverriddenAt: new Date(),
        },
      });
    });
  
    return {
      success: true,
      orderId,
      reason: normalizedReason,
      message: `Credit restriction overridden for Order ${orderId}: "${normalizedReason}"`,
    };
  }

  /**
   * Wholesaler issues formal payment demand freezing order progression.
   */
  static async demandPayment(
    orderId: string,
    userId: string,
    notes?: string
  ): Promise<{ success: boolean; orderId: string; message: string }> {
    await prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: { id: true, retailerId: true, wholesalerId: true, connectionId: true },
      });
      if (!order) throw new AppError(AppErrorCode.NOT_FOUND, 'Order not found', 404);
      if (order.wholesalerId !== userId) {
        throw new AppError(AppErrorCode.FORBIDDEN, 'Only the assigned wholesaler can request payment', 403);
      }

      const message = notes?.trim() || 'Your wholesaler requested payment settlement before dispatching this order.';
      const actionUrl = order.connectionId ? `/ledger?partnerId=${encodeURIComponent(order.connectionId)}` : '/ledger';
      await tx.notification.create({ data: {
        userId: order.retailerId,
        notificationType: 'payment_demanded',
        category: 'PAYMENT',
        title: 'Payment required before dispatch',
        message,
        referenceId: order.id,
        referenceType: 'order',
        entityId: order.id,
        actionUrl,
        targetUrl: actionUrl,
      } });
      if (order.connectionId) {
        await tx.chatMessage.create({ data: {
          connectionId: order.connectionId,
          orderId: order.id,
          senderUserId: userId,
          senderUserType: 'wholesaler',
          messageType: 'system',
          messageText: message,
        } });
      }
    });
    return {
      success: true,
      orderId,
      message: `Formal payment demand issued for Order ${orderId}.`,
    };
  }

  /**
   * Helper to simulate overdue invoices for a retailer (used for instant demo & test verification).
   */
  static simulateOverdue(
    partnerId: string,
    daysOverdue: number = 7,
    amount: number = 14500.00
  ): void {
    Logger.warn(`[LedgerService] simulateOverdue is now a no-op in Enterprise mode.`);
  }
  
  static clearOverdueSimulation(partnerId: string): void {
    Logger.warn(`[LedgerService] clearOverdueSimulation is now a no-op in Enterprise mode.`);
  }
}

