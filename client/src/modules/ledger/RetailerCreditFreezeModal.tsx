import { useRole } from '../../context/RoleContext';
import { useI18n } from '../../i18n/I18nContext';
import React from 'react';
import { 
  AlertTriangle, 
  CreditCard, 
  Clock, 
  ArrowRight, 

  ShieldAlert, 
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { CreditProfileSummary } from './types';
import { ModalShell } from '../../components/ui/ModalShell';

interface RetailerCreditFreezeModalProps {
  creditProfile: CreditProfileSummary;
  onClose: () => void;
}

export const RetailerCreditFreezeModal: React.FC<RetailerCreditFreezeModalProps> = ({
  creditProfile,
  onClose,
}) => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { hasPermission } = useRole();

  const isOverdue = creditProfile.isOverdue && creditProfile.overduePolicy !== 'reminder_only';
  const isCreditExceeded = creditProfile.isCreditExceeded;

  const { requestedExposure: cartTotal, projectedExposure: prospectiveTotal, exceedingBy: prospectiveExcess } = creditProfile;

  const projectedPercent = creditProfile.creditLimit > 0 ? Math.max(0, prospectiveTotal / creditProfile.creditLimit * 100) : null;
  const currency = (value: number) => '₹' + value.toLocaleString('en-IN');
  if (creditProfile.overdueAction === 'reminder_only') {
    return <ModalShell title={t('Overdue payment reminder')} onClose={onClose}
      footer={<button type="button" onClick={onClose} className="min-h-11 rounded-lg bg-blue-700 px-4 text-white">{t('Continue ordering')}</button>}>
      <p>{creditProfile.wholesalerName} · {currency(creditProfile.overdueAmount)}</p>
    </ModalShell>;
  }
  return <ModalShell onClose={onClose} title={<span className="flex items-center gap-2 text-rose-900"><ShieldAlert className="size-5 shrink-0" />{t('Restock Checkout Blocked by Wholesaler')}</span>}
    footer={<>          <button
            onClick={onClose}
            className="w-full sm:w-auto px-4 py-2.5 rounded-xl border border-slate-300 text-slate-700 hover:bg-slate-100 text-xs font-semibold transition"
          >
            {t("Review Cart Items")}
          </button>

          {hasPermission('ledger.read') && <button
            onClick={() => {
              onClose();
              navigate(`/ledger?partnerId=${encodeURIComponent(creditProfile.partnerId)}`);
            }}
            className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs transition flex items-center justify-center gap-2 shadow-lg shadow-emerald-600/25"
          >
            <CreditCard className="w-4 h-4" />
            {t('Settle Khata Ledger ({amount})', { amount: `₹${creditProfile.minSettlement.toLocaleString('en-IN')}` })}
            <ArrowRight className="w-4 h-4" />
          </button>}
</>}>
      <p className="font-semibold">{creditProfile.wholesalerName}</p>
        <div className="p-4 rounded-2xl bg-rose-50 border border-rose-200 text-xs space-y-2">
          {isCreditExceeded && (
            <div className="space-y-1">
              <div className="font-black text-sm text-rose-900 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                Credit Limit Exhausted (Outstanding: ₹{creditProfile.outstandingDebt.toLocaleString('en-IN')} / Limit: ₹{creditProfile.creditLimit.toLocaleString('en-IN')})
              </div>
              <p className="text-rose-800 leading-relaxed">
                Your store currently has <span className="font-bold">₹{creditProfile.outstandingDebt.toLocaleString('en-IN')}</span> in outstanding credit against your approved limit of <span className="font-bold">₹{creditProfile.creditLimit.toLocaleString('en-IN')}</span>. 
                {cartTotal > 0 && (
                  <span> Adding this order of ₹{cartTotal.toLocaleString('en-IN')} puts total exposure at <span className="font-bold text-rose-950">₹{prospectiveTotal.toLocaleString('en-IN')}</span> (exceeding by ₹{prospectiveExcess.toLocaleString('en-IN')}).</span>
                )}
              </p>
            </div>
          )}

          {isOverdue && (
            <div className="space-y-1 pt-1">
              <div className="font-black text-sm text-rose-900 flex items-center gap-2">
                <Clock className="w-4 h-4 text-rose-600 shrink-0" />
                Overdue Invoices Detected ({creditProfile.overdueInvoices.length} bill{creditProfile.overdueInvoices.length > 1 ? 's' : ''} past payment terms)
              </div>
              <p className="text-rose-800 leading-relaxed">
                Wholesaler terms specify payment within <span className="font-bold">{creditProfile.paymentTermDays} days</span>. You have unpaid invoices exceeding this timeframe totaling <span className="font-black text-rose-950">₹{creditProfile.overdueAmount.toLocaleString('en-IN')}</span>.
              </p>
            </div>
          )}
        </div>

        {/* Credit Utilization Visual Meter */}
        <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-bold text-slate-700">{t("Credit Line Utilization")}</span>
            <span className="font-mono font-black text-rose-600">
              {projectedPercent === null ? "—" : projectedPercent.toFixed(1) + "%"}
            </span>
          </div>

          <div className="w-full bg-slate-200 rounded-full h-3 overflow-hidden p-0.5">
            <div 
              className={`h-full rounded-full transition-all duration-500 ${
                (projectedPercent ?? 0) >= 100
                  ? 'bg-rose-600' 
                  : 'bg-amber-500'
              }`}
              style={{ width: `${Math.min(100, (projectedPercent ?? 0))}%` }}
            />
          </div>

          <p className="text-sm text-slate-700">{t('{existing} outstanding + {cart} this order = {total} / {limit}', { existing: currency(prospectiveTotal - cartTotal), cart: currency(cartTotal), total: currency(prospectiveTotal), limit: currency(creditProfile.creditLimit) })}</p>
          <div className="grid grid-cols-3 gap-2 pt-1 text-center">
            <div className="p-2 rounded-xl bg-white border border-slate-200">
              <span className="text-[10px] text-slate-500 uppercase font-semibold">{t("Outstanding Debt")}</span>
              <div className="font-mono font-bold text-slate-900 text-xs">
                ₹{creditProfile.outstandingDebt.toLocaleString('en-IN')}
              </div>
            </div>
            <div className="p-2 rounded-xl bg-white border border-slate-200">
              <span className="text-[10px] text-slate-500 uppercase font-semibold">{t("Wholesale Limit")}</span>
              <div className="font-mono font-bold text-slate-900 text-xs">
                ₹{creditProfile.creditLimit.toLocaleString('en-IN')}
              </div>
            </div>
            <div className="p-2 rounded-xl bg-white border border-slate-200">
              <span className="text-[10px] text-slate-500 uppercase font-semibold">{t("Min. Settlement")}</span>
              <div className="font-mono font-black text-emerald-600 text-xs">
                ₹{creditProfile.minSettlement.toLocaleString('en-IN')}
              </div>
            </div>
          </div>
        </div>

        {/* Overdue Invoices Breakdown Table (if overdue exists) */}
        {creditProfile.overdueInvoices.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-rose-600" /> {t("Overdue Invoices List")}
            </h4>
            <div className="overflow-x-auto rounded-xl border border-rose-200 bg-rose-50/50">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="text-slate-600 border-b border-rose-200 bg-rose-100/60 text-[11px]">
                    <th className="py-2 px-3">{t("Invoice Number")}</th>
                    <th className="py-2 px-3">{t("Amount")}</th>
                    <th className="py-2 px-3">{t("Due Date")}</th>
                    <th className="py-2 px-3 text-right">{t("Overdue")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-rose-100">
                  {creditProfile.overdueInvoices.map((inv) => (
                    <tr key={inv.invoiceId} className="hover:bg-rose-100/40">
                      <td className="py-2 px-3 font-mono font-bold text-slate-900">{inv.invoiceNumber}</td>
                      <td className="py-2 px-3 font-mono font-semibold text-rose-900">₹{inv.amount.toLocaleString('en-IN')}</td>
                      <td className="py-2 px-3 text-slate-600">{new Date(inv.dueDate).toLocaleDateString('en-IN')}</td>
                      <td className="py-2 px-3 text-right">
                        <span className="px-2 py-0.5 rounded-full bg-rose-500 text-white font-black text-[10px]">
                          +{inv.daysOverdue} Days
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}


  </ModalShell>;
};
