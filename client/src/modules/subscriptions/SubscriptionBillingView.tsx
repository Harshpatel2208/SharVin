import { EARLY_ACCESS_UNLOCK_ALL } from './UpgradeRequiredBanner';
import { isLanguage } from '../../i18n/types';
import { useI18n } from '../../i18n/I18nContext';
import { useEffect, useState } from 'react';
import { Check, ShieldCheck } from 'lucide-react';
import { useRole } from '../../context/RoleContext';
import { ModalBackdrop } from '../../components/ui/DismissOnOutsideClick';
import { subscriptionChanged, subscriptionService } from './subscriptionService';
import { BillingMonths, CheckoutIntent, Plan, PlanCode, SubscriptionOffer, SubscriptionSummary } from './types';

const day = 86_400_000;
const price = (value: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(value);
const card = 'space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm';
const button = 'inline-flex min-h-12 items-center justify-center rounded-xl px-4 text-base font-semibold disabled:cursor-not-allowed disabled:opacity-50';
const primary = button + ' bg-blue-700 text-white hover:bg-blue-800';
const secondary = button + ' border border-slate-300 bg-white text-slate-900 hover:bg-slate-50';
const cycles = [[1, 'Monthly'], [3, 'Quarterly (3 Mo)'], [12, 'Yearly (Save 10%)']] as const;

function features(plan: Plan) {
  const active = plan.features;
  return [
    active.posUnlimited ? 'Unlimited POS bills' : `${active.monthlyPosBillLimit} POS bills per month`,
    'B2B ordering, Khata and returns',
    ...(active.reportsAndCaPack ? ['Profit reports and CA Pack'] : []),
    ...(active.autoDraftLowStock ? ['Automatic low-stock drafts'] : []),
    ...(active.staffSubAccounts ? ['Staff sub-accounts'] : []),
    ...(active.schemesEngine ? ['Wholesale selling and schemes'] : []),
  ];
}

export function SubscriptionBillingView() {
  const { t, language } = useI18n();
  const planLanguage = isLanguage(language) ? language : 'en';
  const { user, role } = useRole();
  const owner = user?.roleName === 'owner';
  const [available, setAvailable] = useState<{ plans: Plan[]; recommendedPlan: PlanCode; offer: SubscriptionOffer | null }>();
  const [summary, setSummary] = useState<SubscriptionSummary>();
  const [cycle, setCycle] = useState<BillingMonths>(1);
  const [busy, setBusy] = useState<PlanCode>();
  const [intent, setIntent] = useState<CheckoutIntent>();
  const [confirmBasic, setConfirmBasic] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const returnedFromPayment = new URLSearchParams(window.location.search).get('payment') === 'returned';

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError('');
    void Promise.all([subscriptionService.me(controller.signal), subscriptionService.plans(controller.signal)]).then(([state, plans]) => {
      if (!controller.signal.aborted) { setSummary(state); setAvailable(plans); }
    }).catch((failure: Error) => {
      if (!controller.signal.aborted) setError(failure.message);
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [revision, user?.id]);

  const choose = async (plan: PlanCode, simulate = false) => {
    if (!owner || busy) return;
    setBusy(plan); setError(''); setNotice(''); setIntent(undefined);
    try {
      if (plan === 'retailer_basic') {
        setConfirmBasic(false);
        setSummary(await subscriptionService.selectBasic());
        setNotice('Retailer Basic is active.');
      } else {
        const result = await subscriptionService.checkout(plan, cycle, simulate);
        if ('activated' in result) { setSummary(result.subscription); setNotice('Your plan is active.'); }
        else setIntent(result);
      }
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not update your subscription.'); }
    finally { setBusy(undefined); }
  };

  const refresh = async () => {
    if (!summary || busy) return;
    setBusy(summary.packageCode); setError('');
    try {
      const updated = await subscriptionService.me();
      setSummary(updated);
      if (intent && updated.packageCode === intent.packageCode && updated.effectiveStatus === 'active' &&
        updated.lastPaymentDate !== summary.lastPaymentDate) { setIntent(undefined); setNotice('Your payment is verified.'); }
      window.dispatchEvent(new Event(subscriptionChanged));
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not check your payment.'); }
    finally { setBusy(undefined); }
  };

  const status = t(summary?.effectiveStatus === 'trial' ? '60-Day Free Trial' :
    summary?.effectiveStatus === 'expired' ? 'Expired' : summary?.effectiveStatus === 'cancelled' ? 'Cancelled' : 'Active');
  const period = summary?.expiresAt ? Math.max(1, Math.ceil((Date.parse(summary.expiresAt) - Date.parse(summary.lastPaymentDate ?? summary.startedAt)) / day)) : 0;
  const remaining = summary && period ? Math.max(0, Math.min(100, summary.daysRemaining * 100 / period)) : 0;
  return <main className="space-y-6 rounded-2xl bg-[#FAFAFA] text-base text-slate-900">
    {EARLY_ACCESS_UNLOCK_ALL && <p className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 font-semibold text-emerald-900">
      {t('Early Access · Free Trial')}
    </p>}
    <h1 className="text-3xl font-bold tracking-tight">{t('Plan & Billing')}</h1>
    {error && <section role="alert" className="rounded-xl bg-rose-50 p-4 text-rose-900">
      <p>{error}</p>{!summary && <button type="button" className={secondary + ' mt-2'} onClick={() => setRevision((value) => value + 1)}>{t('Try again')}</button>}
    </section>}
    {notice && <p role="status" className="rounded-xl bg-emerald-50 p-4 text-emerald-900">{notice}</p>}
    {loading && <p role="status">{t('Loading your plan…')}</p>}
    {summary && <section className={card}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl font-bold">{summary.displayName?.[planLanguage] ?? summary.displayName?.en ?? summary.packageName}</h2>
        <span className={`rounded-full px-4 py-2 font-semibold ${summary.effectiveStatus === 'expired' ?
          'bg-rose-50 text-rose-800' : 'bg-blue-50 text-blue-800'}`}>{status}</span>
      </div>
      <p className="inline-flex min-h-12 items-center gap-2 rounded-xl bg-emerald-50 px-4 font-bold text-emerald-900">
        <ShieldCheck className="h-5 w-5 shrink-0" aria-hidden="true" /> {t('0% Commission on All Orders & Bills')}
      </p>
      {summary.expiresAt && <div className="max-w-xl">
        <p className="mb-2"><strong>{t('{count} days left', { count: summary.daysRemaining })}</strong> · {new Intl.DateTimeFormat(`${language}-IN`, {
          day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
        }).format(new Date(summary.expiresAt))}</p>
        <progress value={remaining} max={100} aria-label="Plan time remaining" className="h-3 w-full accent-blue-700" />
      </div>}
      {role === 'retailer' && <p>POS bills this month: <strong>{summary.entitlements.posUnlimited ? 'Unlimited' :
        summary.monthlyPosBillLimit != null ? `${summary.currentMonthPosBills} / ${summary.monthlyPosBillLimit}` : summary.currentMonthPosBills}</strong></p>}
    </section>}
    {(intent || returnedFromPayment) && <section className={card} aria-live="polite">
      <h2 className="text-xl font-bold">{t(intent ? 'Payment Pending' : 'Refresh Plan Status')}</h2>
      {intent && <>
      <p><strong>{price(intent.amountInr)}</strong> for {intent.billingMonths} {intent.billingMonths === 1 ? 'month' : 'months'}</p>
      <p>External checkout reference <strong className="break-all">{intent.checkoutOrderId}</strong></p>
      <p>The plan activates when SharVin receives verified payment confirmation.</p>
      </>}
      {intent?.paymentUrl && <button type="button" className={button + ' mr-2 bg-emerald-700 text-white hover:bg-emerald-800'}
        onClick={() => { window.open(intent.paymentUrl, '_blank', 'noopener,noreferrer'); }}>
        {t('Pay {amount} Now via UPI / Card', { amount: price(intent.amountInr) })}
      </button>}
      <button type="button" className={secondary} disabled={!!busy || !summary} onClick={() => void refresh()}>{t('Refresh Plan Status')}</button>
    </section>}
    {available && <section className="space-y-4">
      {available.offer && <p className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 font-semibold text-emerald-900">
        {available.offer.percent}% subscription discount · {available.offer.kind === 'LIFETIME' ? 'Lifetime offer' : 'Next successful paid checkout'}
      </p>}
      <fieldset className="space-y-2">
        <legend className="mb-2 text-xl font-bold">{t('Billing Cycle')}</legend>
        <div className="flex flex-wrap gap-2">
          {cycles.map(([months, label]) => <button type="button" key={months} aria-pressed={months === cycle}
            className={months === cycle ? primary : secondary} onClick={() => setCycle(months)}>{t(label)}</button>)}
        </div>
      </fieldset>
      {!owner && <p className="font-medium text-slate-700">Your business owner can start, renew, or switch plans.</p>}
      <div className="grid gap-4 lg:grid-cols-3">
        {available.plans.map((plan) => {
          const paid = plan.packageCode !== 'retailer_basic';
          const enabled = owner && plan.available;
          const current = summary?.packageCode === plan.packageCode && summary.effectiveStatus === 'active';
          return <article key={plan.packageCode} className={card + (plan.packageCode === available.recommendedPlan ? ' ring-2 ring-blue-700' : '')}>
            <h2 className="text-xl font-bold">{plan.displayName[planLanguage] ?? plan.displayName.en}</h2>
            {plan.packageCode === available.recommendedPlan && <p className="font-semibold text-blue-800">{t('Recommended for your business')}</p>}
            <p><strong className="text-3xl">{price(plan.priceMonthly)}</strong> / month</p>
            {paid && cycle > 1 && <p className="text-slate-700">{price(plan.priceMonthly * cycle * (cycle === 12 ? 0.9 : 1))} per billing cycle</p>}
            {paid && plan.available && available.offer && <p className="font-bold text-emerald-800">
              {price(Math.round(plan.priceMonthly * cycle * (cycle === 12 ? 0.9 : 1) * (100 - available.offer.percent)) / 100)} after offer for this cycle
            </p>}
            <p>{plan.description[planLanguage] ?? plan.description.en}</p>
            <ul className="space-y-2">{features(plan).map((feature) => <li key={feature} className="flex items-start gap-2">
              <Check className="mt-0.5 h-5 w-5 shrink-0 text-emerald-700" aria-hidden="true" /> {feature}
            </li>)}</ul>
            {enabled ? <button type="button" disabled={!!busy || (!paid && current)} className={primary + ' w-full'}
              onClick={() => paid ? void choose(plan.packageCode) : setConfirmBasic(true)}>
              {busy === plan.packageCode ? t('Saving…') : paid ? t('Start / Renew Plan') : current ? t('Current plan') : t('Switch to Free Basic Plan')}
            </button> : !plan.available && <p className="text-slate-600">For a different business tier</p>}
            {import.meta.env.DEV && enabled && paid && <button type="button" disabled={!!busy} onClick={() => void choose(plan.packageCode, true)}
              className={secondary + ' w-full'}>Dev Mode: Simulate Instant UPI Activation</button>}
          </article>;
        })}
      </div>
    </section>}
    {confirmBasic && <ModalBackdrop onClose={() => setConfirmBasic(false)} className="fixed inset-0 z-50 grid place-items-center bg-slate-950/50 p-4">
      <section data-modal-regions data-modal-card className={card + ' w-full max-w-md'}>
        <h2 data-modal-header className="text-xl font-bold">{t('Switch to Free Basic Plan?')}</h2>
<div data-modal-body>
        <p>Basic starts immediately and replaces the current plan. This month’s POS bills count toward the 15-bill limit.</p>
        </div>
<div data-modal-footer className="flex flex-wrap gap-2">
          <button type="button" className={secondary} onClick={() => setConfirmBasic(false)}>{t('Keep current plan')}</button>
          <button type="button" className={primary} onClick={() => void choose('retailer_basic')}>{t('Switch to Basic')}</button>
        </div>
      </section>
    </ModalBackdrop>}
  </main>;
}
