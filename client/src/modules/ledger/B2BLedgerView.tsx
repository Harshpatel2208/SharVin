import { ModalShell } from '../../components/ui/ModalShell';
import { useI18n } from '../../i18n/I18nContext';
import React, { useState, useEffect, useRef } from 'react';
import {
  BookOpen,
  ArrowUpRight,
  ArrowDownLeft,
  CreditCard,
  Calendar,
  Clock,
  CheckCircle2,
  AlertCircle,
  FileText,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { extractErrorMessage, LedgerService } from './ledgerService';
import { RetailerCreditSettingsModal } from './RetailerCreditSettingsModal';
import { DirectPaymentDetails } from './DirectPaymentDetails';
import type { DirectMethod, DirectPending, PayoutDetails } from './ledgerService';
import { useRole } from '../../context/RoleContext';
import { useSearchParams } from 'react-router-dom';
import { chatSocketService } from '../chat/chatSocketService';
import { KhataVoucherModal } from './KhataVoucherModal';
import { 
  LedgerAccountSummary, 
  LedgerTransactionDto, 
  CreditProfileSummary, LedgerRelationship, PendingOfflinePayment, overduePolicyLabels,
} from './types';

interface B2BLedgerViewProps {
  partnerId?: string;
  orderId?: string;
  checkout?: { amount: number; orderNumber: string; onClose: () => void; onSubmitted: () => void };
  onBackToOverview?: () => void;
  onBackToDelivery?: () => void;
  onOpenPos?: () => void;
}

export const B2BLedgerView: React.FC<B2BLedgerViewProps> = ({
  partnerId: providedPartnerId,
  orderId, checkout,
  onBackToOverview,
  onBackToDelivery,
}) => {
  const { role, user, hasPermission } = useRole();
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const [relationships, setRelationships] = useState<LedgerRelationship[]>([]);
  const [selectedSide, setSelectedSide] = useState<'buyer' | 'supplier'>();
  const side = selectedSide ?? relationships.find((entry) => entry.partnerId === params.get('partnerId'))?.role ?? (user?.canSell && params.get('side') === 'customers' ? 'buyer' : user?.canBuy ? 'supplier' : 'buyer');
  const visibleRelationships = relationships.filter((entry) => entry.role === side);
  const partnerId = providedPartnerId ?? visibleRelationships.find((entry) => entry.partnerId === params.get('partnerId'))?.partnerId ?? visibleRelationships[0]?.partnerId;
  const [creditOpen, setCreditOpen] = useState(false);
  const [credit, setCredit] = useState<CreditProfileSummary | null>(null);
  const [pending, setPending] = useState<PendingOfflinePayment[]>([]);
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [pendingError, setPendingError] = useState('');
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [clock, setClock] = useState(Date.now);
  const [windowHours, setWindowHours] = useState<24 | 48>(48);
  const canOperateOffline = Boolean(user && ['owner', 'retailer_manager', 'wholesaler_manager'].includes(user.roleName) &&
    (hasPermission('ledger.read') || hasPermission('ledger.manage')));

  // Ledger state
  const [account, setAccount] = useState<LedgerAccountSummary | null>(null);
  const canPostOnline = Boolean(user && account?.wholesalerId === user.id && role === 'wholesaler' && hasPermission('ledger.manage'));
  const [transactions, setTransactions] = useState<LedgerTransactionDto[]>([]);
  const [filterType, setFilterType] = useState<'all' | 'orders' | 'payments'>('all');
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // CA Settlement Voucher Modal state
  const [selectedVoucherId, setSelectedVoucherId] = useState<string | null>(null);
  const [isVoucherModalOpen, setIsVoucherModalOpen] = useState<boolean>(false);
  const [settlementCycle, setSettlementCycle] = useState<'7_days' | '15_days' | 'on_demand'>('15_days');

  // Settlement Modal state
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [checkoutOtp, setCheckoutOtp] = useState<string>();
  const [paymentAmount, setPaymentAmount] = useState<string>(checkout ? String(checkout.amount) : '');
  const [paymentMethod, setPaymentMethod] = useState<DirectMethod | 'cash'>('cash');
  const [referenceNumber, setReferenceNumber] = useState<string>('');
  const [paymentNotes, setPaymentNotes] = useState<string>(checkout ? 'Payment for ' + checkout.orderNumber : '');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);
  const paymentIdempotencyKey = useRef<{ key: string; payload: string } | null>(null);

  const relationshipRequest = useRef(0);
  const selected = useRef(partnerId);
  selected.current = partnerId;
  const fetchLedgerData = async () => {
    const request = ++relationshipRequest.current;
    void LedgerService.listRelationships().then((rows) => {
      if (request === relationshipRequest.current && selected.current === partnerId) setRelationships(rows);
    }).catch(() => {});
    if (!partnerId) { setIsLoading(false); return; }
    setIsLoading(true);
    setLoadError(null);
    try {
      const [summary, statement, profile] = await Promise.all([
        LedgerService.getLedgerAccount(partnerId), LedgerService.getLedgerTransactions(partnerId),
        LedgerService.getCreditProfile(partnerId),
      ]);
      if (selected.current !== partnerId) return;
      setAccount(summary); setTransactions(statement); setCredit(profile);
    } catch (failure) {
      if (selected.current === partnerId) setLoadError(extractErrorMessage(failure, 'Could not load Khata.'));
    } finally { if (selected.current === partnerId) setIsLoading(false); }
  };

  const refreshPending = async () => {
    if (!partnerId) return;
    try {
      const rows = await LedgerService.pendingOfflinePayments(partnerId);
      if (selected.current === partnerId) setPending(rows);
    } catch (failure) {
      if (selected.current === partnerId) setPendingError(extractErrorMessage(failure, 'Could not load pending payments.'));
    }
  };

  useEffect(() => {
    setAccount(null); setTransactions([]); setCredit(null); setPending([]); setCodes({}); setPendingError('');
    setRejecting(null); setIsModalOpen(false); setIsVoucherModalOpen(false); paymentIdempotencyKey.current = null;
    void fetchLedgerData();
    void refreshPending();
    const timer = window.setInterval(() => { setClock(Date.now()); void refreshPending(); }, 30_000);
    const socket = chatSocketService.connect();
    const refresh = () => { void fetchLedgerData(); void refreshPending(); };
    socket.on('ledger_updated', refresh);
    const directRefresh = () => { refresh(); void refreshDirect().catch(() => {}); };
    socket.on('ledger:settlement_pending', directRefresh);
    socket.on('ledger:settlement_confirmed', directRefresh);
    socket.on('ledger:settlement_rejected', directRefresh);
    socket.on('credit_terms_updated', refresh);
    return () => {
      window.clearInterval(timer);
      socket.off('ledger_updated', refresh);
      socket.off('ledger:settlement_pending', directRefresh);
      socket.off('ledger:settlement_confirmed', directRefresh);
      socket.off('ledger:settlement_rejected', directRefresh);
      socket.off('credit_terms_updated', refresh);
    };
  }, [partnerId]);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3000);
  };

  const verifyOffline = async (paymentId: string) => {
    if (pendingAction || !/^\d{6}$/.test(codes[paymentId] ?? '')) return;
    setPendingAction(paymentId); setPendingError('');
    try {
      const result = await LedgerService.verifyOfflinePayment(paymentId, codes[paymentId]);
      if (selected.current !== partnerId) return;
      setAccount(result.ledgerSummary);
      setSelectedVoucherId(result.voucher.voucherId);
      setIsVoucherModalOpen(true);
      showToast('Payment verified. Khata balance updated.');
      await Promise.all([fetchLedgerData(), refreshPending()]);
    } catch (failure) {
      setPendingError(extractErrorMessage(failure, 'Could not confirm this payment.'));
      await refreshPending();
    } finally { setPendingAction(null); }
  };

  const rejectOffline = async (payment: PendingOfflinePayment) => {
    if (pendingAction) return;
    const reason = payment.initiatedByMe ? 'Cancelled by the initiator' : rejectReason.trim();
    if (reason.length < 3) return;
    setPendingAction(payment.paymentId); setPendingError('');
    try {
      await LedgerService.rejectOfflinePayment(payment.paymentId, reason);
      setRejecting(null); setRejectReason('');
      showToast(payment.initiatedByMe ? 'Pending payment cancelled.' : 'Pending payment rejected.');
      await refreshPending();
    } catch (failure) { setPendingError(extractErrorMessage(failure, 'Could not reject this payment.')); }
    finally { setPendingAction(null); }
  };

  const sendReminder = async () => {
    if (!partnerId) return;
    try { await LedgerService.sendCreditReminder(partnerId); showToast('Payment reminder sent.'); }
    catch (failure) { setPendingError(extractErrorMessage(failure, 'Could not send the reminder.')); }
  };

  const [payout, setPayout] = useState<PayoutDetails>();
  const [directPending, setDirectPending] = useState<DirectPending[]>([]);
  const [directDecision, setDirectDecision] = useState<string>();
  const [directReason, setDirectReason] = useState('');
  const [directBusy, setDirectBusy] = useState(false);
  const [modeChosen, setModeChosen] = useState(false);
  const refreshDirect = async () => {
    if (!partnerId) return;
    const items = await LedgerService.pendingDirect(partnerId);
    if (selected.current === partnerId) setDirectPending(items);
  };
  useEffect(() => {
    setDirectPending([]);
    setPayout(undefined);
    if (!partnerId || !account) return;
    let active = true;
    const reload = () => { void LedgerService.pendingDirect(partnerId).then((items) => {
      if (active) setDirectPending(items);
    }).catch(() => { if (active) setDirectPending([]); }); };
    reload();
    if (account.retailerId === user?.id) void LedgerService.partnerPayout(partnerId).then((details) => {
      if (active) setPayout(details);
    }).catch(() => {});
    const timer = window.setInterval(reload, 15000);
    return () => { active = false; window.clearInterval(timer); };
  }, [partnerId, account?.wholesalerId, account?.retailerId, user?.id]);
  useEffect(() => {
    if (!(isModalOpen || checkout) || modeChosen) return;
    const amount = Number(paymentAmount);
    if (account?.retailerId !== user?.id) { setPaymentMethod('cash'); return; }
    setPaymentMethod(payout?.hasUpi && amount <= 100000 ? 'upi' : payout?.hasBankDetails ? (amount >= 200000 ? 'rtgs' : 'neft') : 'cash');
  }, [isModalOpen, checkout, modeChosen, paymentAmount, payout, account?.retailerId, user?.id]);
  const reviewDirect = async (id: string, reason?: string) => {
    if (directBusy) return;
    setDirectBusy(true);
    try {
      const result = await LedgerService.decideDirect(id, reason);
      setDirectDecision(undefined);
      setDirectReason('');
      if (result.voucherId) { setSelectedVoucherId(result.voucherId); setIsVoucherModalOpen(true); }
      await Promise.all([refreshDirect(), fetchLedgerData()]);
    } catch (error) { setPendingError(extractErrorMessage(error, 'Could not review this settlement.')); }
    finally { setDirectBusy(false); }
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!partnerId || !account || (checkout && account.retailerId !== user?.id)) { setFormError("Select a business account first"); return; }
    const num = parseFloat(paymentAmount);
    if (isNaN(num) || num <= 0) {
      setFormError('Please enter a valid positive payment amount');
      return;
    }
    if (paymentMethod !== 'cash' && !/^[A-Z0-9]{6,80}$/.test(referenceNumber)) {
      setFormError('Enter a payment reference with 6 to 80 letters or digits.');
      return;
    }

    setIsSubmitting(true);
    setFormError(null);

    try {
      const body = { partnerId, orderId: checkout ? orderId : undefined, amount: num, paymentReferenceNumber: paymentMethod === 'cash' ? undefined : referenceNumber, settlementCycle, notes: paymentNotes };
      const payload = JSON.stringify({ ...body, paymentMethod, windowHours, orderId });
      if (paymentIdempotencyKey.current?.payload !== payload) {
        const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
        paymentIdempotencyKey.current = { key, payload };
      }
      const idempotencyKey = paymentIdempotencyKey.current.key;
      if (paymentMethod === 'cash') {
        const result = await LedgerService.initiateOfflinePayment({ ...body, paymentMethod, windowHours, idempotencyKey });
        setIsModalOpen(false);
        paymentIdempotencyKey.current = null;
        showToast('Payment saved. Waiting for your partner to confirm.');
        if (checkout && result.confirmationOtp) setCheckoutOtp(result.confirmationOtp);
        else checkout?.onSubmitted();
        await refreshPending();
        return;
      }
      const res = await LedgerService.submitDirect({ ...body, paymentReferenceNumber: referenceNumber, paymentMethod, idempotencyKey });
      showToast(res.paymentStatus === 'pending' ? t('Waiting for seller confirmation.') : t('Payment recorded.'));
      setIsModalOpen(false);
      checkout?.onSubmitted();
      const voucherId = res.voucherId;
      await refreshDirect();
      if (voucherId) {
        setSelectedVoucherId(voucherId);
        setIsVoucherModalOpen(true);
      }
      paymentIdempotencyKey.current = null;
      // Refresh ledger state
      await fetchLedgerData();
    } catch (err: any) {
      setFormError(err.message || 'Failed to record payment');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Filtered transactions
  const filteredTransactions = transactions.filter((tx) => {
    if (filterType === 'orders') return tx.transactionType === 'order_placed';
    if (filterType === 'payments') return tx.transactionType === 'payment_received';
    return true;
  });

  const isRetailer = account ? account.retailerId === user?.id : role === 'retailer';
  const partnerName = isRetailer ? account?.wholesalerName : account?.retailerName;
  const offlineMethod = paymentMethod === 'cash';
  const currentBalance = account?.currentBalance ?? 0;
  const outstanding = (isRetailer ? account?.payable : account?.receivable) ?? 0;
  const exceedsCreditLimit = !!account && account.utilizedAmount > account.creditLimit;
  const nearCreditLimit = !exceedsCreditLimit && !!account && account.utilizedAmount >= account.creditLimit * 0.8 && account.creditLimit > 0;

  return (<>
    {!checkout && (
    <div className="space-y-6 animate-in fade-in duration-300">
      {directPending.length > 0 && <section className="space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-4">
        <h2 className="font-bold">{t('Waiting for seller confirmation.')}</h2>
        {directPending.map((item) => <div key={item.id} className="space-y-2 rounded-lg bg-white p-3">
          <p className="break-words font-medium">₹{Number(item.amount).toLocaleString('en-IN')} · {item.paymentMethod.toUpperCase()} · {item.paymentReferenceNumber}</p>
          {item.wholesalerId === user?.id && hasPermission('ledger.manage') && (
            directDecision === item.id ? <form className="flex flex-wrap gap-2" onSubmit={(event) => {
              event.preventDefault(); if (directReason.trim()) void reviewDirect(item.id, directReason.trim());
            }}>
              <input className="min-h-12 rounded-lg border px-3" aria-label={t('Reason')} placeholder={t('Reason')} required maxLength={300}
                value={directReason} onChange={(event) => setDirectReason(event.target.value)} />
              <button disabled={directBusy} className="min-h-12 rounded-lg bg-rose-700 px-4 text-white">{t('Reject')}</button>
              <button type="button" onClick={() => setDirectDecision(undefined)} className="min-h-12 px-3">{t('Cancel')}</button>
            </form> : <div className="flex flex-wrap gap-2">
              <button type="button" disabled={directBusy} onClick={() => void reviewDirect(item.id)} className="min-h-12 rounded-lg bg-emerald-700 px-4 text-white">{t('Confirm receipt')}</button>
              <button type="button" disabled={directBusy} onClick={() => { setDirectReason(''); setDirectDecision(item.id); }} className="min-h-12 rounded-lg border border-rose-700 px-4 text-rose-800">{t('Reject')}</button>
            </div>
          )}
        </div>)}
      </section>}

      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed bottom-6 right-6 z-50 px-4 py-3 rounded-2xl bg-emerald-500 text-slate-950 font-bold text-xs shadow-2xl flex items-center gap-2 animate-in slide-in-from-bottom-3">
          <CheckCircle2 className="w-4 h-4" />
          <span>{toastMessage}</span>
        </div>
      )}

      {!providedPartnerId && user?.canBuy && user.canSell && <div className="flex flex-wrap gap-2">
        {(['buyer', 'supplier'] as const).map((direction) => <button key={direction} type="button" aria-pressed={side === direction}
          onClick={() => { setSelectedSide(direction); setParams({}); }}
          className={`min-h-12 rounded-xl border px-4 font-semibold ${side === direction ? 'bg-blue-700 text-white' : 'bg-white text-slate-900'}`}>
          {t(direction === 'buyer' ? 'To Collect (Customers)' : 'To Pay (Suppliers)')} · ₹{relationships.filter((entry) => entry.role === direction)
            .reduce((sum, entry) => sum + Math.max(0, entry.currentBalance), 0).toLocaleString('en-IN')}
        </button>)}
      </div>}
      {!providedPartnerId && visibleRelationships.length > 0 && <label className="block max-w-md text-base font-semibold">
        {t("Khata partner")}
        <select value={partnerId} onChange={(event) => setParams({ partnerId: event.target.value })}
          className="mt-1 block min-h-12 w-full rounded-xl border border-slate-300 bg-white px-3">
          {visibleRelationships.map((entry) => <option key={entry.partnerId} value={entry.partnerId}>{entry.name} · {entry.role}</option>)}
        </select>
      </label>}
      {credit?.overdueAction === 'reminder_only' && credit.overdueAmount > 0 && <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-base text-amber-950">
        <p><strong>{t("Overdue payment reminder")}</strong> · {t('{amount} overdue. Orders can continue.', { amount: `₹${credit.overdueAmount.toLocaleString('en-IN')}` })}</p>

      </section>}
      {pendingError && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-base text-rose-900">{pendingError}</p>}
      {pending.length > 0 && <section className="space-y-3 rounded-2xl border border-blue-200 bg-blue-50 p-4 text-base">
        <h2 className="text-xl font-bold">{t("Pending Cash / Cheque Confirmations")}</h2>
        {pending.map((payment) => {
          const remainingMinutes = Math.max(0, Math.ceil((new Date(payment.confirmationExpiresAt).getTime() - clock) / 60_000));
          return <article key={payment.paymentId} className="space-y-2 rounded-xl border border-slate-200 bg-white p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="capitalize">₹{payment.amount.toLocaleString('en-IN')} · {payment.paymentMethod}</strong>
              <span>{remainingMinutes ? `${Math.floor(remainingMinutes / 60)}h ${remainingMinutes % 60}m left` : 'Window expired'}</span>
            </div>
            {payment.paymentReferenceNumber && <p>{t("Reference")} {payment.paymentReferenceNumber}</p>}
            {payment.notes && <p className="text-slate-600">{payment.notes}</p>}
            {payment.initiatedByMe && payment.confirmationOtp && remainingMinutes > 0 && <>
              <p aria-label={t("Confirmation code")} className="font-mono text-3xl font-bold tracking-widest">{payment.confirmationOtp.replace(/^(.{3})(.{3})$/, '$1 $2')}</p>
              <p>{t("Share this code with your partner when cash or cheque is handed over.")}</p>
            </>}
            {payment.canVerify && canOperateOffline && <form className="flex flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); void verifyOffline(payment.paymentId); }}>
              <input aria-label={t("Six-digit confirmation code")} inputMode="numeric" autoComplete="one-time-code" maxLength={6}
                placeholder={t("6-digit OTP")} value={codes[payment.paymentId] ?? ''}
                onChange={(event) => setCodes((current) => ({ ...current, [payment.paymentId]: event.target.value.replace(/\D/g, '') }))}
                className="min-h-12 w-40 rounded-lg border border-slate-300 px-3 text-lg" />
              <button type="submit" disabled={!!pendingAction || !remainingMinutes || !/^\d{6}$/.test(codes[payment.paymentId] ?? '')}
                className="min-h-12 rounded-lg bg-emerald-700 px-3 font-semibold text-white disabled:opacity-50">{t("Confirm & Update Khata")}</button>
            </form>}
            {canOperateOffline && (rejecting === payment.paymentId ? <form className="flex flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); void rejectOffline(payment); }}>
              <input aria-label={t("Reason for disputing payment")} placeholder={t("Dispute reason")} required minLength={3} maxLength={1000}
                className="min-h-12 rounded-lg border border-slate-300 px-3" value={rejectReason} onChange={(event) => setRejectReason(event.target.value)} />
              <button type="submit" disabled={!!pendingAction} className="min-h-12 rounded-lg bg-rose-700 px-3 font-semibold text-white">{t("Reject Payment")}</button>
              <button type="button" onClick={() => setRejecting(null)} className="min-h-12 px-3">{t("Back")}</button>
            </form> : <button type="button" disabled={!!pendingAction} className="min-h-12 rounded-lg border border-rose-200 px-3 font-semibold text-rose-800"
              onClick={() => { if (payment.initiatedByMe) void rejectOffline(payment); else { setRejectReason(''); setRejecting(payment.paymentId); } }}>
              {payment.initiatedByMe ? 'Cancel' : 'Reject / Dispute'}</button>)}
          </article>;
        })}
      </section>}

      {/* Top Header & Breadcrumbs */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            {onBackToOverview && (
              <>
                <button onClick={onBackToOverview} className="hover:text-slate-700 transition">
                  {t("Overview")}
                </button>
                <span>/</span>
              </>
            )}
            {onBackToDelivery && (
              <>
                <button onClick={onBackToDelivery} className="hover:text-slate-700 transition">
                  {t("Delivery Handover")}
                </button>
                <span>/</span>
              </>
            )}
            <span className="text-cyan-700 font-medium">{t("Khata Ledger")}</span>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-black text-slate-900 tracking-tight flex items-center gap-2.5">
              <BookOpen className="w-6 h-6 text-cyan-700" />
              {t("Khata Ledger")}
            </h1>
            <span className="px-2.5 py-0.5 rounded-full bg-slate-100 border border-slate-200 text-xs font-mono font-bold text-cyan-700">
              {t("Double-Entry Synced")}
            </span>
          </div>
        </div>

      </div>

      {/* Main Top Balance & Credit Limit Strip */}
      <div className="grid grid-cols-1 md:grid-cols-12 gap-5 items-stretch">
        {/* Net Outstanding Balance Card (7 cols) */}
        <div className="md:col-span-7 p-6 sm:p-7 rounded-3xl bg-gradient-to-br from-white via-white/90 to-white border border-slate-200 shadow-2xl relative overflow-hidden flex flex-col justify-between">
          <div className="flex items-start justify-between">
            <div className="space-y-1">
              <span className="text-xs font-extrabold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                <CreditCard className="w-3.5 h-3.5 text-cyan-700" />
                {t(isRetailer ? 'Current outstanding payable' : 'Current outstanding receivable')}
              </span>
              <div className="flex items-baseline gap-2 pt-1">
                <span className={`text-4xl sm:text-5xl font-black font-mono tracking-tight ${
                  outstanding > 0 ? (isRetailer ? 'text-amber-800' : 'text-emerald-700') : 'text-slate-700'
                }`}>
                  ₹{outstanding.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                </span>
                <span className="text-xs text-slate-500 font-semibold">
                  {isRetailer && partnerName ? t('Due to {partner}', { partner: partnerName }) : t('Pending payment')}
                </span>
              </div>
            </div>

            <span className={`px-3 py-1 rounded-full text-xs font-extrabold border ${
              exceedsCreditLimit
                ? 'bg-rose-50 text-rose-700 border-rose-200'
                : nearCreditLimit
                ? 'bg-amber-50 text-amber-800 border-amber-200'
                : 'bg-emerald-50 text-emerald-700 border-emerald-200'
            }`}>
              {t(exceedsCreditLimit ? 'Credit limit exceeded' : nearCreditLimit ? 'Near credit limit' : 'Credit within limit')}
            </span>
          </div>

          {/* Credit Limit Progress Bar */}
          <div className="space-y-2 pt-6">
            <div className="flex justify-between text-xs">
              <span className="text-slate-500">
                {t("Credit Line Utilized")}: <strong className="text-slate-900">₹{(account?.utilizedAmount ?? 0).toLocaleString('en-IN')}</strong> / ₹{(account?.creditLimit ?? 0).toLocaleString('en-IN')}
              </span>
              <span className="font-mono font-bold text-cyan-700">
                {account?.utilizedPercent ?? 0}%
              </span>
            </div>
            <div className="w-full h-2.5 rounded-full bg-slate-50 border border-slate-200 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-500 ${
                  (account?.utilizedPercent ?? 0) > 85
                    ? 'bg-rose-500'
                    : (account?.utilizedPercent ?? 0) > 60
                    ? 'bg-amber-500'
                    : 'bg-gradient-to-r from-emerald-500 to-teal-400'
                }`}
                style={{ width: `${Math.min(100, account?.utilizedPercent ?? 0)}%` }}
              ></div>
            </div>
            <div className="flex justify-between text-[11px] text-slate-500 pt-0.5">
              <span>{t("Available Credit")}: ₹{(account?.availableCredit ?? 0).toLocaleString('en-IN')}</span>
              <span>{t("Payment Cycle")}: {t('{count} days', { count: account?.paymentTermsDays ?? 0 })}</span>
            </div>
          </div>
        </div>

        {/* Trade Partner & Quick Settlement Actions (5 cols) */}
        <div className="md:col-span-5 p-6 rounded-3xl bg-white border border-slate-200 shadow-xl flex flex-col justify-between space-y-4">
          <div className="space-y-3">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <span className="text-xs font-bold text-slate-500">{t("Linked Trade Partner")}</span>
              <span className="text-[10px] px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-700 font-bold border border-emerald-200">
                {t("Verified B2B Account")}
              </span>
            </div>

            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-2xl bg-gradient-to-tr from-cyan-600 to-blue-700 flex items-center justify-center text-slate-900 font-black text-sm shadow-md">
                {partnerName?.slice(0, 2).toUpperCase() || '—'}
              </div>
              <div className="space-y-0.5">
                <div className="text-sm font-extrabold text-slate-900">
                  {isRetailer ? account?.wholesalerName || t("No linked wholesaler") : account?.retailerName || t("No linked retailer")}
                </div>
                <div className="text-xs text-slate-500 flex items-center gap-1.5">
                  <Calendar className="w-3.5 h-3.5 text-slate-500" />
                  <span>{t("Due Date")}: <strong className="text-slate-700 font-mono">{account?.dueDate || t("No due date")}</strong></span>
                </div>
                {credit?.overduePolicy && <p className="text-base font-semibold">{overduePolicyLabels[credit.overduePolicy]}</p>}
                {!!credit?.cashDiscountPercent && !!credit.cashDiscountDays && <p className="text-base text-slate-600">{t('Early pay {percent}% within {days} days', { percent: credit.cashDiscountPercent, days: credit.cashDiscountDays })}</p>}
              </div>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="space-y-2 pt-2">
            {!isRetailer && !!account && hasPermission('credit.manage') && <button type="button" onClick={() => setCreditOpen(true)} className="min-h-12 w-full rounded-xl border border-blue-600 font-semibold text-blue-800">{t('Credit Settings')}</button>}
            {canPostOnline && outstanding > 0 && !!credit?.isOverdue && <button type="button" className="min-h-12 w-full rounded-xl border border-amber-700 font-semibold text-amber-900"
              onClick={() => void sendReminder()}>{t('Send Payment Reminder')}</button>}
            {outstanding > 0 && (isRetailer ? canOperateOffline : canPostOnline) && <button
              onClick={() => { setPaymentAmount(String(outstanding)); setModeChosen(false); setIsModalOpen(true); }}
              type="button" className="min-h-12 w-full py-3 px-4 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white font-black text-xs shadow-lg shadow-emerald-500/20 flex items-center justify-center gap-2 transition transform active:scale-[0.99]"
            >
              <Plus className="w-4 h-4" /> {t(isRetailer ? "Pay Now" : "Record Payment Received")}
            </button>}
            {currentBalance < 0 && <p className="rounded-xl bg-blue-50 p-3 font-semibold">{t("Refund credit carried forward")} · ₹{Math.abs(currentBalance).toLocaleString("en-IN")}</p>}

            <div className="grid gap-2">
              <button
                onClick={() => {
                  const voucherId = transactions.find((transaction) => transaction.paymentId)?.paymentId;
                  if (voucherId) {
                    setSelectedVoucherId(voucherId);
                    setIsVoucherModalOpen(true);
                  }
                }}
                disabled={!transactions.some((transaction) => transaction.paymentId)}
                className="py-2.5 px-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-blue-700 font-bold text-xs flex items-center justify-center gap-1.5 transition border border-blue-200"
                title={t("View Official CA Settlement Voucher & Double-Entry Journal")}
              >
                <FileText className="w-3.5 h-3.5 text-blue-700" /> {t("CA Voucher")}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Transaction Statement Table / Journal */}
      <div className="p-6 rounded-3xl bg-white border border-slate-200 shadow-2xl space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-4">
          <div className="space-y-0.5">
            <h3 className="font-extrabold text-base text-slate-900 flex items-center gap-2">
              <FileText className="w-4 h-4 text-cyan-700" />
              {t("Chronological Accounting Statement")}
            </h3>
            <p className="text-xs text-slate-500">
              {t('Ledger entries for delivered orders and settled payments.')}
            </p>
          </div>

          {/* Filter Pills */}
          <div className="flex items-center gap-1 p-1 rounded-xl bg-slate-50 border border-slate-200 text-xs">
            <button
              onClick={() => setFilterType('all')}
              className={`px-3 py-1 rounded-lg font-bold transition ${
                filterType === 'all' ? 'bg-slate-100 text-slate-900' : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              {t('All Entries ({count})', { count: transactions.length })}
            </button>
            <button
              onClick={() => setFilterType('orders')}
              className={`px-3 py-1 rounded-lg font-bold transition ${
                filterType === 'orders' ? 'bg-slate-100 text-slate-900' : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              {t("Orders Billed")}
            </button>
            <button
              onClick={() => setFilterType('payments')}
              className={`px-3 py-1 rounded-lg font-bold transition ${
                filterType === 'payments' ? 'bg-slate-100 text-slate-900' : 'text-slate-500 hover:text-slate-700'
              }`}
            >
              {t("Payments Settled")}
            </button>
          </div>
        </div>

        {/* Transactions Listing */}
        {isLoading ? (
          <div className="py-12 text-center text-slate-500 space-y-2">
            <RefreshCw className="w-6 h-6 animate-spin mx-auto text-cyan-700" />
            <p className="text-xs">{t("Loading ledger transactions…")}</p>
          </div>
        ) : loadError ? (
          <div role="alert" className="py-12 text-center text-sm text-rose-700">{t("Ledger history could not be loaded.")} {loadError}</div>
        ) : filteredTransactions.length === 0 ? (
          <div className="py-12 text-center text-slate-500 text-xs">
            {transactions.length === 0 ? 'No ledger history found for this account.' : 'No transactions found matching this filter.'}
          </div>
        ) : (
          <div className="space-y-3">
            {filteredTransactions.map((tx) => {
              const isPayment = tx.transactionType === 'payment_received';
              return (
                <div
                  key={tx.transactionId}
                  className="p-4 rounded-2xl bg-slate-50 border border-slate-200 hover:border-slate-200 transition flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                >
                  <div className="flex items-start gap-3.5">
                    <div className={`p-2.5 rounded-xl border shrink-0 mt-0.5 ${
                      isPayment
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : 'bg-amber-50 text-amber-800 border-amber-200'
                    }`}>
                      {isPayment ? (
                        <ArrowDownLeft className="w-4 h-4" />
                      ) : (
                        <ArrowUpRight className="w-4 h-4" />
                      )}
                    </div>

                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-extrabold text-sm text-slate-900">
                          {isPayment ? 'Payment Settlement Received' : 'Wholesale Order Billed (Debit)'}
                        </span>
                        {tx.orderNumber && (
                          <span className="px-2 py-0.5 rounded-md bg-slate-100 border border-slate-200 text-[10px] font-mono font-bold text-slate-700">
                            #{tx.orderNumber}
                          </span>
                        )}
                        {tx.paymentMethod && (
                          <span className="px-2 py-0.5 rounded-md bg-cyan-50 border border-cyan-200 text-[10px] font-mono font-bold text-cyan-700 uppercase">
                            {tx.paymentMethod}
                          </span>
                        )}
                      </div>

                      <div className="text-slate-500 text-[11px] leading-relaxed">
                        {tx.notes || (isPayment ? 'Direct balance settlement' : 'Delivered goods added to Khata balance')}
                      </div>

                      <div className="flex items-center gap-3 text-[10px] text-slate-500 pt-0.5">
                        <span className="flex items-center gap-1">
                          <Clock className="w-3 h-3" />
                          {new Date(tx.createdAt).toLocaleString('en-IN', {
                            dateStyle: 'medium',
                            timeStyle: 'short',
                          })}
                        </span>
                        <span>&bull;</span>
                        <span>Logged by: {tx.createdByName || 'System'}</span>
                      </div>
                    </div>
                  </div>

                  {/* Transaction Amount & Running Balance */}
                  <div className="text-right sm:self-center shrink-0 space-y-1 border-t sm:border-t-0 border-slate-200 pt-2 sm:pt-0 flex flex-col items-end">
                    <div className={`text-base font-black font-mono ${
                      isPayment ? 'text-emerald-700' : 'text-amber-800'
                    }`}>
                      {isPayment ? '-' : '+'}₹{tx.amount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                    </div>
                    <div className="text-[11px] text-slate-500 font-mono">
                      Balance: <strong className="text-slate-700">₹{tx.balanceAfter.toLocaleString('en-IN')}</strong>
                    </div>
                    {isPayment && (
                      <button
                        onClick={() => {
                          if (!tx.paymentId) return;
                          setSelectedVoucherId(tx.paymentId);
                          setIsVoucherModalOpen(true);
                        }}
                        className="mt-1 px-2.5 py-1 text-[10px] font-bold rounded-lg bg-blue-50 hover:bg-blue-50 text-blue-700 border border-blue-200 flex items-center gap-1 transition shadow-sm"
                        title={t("View Official CA Settlement Voucher")}
                      >
                        <FileText className="w-3 h-3 text-blue-700" />
                        <span>{t("View Voucher")}</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      </div>)}
      {creditOpen && partnerId && <RetailerCreditSettingsModal key={partnerId} partnerId={partnerId} orderId={orderId}
        onClose={() => setCreditOpen(false)} onUpdated={() => { void fetchLedgerData(); }} />}
      {/* Record Payment Settlement Modal */}
      {checkout && checkoutOtp && <ModalShell title={t('Cash OTP')} onClose={checkout.onSubmitted}
        footer={<button type="button" className="min-h-12 rounded-lg bg-blue-700 px-4 font-semibold text-white" onClick={checkout.onSubmitted}>{t('Close')}</button>}>
        <p>{t('Requires your partner’s 6-digit confirmation code.')}</p>
        <p className="mt-3 text-3xl font-bold tabular-nums tracking-widest">{checkoutOtp}</p>
      </ModalShell>}
      {!checkoutOtp && (isModalOpen || checkout) && (
        <ModalShell title={t(isRetailer || checkout ? 'Pay Now' : 'Record Payment Received')} onClose={checkout?.onClose ?? (() => setIsModalOpen(false))} busy={isSubmitting}
          footer={<>
            <button type="button" disabled={isSubmitting} onClick={checkout?.onClose ?? (() => setIsModalOpen(false))} className="min-h-11 rounded-lg border border-slate-300 px-4 font-semibold">{t('Cancel')}</button>
            <button type="submit" form="settlement-form" disabled={isSubmitting || !account || (checkout && (!isRetailer || !canOperateOffline))} className="min-h-11 rounded-lg bg-blue-700 px-4 font-semibold text-white disabled:opacity-50">{t(isSubmitting ? 'Recording…' : 'Record Settlement')}</button>
          </>}>
            {formError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{formError}</span>
              </div>
            )}

            <form id="settlement-form" onSubmit={handleRecordPayment} className="space-y-4">
              {/* Payment Amount */}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 block">
                  {t("Settlement Amount (₹)")}
                </label>
                <input
                  type="number"
                  step="0.01"
                  max={checkout?.amount}
                  value={paymentAmount}
                  onChange={(e) => setPaymentAmount(e.target.value)}
                  placeholder="e.g. 5000"
                  className="w-full px-4 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-emerald-700 font-mono font-bold text-lg focus:outline-none focus:border-emerald-500"
                />

                {/* Quick Chips */}
                <div className="flex flex-wrap gap-2 pt-1">
                  {(!checkout ? [...new Set([2000, 5000, 10000, currentBalance])] : []).map((val) => (
                    <button
                      type="button"
                      key={val}
                      onClick={() => setPaymentAmount(val.toString())}
                      className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-[11px] font-mono text-slate-700 font-bold transition"
                    >
                      {val === currentBalance ? `Full Balance (₹${val.toLocaleString('en-IN')})` : `+₹${val.toLocaleString('en-IN')}`}
                    </button>
                  ))}
                </div>
              </div>

                {/* Settlement Cycle Selector */}
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-700 block">
                    {t('Payment cycle')}
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setSettlementCycle('15_days')}
                      className={`p-2 rounded-xl border text-xs font-bold transition flex items-center justify-between ${
                        settlementCycle === '15_days'
                          ? 'bg-blue-50 border-blue-500 text-blue-700 shadow-sm'
                          : 'bg-slate-50 border-slate-200 text-slate-500 hover:text-slate-700'
                      }`}
                    >
                      <span>{t('15-Day Routine Settlement')}</span>
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-blue-50 text-blue-700">Standard</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setSettlementCycle('7_days')}
                      className={`p-2 rounded-xl border text-xs font-bold transition flex items-center justify-between ${
                        settlementCycle === '7_days'
                          ? 'bg-blue-50 border-blue-500 text-blue-700 shadow-sm'
                          : 'bg-slate-50 border-slate-200 text-slate-500 hover:text-slate-700'
                      }`}
                    >
                      <span>{t('7-Day Mid-Cycle')}</span>
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-50 text-amber-800">Fast Clear</span>
                    </button>
                  </div>
                </div>

                {/* Payment Method Selector */}
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-700 block">
                    {t('Payment mode')}
                  </label>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {(['upi', 'neft', 'rtgs', 'cash', 'cheque'] as const).filter((mode) => (isRetailer || checkout || mode === 'cash' || mode === 'cheque') && (mode !== 'cash' || canOperateOffline)).map((mode) => (
                      <button
                        type="button"
                        key={mode}
                        onClick={() => { setModeChosen(true); setPaymentMethod(mode); }}
                        className={`p-2.5 rounded-xl border text-xs font-bold uppercase transition flex flex-col items-center gap-1 ${
                          paymentMethod === mode
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-700 shadow-sm'
                            : 'bg-slate-50 border-slate-200 text-slate-500 hover:text-slate-700'
                        }`}
                      >
                        <span>{mode === 'cash' ? t('Cash OTP') : mode === 'cheque' ? t('Cheque') : mode === 'upi' ? 'UPI QR' : mode.toUpperCase()}</span>
                      </button>
                    ))}
                  </div>
                </div>
                {offlineMethod ? <div className="space-y-2 rounded-xl bg-blue-50 p-2 text-sm text-blue-950">
                  <p>{t('Requires your partner’s 6-digit confirmation code.')}</p>
                  <label className="block">{t("Confirmation window")}
                    <select className="mt-1 block min-h-12 rounded-lg border border-blue-300 bg-white px-3"
                      value={windowHours} onChange={(event) => setWindowHours(event.target.value === '24' ? 24 : 48)}>
                      <option value={24}>{t("24 Hours")}</option><option value={48}>{t("48 Hours")}</option>
                    </select>
                  </label>
                </div> : <p className="rounded-xl bg-emerald-50 p-2 text-sm text-emerald-900">{t('A voucher is issued after the receiving seller confirms payment.')}</p>}

                {isRetailer && payout && !payout.hasBankDetails && !payout.hasUpi && <p className="rounded-xl bg-blue-50 p-3 text-slate-800">{t('This supplier has not added payment details. You can still record cash or a cheque.')}</p>}
                {payout && <DirectPaymentDetails details={payout} mode={paymentMethod} amount={Number(paymentAmount)} />}
                {paymentMethod !== 'cash' && <div className="space-y-1">
                  <label className="text-xs font-bold text-slate-700 block">
                    {t(paymentMethod === 'cheque' ? 'Cheque number' : 'Reference / UTR Number')}
                  </label>
                  <input
                    type="text"
                    required minLength={6} maxLength={80} pattern="[A-Z0-9]{6,80}" value={referenceNumber}
                    onChange={(e) => setReferenceNumber(e.target.value.replace(/[^a-zA-Z0-9]/g, '').toUpperCase())}
                    placeholder={paymentMethod === 'cheque' ? 'CHQ004512' : 'UTR123456'}
                    className="w-full px-4 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-900 focus:outline-none focus:border-emerald-500"
                  />
                </div>}

                {/* Settlement Notes */}
                <div className="space-y-1">
                  <label className="text-xs font-bold text-slate-700 block">
                    {t("Notes (Optional)")}
                  </label>
                  <input
                    type="text"
                    value={paymentNotes}
                    onChange={(e) => setPaymentNotes(e.target.value)}
                    placeholder={t(paymentMethod === 'cash' ? 'e.g. Cash handed to salesman' : paymentMethod === 'cheque' ? 'e.g. Cheque received at the shop' : 'e.g. Paid by bank transfer')}
                    className="w-full px-4 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-900 focus:outline-none focus:border-emerald-500"
                  />
                </div>

            </form>
        </ModalShell>
        )}

      {/* Official B2B Khata Settlement Voucher Modal */}
      <KhataVoucherModal
          isOpen={isVoucherModalOpen && Boolean(selectedVoucherId)}
        voucherIdOrNumber={selectedVoucherId || ''}
        onClose={() => setIsVoucherModalOpen(false)}
      />
    </>
  );
};
