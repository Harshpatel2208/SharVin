import { useI18n } from '../../i18n/I18nContext';
import React, { useEffect, useState } from 'react';
import { 
  SlidersHorizontal, 
  CreditCard, 
  Clock, 
  Save, 
  X, 
  CheckCircle2 
} from 'lucide-react';
import { LedgerService } from './ledgerService';
import { ModalBackdrop } from '../../components/ui/DismissOnOutsideClick';
import { overduePolicyLabels, type LedgerRelationship, type OverduePolicy } from './types';

const policyDescription: Record<OverduePolicy, string> = {
  auto_block: 'Stop new orders automatically if any bill is overdue.',
  soft_warning_approval: 'Show a warning and let them submit. I approve before lock.',
  reminder_only: 'Never block for overdue bills. Show an overdue reminder.',
};

interface WholesalerCreditTermsModalProps {
  onClose: () => void;
  onTermsUpdated?: (partnerId: string, limit: number, days: number) => void;
}

export const WholesalerCreditTermsModal: React.FC<WholesalerCreditTermsModalProps> = ({
  onClose,
  onTermsUpdated,
}) => {
  const { t } = useI18n();
  const [retailers, setRetailers] = useState<LedgerRelationship[]>([]);
  const [editingPartnerId, setEditingPartnerId] = useState<string | null>(null);
  const [editLimit, setEditLimit] = useState<number>(50000);
  const [editDays, setEditDays] = useState<number>(15);
  const [saveSuccessMessage, setSaveSuccessMessage] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');
  const [editPolicy, setEditPolicy] = useState<OverduePolicy>('soft_warning_approval');
  const [editPercent, setEditPercent] = useState('');
  const [editDiscountDays, setEditDiscountDays] = useState('');
  useEffect(() => {
    let mounted = true;
    LedgerService.listRelationships().then((relationships) => {
      if (!mounted) return;
      setRetailers(relationships.filter((entry) => entry.role === 'buyer'));
    }).catch((failure: Error) => { if (mounted) setError(failure.message); });
    return () => { mounted = false; };
  }, []);

  const handleStartEdit = (r: LedgerRelationship) => {
    setEditingPartnerId(r.partnerId);
    setEditLimit(r.creditLimit);
    setEditDays(r.paymentTermDays);
    setEditPolicy(r.overduePolicy);
    setEditPercent(String(r.cashDiscountPercent ?? ''));
    setEditDiscountDays(String(r.cashDiscountDays ?? ''));
    setSaveSuccessMessage(null);
  };

  const handleSaveTerms = async (partnerId: string) => {
    setIsSaving(true);
    setError('');
    try {
      const cashDiscountPercent = editPercent === '' ? null : Number(editPercent);
      const cashDiscountDays = editDiscountDays === '' ? null : Number(editDiscountDays);
      if ((cashDiscountPercent === null) !== (cashDiscountDays === null)) throw new Error('Enter both early-payment fields or leave both blank.');
      await LedgerService.updateCreditTerms(partnerId, editLimit, editDays, {
        overduePolicy: editPolicy, cashDiscountPercent, cashDiscountDays,
      });
      setRetailers((prev) =>
        prev.map((r) =>
          r.partnerId === partnerId
            ? { ...r, creditLimit: editLimit, paymentTermDays: editDays, overduePolicy: editPolicy, cashDiscountPercent, cashDiscountDays }
            : r
        )
      );
      setSaveSuccessMessage(`Credit terms saved for ${retailers.find(r => r.partnerId === partnerId)?.name}.`);
      setEditingPartnerId(null);
      if (onTermsUpdated) {
        onTermsUpdated(partnerId, editLimit, editDays);
      }
    } catch (e: any) {
      setError(e.message || 'Failed to update credit terms');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <ModalBackdrop onClose={onClose} className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4">
      <div data-modal-regions data-modal-card className="bg-white border-2 border-slate-200 rounded-3xl max-w-2xl w-full p-6 sm:p-8 space-y-6 shadow-2xl animate-in zoom-in-95 duration-200 text-slate-900 max-h-[90vh] overflow-y-auto">
        {error && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-base text-rose-900">{error}</p>}
        
        {/* Header */}
        <div data-modal-header className="flex items-start justify-between border-b border-slate-100 pb-4">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-blue-600 text-white flex items-center justify-center shadow-lg shadow-blue-600/20 shrink-0 font-bold">
              <SlidersHorizontal className="w-6 h-6" />
            </div>
            <div>
              <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded bg-blue-100 text-blue-800">
                {t("Risk Management")}
              </span>
              <h3 className="font-black text-slate-900 text-lg mt-0.5">
                {t("B2B Credit Limits & Payment Terms")}
              </h3>
              <p className="text-xs text-slate-500">
                {t('Set credit limits and payment terms for connected retailers.')}
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
<div data-modal-body>

        {saveSuccessMessage && (
          <div className="p-3 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-center gap-2 font-medium">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            {saveSuccessMessage}
          </div>
        )}

        {/* Retailers List */}
        <div className="space-y-3">
          {retailers.length === 0 && (
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-8 text-center">
              <p className="text-sm font-medium text-slate-900">{t("No connected retailer accounts are available.")}</p>
              <p className="mt-1 text-xs text-slate-500">{t("Credit terms will appear here after a retailer relationship is established.")}</p>
            </div>
          )}
          {retailers.map((r) => {
            const isEditing = editingPartnerId === r.partnerId;
            const isExceeded = r.currentBalance > r.creditLimit;

            return (
              <div
                key={r.partnerId}
                className={`p-4 rounded-2xl border transition-all ${
                  isExceeded
                    ? 'bg-rose-50/50 border-rose-200'
                    : 'bg-slate-50 border-slate-200'
                }`}
              >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-slate-900 text-base">{r.name}</span>
                      {isExceeded && (
                        <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 text-[10px] font-bold">
                          {t('Credit limit exceeded')}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-sm text-slate-600">{overduePolicyLabels[r.overduePolicy]}</p>
                  </div>

                  <div className="flex items-center gap-4 text-xs font-mono">
                    <div className="text-right">
                      <span className="text-[10px] text-slate-400 font-sans uppercase">{t("Current Debt")}</span>
                      <div className="font-bold text-slate-900">
                        ₹{r.currentBalance.toLocaleString('en-IN')}
                      </div>
                    </div>

                    {!isEditing && (
                      <button
                        onClick={() => handleStartEdit(r)}
                        className="min-h-12 rounded-xl border border-slate-300 bg-white px-3 text-base font-semibold text-slate-700 hover:bg-slate-100"
                      >
                        {t("Edit Terms")}
                      </button>
                    )}
                  </div>
                </div>

                {isEditing ? (
                  <div className="mt-4 pt-3 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                    <div>
                      <label className="text-[11px] font-bold text-slate-700 block mb-1">
                        {t("Credit Limit (₹)")}
                      </label>
                      <input
                        type="number"
                        step="5000"
                        value={editLimit}
                        onChange={(e) => setEditLimit(Number(e.target.value))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono text-xs font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                    </div>

                    <div>
                      <label className="text-[11px] font-bold text-slate-700 block mb-1">
                        {t("Payment Term (Days)")}
                      </label>
                      <input
                        type="number"
                        min="1"
                        max="90"
                        value={editDays}
                        onChange={(e) => setEditDays(Number(e.target.value))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono text-xs font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => handleSaveTerms(r.partnerId)}
                        disabled={isSaving}
                        className="flex-1 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs shadow-md transition flex items-center justify-center gap-1.5"
                      >
                        <Save className="w-3.5 h-3.5" /> {t("Save")}
                      </button>
                      <button
                        onClick={() => setEditingPartnerId(null)}
                        className="px-3 py-2 rounded-xl border border-slate-300 text-slate-600 hover:bg-slate-100 text-xs transition"
                      >
                        {t("Cancel")}
                      </button>
                    </div>
                    <fieldset className="space-y-2 sm:col-span-3">
                      <legend className="mb-2 text-base font-bold">{t("Overdue Policy")}</legend>
                      {(Object.keys(policyDescription) as OverduePolicy[]).map((policy) => <label key={policy}
                        className={`flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border p-3 text-base ${editPolicy === policy ? 'border-blue-500 bg-blue-50' : 'border-slate-200'}`}>
                        <input type="radio" name="overdue-policy" checked={editPolicy === policy} onChange={() => setEditPolicy(policy)} />
                        <span><strong className="block">{overduePolicyLabels[policy]}</strong>{policyDescription[policy]}</span>
                      </label>)}
                    </fieldset>
                    <fieldset className="grid gap-3 sm:col-span-3 sm:grid-cols-2">
                      <legend className="mb-2 text-base font-bold">{t("Early-Pay Cash Discount (optional)")}</legend>
                      <label className="text-base">{t("Discount (%)")}
                        <input type="number" min="0" max="25" step="0.01" value={editPercent} onChange={(event) => setEditPercent(event.target.value)}
                          className="block min-h-12 w-full rounded-lg border border-slate-300 px-3" />
                      </label>
                      <label className="text-base">{t("Pay within (days)")}
                        <input type="number" min="0" max="90" step="1" value={editDiscountDays} onChange={(event) => setEditDiscountDays(event.target.value)}
                          className="block min-h-12 w-full rounded-lg border border-slate-300 px-3" />
                      </label>
                    </fieldset>
                  </div>
                ) : (
                  <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-slate-200 pt-2 text-sm text-slate-600">
                    <span className="flex items-center gap-1 font-sans">
                      <CreditCard className="w-3.5 h-3.5 text-blue-600" /> Limit: <strong className="font-mono text-slate-900">₹{r.creditLimit.toLocaleString('en-IN')}</strong>
                    </span>
                    <span className="flex items-center gap-1 font-sans">
                      <Clock className="w-3.5 h-3.5 text-amber-600" /> Terms: <strong className="font-mono text-slate-900">{r.paymentTermDays} Days</strong>
                    </span>
                    <strong>{overduePolicyLabels[r.overduePolicy]}</strong>
                    {!!r.cashDiscountPercent && !!r.cashDiscountDays && <span>{r.cashDiscountPercent}% within {r.cashDiscountDays} days</span>}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Footer */}
        </div>
<div data-modal-footer className="flex justify-end pt-2 border-t border-slate-100">
          <button
            onClick={onClose}
            className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-medium text-xs transition"
          >
            {t("Close Settings")}
          </button>
        </div>

      </div>
    </ModalBackdrop>
  );
};
