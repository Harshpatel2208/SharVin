import { useI18n } from '../../i18n/I18nContext';
import { FormEvent, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';
import { NetworkConnection, NetworkPartners, networkRequest } from './networkApi';

const inputClass = 'mt-2 block min-h-12 w-full rounded-xl border border-slate-300 bg-white px-3 text-base';
const buttonClass = 'min-h-12 rounded-xl bg-blue-700 px-4 text-base font-semibold text-white hover:bg-blue-800 disabled:opacity-50';

export default function NetworkDiscoveryView() {
  const { t } = useI18n();
  const { hasPermission } = useRole();
  const [mode, setMode] = useState<'pair' | 'request'>('pair');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [suppliers, setSuppliers] = useState<NetworkConnection[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadingPartners, setLoadingPartners] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const canOrder = hasPermission('orders.manage');

  useEffect(() => {
    const controller = new AbortController();
    networkRequest<NetworkPartners>('/api/v1/network/partners', { signal: controller.signal })
      .then((data) => setSuppliers(data.suppliers))
      .catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message); })
      .finally(() => { if (!controller.signal.aborted) setLoadingPartners(false); });
    return () => controller.abort();
  }, []);

  const connect = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !canOrder) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await networkRequest<NetworkConnection>(
        mode === 'pair' ? '/api/v1/network/pair-by-code' : '/api/v1/network/request-by-phone',
        { method: 'POST', body: JSON.stringify({ sellerPhone: phone, ...(mode === 'pair' ? { pairingCode: code } : {}) }) },
      );
      if (mode === 'pair') {
        setSuppliers((current) => [result, ...current.filter((entry) => entry.id !== result.id)]);
        setNotice(`Connected to ${result.partner.businessName}.`);
      } else {
        setNotice('Private request sent. The supplier can approve it from Connection Requests.');
      }
      setCode('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not connect to this supplier.');
    } finally { setBusy(false); }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header><h1 className="text-2xl font-bold text-slate-900">{t('Private Trade Network')}</h1>
        <p className="mt-1 text-base text-slate-600">Connect with suppliers you already know.</p></header>
      {canOrder && (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="grid grid-cols-2 gap-2" aria-label="Connection method">
            <button type="button" aria-pressed={mode === 'pair'} disabled={busy} onClick={() => setMode('pair')} className={`min-h-12 rounded-lg border px-2 text-base font-semibold ${mode === 'pair' ? 'border-blue-600 bg-blue-50 text-blue-800' : 'border-slate-200'}`}>{t('Pair via 6-Digit Code')}</button>
            <button type="button" aria-pressed={mode === 'request'} disabled={busy} onClick={() => { setMode('request'); setCode(''); }} className={`min-h-12 rounded-lg border px-2 text-base font-semibold ${mode === 'request' ? 'border-blue-600 bg-blue-50 text-blue-800' : 'border-slate-200'}`}>{t('Request by Phone Number')}</button>
          </div>
          <form onSubmit={connect} className="mt-4 grid gap-4">
            <label className="text-base font-semibold">Seller’s 10-Digit Mobile Number
              <input className={inputClass} type="tel" inputMode="numeric" pattern="[0-9]{10}" maxLength={10} required value={phone} onChange={(event) => setPhone(event.target.value.replace(/\D/g, ''))} />
            </label>
            {mode === 'pair' && <label className="text-base font-semibold">6-Digit Pairing Code
              <input className={inputClass} inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} required value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))} />
            </label>}
            <button type="submit" className={buttonClass} disabled={busy}>{busy ? t('Connecting…') : mode === 'pair' ? t('Connect Partner Now') : t('Send Private Request')}</button>
          </form>
        </section>
      )}
      {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-rose-800">{error}</p>}
      {notice && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-emerald-800">{notice}</p>}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-xl font-bold">{t('My Connected Suppliers')}</h2>
          {canOrder && <Link to="/inventory?tab=cart" className="inline-flex min-h-12 items-center font-semibold text-blue-700">{t('Restock Cart')}</Link>}</div>
        {loadingPartners ? <p>{t('Loading suppliers…')}</p> : suppliers.length === 0 && <p className="text-slate-600">{t('No connected suppliers yet.')}</p>}
        {suppliers.map((entry) => (
          <Link key={entry.id} to={`/network/supplier/${encodeURIComponent(entry.partner.id)}`} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 transition hover:border-blue-400 hover:shadow-sm">
            <div><h3 className="text-lg font-semibold">{entry.partner.businessName}</h3>
              <span className="rounded-full bg-blue-50 px-2 py-1 text-sm font-medium capitalize text-blue-800">{entry.partner.businessTier ?? 'Supplier'}</span>
              <p className="mt-2 text-base text-slate-600">Credit limit ₹{entry.creditLimit.toLocaleString('en-IN')} · {entry.paymentTermDays} days</p></div>
            <span className={`inline-flex items-center ${buttonClass}`}>{t('Order Stock')}</span>
          </Link>
        ))}
      </section>
    </div>
  );
}

