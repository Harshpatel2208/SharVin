import React, { useId, useState } from 'react';
import { ModalBackdrop } from '../../components/ui/DismissOnOutsideClick';
import { useI18n } from '../../i18n/I18nContext';

export interface CancelModalProps {
  dialog: 'cancel' | 'cancel-request' | 'approve' | 'cancel-backorders';
  busy: boolean;
  error?: string;
  onClose: () => void;
  onSubmit: (data: { reason?: string; penalty?: number; action?: 'cancel' }) => void;
}

export const OrderCancelModals: React.FC<CancelModalProps> = ({
  dialog,
  busy,
  error,
  onClose,
  onSubmit,
}) => {
  const { t } = useI18n();
  const titleId = useId();
  const [reason, setReason] = useState('');
  const [penalty, setPenalty] = useState('');

  return (
    <ModalBackdrop
      onClose={() => {
        if (!busy) onClose();
      }}
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/50 p-3 sm:items-center"
    >
      <form data-modal-regions data-modal-card
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="max-h-[90dvh] w-full max-w-md space-y-4 overflow-y-auto rounded-3xl bg-white p-6 text-slate-900 shadow-2xl"
        onSubmit={(event) => {
          event.preventDefault();
          if (dialog === 'cancel-backorders') {
            onSubmit({ action: 'cancel' });
            return;
          }
          if (dialog === 'approve') {
            onSubmit({ penalty: Number(penalty || '0') });
            return;
          }
          onSubmit({ reason: reason.trim() });
        }}
      >
        <h2 data-modal-header id={titleId} className="text-xl font-bold text-slate-900">
          {dialog === 'approve'
            ? t('Approve cancellation')
            : dialog === 'cancel-backorders'
            ? t('Cancel remaining packs?')
            : dialog === 'cancel-request'
            ? t('Request cancellation')
            : t('Cancel order for free?')}
        </h2>
<div data-modal-body>

        {dialog === 'cancel-request' && (
          <label className="block text-base font-bold text-slate-700">
            {t('Reason')}
            <textarea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              required
              minLength={3}
              maxLength={500}
              placeholder={t('Why do you need to cancel this order?')}
              className="mt-1.5 min-h-24 w-full rounded-2xl border border-slate-300 p-3 text-base outline-none focus:ring-2 focus:ring-blue-500"
            />
          </label>
        )}

        {dialog === 'approve' && (
          <label className="block text-base font-bold text-slate-700">
            {t('Optional Khata penalty (₹)')}
            <input
              type="number"
              min="0"
              max="500000"
              step="0.01"
              placeholder="0"
              value={penalty}
              onChange={(event) => setPenalty(event.target.value)}
              className="mt-1.5 min-h-[48px] w-full rounded-2xl border border-slate-300 px-4 text-base font-semibold outline-none focus:ring-2 focus:ring-blue-500"
            />
          </label>
        )}

        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 p-2.5 text-sm font-semibold text-rose-800">
            {error}
          </p>
        )}

        </div>
<div data-modal-footer className="flex flex-wrap gap-2 pt-2">
          <button
            type="button"
            className="flex-1 min-h-[48px] rounded-2xl border border-slate-300 bg-white px-4 text-base font-bold text-slate-700 hover:bg-slate-50 transition"
            disabled={busy}
            onClick={onClose}
          >
            {t('Go back')}
          </button>
          <button
            type="submit"
            className="flex-1 min-h-[48px] rounded-2xl bg-blue-600 px-4 text-base font-bold text-white shadow-md hover:bg-blue-700 transition disabled:opacity-50"
            disabled={busy}
          >
            {busy ? t('Saving…') : t('Confirm')}
          </button>
        </div>
      </form>
    </ModalBackdrop>
  );
};
