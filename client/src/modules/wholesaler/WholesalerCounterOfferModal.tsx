import { useI18n } from '../../i18n/I18nContext';
import React from 'react';
import { SlidersHorizontal, AlertTriangle, X } from 'lucide-react';
import { ModalBackdrop } from '../../components/ui/DismissOnOutsideClick';
import { WholesalerOrder } from './WholesalerWorkspaceView';

export interface WholesalerCounterOfferModalProps {
  order: WholesalerOrder;
  counterRates: Record<string, number>;
  onCounterRateChange: (itemId: string, rate: number) => void;
  counterNote: string;
  onCounterNoteChange: (note: string) => void;
  onClose: () => void;
  onSubmit: () => void;
  isSubmitting?: boolean;
}

export const WholesalerCounterOfferModal: React.FC<WholesalerCounterOfferModalProps> = ({
  order,
  counterRates,
  onCounterRateChange,
  counterNote,
  onCounterNoteChange,
  onClose,
  onSubmit,
  isSubmitting = false,
}) => {
  const { t } = useI18n();
  return (
    <ModalBackdrop
      onClose={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-xs animate-in fade-in"
    >
      <div data-modal-regions data-modal-card className="bg-white border border-slate-200 rounded-2xl p-6 max-w-xl w-full shadow-2xl space-y-5 animate-in zoom-in-95">
        <div data-modal-header className="flex items-center justify-between border-b border-slate-100 pb-4">
          <div>
            <h3 className="text-lg font-bold text-slate-900 flex items-center gap-2">
              <SlidersHorizontal className="w-5 h-5 text-amber-600" />
              {t('Propose Counter-Offer Rate')}
            </h3>
            <p className="text-xs text-slate-500">
              {order.orderNumber} &bull; {order.retailerName}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('Close')}
            className="touch-target grid place-items-center rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
<div data-modal-body>

        <div className="space-y-4 max-h-[60vh] overflow-y-auto pr-1">
          {order.items.map((item) => {
            const currentRate = counterRates[item.itemId] ?? item.currentOfferedPrice;
            const isUnderFloor = currentRate < item.marginFloor;

            return (
              <div
                key={item.itemId}
                className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5"
              >
                <div className="flex justify-between items-start">
                  <div>
                    <span className="font-bold text-slate-900 text-sm">{item.productName}</span>
                    <div className="text-xs text-slate-500 mt-0.5">
                      Qty: <span className="font-semibold text-slate-700 tabular-nums">{item.requestedQty}</span> {item.unit} | Quoted:{' '}
                      <span className="font-semibold text-slate-700 tabular-nums">₹{item.quotedPrice}</span>
                    </div>
                  </div>
                  <div className="text-right">
                    <span className="text-[10px] text-slate-500 uppercase font-bold tracking-wider">
                      Min Margin Floor
                    </span>
                    <div className="text-xs font-mono text-amber-700 font-bold tabular-nums">
                      ₹{item.marginFloor.toFixed(2)}
                    </div>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                  <div className="flex-1 relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-sm font-mono font-bold">
                      ₹
                    </span>
                    <input
                      type="number"
                      step="0.5"
                      min="0.1"
                      value={currentRate}
                      onChange={(e) =>
                        onCounterRateChange(item.itemId, parseFloat(e.target.value) || 0)
                      }
                      className="w-full min-h-12 pl-8 pr-3 py-2 bg-white border border-slate-300 rounded-xl text-slate-900 text-base font-mono font-bold focus:outline-none focus:border-blue-500 tabular-nums"
                    />
                  </div>
                  <div className="text-xs font-mono text-blue-700 font-bold tabular-nums shrink-0">
                    Total: ₹{(item.requestedQty * currentRate).toLocaleString('en-IN')}
                  </div>
                </div>

                {isUnderFloor && (
                  <p className="text-xs text-rose-700 font-semibold flex items-center gap-1.5 pt-1">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    Warning: Proposed rate is below wholesaler margin floor (₹{item.marginFloor.toFixed(2)})!
                  </p>
                )}
              </div>
            );
          })}

          <div className="pt-1">
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Message / Rationale to Retailer (Optional)
            </label>
            <input
              type="text"
              value={counterNote}
              onChange={(e) => onCounterNoteChange(e.target.value)}
              placeholder="e.g. Best price based on mandi freight charges this week."
              className="w-full min-h-12 px-3.5 py-2 bg-white border border-slate-300 rounded-xl text-base text-slate-900 placeholder-slate-400 focus:outline-none focus:border-blue-500"
            />
          </div>
        </div>

        </div>
<div data-modal-footer className="flex flex-wrap items-center justify-end gap-3 pt-4 border-t border-slate-100">
          <button
            type="button"
            onClick={onClose}
            className="min-h-12 px-5 py-2 rounded-xl text-slate-700 hover:text-slate-900 font-bold text-base"
          >
            {t('Cancel')}
          </button>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onSubmit}
            className="min-h-12 px-6 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-base font-bold shadow-sm transition active:scale-95"
          >
            {t(isSubmitting ? 'Sending…' : 'Send Counter-Offer')}
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
};
