import { NextFunction, Response, Router } from 'express';
import { authenticate, authorizePermissions, enforceTenantScoping, enforceOrderScoping, authorizeOwner } from '../../middleware/auth.middleware';
import { LedgerController } from './ledger.controller';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { otpVerificationLimiter } from '../../middleware/rate-limiter.middleware';

const router = Router();
const offlineOperator = (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
  const permissions = req.user?.permissions ?? [];
  if (!permissions.some((permission) => ['*', 'ledger.read', 'ledger.manage'].includes(permission)) ||
      !['owner', 'wholesaler_manager', 'retailer_manager'].includes(req.user?.roleName ?? '')) {
    return next(new AppError(AppErrorCode.FORBIDDEN, 'Only a business owner or manager can confirm offline settlements', 403));
  }
  return next();
};

// Protected routes (requires valid JWT token)
router.get('/payment-details', authenticate, authorizeOwner, LedgerController.ownPayout);
router.patch('/payment-details', authenticate, authorizeOwner, LedgerController.updatePayout);
router.get('/partners/:partnerId/payment-details', authenticate, authorizePermissions('ledger.read'), LedgerController.partnerPayout);
router.post('/direct-settlements', authenticate, offlineOperator, LedgerController.submitDirect);
router.get('/direct-settlements/:partnerId', authenticate, authorizePermissions('ledger.read'), LedgerController.pendingDirect);
router.post('/direct-settlements/:paymentId/confirm', authenticate, authorizePermissions('ledger.manage'), LedgerController.confirmDirect);
router.post('/direct-settlements/:paymentId/reject', authenticate, authorizePermissions('ledger.manage'), LedgerController.rejectDirect);
router.get('/accounts', authenticate, authorizePermissions('ledger.read'), LedgerController.listRelationships);
router.get('/accounts/:partnerId', authenticate, authorizePermissions('ledger.read'), LedgerController.getLedgerAccount);
router.get('/relationships/:partnerId', authenticate, authorizePermissions('ledger.read'), LedgerController.getLedgerAccount);
router.get('/transactions/:partnerId', authenticate, authorizePermissions('ledger.read'), LedgerController.getLedgerTransactions);
router.post('/payments', authenticate, authorizePermissions('ledger.manage'), LedgerController.recordPayment);
router.post('/payments/offline-initiate', authenticate, offlineOperator, LedgerController.initiateOffline);
router.get('/payments/pending/:partnerId', authenticate, authorizePermissions('ledger.read'), LedgerController.pendingOffline);
router.post('/payments/:paymentId/verify-otp', authenticate, offlineOperator, otpVerificationLimiter, LedgerController.verifyOffline);
router.post('/payments/:paymentId/reject', authenticate, offlineOperator, LedgerController.rejectOffline);
router.post('/settlements', authenticate, authorizePermissions('ledger.manage'), LedgerController.recordPayment);
router.post('/orders/:orderId/post', authenticate, authorizePermissions('ledger.manage'), enforceOrderScoping('orderId'), LedgerController.postOrderToLedger);
router.post('/orders/:orderId/rollback', authenticate, authorizeOwner, enforceOrderScoping('orderId'), LedgerController.rollbackCancelledOrder);
router.post('/orders/:orderId/settle-split', authenticate, authorizePermissions('ledger.manage'), enforceOrderScoping('orderId'), LedgerController.settleSplitPayment);
router.get('/vouchers/:id/csv', authenticate, authorizePermissions('ledger.read'), LedgerController.exportVoucherCsv);
router.get('/vouchers/:id', authenticate, authorizePermissions('ledger.read'), LedgerController.getSettlementVoucher);

// Bilateral Credit Limits & Overdue Freeze Gates
router.get('/credit-profile/:partnerId', authenticate, authorizePermissions('ledger.read'), LedgerController.getCreditProfile);
router.patch('/credit-terms/:partnerId', authenticate, authorizePermissions('credit.manage'), enforceTenantScoping('partnerId'), LedgerController.updateCreditTerms);
router.post('/credit-reminder/:partnerId', authenticate, authorizePermissions('ledger.manage'), LedgerController.sendReminder);
router.post('/orders/:orderId/credit-override', authenticate, authorizePermissions('credit.manage'), enforceOrderScoping('orderId'), LedgerController.overrideOrderCredit);
router.post('/orders/:orderId/demand-payment', authenticate, authorizePermissions('ledger.manage'), enforceOrderScoping('orderId'), LedgerController.demandPayment);
router.post('/simulate-overdue', authenticate, authorizeOwner, LedgerController.simulateOverdue);

export default router;
