import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';
import { useI18n } from '../../i18n/I18nContext';
import { OrderCancelModals, type CancelModalProps } from './OrderCancelModals';
import { ApiOrder, OrderService } from './orderService';
import { chatSocketService } from '../chat/chatSocketService';

const button = 'min-h-12 rounded-xl px-4 text-base font-semibold';
const primary = button + ' bg-blue-700 text-white hover:bg-blue-800';
const neutral = button + ' border border-slate-300 bg-white text-slate-900';
const locked = ['deal_locked', 'confirmed', 'packing', 'ready_for_dispatch'];

export function OrderFulfillmentActions({ order, onChanged, showCancel = true }: {
  order: ApiOrder; onChanged: () => void; showCancel?: boolean;
}) {
  const { user, hasPermission } = useRole();
  const { t } = useI18n();
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<CancelModalProps['dialog'] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const buyer = order.retailer?.id === user?.id && hasPermission('orders.manage');
  const seller = order.wholesaler?.id === user?.id;
  const fulfill = seller && hasPermission('orders.fulfill');
  const decide = seller && (hasPermission('orders.fulfill') || hasPermission('orders.accept'));
  const isClosed = ['cancelled', 'delivered', 'rejected', 'partially_fulfilled'].includes(order.lifecycleStatus) ||
    ['delivered', 'cancelled', 'returned'].includes(order.orderStatus);
  const pending = order.orderItems.filter((line) => line.backorderStatus === 'pending_buyer_decision');
  const kept = order.orderItems.some((line) => line.backorderStatus === 'kept_for_next_dispatch');
  const pendingCancel = order.cancellationStatus === 'pending';
  const canCancel = buyer && showCancel && !isClosed && !pendingCancel &&
    (order.tempoLoadedAt || !['out_for_delivery', 'dispatched', 'in_transit'].includes(order.orderStatus));
  const run = async (action: Parameters<typeof OrderService.fulfillmentAction>[1], input?: object) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await OrderService.fulfillmentAction<{ orderId?: string }>(order.id, action, input);
      setDialog(null);
      onChanged();
      if (action === 'dispatch-backorder' && result.orderId && hasPermission('delivery.read')) navigate(`/deliveries?orderId=${encodeURIComponent(result.orderId)}`);
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Order action failed.'); }
    finally { setBusy(false); }
  };
  const backorder = (action: 'keep' | 'cancel') => run('backorder-decision', {
    decisions: pending.map((line) => ({ orderItemId: line.id, action })),
  });

  return <div className="space-y-2" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
    {buyer && pending.length > 0 && !pendingCancel && !['cancelled', 'rejected'].includes(order.lifecycleStatus) &&
      <section className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-base text-amber-950">
        <p className="font-bold">{t('Keep / Cancel Backorder')}</p>
        <p className="tabular-nums">{t('{count} packs are still pending', { count: pending.reduce((sum, line) => sum + (line.backorderQuantity ?? 0), 0) })}</p>
        <p>{pending.map((line) => `${line.product?.productName ?? 'Product'} × ${line.backorderQuantity}`).join(', ')}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} className={primary} onClick={() => void backorder('keep')}>{t('Keep for Next Tempo')}</button>
          <button type="button" disabled={busy} className={neutral} onClick={() => setDialog('cancel-backorders')}>{t('Cancel Remaining')}</button>
        </div>
      </section>}
    {fulfill && kept && !pendingCancel && order.orderStatus !== 'cancelled' &&
      <button type="button" disabled={busy} className={primary} onClick={() => void run('dispatch-backorder')}>{t('Dispatch Backorder Now')}</button>}
    {fulfill && locked.includes(order.orderStatus) && (order.tempoLoadedAt
      ? <p className="rounded-xl bg-emerald-50 p-3 font-semibold text-emerald-900">{t('Tempo Loaded')}</p>
      : <button type="button" disabled={busy} className={neutral} onClick={() => void run('tempo-loaded')}>{t('Mark Tempo Loaded')}</button>)}
    {pendingCancel && !isClosed && <section className="space-y-2 rounded-xl bg-amber-50 p-3 text-base text-amber-950">
      <p className="font-bold">{t('Cancel Request Pending')}</p>
      <p>{order.cancellationReason}</p>
      {decide && <div className="flex flex-wrap gap-2">
        <button type="button" className={primary} disabled={busy} onClick={() => setDialog('approve')}>{t('Approve (Optional Penalty ₹)')}</button>
        <button type="button" className={neutral} disabled={busy} onClick={() => void run('cancel-decision', { decision: 'reject' })}>{t('Reject')}</button>
      </div>}
    </section>}
    {canCancel && <button type="button" disabled={busy} className={neutral}
      onClick={() => setDialog(order.tempoLoadedAt ? 'cancel-request' : 'cancel')}>
      {t(order.tempoLoadedAt ? 'Request Cancel (Chat)' : 'Cancel Order (Free)')}
    </button>}
    {error && !dialog && <p role="alert" className="text-base text-rose-800">{error}</p>}
    {dialog && <OrderCancelModals key={dialog} dialog={dialog} busy={busy} error={error}
      onClose={() => setDialog(null)} onSubmit={({ reason, penalty }) => {
        if (dialog === 'cancel-backorders') { void backorder('cancel'); return; }
        if (dialog === 'approve') { void run('cancel-decision', { decision: 'approve', penaltyAmount: penalty ?? 0 }); return; }
        void run(dialog, reason ? { reason } : {});
      }} />}
  </div>;
}

export function OrderFulfillmentLink({ orderId }: { orderId: string }) {
  const [order, setOrder] = useState<ApiOrder>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const socket = chatSocketService.connect();
    const refresh = (payload: { orderId: string }) => { if (payload.orderId === orderId) setRevision((value) => value + 1); };
    socket.on('partial_dispatch_alert', refresh);
    return () => { socket.off('partial_dispatch_alert', refresh); };
  }, [orderId]);
  useEffect(() => {
    const abort = new AbortController();
    void OrderService.fetchWholesalerOrders(abort.signal).then((rows) => {
      if (!abort.signal.aborted) setOrder(rows.find((row) => row.id === orderId));
    }).catch(() => { if (!abort.signal.aborted) setOrder(undefined); });
    return () => abort.abort();
  }, [orderId, revision]);
  return order?.id === orderId ? <OrderFulfillmentActions order={order} onChanged={() => setRevision((value) => value + 1)} /> : null;
}
