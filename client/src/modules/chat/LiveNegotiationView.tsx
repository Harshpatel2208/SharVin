import { useI18n } from '../../i18n/I18nContext';
import { useNavigate } from 'react-router-dom';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowLeft, Send } from 'lucide-react';
import { useRole } from '../../context/RoleContext';
import { OrderRequestError, OrderService } from '../orders/orderService';
import { chatSocketService } from './chatSocketService';
import type { ChatMessage, NegotiationStatusResult, RateActionResponse } from './types';

interface LiveNegotiationViewProps {
  orderId?: string;
  orderNumber?: string;
  onBackToCart?: () => void;
  onBackToOverview?: () => void;
  onProceedToDelivery?: (orderId: string) => void;
}

const action = 'min-h-12 rounded-xl px-4 text-base font-semibold disabled:opacity-50';
const money = (value: number) => value.toLocaleString('en-IN', { style: 'currency', currency: 'INR' });
const roundMoney = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

export function LiveNegotiationView({ orderId, orderNumber, onBackToCart, onBackToOverview, onProceedToDelivery }: LiveNegotiationViewProps) {
  const { role, hasPermission } = useRole();
  const navigate = useNavigate();
  const { t } = useI18n();
  const [status, setStatus] = useState<NegotiationStatusResult | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [conflict, setConflict] = useState(false);
  const [editing, setEditing] = useState(false);
  const [preview, setPreview] = useState<{ id: string; value: string } | null>(null);
  const [rates, setRates] = useState<Record<string, string>>({});
  const [messageText, setMessageText] = useState('');
  const [busy, setBusy] = useState(false);
  const feed = useRef<HTMLDivElement>(null);

  const reloadPrice = useCallback(async (signal?: AbortSignal) => {
    if (!orderId) return;
    setRefreshing(true);
    try {
      const latest = await OrderService.getNegotiationStatus(orderId, signal);
      if (!signal?.aborted) setStatus((current) => (current?.version ?? 0) > (latest.version ?? 0) ? current : latest);
    } catch (failure) {
      if (!signal?.aborted) setError(failure instanceof Error ? failure.message : 'Could not load this offer.');
    } finally {
      if (!signal?.aborted) { setLoading(false); setRefreshing(false); }
    }
  }, [orderId]);

  useEffect(() => {
    if (!orderId) { setLoading(false); return; }
    const controller = new AbortController();
    void reloadPrice(controller.signal);
    const addMessage = (message: ChatMessage) => {
      if (message.orderId !== orderId || controller.signal.aborted) return;
      setMessages((current) => current.some((entry) => entry.id === message.id) ? current : [...current, message]);
    };
    const refreshMessages = async () => {
      try {
        const response = await fetch(`/api/v1/orders/${encodeURIComponent(orderId)}/messages`, {
          signal: controller.signal, credentials: 'include',
        });
        if (!response.ok) return;
        const result: { data?: { messages: ChatMessage[] } } = await response.json();
        if (controller.signal.aborted || !result.data) return;
        const history = result.data.messages;
        setMessages((current) => [...history, ...current.filter((msg) => !history.some((stored) => stored.id === msg.id))]);
      } catch { /* Keep the messages already received if the history request fails. */ }
    };
    const socket = chatSocketService.connect();
    const onConnect = () => { setConnected(true); void reloadPrice(controller.signal); void refreshMessages(); };
    const onDisconnect = () => setConnected(false);
    setConnected(socket.connected);
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    chatSocketService.joinOrder(orderId);
    const refreshOffer = (event: { orderId: string }) => {
      if (event.orderId === orderId) void reloadPrice(controller.signal);
    };
    const applySnapshot = (event: { status: Omit<NegotiationStatusResult, 'viewerRole'>; systemMessage: ChatMessage }) => {
      if (event.status.orderId !== orderId || controller.signal.aborted) return;
      setStatus((current) => (current?.version ?? 0) > (event.status.version ?? 0) ? current : {
        ...event.status, viewerRole: current?.viewerRole ?? (role === 'driver' ? undefined : role),
      });
      addMessage(event.systemMessage);
    };
    socket.on('negotiation:updated', applySnapshot);
    const subscriptions = [
      chatSocketService.onNewMessage(addMessage),
      chatSocketService.onRateProposed(refreshOffer),
      chatSocketService.onRateLocked(refreshOffer),
      chatSocketService.onRateConfirmationPending(refreshOffer),
    ];
    void refreshMessages();
    return () => {
      controller.abort();
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('negotiation:updated', applySnapshot);
      for (const unsubscribe of subscriptions) unsubscribe();
      chatSocketService.leaveOrder(orderId);
    };
  }, [orderId, reloadPrice, role]);

  useEffect(() => {
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [messages]);

  const viewer = status?.viewerRole ?? role;
  const counterparty = viewer === 'wholesaler' ? status?.retailerName : status?.wholesalerName;
  const confirmed = viewer === 'wholesaler' ? status?.wholesalerConfirmed : status?.retailerConfirmed;
  const locked = status?.isDealLocked === true;
  const waiting = !locked && Boolean(confirmed);
  const canNegotiate = hasPermission('orders.manage') && status?.orderStatus === 'negotiating' && !locked;
  const editedItems = (status?.items ?? []).map((line) => ({
    orderItemId: line.orderItemId,
    proposedUnitPrice: Number(rates[line.orderItemId] ?? line.activeProposedPrice),
    quantity: line.quantity,
  }));
  const hasUnsavedPriceChanges = editedItems.some((line, index) => line.proposedUnitPrice !== status?.items[index]?.activeProposedPrice);
  const validOffer = editedItems.every((line) => Number.isFinite(line.proposedUnitPrice) && line.proposedUnitPrice > 0);
  const offerTotal = roundMoney(editedItems.reduce((sum, line) => sum + line.quantity * line.proposedUnitPrice, 0));
  const partnerConfirmed = viewer === 'wholesaler' ? status?.retailerConfirmed : status?.wholesalerConfirmed;
  const scheme = status?.schemeSummary;
  const total = scheme?.netPayableBeforeGst ?? status?.finalPrice ?? status?.currentSubtotal ?? 0;
  const gst = (status?.items ?? []).reduce((sum, line) => {
    const discount = scheme?.lineBenefitsByItemId?.[line.orderItemId]?.discountAmount ?? 0;
    return sum + roundMoney(Math.max(0, line.lineTotal - discount) * (line.gstRate ?? 0) / 100);
  }, 0);
  const showScheme = scheme?.schemesEnabled && (scheme.totalSchemeDiscount > 0 || scheme.totalFreeBonusBaseUnits > 0 || scheme.eligibleCashDiscount);
  const handleFailure = (message: string, code?: string) => {
    if (code === 'OPTIMISTIC_LOCK_ERROR') {
      setConflict(true);
      setError('');
      void reloadPrice();
    } else {
      setError(message);
    }
  };
  const runRateAction = async (proposal?: { orderItemId: string; proposedUnitPrice: number }[]) => {
    if (!orderId || !canNegotiate || busy || refreshing || (!proposal && confirmed)) return;
    const clientVersion = status?.version ?? 1;
    setBusy(true);
    setError('');
    setNotice('');
    const handleAck = (response: RateActionResponse<{ isDealLocked?: boolean }>) => {
      setBusy(false);
      if (!response.success) {
        handleFailure(response.error || 'Could not update the rate.', response.code);
        return;
      }
      setConflict(false);
      if (proposal) { setEditing(false); setRates({}); }
      setNotice(proposal ? 'Counter-offer sent.' : response.data?.isDealLocked ? 'Deal locked.' : 'Rate confirmed. Waiting for your partner.');
      void reloadPrice();
    };
    if (chatSocketService.connect().connected) {
      if (proposal) chatSocketService.proposeRate({ orderId, clientVersion, items: proposal }, (response) =>
        handleAck({ ...response, data: response.data ? {} : undefined }));
      else chatSocketService.confirmRate({ orderId, clientVersion }, handleAck);
      return;
    }
    try {
      if (proposal) {
        await OrderService.proposeOrderRate(orderId, { clientVersion, items: proposal });
        handleAck({ success: true });
      } else handleAck({ success: true, data: await OrderService.confirmOrderRate(orderId, { clientVersion }) });
    } catch (failure) {
      handleAck({ success: false, error: failure instanceof Error ? failure.message : 'Could not update the rate.',
        code: failure instanceof OrderRequestError ? failure.code : undefined });
    }
  };
  const submitRates = (event?: FormEvent) => {
    event?.preventDefault();
    if (hasUnsavedPriceChanges) {
      if (validOffer && !status?.isFinalOffer) void runRateAction(editedItems.map(({ orderItemId, proposedUnitPrice }) => ({ orderItemId, proposedUnitPrice })));
    } else void runRateAction();
  };
  const rateLabel = hasUnsavedPriceChanges
    ? t('Send New Offer ({amount})', { amount: money(offerTotal) })
    : t('Confirm Rate');
  const disableRate = !canNegotiate || busy || refreshing || (hasUnsavedPriceChanges ? !validOffer || !!status?.isFinalOffer : !!confirmed);
  const sendMessage = (event: FormEvent) => {
    event.preventDefault();
    const text = messageText.trim();
    if (!orderId || !text || !connected) return;
    setMessageText('');
    chatSocketService.sendMessage(orderId, text, (response) => {
      if (!response.success) { setError(response.error || 'Could not send your message.'); setMessageText(text); }
    });
  };

  return <section className="mx-auto flex h-[calc(100dvh-8rem)] min-h-[420px] max-w-4xl flex-col overflow-y-auto rounded-xl border border-slate-200 bg-slate-100">
    <header className="sticky top-0 z-20 shrink-0 space-y-2 border-b border-slate-200 bg-white p-3 shadow-sm sm:px-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {(onBackToOverview || onBackToCart) && <button type="button" aria-label={t("Back to orders")} onClick={onBackToOverview || onBackToCart}
            className="grid h-12 w-12 shrink-0 place-items-center rounded-xl border border-slate-200"><ArrowLeft className="h-5 w-5" /></button>}
          <div><h1 className="text-lg font-bold">{counterparty || 'Order negotiation'}</h1>
            <p className="text-base text-slate-600">{status?.orderNumber || orderNumber}</p></div>
        </div>
        <div className="text-right"><p className="text-base text-slate-600">{t("Live Order Total")}</p>
          <p className="text-2xl font-bold tabular-nums">{status ? money(total) : '—'}</p></div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={`rounded-full px-3 py-1 text-base font-semibold ${locked ? 'bg-emerald-100 text-emerald-900' : 'bg-amber-100 text-amber-900'}`}>
          {locked ? t('Deal Locked') : waiting ? t('Waiting for Partner') : partnerConfirmed ? t('Partner confirmed the rate') : t('Negotiating')}</span>
        {status && <p className="text-base text-slate-600">GST {money(gst)} · Landed {money(total + gst)}</p>}
      </div>
      {hasPermission('orders.manage') && status && <div className="flex flex-wrap gap-2">
        <button type="button" className={`${action} border border-blue-200 text-blue-800`} disabled={!canNegotiate || status.isFinalOffer || busy}
          onClick={() => setEditing(!editing)}>{editing ? 'Close Rate Editor' : 'Edit Rate'}</button>
        {!editing && <button type="button" className={`${action} bg-emerald-700 text-white`} disabled={disableRate} onClick={() => submitRates()}>
          {rateLabel}
        </button>}
        {locked && orderId && hasPermission('delivery.read') && <button type="button" className={`${action} border border-slate-300`} onClick={() => onProceedToDelivery ? onProceedToDelivery(orderId) : navigate('/deliveries?orderId=' + encodeURIComponent(orderId))}>{t("View Delivery")}</button>}
      </div>}
    </header>
    {conflict && <div role="alert" className="shrink-0 border-b border-amber-300 bg-amber-100 px-3 py-2 text-base text-amber-950">
      <p>{refreshing ? 'Partner just updated the price. Refreshing latest offer...' : 'Partner updated the price. Review the latest offer before continuing.'}</p>
      <button type="button" className={`${action} mt-1 border border-amber-700`} disabled={refreshing} onClick={() => void reloadPrice()}>{t("Load Latest Price")}</button>
    </div>}
    {showScheme && <div className="shrink-0 space-y-1 border-b border-emerald-200 bg-emerald-50 px-3 py-2 text-base text-emerald-900">
      {(scheme.totalSchemeDiscount > 0 || scheme.totalFreeBonusBaseUnits > 0) && <p><strong>{t("Scheme Applied")}</strong>{scheme.totalSchemeDiscount > 0 ? ` · −${money(scheme.totalSchemeDiscount)}` : ''}{scheme.totalFreeBonusBaseUnits > 0 ? ` · ${scheme.totalFreeBonusBaseUnits} pcs free` : ''}</p>}
      {scheme.eligibleCashDiscount && <p><strong>{t("Cash Discount")}</strong> · {t('Pay within {days} days to save {percent}% ({amount})', { days: scheme.eligibleCashDiscount.earlyPayDays, percent: scheme.eligibleCashDiscount.percent, amount: money(scheme.eligibleCashDiscount.potentialSavings) })}</p>}
    </div>}
    {error && <p role="alert" className="bg-rose-50 px-3 py-2 text-rose-900">{error}</p>}
    {notice && <p role="status" className="bg-emerald-50 px-3 py-2 text-emerald-900">{notice}</p>}
    {editing && canNegotiate && <form onSubmit={submitRates} className="flex min-h-0 shrink-0 flex-col border-b bg-white">
      <div className="max-h-[38vh] min-h-0 space-y-3 overflow-y-auto p-3">
        {status.items.map((line) => {
          const pack = line.unitName || t('Piece');
          const pieces = line.baseUnitQuantity ?? line.quantity;
          const nextRate = Number(rates[line.orderItemId] ?? line.activeProposedPrice);
          return <label key={line.orderItemId} className="block rounded-lg border border-slate-200 p-3 text-sm">
            <strong className="block break-words">{line.productName} · {line.quantity} × {pack} ({pieces} pcs)</strong>
            <span>{t('Current rate: {amount}', { amount: money(line.activeProposedPrice) })} / {pack}</span>
            <input type="number" min="0.01" step="0.01" inputMode="decimal" required disabled={busy}
              value={rates[line.orderItemId] ?? (preview?.id === line.orderItemId ? preview.value : String(line.activeProposedPrice))}
              onFocus={() => setPreview({ id: line.orderItemId, value: String(line.activeProposedPrice) })}
              onBlur={() => setPreview(null)}
              onChange={(event) => setRates((current) => ({ ...current, [line.orderItemId]: event.target.value }))}
              className="my-1 block min-h-10 w-full rounded-lg border border-slate-300 px-3" />
            <span className="block text-slate-700">{money(nextRate * line.quantity / Math.max(1, pieces))} / pc · {line.quantity} × {money(nextRate)} = {money(nextRate * line.quantity)}</span>
          </label>;
        })}
      </div>
      <footer className="sticky bottom-0 flex shrink-0 flex-wrap items-center justify-between gap-2 border-t bg-white p-3">
        <p className="text-sm font-bold">{t('Current: {current} → Your offer: {offer}', { current: money(status.currentSubtotal ?? 0), offer: money(offerTotal) })}
          {validOffer && hasUnsavedPriceChanges && <span className="ms-1 rounded-full bg-blue-50 px-2 py-1 text-blue-800">{money(offerTotal - (status.currentSubtotal ?? 0))}</span>}
        </p>
        <button type="submit" className={`${action} bg-emerald-700 text-white`} disabled={disableRate}>{rateLabel}</button>
      </footer>
    </form>}
    <div ref={feed} aria-label={t("Negotiation messages")} aria-live="polite" className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3 sm:p-5">
      {loading ? <p>{t("Loading conversation…")}</p> : !messages.length && <p className="text-center text-slate-600">{t("No messages yet.")}</p>}
      {messages.map((message) => {
        const system = message.messageType === 'system';
        const own = message.senderUserType === viewer;
        return <article key={message.id} className={system ? 'mx-auto max-w-[90%] rounded-lg bg-slate-200 p-2 text-center text-sm text-slate-800' :
          `max-w-[85%] rounded-2xl p-3 text-base shadow-sm ${own ? 'ml-auto bg-emerald-100' : 'bg-white'}`}>
          {!system && <p className="text-sm font-semibold">{message.senderName}</p>}
          <p className="break-words">{message.messageText}</p>
          <time dateTime={message.createdAt} className="block text-xs text-slate-600">{new Date(message.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</time>
        </article>;
      })}
    </div>
    {status && <form onSubmit={sendMessage} className="flex shrink-0 gap-2 border-t bg-white p-2">
      <input aria-label={t("Message your trading partner")} value={messageText} maxLength={2000} onChange={(event) => setMessageText(event.target.value)}
        placeholder={connected ? 'Message your partner' : 'Chat is reconnecting…'} className="min-h-12 min-w-0 flex-1 rounded-xl border border-slate-300 px-3 text-base" />
      <button type="submit" aria-label={t("Send message")} className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-blue-700 text-white disabled:opacity-50" disabled={!connected || !messageText.trim()}><Send className="h-5 w-5" /></button>
    </form>}
  </section>;
}
