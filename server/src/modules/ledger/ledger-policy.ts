import { AppError, AppErrorCode } from '../../utils/app-error';
import type { OverduePolicy } from '@prisma/client';

export function evaluateCreditPolicy(policy: OverduePolicy, overdue: boolean, overLimit: boolean, frozen: boolean, overridden: boolean) {
  const requiresWholesalerApproval = !overridden && !frozen && overdue && policy === 'soft_warning_approval';
  const isFrozen = !overridden && (frozen || (overLimit && !requiresWholesalerApproval) || (overdue && policy === 'auto_block'));
  const overdueAction = isFrozen ? 'blocked' : requiresWholesalerApproval ? 'requires_approval'
    : overdue && policy === 'reminder_only' ? 'reminder_only' : 'clear';
  return {
    isFrozen, canOrder: !isFrozen, canSubmitWithWarning: requiresWholesalerApproval, requiresWholesalerApproval,
    overdueAction, isBlocked: isFrozen || requiresWholesalerApproval,
  } as const;
}

/** Only the creditor side may attest that funds were received and finalize a payment. */
export function assertCanFinalizeLedgerPayment(userRole: string): void {
  if (userRole !== 'wholesaler') {
    throw new AppError(
      AppErrorCode.FORBIDDEN,
      'Only the receiving wholesaler can verify and post a ledger payment',
      403,
    );
  }
}

export function assertOrderEligibleForLedgerRollback(lifecycleStatus: string | undefined): void {
  if (lifecycleStatus !== 'cancelled' && lifecycleStatus !== 'rejected') {
    throw new AppError(
      AppErrorCode.CONFLICT,
      'Ledger reversal is allowed only after the order is cancelled or rejected',
      409,
    );
  }
}

export function buildVoucherTenantScope(idOrNumber: string, tenantId: string) {
  return {
    AND: [
      {
        OR: [
          { id: idOrNumber },
          { voucherNumber: idOrNumber },
          { receiptNumber: idOrNumber },
          { paymentRecordId: idOrNumber },
          { transactionId: idOrNumber },
        ],
      },
      { OR: [{ retailerId: tenantId }, { wholesalerId: tenantId }] },
    ],
  };
}
