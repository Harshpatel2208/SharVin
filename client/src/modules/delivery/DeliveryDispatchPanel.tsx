import React, { useState } from 'react';
import { ApiOrder } from '../orders/orderService';
import { OrderFulfillmentActions } from '../orders/OrderFulfillmentActions';
import { useI18n } from '../../i18n/I18nContext';
import { Truck } from 'lucide-react';

export interface DeliveryDispatchPanelProps {
  readyOrder: ApiOrder;
  onDispatched: () => void;
  onRevision: () => void;
  onDispatchSubmit: (
    driver?: string,
    phone?: string,
    lines?: Array<{ orderItemId: string; dispatchQuantity: number }>
  ) => Promise<void>;
}

export const DeliveryDispatchPanel: React.FC<DeliveryDispatchPanelProps> = ({
  readyOrder,
  onDispatched: _onDispatched,
  onRevision,
  onDispatchSubmit,
}) => {
  const { t } = useI18n();
  const [dispatchQuantities, setDispatchQuantities] = useState<Record<string, number>>({});
  const [dispatchBusy, setDispatchBusy] = useState(false);
  const [dispatchError, setDispatchError] = useState('');

  const lines = readyOrder.orderItems.map((line) => ({
    ...line,
    dispatchQuantity: dispatchQuantities[line.id] ?? line.quantity,
  }));

  const backorder = lines.reduce(
    (sum, line) => sum + line.quantity - line.dispatchQuantity,
    0
  );

  const totalOrdered = lines.reduce((sum, line) => sum + line.quantity, 0);

  const valid =
    lines.length > 0 &&
    backorder < totalOrdered &&
    lines.every(
      (line) =>
        Number.isInteger(line.dispatchQuantity) &&
        line.dispatchQuantity >= 0 &&
        line.dispatchQuantity <= line.quantity
    );

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (dispatchBusy || !valid || readyOrder.cancellationStatus === 'pending') return;

    setDispatchBusy(true);
    setDispatchError('');

    try {
      const values = new FormData(event.currentTarget);
      const driver = String(values.get('driver') || '').trim() || undefined;
      const phone = String(values.get('phone') || '').trim() || undefined;

      await onDispatchSubmit(
        driver,
        phone,
        lines.map((l) => ({ orderItemId: l.id, dispatchQuantity: l.dispatchQuantity }))
      );
    } catch (err) {
      setDispatchError(err instanceof Error ? err.message : 'Dispatch failed.');
    } finally {
      setDispatchBusy(false);
    }
  };

  return (
    <section className="space-y-5 rounded-3xl border border-slate-200 bg-white p-6 sm:p-8 shadow-sm">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div>
          <span className="text-xs font-bold text-slate-400 uppercase tracking-wider">
            {t('Dispatch Order')}
          </span>
          <h1 className="text-2xl font-black text-slate-900 tracking-tight flex items-center gap-2 mt-0.5">
            <Truck className="h-6 w-6 text-blue-600" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{t('Dispatch Order')} #{readyOrder.orderNumber}</span>
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Retailer:{' '}
            <strong className="text-slate-800">
              {readyOrder.retailer?.businessName || readyOrder.retailer?.fullName}
            </strong>
          </p>
        </div>
      </div>

      <OrderFulfillmentActions order={readyOrder} onChanged={onRevision} />

      <form className="space-y-6 pt-2" onSubmit={handleSubmit}>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block text-base font-bold text-slate-700">
            {t('Driver Name')}
            <input
              name="driver"
              minLength={2}
              placeholder="e.g. Ramesh Bhai"
              className="mt-1.5 block min-h-[48px] w-full rounded-2xl border border-slate-300 px-4 text-base font-semibold outline-none focus:ring-2 focus:ring-blue-500"
            />
          </label>

          <label className="block text-base font-bold text-slate-700">
            {t('Driver Phone Number')}
            <input
              name="phone"
              type="tel"
              inputMode="numeric"
              pattern="[6-9][0-9]{9}"
              placeholder="10-digit mobile number"
              className="mt-1.5 block min-h-[48px] w-full rounded-2xl border border-slate-300 px-4 text-base font-semibold outline-none focus:ring-2 focus:ring-blue-500 font-mono"
            />
          </label>
        </div>

        {/* Line Items Qty Inputs */}
        <div className="space-y-3">
          <p className="text-xs font-bold uppercase tracking-wider text-slate-400">
            Verify Dispatch Quantities
          </p>

          <div className="divide-y divide-slate-100 rounded-2xl border border-slate-200 bg-slate-50 p-3">
            {lines.map((line) => (
              <div
                key={line.id}
                className="flex flex-wrap items-center justify-between gap-3 py-3 px-2"
              >
                <div>
                  <p className="text-base font-bold text-slate-900">
                    {line.product?.productName ?? 'Product'}
                  </p>
                  <p className="text-xs text-slate-500 font-mono">
                    Ordered: {line.quantity} {line.unitName ?? 'packs'}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-base font-semibold text-slate-700">{t('Dispatch quantity')}</span>
                  <input
                    type="number"
                    aria-label={`${t('Dispatch quantity')}: ${line.product?.productName ?? ''}`}
                    inputMode="numeric"
                    min={0}
                    max={line.quantity}
                    step={1}
                    value={Number.isNaN(line.dispatchQuantity) ? '' : line.dispatchQuantity}
                    onChange={(event) =>
                      setDispatchQuantities((previous) => ({
                        ...previous,
                        [line.id]: event.target.valueAsNumber,
                      }))
                    }
                    className="min-h-12 w-24 rounded-xl border border-slate-300 bg-white px-3 text-center text-base font-bold tabular-nums outline-none focus:ring-2 focus:ring-blue-500"
                    required
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        {valid && backorder > 0 && (
          <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 font-bold text-amber-950 text-sm">
            Pending Backorder: <span className="font-mono">{backorder}</span> packs will remain for subsequent tempo dispatch.
          </div>
        )}

        {dispatchError && (
          <p role="alert" className="rounded-xl bg-rose-50 p-3 text-sm font-semibold text-rose-800">
            {dispatchError}
          </p>
        )}

        <button
          type="submit"
          disabled={!valid || dispatchBusy || readyOrder.cancellationStatus === 'pending'}
          className="flex min-h-[48px] w-full sm:w-auto items-center justify-center rounded-2xl bg-blue-600 px-8 text-base font-black text-white shadow-md hover:bg-blue-700 transition disabled:opacity-50"
        >
          {dispatchBusy ? t('Loading…') : t('Dispatch Order')}
        </button>
      </form>
    </section>
  );
};
