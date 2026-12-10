import { useEffect, useState } from 'react';
import { ModalShell } from '../../components/ui/ModalShell';
import { useI18n } from '../../i18n/I18nContext';
import { OrderService, type ApiOrder } from '../orders/orderService';
import { extractErrorMessage, LedgerService } from './ledgerService';
import { overduePolicyLabels, type CreditProfileSummary, type OverduePolicy } from './types';

type Props = { partnerId: string; orderId?: string; onClose: () => void; onUpdated: () => void };
const inputClass = 'mt-1 block min-h-12 w-full rounded-lg border border-slate-300 px-3';

export function RetailerCreditSettingsModal({ partnerId, orderId, onClose, onUpdated }: Props) {
  const { t } = useI18n();
  const [eligibleOrders, setEligibleOrders] = useState<ApiOrder[]>([]);
  const [selectedOrder, setSelectedOrder] = useState(orderId ?? '');
  const [profile, setProfile] = useState<CreditProfileSummary>();
  const [limit, setLimit] = useState('');
  const [days, setDays] = useState('');
  const [policy, setPolicy] = useState<OverduePolicy>('soft_warning_approval');
  const [discount, setDiscount] = useState('');
  const [discountDays, setDiscountDays] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    void LedgerService.getCreditProfile(partnerId, { orderId }).then((data) => {
      if (!active) return;
      setProfile(data);
      setLimit(String(data.creditLimit));
      setDays(String(data.paymentTermDays));
      setPolicy(data.overduePolicy ?? 'soft_warning_approval');
      setDiscount(String(data.cashDiscountPercent ?? ''));
      setDiscountDays(String(data.cashDiscountDays ?? ''));
    }).catch((failure) => { if (active) setError(extractErrorMessage(failure)); });
    return () => { active = false; };
  }, [partnerId, orderId]);

  useEffect(() => {
    if (orderId) return;
    const controller = new AbortController();
    void OrderService.fetchWholesalerOrders(controller.signal).then((orders) => {
      setEligibleOrders(orders.filter((order) => order.connectionId === partnerId &&
        !['delivered', 'cancelled', 'rejected'].includes(order.lifecycleStatus) && !order.creditOverridden));
    }).catch(() => {});
    return () => controller.abort();
  }, [partnerId, orderId]);

  const save = async (override: boolean) => {
    setError('');
    setNotice('');
    if (!override && (discount === '') !== (discountDays === '')) {
      setError('Enter both the early payment discount and window, or leave both blank.');
      return;
    }
    setBusy(true);
    try {
      if (override) {
        if (!selectedOrder) return;
        await LedgerService.overrideOrderCredit(selectedOrder, reason.trim());
        setEligibleOrders((orders) => orders.filter((order) => order.id !== selectedOrder));
        if (!orderId) setSelectedOrder('');
        setReason('');
      }
      else await LedgerService.updateCreditTerms(partnerId, Number(limit), Number(days), {
        overduePolicy: policy, cashDiscountPercent: discount === '' ? null : Number(discount),
        cashDiscountDays: discountDays === '' ? null : Number(discountDays),
      });
      setNotice(t('Credit settings saved.'));
      onUpdated();
    } catch (failure) { setError(extractErrorMessage(failure)); }
    finally { setBusy(false); }
  };

  return <ModalShell title={t('Credit Settings')} onClose={onClose} busy={busy} footer={
    <button type="button" className="min-h-12 rounded-lg border px-4" onClick={onClose} disabled={busy}>{t('Close')}</button>
  }>
    {error && <p role="alert" className="mb-4 text-rose-800">{error}</p>}
    {notice && <p role="status" className="mb-4 text-emerald-800">{notice}</p>}
    {!profile && !error && <p>{t('Loading…')}</p>}
    {profile && <div className="space-y-5">
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void save(false); }}>
        <h3 className="text-lg font-bold">{profile.retailerName}</h3>
        <label className="block">{t('Credit utilization')} <progress className="ml-2" max={100} value={Math.min(100, Math.max(0, profile.creditUtilizationPercent))} /></label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label>{t('Credit Limit')}<input type="number" className={inputClass} required min={0} step="0.01" value={limit} onChange={(event) => setLimit(event.target.value)} /></label>
          <label>{t('Credit period (days)')}<input type="number" className={inputClass} required min={1} max={180} step={1} value={days} onChange={(event) => setDays(event.target.value)} /></label>
          <label>{t('Early payment discount (%)')}<input type="number" className={inputClass} min={0} max={25} step="0.01" value={discount} onChange={(event) => setDiscount(event.target.value)} /></label>
          <label>{t('Early payment window (days)')}<input type="number" className={inputClass} min={0} max={90} step={1} value={discountDays} onChange={(event) => setDiscountDays(event.target.value)} /></label>
        </div>
        <label className="block font-semibold">{t('Account Status')}
          <select className={inputClass} value={policy} onChange={(event) => setPolicy(event.target.value as OverduePolicy)}>
            {(Object.keys(overduePolicyLabels) as OverduePolicy[]).map((value) => <option key={value} value={value}>{overduePolicyLabels[value]}</option>)}
          </select>
        </label>
        <button className="min-h-12 rounded-lg bg-blue-700 px-4 font-semibold text-white" disabled={busy}>{t('Save')}</button>
      </form>
      {(orderId || eligibleOrders.length > 0) && <details className="rounded-xl border border-slate-200 p-4">
        <summary className="cursor-pointer font-bold">{t('Temporary Credit Override')}</summary>
        <form className="mt-3 space-y-3" onSubmit={(event) => { event.preventDefault(); void save(true); }}>
          {!orderId && <label className="block">{t('Orders')}<select className={inputClass} value={selectedOrder} onChange={(event) => setSelectedOrder(event.target.value)} required>
            <option value="">—</option>
            {eligibleOrders.map((order) => <option value={order.id} key={order.id}>{order.orderNumber}</option>)}
          </select></label>}
          <label className="block">{t('Reason')}<input required minLength={3} className={inputClass} value={reason} onChange={(event) => setReason(event.target.value)} /></label>
          <button className="min-h-12 rounded-lg bg-blue-700 px-4 font-semibold text-white" disabled={busy}>{t('Confirm')}</button>
        </form>
      </details>}
    </div>}
  </ModalShell>;
}
