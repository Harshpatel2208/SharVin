import { useI18n } from '../../i18n/I18nContext';
import { FormEvent, useEffect, useState } from 'react';
import { useRole } from '../../context/RoleContext';
import { ModalBackdrop } from '../../components/ui/DismissOnOutsideClick';
import { NetworkConnection, NetworkPartners, networkRequest } from './networkApi';

type Pairing = { pairingCode: string; expiresAt: string; sellerBusinessName: string; sellerPhone: string };
const btn = 'inline-flex min-h-12 items-center justify-center rounded-xl px-4 text-base font-semibold disabled:opacity-50';
const primary = btn + ' bg-blue-700 text-white hover:bg-blue-800';
const secondary = btn + ' border border-slate-300 bg-white text-slate-700';

export default function ConnectionRequestsView() {
  const { t } = useI18n();
  const { user, hasPermission } = useRole();
  const canManage = ['owner', 'wholesaler_manager'].includes(user?.roleName ?? '') && hasPermission('orders.accept');
  const [partners, setPartners] = useState<NetworkPartners | null>(null);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [approving, setApproving] = useState<NetworkConnection | null>(null);
  const [credit, setCredit] = useState('0');
  const [days, setDays] = useState('15');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    networkRequest<NetworkPartners>('/api/v1/network/partners', { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setPartners(data); })
      .catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!pairing) return;
    const tick = () => {
      const timestamp = Date.now();
      setNow(timestamp);
      if (timestamp >= Date.parse(pairing.expiresAt)) setPairing(null);
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [pairing]);

  const generate = async () => {
    if (busy || !canManage) return;
    setBusy(true);
    setError('');
    setNotice('');
    setPairing(null);
    try {
      const value = await networkRequest<Pairing>('/api/v1/network/pairing-code', { method: 'POST' });
      setNow(Date.now());
      setPairing(value);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not generate a pairing code.');
    } finally { setBusy(false); }
  };

  const changeRequest = async (entry: NetworkConnection, reject: boolean) => {
    if (busy || !canManage) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await networkRequest(`/api/v1/network/requests/${encodeURIComponent(entry.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(reject ? { action: 'reject' } : { creditLimit: Number(credit), paymentTermDays: Number(days) }),
      });
      setApproving(null);
      setNotice(reject ? 'Request rejected.' : 'Buyer connected and credit terms saved.');
      setPartners(await networkRequest<NetworkPartners>('/api/v1/network/partners'));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not update this request.');
    } finally { setBusy(false); }
  };

  const copyCode = async () => {
    if (!pairing) return;
    try {
      await navigator.clipboard.writeText(pairing.pairingCode);
      setNotice('Pairing code copied.');
    } catch {
      setError('Could not copy automatically. Select the displayed digits or use Share on WhatsApp.');
    }
  };

  const secondsLeft = pairing ? Math.max(0, Math.ceil((Date.parse(pairing.expiresAt) - now) / 1000)) : 0;
  const shareText = pairing
    ? `Connect with ${pairing.sellerBusinessName} in the SharVin Private Trade Network. Seller mobile ${pairing.sellerPhone}. Pairing code ${pairing.pairingCode}. Use it before the code expires.`
    : '';

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <h1 className="text-2xl font-bold text-slate-900">{t('Connection Requests')}</h1>
      {canManage && <section className="space-y-4 rounded-2xl border border-blue-100 bg-blue-50 p-5">
        <div><h2 className="text-xl font-bold">{t('Pair a New Buyer (In-Person / Call)')}</h2>
          <p className="mt-1 text-base text-slate-700">Share the code only with the buyer you want to connect. Each code works once.</p></div>
        <button type="button" className={primary} disabled={busy} onClick={() => void generate()}>{busy && !approving ? t('Working…') : t('Generate 6-Digit Pairing Code')}</button>
        {pairing && secondsLeft > 0 && <div className="space-y-3 rounded-xl bg-white p-4">
          <div className="text-4xl font-bold tabular-nums tracking-widest" aria-label="Pairing code">{pairing.pairingCode.slice(0, 3)} {pairing.pairingCode.slice(3)}</div>
          <p className="text-base text-slate-700">Expires in {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, '0')} · Seller mobile {pairing.sellerPhone}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={secondary} onClick={() => void copyCode()}>{t('Copy Code')}</button>
            <a href={`https://wa.me/?text=${encodeURIComponent(shareText)}`} target="_blank" rel="noopener noreferrer" className={secondary}>Share on WhatsApp</a>
          </div>
        </div>}
      </section>}
      {error && !approving && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-rose-800">{error}</p>}
      {notice && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-emerald-800">{notice}</p>}
      <section className="space-y-3">
        <h2 className="text-xl font-bold">{t('Pending Phone Requests')}</h2>
        {!partners && !error && <p>{t('Loading requests…')}</p>}
        {partners?.pendingIncomingRequests.length === 0 && <p className="text-slate-600">No pending requests.</p>}
        {partners?.pendingIncomingRequests.map((entry) => (
          <article key={entry.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
            <div><h3 className="text-lg font-semibold">{entry.partner.businessName}</h3><p className="text-base capitalize text-slate-600">{entry.partner.businessTier} · {entry.partner.phoneNumber}</p></div>
            {canManage && <div className="flex flex-wrap gap-2">
              <button type="button" className={secondary} disabled={busy} onClick={() => void changeRequest(entry, true)}>{t('Reject')}</button>
              <button type="button" className={primary} disabled={busy} onClick={() => { setCredit(String(entry.creditLimit)); setDays(String(entry.paymentTermDays)); setError(''); setApproving(entry); }}>{t('Accept & Set Credit Terms')}</button>
            </div>}
          </article>
        ))}
      </section>
      <section className="space-y-3">
        <h2 className="text-xl font-bold">{t('My Connected Buyers')}</h2>
        {partners?.buyers.length === 0 && <p className="text-slate-600">No connected buyers yet.</p>}
        {partners?.buyers.map((entry) => (
          <article key={entry.id} className="rounded-xl border border-slate-200 bg-white p-4">
            <h3 className="text-lg font-semibold">{entry.partner.businessName}</h3>
            <p className="text-base capitalize text-slate-600">{entry.partner.businessTier} · {entry.partner.phoneNumber}</p>
            <p className="text-base text-slate-600">Credit limit ₹{entry.creditLimit.toLocaleString('en-IN')} · {entry.paymentTermDays} days</p>
          </article>
        ))}
      </section>
      {approving && <ModalBackdrop onClose={() => { if (!busy) setApproving(null); }} className="fixed inset-0 z-50 grid place-items-center bg-slate-950/50 p-4">
        <form data-modal-regions data-modal-card role="dialog" aria-modal="true" aria-labelledby="buyer-terms-title" className="w-full max-w-md space-y-4 rounded-2xl bg-white p-5" onSubmit={(event: FormEvent) => { event.preventDefault(); void changeRequest(approving, false); }}>
          <h2 data-modal-header id="buyer-terms-title" className="text-xl font-bold">Credit Terms for {approving.partner.businessName}</h2>
<div data-modal-body>
          {error && <p role="alert" className="text-rose-800">{error}</p>}
          <label className="block text-base font-medium">Credit limit (₹)
            <input type="number" required min={0} max={9999999999999.99} step="0.01" value={credit} onChange={(event) => setCredit(event.target.value)} className="mt-2 block min-h-12 w-full rounded-xl border border-slate-300 px-3" />
          </label>
          <label className="block text-base font-medium">Payment terms (days)
            <input type="number" required min={1} max={365} step={1} value={days} onChange={(event) => setDays(event.target.value)} className="mt-2 block min-h-12 w-full rounded-xl border border-slate-300 px-3" />
          </label>
          </div>
<div data-modal-footer className="flex gap-2">
            <button type="button" disabled={busy} className={secondary} onClick={() => setApproving(null)}>{t('Cancel')}</button>
            <button type="submit" disabled={busy} className={primary}>{busy ? t('Saving…') : t('Accept Buyer')}</button>
          </div>
        </form>
      </ModalBackdrop>}
    </div>
  );
}

