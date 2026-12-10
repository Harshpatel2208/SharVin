import { useNavigate } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';
import { useI18n } from '../../i18n/I18nContext';
import React from 'react';
import {
  ShieldCheck,
  CheckCircle2,
  AlertCircle,
  Copy,
  Check,
  Store,
  RefreshCw,
  FileCheck,
  ChevronRight,
  Sparkles,
  Boxes,
  ArrowRight,
  PackageCheck,
  FileText,
  Truck
} from 'lucide-react';
import {
  HandoverVerificationResult,
  RebalanceSummaryResult,
  LineItemInspectionPayload
} from './types';
import { DeliveryViewData } from './DeliveryTrackingCard';

export interface DeliveryOtpVerifyPanelProps {
  isVerified: boolean;
  activePersona: 'retailer' | 'driver';
  deliveryData: DeliveryViewData | null;
  orderNumber: string;
  orderId: string;
  handoverCode: string;
  copiedOtp: boolean;
  onCopyOtp: () => void;
  // Driver Form
  enteredOtp: string;
  onEnteredOtpChange: (val: string) => void;
  cashCollected: number;
  onCashCollectedChange: (cash: number) => void;
  effectiveInvoiceTotal: number;
  creditRemaining: number;
  inspectionItems: LineItemInspectionPayload[];
  onItemAcceptedChange: (index: number, newAccepted: number) => void;
  onItemReasonChange: (index: number, reason: string) => void;
  totalDeliveredUnits: number;
  acceptedUnits: number;
  totalRejectedUnits: number;
  creditNoteDisputeValue: number;
  verifyNotes: string;
  onVerifyNotesChange: (notes: string) => void;
  isVerifying: boolean;
  verificationError: string | null;
  onSubmitVerify: (e: React.FormEvent) => void;
  verificationResult: HandoverVerificationResult | null;
  splitSettlementResult: any;
  rebalanceSummary: RebalanceSummaryResult | null;
  onShowGstInvoice: () => void;
  onShowCreditNote: () => void;
  onOpenPos?: () => void;
  onProceedToLedger?: (orderId: string) => void;
  onBackToNegotiation?: () => void;
}

export const DeliveryOtpVerifyPanel: React.FC<DeliveryOtpVerifyPanelProps> = ({
  isVerified,
  activePersona,
  deliveryData,
  orderNumber,
  orderId,
  handoverCode,
  copiedOtp,
  onCopyOtp,
  enteredOtp,
  onEnteredOtpChange,
  cashCollected,
  onCashCollectedChange,
  effectiveInvoiceTotal,
  creditRemaining,
  inspectionItems,
  onItemAcceptedChange,
  onItemReasonChange,
  totalDeliveredUnits,
  acceptedUnits,
  totalRejectedUnits,
  creditNoteDisputeValue,
  verifyNotes,
  onVerifyNotesChange,
  isVerifying,
  verificationError,
  onSubmitVerify,
  verificationResult,
  splitSettlementResult,
  rebalanceSummary,
  onShowGstInvoice,
  onShowCreditNote,
  onOpenPos,
  onProceedToLedger,
  onBackToNegotiation,
}) => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { role, hasPermission } = useRole();
  const orderQuery = '?orderId=' + encodeURIComponent(orderId);
  // 1. Certificate View if already verified
  if (isVerified) {
    return (
      <div className="p-6 sm:p-8 rounded-3xl bg-white border border-emerald-200 shadow-sm text-center space-y-6 animate-in zoom-in-95 duration-200">
        <div className="w-20 h-20 rounded-3xl bg-emerald-50 border border-emerald-200 text-emerald-700 flex items-center justify-center mx-auto shadow-lg shadow-emerald-500/20">
          <FileCheck className="w-10 h-10" />
        </div>

        <div className="space-y-2">
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-black">
            <Sparkles className="w-3.5 h-3.5" /> CRYPTOGRAPHIC HANDOVER COMPLETE
          </div>
          <h3 className="text-2xl font-black text-slate-900">
            Delivery Handover Verified!
          </h3>
          <p className="text-sm text-slate-500 max-w-md mx-auto leading-relaxed">
            The retailer&apos;s 6-digit OTP code was verified on-site. Physical custody and delivery status have been frozen in the audit ledger.
          </p>
        </div>

        {/* Certificate Snapshot Card */}
        <div className="p-5 rounded-2xl bg-slate-50 border border-emerald-200 text-left text-xs space-y-3 font-mono">
          <div className="flex justify-between border-b border-slate-200 pb-2">
            <span className="text-slate-500">Certificate ID:</span>
            <span className="text-emerald-700 font-bold">{verificationResult?.certificate.verificationId}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-500">Verified Timestamp:</span>
            <span className="text-slate-700">{verificationResult?.certificate.verifiedAt}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-500">Delivered Total:</span>
            <span className="text-emerald-700 font-bold text-sm tabular-nums">
              ₹{(verificationResult?.certificate.totalAmount ?? 0).toLocaleString('en-IN')}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-500">Delivery Driver:</span>
            <span className="text-slate-700">{verificationResult?.certificate.verifiedByDriver}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-500">Recipient Kirana:</span>
            <span className="text-slate-700">{verificationResult?.certificate.retailerName}</span>
          </div>
        </div>

        {/* Dispute Resolution Escrow & Credit Note Banner */}
        {(totalRejectedUnits > 0 || verificationResult?.isPartialDelivery || verificationResult?.creditNote) && (
          <div className="p-5 rounded-2xl bg-blue-50 border border-blue-200 text-left text-xs space-y-3 font-mono shadow-sm">
            <div className="flex items-center justify-between border-b border-blue-200 pb-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-blue-700" />
                <span className="font-bold text-blue-700">🛡️ Escrow Dispute Hold Active</span>
              </div>
              <span className="text-[10px] px-2 py-0.5 rounded bg-white text-blue-700 border border-blue-200 font-bold">
                {verificationResult?.creditNote?.creditNoteNumber || 'STATUTORY CREDIT NOTE'}
              </span>
            </div>
            <div className="space-y-1.5 text-slate-700">
              <p className="text-[11px] leading-relaxed">
                Doorstep rejection logged for <strong className="text-rose-700">{verificationResult?.damagedUnits ?? totalRejectedUnits} damaged units</strong>.
                Disputed credit value of <strong className="text-blue-700 tabular-nums">₹{(verificationResult?.escrowHoldAmount ?? creditNoteDisputeValue).toFixed(2)}</strong> is locked in <strong>Khata Escrow Hold</strong>.
              </p>
              <div className="flex justify-between text-slate-500 text-[10px] pt-1">
                <span>POS Store Stock Credited:</span>
                <span className="text-emerald-700 font-bold tabular-nums">+{verificationResult?.acceptedUnits ?? acceptedUnits} Intact units</span>
              </div>
              <div className="flex justify-between text-slate-500 text-[10px]">
                <span>Damaged Goods Action:</span>
                <span className="text-rose-700 font-bold">Returned / Excluded from Inventory</span>
              </div>
            </div>
            <div className="pt-2 flex flex-col sm:flex-row items-center justify-between gap-2 border-t border-blue-200">
              <button
                type="button"
                id="btn-view-credit-note-cert"
                onClick={onShowCreditNote}
                className="min-h-12 w-full sm:w-auto px-4 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-700 text-white font-bold text-base flex items-center justify-center gap-2 shadow-sm transition active:scale-95"
              >
                <FileText className="w-4 h-4" /> {t('View Credit Note')}
              </button>
              <span className="text-[10px] text-slate-500 italic">
                CA Journal &amp; SHA-256 Sealed
              </span>
            </div>
          </div>
        )}

        {/* Doorstep Split Settlement Breakdown Card */}
        <div className="p-5 rounded-2xl bg-slate-50 border border-amber-200 text-left text-xs space-y-3 font-mono">
          <div className="flex items-center justify-between border-b border-slate-200 pb-2">
            <span className="font-bold text-amber-800">💵 Doorstep Settlement Breakdown</span>
            <span className="text-[10px] text-slate-500">Receipt: {splitSettlementResult?.receiptNumber || `REC-${Date.now().toString().slice(-6)}`}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-500">Intact Units Accepted:</span>
            <span className="text-emerald-700 font-bold tabular-nums">{acceptedUnits} / {totalDeliveredUnits} units</span>
          </div>
          {totalRejectedUnits > 0 && (
            <div className="flex justify-between">
              <span className="text-slate-500">Damaged Units Rejected:</span>
              <span className="text-rose-700 font-bold tabular-nums">-{totalRejectedUnits} units</span>
            </div>
          )}
          <div className="flex justify-between">
            <span className="text-slate-500">Final Order Billed:</span>
            <span className="text-slate-900 font-bold tabular-nums">₹{effectiveInvoiceTotal.toLocaleString('en-IN')}</span>
          </div>
          <div className="flex justify-between text-emerald-700">
            <span>Counter Cash Received:</span>
            <span className="font-bold tabular-nums">₹{cashCollected.toLocaleString('en-IN')}</span>
          </div>
          <div className="flex justify-between text-amber-800">
            <span>Khata Credit Balance Posted:</span>
            <span className="font-bold tabular-nums">+₹{creditRemaining.toLocaleString('en-IN')}</span>
          </div>
          <div className="flex justify-between border-t border-slate-200 pt-2 text-slate-700">
            <span>New Khata Running Balance:</span>
            <span className="text-slate-900 font-extrabold font-mono tabular-nums">
              ₹{Number(splitSettlementResult?.newBalance ?? 0).toLocaleString('en-IN')}
            </span>
          </div>
        </div>

        {/* LIVE INVENTORY REBALANCE IMPACT SECTION */}
        <div className="p-6 rounded-3xl bg-slate-50 border border-slate-200 text-left space-y-5 shadow-sm">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-200 pb-4">
            <div className="flex items-center gap-2.5">
              <div className="p-2 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200">
                <Boxes className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-extrabold text-sm text-slate-900 flex items-center gap-2">
                  Live Inventory Rebalance Impact
                </h4>
                <p className="text-[11px] text-slate-500">
                  Atomic stock credit executed across Kirana POS counter &amp; Wholesaler depot
                </p>
              </div>
            </div>
            <span className="self-start sm:self-auto px-2.5 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-[11px] font-bold text-emerald-700 flex items-center gap-1.5">
              <PackageCheck className="w-3.5 h-3.5" />
              {rebalanceSummary?.totalAlertsResolved ?? 0} Alerts Auto-Resolved
            </span>
          </div>

          {/* Metric Strip */}
          <div className="grid grid-cols-3 gap-3 text-center">
            <div className="p-3 rounded-2xl bg-white border border-slate-200">
              <div className="text-[10px] uppercase font-bold text-slate-500 tracking-wider">Total Inflow</div>
              <div className="text-lg font-black text-emerald-700 font-mono mt-0.5 tabular-nums">
                +{rebalanceSummary?.totalUnitsTransferred ?? 0} Units
              </div>
              <div className="text-[10px] text-slate-500">Added to POS Counter</div>
            </div>
            <div className="p-3 rounded-2xl bg-white border border-slate-200">
              <div className="text-[10px] uppercase font-bold text-slate-500 tracking-wider">Alerts Cleared</div>
              <div className="text-lg font-black text-teal-600 font-mono mt-0.5 tabular-nums">
                {rebalanceSummary?.totalAlertsResolved ?? 0} Resolved
              </div>
              <div className="text-[10px] text-slate-500">Stock above threshold</div>
            </div>
            <div className="p-3 rounded-2xl bg-white border border-slate-200">
              <div className="text-[10px] uppercase font-bold text-slate-500 tracking-wider">Cost Basis</div>
              <div className="text-lg font-black text-amber-800 font-mono mt-0.5">
                Locked Rate
              </div>
              <div className="text-[10px] text-slate-500">Refreshed FIFO margin</div>
            </div>
          </div>

          {/* Items Breakdown Cards */}
          <div className="space-y-3">
            {(rebalanceSummary?.items ?? []).map((item) => (
              <div
                key={item.productId}
                className="p-4 rounded-2xl bg-white border border-slate-200 space-y-2.5 hover:border-slate-300 transition"
              >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                  <span className="font-bold text-xs text-slate-900">
                    {item.productName}
                  </span>
                  {item.alertsResolved > 0 && (
                    <span className="self-start sm:self-auto text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full flex items-center gap-1">
                      <Check className="w-3 h-3" /> Low-Stock Alert Auto-Resolved
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 text-xs">
                  {/* Retailer Stock Transition */}
                  <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
                    <span className="text-[10px] text-slate-500 block font-semibold">Store Counter Stock</span>
                    <div className="flex items-center gap-2 font-mono">
                      <span className="text-slate-500 tabular-nums">{item.previousRetailerStock}</span>
                      <ArrowRight className="w-3 h-3 text-emerald-700" />
                      <span className="text-emerald-700 font-extrabold text-sm tabular-nums">{item.newRetailerStock} bags</span>
                      <span className="text-[10px] text-emerald-600 font-semibold tabular-nums">(+{item.quantityAdded})</span>
                    </div>
                  </div>

                  {/* Updated Cost Price Basis */}
                  <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
                    <span className="text-[10px] text-slate-500 block font-semibold">Updated Cost Basis</span>
                    <div className="font-mono text-slate-900 font-bold tabular-nums">
                      ₹{item.updatedCostPrice.toFixed(2)} <span className="text-[10px] text-slate-500">/ bag</span>
                    </div>
                  </div>

                  {/* Wholesaler Depot Deduction */}
                  <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
                    <span className="text-[10px] text-slate-500 block font-semibold">Wholesaler Depot</span>
                    <div className="font-mono text-slate-700 text-xs flex items-center gap-1.5">
                      <span className="text-rose-700 font-bold tabular-nums">-{item.wholesalerStockDeducted}</span>
                      {item.remainingWholesalerStock !== null && item.remainingWholesalerStock !== undefined && (
                        <span className="text-slate-500 text-[10px] tabular-nums">({item.remainingWholesalerStock} left)</span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* 1-Click Bridge to POS Counter */}
          {role === 'retailer' && hasPermission('pos.sell') && <div className="pt-2"><button type="button"
              onClick={onOpenPos ?? (() => navigate('/pos'))}
              className="min-h-[48px] w-full py-3 px-4 rounded-2xl bg-amber-500 hover:bg-amber-600 text-slate-950 font-black text-base shadow-sm flex items-center justify-center gap-2 transition active:scale-95"
            >
              <Store className="w-5 h-5" /> {t('Open POS Billing Counter')} <ArrowRight className="w-4 h-4" />
            </button>
          </div>}
        </div>

        {/* Bridge Buttons */}
        <div className="pt-2 flex flex-col sm:flex-row gap-3 justify-center items-center">
          <button
            id="btn-delivered-gst-invoice"
            onClick={onShowGstInvoice}
            className="min-h-[48px] px-5 py-3 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-base shadow-sm flex items-center justify-center gap-2 transition active:scale-95"
          >
            <FileText className="w-4 h-4" /> {t('View GST Invoice')}
          </button>
          {(totalRejectedUnits > 0 || verificationResult?.creditNote) && (
            <button
              id="btn-delivered-credit-note"
              onClick={onShowCreditNote}
              className="min-h-[48px] px-5 py-3 rounded-2xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-base shadow-sm flex items-center justify-center gap-2 transition active:scale-95"
            >
              <FileText className="w-4 h-4" /> {t('View Credit Note')}
            </button>
          )}
          {hasPermission('ledger.read') && <button type="button"
            onClick={() => onProceedToLedger ? onProceedToLedger(orderId) : navigate('/ledger' + orderQuery)}
            className="min-h-[48px] px-5 py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-base shadow-sm flex items-center justify-center gap-2 transition active:scale-95"
          >
            {t('Open Khata Ledger')} <ChevronRight className="w-4 h-4" />
          </button>}
          {hasPermission('orders.read') && (
            <button
              onClick={onBackToNegotiation ?? (() => navigate('/orders' + orderQuery))}
              className="min-h-[48px] px-4 py-3 rounded-2xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-base transition active:scale-95"
            >
              {t('Return to Live Chat')}
            </button>
          )}
        </div>
      </div>
    );
  }

  // 2. Retailer Perspective: Confidential 6-digit OTP Display
  if (activePersona === 'retailer') {
    return (
      <div className="p-6 sm:p-8 rounded-3xl bg-white border border-slate-200 shadow-sm space-y-6">
        <div className="flex items-center justify-between border-b border-slate-100 pb-4">
          <div className="flex items-center gap-2">
            <Store className="w-5 h-5 text-amber-700" />
            <h3 className="font-extrabold text-base text-slate-900">{t('Your Confidential Handover OTP')}</h3>
          </div>
          <span className="text-xs px-3 py-1 rounded-full bg-amber-50 border border-amber-200 text-amber-800 font-bold">
            Retailer Protected
          </span>
        </div>

        <div className="text-center space-y-4 py-4">
          <p className="text-sm text-slate-600 max-w-md mx-auto">
            {t('Delivery code instructions')}
          </p>

          {/* Big OTP Display Card - 45-60+ readable with extra large spaced tabular-nums */}
          <div className="p-6 sm:p-8 rounded-3xl bg-slate-50 border-2 border-emerald-300 max-w-sm mx-auto shadow-sm relative group">
            <div className="text-xs uppercase font-extrabold tracking-widest text-emerald-700 mb-2">
              Delivery Handover OTP
            </div>
            <div className="text-3xl font-black font-mono tracking-[0.25em] sm:text-4xl text-slate-900 py-3 select-all tabular-nums">
              {handoverCode || '------'}
            </div>
            <p className="text-xs text-slate-500 mt-2">
              Valid for Order #{deliveryData?.orderNumber || orderNumber}
            </p>

            <button
              type="button"
              onClick={onCopyOtp}
              disabled={!handoverCode}
              className="mt-4 inline-flex items-center gap-2 min-h-[48px] px-6 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-base shadow-sm transition active:scale-95 disabled:opacity-50"
            >
              {copiedOtp ? (
                <>
                  <Check className="w-4 h-4 text-white" /> {t('Copied!')}
                </>
              ) : (
                <>
                  <Copy className="w-4 h-4" /> {t('Copy Code')}
                </>
              )}
            </button>
          </div>
        </div>

        {/* Warning advisory */}
        <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-bold text-sm text-amber-950">Security Notice:</p>
            <p className="text-amber-900 leading-relaxed text-xs">
              Do not share this code over the phone or before physical vehicle inspection. Entering this OTP creates an immutable digital record transferring delivery liability to your store.
            </p>
          </div>
        </div>
      </div>
    );
  }

  // 3. Driver Perspective: On-Site OTP Verification Terminal
  return (
    <div className="p-6 sm:p-8 rounded-3xl bg-white border border-slate-200 shadow-sm space-y-6">
      <div className="flex items-center justify-between border-b border-slate-100 pb-4">
        <div className="flex items-center gap-2">
          <Truck className="w-5 h-5 text-emerald-700" />
          <h3 className="font-extrabold text-base text-slate-900">{t('Driver Handover Terminal')}</h3>
        </div>
        <span className="text-xs px-3 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 font-bold">
          On-Site Verification
        </span>
      </div>

      {deliveryData?.isLocked && (
        <div className="p-4 rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-3">
          <AlertCircle className="w-5 h-5 text-rose-700 shrink-0" />
          <div>
            <span className="font-bold block text-sm">🔒 Security Lockout Active (Brute-Force Protection)</span>
            <span className="text-xs text-rose-700">
              Driver handover entry is locked for 10 minutes after 3 failed OTP attempts. Please wait {deliveryData.lockoutMinutesRemaining || 10} minute(s).
            </span>
          </div>
        </div>
      )}

      {verificationError && !deliveryData?.isLocked && (
        <div className="p-4 rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-3">
          <AlertCircle className="w-5 h-5 text-rose-700 shrink-0" />
          <span className="font-bold text-sm">{verificationError}</span>
        </div>
      )}

      <form onSubmit={onSubmitVerify} className="space-y-5">
        <div className="space-y-2">
          <label className="text-sm font-bold text-slate-800 block">
            Enter Retailer 6-Digit Handover OTP
          </label>
          <div className="relative">
            <input
              type="text"
              maxLength={6}
              disabled={deliveryData?.isLocked}
              value={enteredOtp}
              onChange={(e) => {
                const val = e.target.value.replace(/\D/g, '');
                onEnteredOtpChange(val);
              }}
              aria-label={t('Enter 6-digit OTP')} placeholder="• • • • • •"
              className="w-full text-center text-3xl sm:text-4xl font-mono font-black tracking-[0.25em] tabular-nums py-3.5 rounded-2xl bg-slate-50 border-2 border-slate-200 text-emerald-700 placeholder-slate-400 focus:outline-none focus:border-emerald-500 transition shadow-inner disabled:opacity-40"
            />
          </div>
          <div className="flex items-center justify-between text-xs text-slate-500 px-1 pt-1">
            <span>Ask store owner for their on-screen code</span>
            <span className="font-bold text-amber-800 tabular-nums">
              Attempts remaining: {deliveryData?.attemptsRemaining ?? 3} / 3
            </span>
          </div>
        </div>

        {/* Multi-Item Line Partial Delivery Inspection & Damage Allowance */}
        <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-200 pb-2.5">
            <div>
              <label className="text-sm font-bold text-slate-900 block">
                Multi-Item Doorstep Inspection &amp; Acceptance
              </label>
              <p className="text-xs text-slate-500">
                Inspect items on doorstep. Intact units credit POS; damaged units trigger B2B Credit Note &amp; Escrow hold.
              </p>
            </div>
          </div>

          {/* Line Item Cards */}
          <div className="space-y-2.5">
            {inspectionItems.map((item, idx) => (
              <div key={item.orderItemId} className="p-3.5 rounded-xl bg-white border border-slate-200 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-sm text-slate-900">{item.productName}</span>
                  <span className="text-xs font-mono text-slate-500">
                    Ordered: <strong className="text-slate-800 tabular-nums">{item.orderedQuantity}</strong> @ ₹{item.unitPrice}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-3 pt-1">
                  {/* Accepted stepper */}
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-slate-600 font-semibold">Accepted:</span>
                    <div className="flex items-center border border-slate-300 rounded-lg overflow-hidden bg-slate-50 font-mono text-sm">
                      <button
                        type="button"
                        onClick={() => onItemAcceptedChange(idx, item.acceptedQuantity - 1)}
                        disabled={deliveryData?.isLocked || item.acceptedQuantity <= 0}
                        className="min-h-12 px-3 py-1 bg-slate-100 hover:bg-slate-200 text-slate-800 disabled:opacity-30 font-bold"
                      >
                        -
                      </button>
                      <span className="px-3 py-1 text-emerald-700 font-black min-w-[36px] text-center tabular-nums">
                        {item.acceptedQuantity}
                      </span>
                      <button
                        type="button"
                        onClick={() => onItemAcceptedChange(idx, item.acceptedQuantity + 1)}
                        disabled={deliveryData?.isLocked || item.acceptedQuantity >= item.orderedQuantity}
                        className="min-h-12 px-3 py-1 bg-slate-100 hover:bg-slate-200 text-slate-800 disabled:opacity-30 font-bold"
                      >
                        +
                      </button>
                    </div>
                  </div>

                  {/* Rejected units badge */}
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs text-slate-600 font-semibold">Rejected:</span>
                    <span
                      className={`px-3 py-1 rounded-lg text-xs font-mono font-bold tabular-nums ${
                        item.rejectedQuantity > 0
                          ? 'bg-rose-50 text-rose-700 border border-rose-200'
                          : 'bg-slate-50 text-slate-500 border border-slate-200'
                      }`}
                    >
                      {item.rejectedQuantity} units
                    </span>
                  </div>
                </div>

                {/* Rejection Reason selector if rejected > 0 */}
                {item.rejectedQuantity > 0 && (
                  <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 space-y-1.5 text-xs mt-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs text-rose-800 font-bold">Rejection Reason:</span>
                      <span className="text-xs text-amber-900 font-mono font-bold tabular-nums">
                        Credit: ₹{(item.rejectedQuantity * item.unitPrice * 1.05).toFixed(2)} (incl. 5% GST)
                      </span>
                    </div>
                    <select
                      value={item.rejectionReason || 'damaged_packaging'}
                      onChange={(e) => onItemReasonChange(idx, e.target.value)}
                      className="w-full min-h-[40px] px-3 py-1.5 rounded-lg bg-white border border-rose-300 text-rose-900 text-xs focus:outline-none focus:border-rose-500"
                    >
                      <option value="damaged_packaging">📦 Damaged / Torn Packaging</option>
                      <option value="waterlogged_spoilage">💧 Waterlogged / Moisture Spoilage</option>
                      <option value="expired_product">⌛ Expired or Near Expiry Date</option>
                      <option value="wrong_specification">⚠️ Wrong Specification / Mismatch</option>
                      <option value="short_delivery">📉 Short Delivery / Count Mismatch</option>
                      <option value="other">❓ Other Doorstep Quality Anomaly</option>
                    </select>
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* Real-time Partial Inspection Summary */}
          <div className="p-3.5 rounded-xl bg-white border border-slate-200 text-xs space-y-2 font-mono">
            <div className="flex justify-between text-slate-600">
              <span>Total Inflow (POS Stock Credit):</span>
              <span className="text-emerald-700 font-bold tabular-nums">{acceptedUnits} / {totalDeliveredUnits} units</span>
            </div>
            {totalRejectedUnits > 0 && (
              <div className="flex justify-between text-rose-700">
                <span>Damaged Units (Excluded from POS):</span>
                <span className="font-bold tabular-nums">{totalRejectedUnits} units</span>
              </div>
            )}
            {totalRejectedUnits > 0 && (
              <div className="flex justify-between text-blue-700 pt-1 border-t border-slate-200">
                <span>Disputed Escrow Hold (Credit Note Value):</span>
                <span className="font-bold tabular-nums">₹{creditNoteDisputeValue.toFixed(2)}</span>
              </div>
            )}
            <div className="flex justify-between text-slate-900 font-bold pt-1 border-t border-slate-200">
              <span>Undisputed Net Accepted Total:</span>
              <span className="text-emerald-700 tabular-nums">₹{effectiveInvoiceTotal.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
            </div>
          </div>
        </div>

        {/* Doorstep Settlement (Cash + Khata Split) */}
        <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-3">
          <div className="flex items-center justify-between">
            <label className="text-xs font-bold text-slate-800">
              Doorstep Settlement (Cash + Khata Split)
            </label>
            <span className="text-xs text-slate-600">
              Payable: <strong className="text-emerald-700 font-mono tabular-nums">₹{effectiveInvoiceTotal.toLocaleString('en-IN')}</strong>
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <div>
              <span className="text-xs text-slate-600 block mb-1 font-medium">Cash Collected:</span>
              <div className="relative">
                <span className="absolute left-3 top-2.5 text-sm text-slate-500 font-bold">₹</span>
                <input
                  type="number"
                  min={0}
                  max={effectiveInvoiceTotal}
                  disabled={deliveryData?.isLocked || isVerifying}
                  value={cashCollected}
                  onChange={(e) => onCashCollectedChange(Math.min(effectiveInvoiceTotal, Math.max(0, Number(e.target.value))))}
                  className="w-full min-h-[44px] pl-7 pr-3 py-2 rounded-xl bg-white border border-slate-300 font-mono text-emerald-700 font-bold text-sm focus:outline-none focus:border-emerald-500 tabular-nums"
                  placeholder="0"
                />
              </div>
            </div>
            <div className="p-3 rounded-xl bg-white border border-slate-200 flex flex-col justify-center">
              <span className="text-xs text-slate-600 font-medium">Khata Split Balance:</span>
              <span className="text-base font-black text-amber-800 font-mono tabular-nums">
                +₹{creditRemaining.toLocaleString('en-IN')}
              </span>
              <span className="text-[10px] text-slate-500">Added to running Kirana debt</span>
            </div>
          </div>
          {/* Quick Shortcuts */}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => onCashCollectedChange(0)}
              disabled={isVerifying}
              className="min-h-12 px-3 py-1 rounded-lg bg-white hover:bg-slate-100 text-base font-semibold text-slate-700 border border-slate-300 active:scale-95"
            >
              Full Khata (₹0 Cash)
            </button>
            <button
              type="button"
              onClick={() => onCashCollectedChange(Math.min(5000, effectiveInvoiceTotal))}
              disabled={isVerifying}
              className="min-h-12 px-3 py-1 rounded-lg bg-white hover:bg-slate-100 text-base font-semibold text-amber-900 border border-slate-300 active:scale-95"
            >
              ₹5,000 Cash
            </button>
            <button
              type="button"
              onClick={() => onCashCollectedChange(effectiveInvoiceTotal)}
              disabled={isVerifying}
              className="min-h-12 px-3 py-1 rounded-lg bg-white hover:bg-slate-100 text-base font-semibold text-emerald-700 border border-slate-300 active:scale-95"
            >
              Full Cash
            </button>
          </div>
        </div>

        {/* Handover notes */}
        <div className="space-y-1.5">
          <label className="text-xs font-bold text-slate-800 block">
            Handover Notes (Optional)
          </label>
          <input
            type="text"
            disabled={deliveryData?.isLocked}
            value={verifyNotes}
            onChange={(e) => onVerifyNotesChange(e.target.value)}
            placeholder="e.g. Unloaded into ground floor godown, physical inspection complete"
            className="w-full min-h-[44px] px-4 py-2 rounded-xl bg-slate-50 border border-slate-300 text-sm text-slate-900 placeholder-slate-400 focus:outline-none focus:border-emerald-500 disabled:opacity-40"
          />
        </div>

        <div className="pt-2">
          <button
            type="submit"
            disabled={isVerifying || enteredOtp.length !== 6 || deliveryData?.isLocked || totalRejectedUnits > totalDeliveredUnits}
            className="min-h-[48px] w-full py-3.5 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-base shadow-sm flex items-center justify-center gap-2 transition disabled:opacity-40 disabled:cursor-not-allowed active:scale-95"
          >
            {isVerifying ? (
              <>
                <RefreshCw className="w-4 h-4 animate-spin" /> {t('Verifying…')}
              </>
            ) : (
              <>
                <CheckCircle2 className="w-5 h-5" /> {t('Verify Handover')}
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );
};
