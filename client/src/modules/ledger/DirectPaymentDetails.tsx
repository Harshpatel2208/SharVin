import { useEffect, useState } from 'react';
import { useRole } from '../../context/RoleContext';
import { useI18n } from '../../i18n/I18nContext';
import { LedgerService, type PayoutDetails, type PayoutFields } from './ledgerService';

const fields = {
  bankAccountName: 'Account holder name', bankAccountNumber: 'Account number', bankIfsc: 'IFSC code',
  bankName: 'Bank name', bankBranch: 'Bank branch', upiId: 'UPI ID',
} as const;

export function DirectPaymentDetails({ details, mode, amount, preview = false }: { details: PayoutDetails; mode: string; amount: number; preview?: boolean }) {
  const { t } = useI18n();
  const [qr, setQr] = useState<{ uri: string; image: string }>();
  const [copyMessage, setCopyMessage] = useState('');
  const validVpa = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/.test(details.upiId ?? '');
  const uri = mode === 'upi' && validVpa && (preview || (Number.isFinite(amount) && amount > 0 && amount <= 100000))
    ? 'upi://pay?' + new URLSearchParams({ pa: details.upiId!, pn: details.businessName,
      ...(preview ? {} : { am: amount.toFixed(2) }), cu: 'INR', tn: 'Khata settlement' })
    : '';
  useEffect(() => {
    if (!uri) return;
    let active = true;
    void import('qrcode').then((module) => module.toDataURL(uri, { width: 224, margin: 4 }))
      .then((image) => { if (active) setQr({ uri, image }); }).catch(() => {});
    return () => { active = false; };
  }, [uri]);
  if (preview) return qr?.uri === uri && uri ? <img src={qr.image} width={140} height={140} alt={t('UPI payment QR code')} /> : null;
  if (!['upi', 'neft', 'rtgs'].includes(mode)) return null;
  const copyValue = async (value: string) => {
    try { await navigator.clipboard.writeText(value); setCopyMessage(t('Copied')); }
    catch { setCopyMessage(t('Copy unavailable. Select the value to copy it.')); }
  };
  const keys: Array<keyof PayoutFields> = mode === 'upi' ? ['upiId'] : ['bankAccountName', 'bankAccountNumber', 'bankIfsc', 'bankName', 'bankBranch'];
  return <div className="space-y-2 rounded-xl bg-blue-50 p-4 text-sm text-slate-900">
    <p className="font-semibold">{t('Pay your supplier directly. SharVin charges ₹0.')}</p>
    {mode !== 'upi' && Number.isFinite(amount) && amount > 0 && <div className="flex flex-wrap items-center gap-2">
      <strong>{t('Exact amount to transfer')} ₹{amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
      <button type="button" onClick={() => void copyValue(amount.toFixed(2))} className="min-h-10 px-2 text-blue-800 underline">{t('Copy')}</button>
    </div>}
    {mode === 'upi' && amount > 100000 && <p>{t('For amounts over ₹1,00,000, use a bank transfer.')}</p>}
    {mode === 'rtgs' && amount < 200000 && <p>{t('RTGS requires at least ₹2,00,000. Use NEFT for a smaller transfer.')}</p>}
    {mode === 'upi' && !details.hasUpi || mode !== 'upi' && !details.hasBankDetails
      ? <p>{t('The supplier has not configured these payment details.')}</p>
      : <dl className="space-y-1">{keys.map((key) => details[key] && <div key={key} className="flex flex-wrap items-center gap-x-2">
        <dt>{t(fields[key])}</dt><dd className="break-all font-semibold">{details[key]}</dd>
        <button type="button" className="min-h-10 px-2 text-blue-800 underline" onClick={() => void copyValue(details[key]!)}>{t('Copy')} <span className="sr-only">{t(fields[key])}</span></button>
      </div>)}</dl>}
    {uri && <div className="space-y-2">
      {qr?.uri === uri && <img src={qr.image} width={224} height={224} alt={t('UPI payment QR code')} />}
      <a href={uri} className="inline-flex min-h-12 items-center rounded-lg bg-blue-700 px-4 font-semibold text-white">{t('Open UPI app')}</a>
    </div>}
    <p role="status">{copyMessage}</p>
  </div>;
}

export function SellerPayoutSettings() {
  const { t } = useI18n();
  const [details, setDetails] = useState<PayoutDetails>();
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    void LedgerService.ownPayout().then((result) => { if (active) setDetails(result); })
      .catch((error: Error) => { if (active) setMessage(error.message); });
    return () => { active = false; };
  }, []);
  return <form className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm" onSubmit={async (event) => {
    event.preventDefault();
    if (!details || busy) return;
    if ((details.bankAccountNumber ?? '') !== confirmation.trim()) { setMessage(t('Account numbers must match.')); return; }
    setBusy(true);
    try {
      const { bankAccountName, bankAccountNumber, bankIfsc, bankName, bankBranch, upiId } = details;
      const cleaned = Object.fromEntries(Object.entries({ bankAccountName, bankAccountNumber, bankIfsc, bankName, bankBranch, upiId })
        .map(([key, value]) => [key, value?.trim() || null])) as PayoutFields;
      setDetails(await LedgerService.savePayout(cleaned));
      setMessage(t('Payment details saved.'));
    } catch (error) { setMessage(error instanceof Error ? error.message : t('Could not save payment details.')); }
    finally { setBusy(false); }
  }}>
    <h2 className="text-lg font-bold">{t('Bank & UPI Details')}</h2>
    <p>{t('Connected buyers use these details to pay you directly.')}</p>
    {details && <><div className="grid gap-3 sm:grid-cols-2">
      {(Object.keys(fields) as Array<keyof PayoutFields>).map((key) => <label key={key} className="block font-medium">
        {t(fields[key])}
        <input className="mt-1 block min-h-12 w-full rounded-lg border border-slate-300 px-3" value={details[key] ?? ''}
          inputMode={key === 'bankAccountNumber' ? 'numeric' : 'text'} autoComplete="off"
          pattern={key === 'bankIfsc' ? '[A-Z]{4}0[A-Z0-9]{6}' : key === 'bankAccountNumber' ? '[0-9]{9,18}' : undefined}
          onChange={(event) => { const value = event.target.value; setDetails({ ...details, [key]: key === 'bankIfsc' ? value.toUpperCase() : value }); }} />
      </label>)}
      <label className="block font-medium">{t('Confirm account number')}
        <input className="mt-1 block min-h-12 w-full rounded-lg border border-slate-300 px-3" inputMode="numeric" autoComplete="off"
          value={confirmation} onChange={(event) => setConfirmation(event.target.value)} />
      </label>
    </div><DirectPaymentDetails details={details} mode="upi" amount={0} preview /><button type="submit" disabled={busy} className="min-h-12 rounded-lg bg-blue-700 px-4 font-semibold text-white disabled:opacity-60">{t('Save payment details')}</button></>}
    <p role="status">{message}</p>
  </form>;
}

export function PayoutPrintFooter({ sellerId, partnerId }: { sellerId?: string; partnerId?: string }) {
  const { t } = useI18n();
  const { user } = useRole();
  const [payout, setPayout] = useState<PayoutDetails>();
  useEffect(() => {
    setPayout(undefined);
    if (!user || !(sellerId || partnerId)) return;
    let active = true;
    const request = user.id === sellerId && user.roleName === 'owner'
      ? LedgerService.ownPayout()
      : LedgerService.partnerPayout(partnerId ?? sellerId!);
    void request.then((details) => { if (active) setPayout(details); }).catch(() => {});
    return () => { active = false; };
  }, [user?.id, user?.roleName, sellerId, partnerId]);
  if (!payout || !(payout.hasUpi || payout.hasBankDetails)) return null;
  return <div className="break-inside-avoid rounded-lg border border-slate-200 p-3 text-sm">
    <h3 className="font-bold">{t('Current supplier payment details')}</h3>
    <dl className="flex flex-wrap gap-x-4 gap-y-1">
      {(['bankAccountNumber', 'bankIfsc', 'upiId'] as const).map((key) => payout[key] &&
        <div key={key}><dt className="inline">{t(fields[key])} </dt><dd className="inline break-all font-semibold">{payout[key]}</dd></div>
      )}
    </dl>
  </div>;
}
