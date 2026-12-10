import { useI18n } from '../../i18n/I18nContext';
import { useEffect, useId, useState } from 'react';
import type { FormEvent } from 'react';
import { useRole } from '../../context/RoleContext';
import { networkRequest } from './networkApi';

const input = 'mt-1 block min-h-12 w-full rounded-xl border border-slate-300 bg-white px-3 text-base';
const button = 'min-h-12 rounded-xl border border-slate-300 px-4 text-base font-semibold disabled:opacity-50';
const primary = 'min-h-12 rounded-xl bg-blue-700 px-4 text-base font-semibold text-white disabled:opacity-50';

export function SchemeToggleCard({ enabled, onChanged }: { enabled: boolean; onChanged: (value: boolean) => void }) {
  const { t } = useI18n();
  const { user, setSession } = useRole();
  const id = useId();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const canToggle = ['owner', 'wholesaler_manager', 'retailer_manager'].includes(user?.roleName ?? '');
  const toggle = async () => {
    if (saving || !canToggle) return;
    setSaving(true);
    setError('');
    try {
      const result = await networkRequest<{ schemesEnabled: boolean }>('/api/v1/schemes/toggle', {
        method: 'PATCH', body: JSON.stringify({ enabled: !enabled }),
      });
      onChanged(result.schemesEnabled);
      if (user) setSession({ ...user, schemesEnabled: result.schemesEnabled,
        profile: { ...user.profile, schemesEnabled: result.schemesEnabled } });
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not update the setting.'); }
    finally { setSaving(false); }
  };
  return <section className="space-y-2 rounded-2xl border border-slate-200 bg-white p-4 text-base shadow-sm">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-48 flex-1">
        <h2 id={id} className="text-lg font-bold">{t("Enable Product Schemes & Cash Discount (CD)")}</h2>
        <p id={id + '-help'} className="text-slate-600">{t("Keep OFF for simple net-rate trading. Turn ON to offer Free Qty deals, % Discounts, and Early-Pay Cash Discounts.")}</p>
      </div>
      <button type="button" role="switch" aria-checked={enabled} aria-labelledby={id} aria-describedby={id + '-help'}
        disabled={!canToggle || saving} onClick={() => void toggle()}
        className={enabled ? 'min-h-12 rounded-xl bg-emerald-700 px-4 font-semibold text-white disabled:opacity-50' : button}>
        {saving ? 'Saving…' : enabled ? 'ON' : 'Turn ON Schemes'}
      </button>
    </div>
    {error && <p role="alert" className="text-rose-800">{error}</p>}
  </section>;
}

type SchemeType = 'quantity_free' | 'percentage_discount' | 'cash_discount';
type Scheme = { id: string; title: string; schemeType: SchemeType; isActive: boolean;
  minQuantity?: number | null; freeQuantity?: number | null; discountPercent?: string | number | null;
  earlyPayDays?: number | null; product?: { productName: string } | null };
type CatalogProduct = { productId: string; productName: string };
const labels: Record<SchemeType, string> = {
  quantity_free: 'Free Qty (Buy X Get Y)', percentage_discount: '% Discount', cash_discount: 'Cash Discount (Early Pay)',
};

export function SchemesManagerView() {
  const { t } = useI18n();
  const { hasPermission } = useRole();
  const manage = hasPermission('catalog.manage');
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [schemes, setSchemes] = useState<Scheme[]>([]);
  const [kind, setKind] = useState<SchemeType>('quantity_free');
  const [catalogSearch, setCatalogSearch] = useState('');
  const [products, setProducts] = useState<CatalogProduct[]>([]);
  const [catalogError, setCatalogError] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [deleteId, setDeleteId] = useState<string | null>(null);

  const load = async (signal?: AbortSignal) => {
    try {
      const result = await networkRequest<{ schemesEnabled: boolean; schemes: Scheme[] }>('/api/v1/schemes', { signal });
      if (!signal?.aborted) { setEnabled(result.schemesEnabled); setSchemes(result.schemes); }
    } catch (failure) {
      if (!signal?.aborted) setError(failure instanceof Error ? failure.message : 'Could not load schemes.');
    }
  };
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!enabled || !manage || kind === 'cash_discount') return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setCatalogError('');
      const params = new URLSearchParams({ query: catalogSearch, limit: '50' });
      networkRequest<{ items: CatalogProduct[] }>(`/api/v1/wholesaler/catalog?${params}`, { signal: controller.signal })
        .then((result) => { if (!controller.signal.aborted) setProducts(result.items); })
        .catch(() => { if (!controller.signal.aborted) { setProducts([]); setCatalogError('Could not load catalog products.'); } });
    }, 180);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [catalogSearch, enabled, kind, manage]);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const readNumber = (name: string) => values.get(name) ? Number(values.get(name)) : undefined;
    const productId = String(values.get('productId') || '') || null;
    setBusy(true); setError(''); setNotice('');
    try {
      await networkRequest('/api/v1/schemes', { method: 'POST', body: JSON.stringify({
        schemeType: kind, title: String(values.get('title') || '').trim(), productId,
        minQuantity: readNumber('minQuantity'), freeQuantity: readNumber('freeQuantity'),
        discountPercent: readNumber('discountPercent'), earlyPayDays: readNumber('earlyPayDays'),
      }) });
      form.reset();
      setNotice('Scheme saved.');
      await load();
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not save the scheme.'); }
    finally { setBusy(false); }
  };
  const change = async (scheme: Scheme, remove = false) => {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await networkRequest(`/api/v1/schemes/${encodeURIComponent(scheme.id)}`, remove ? { method: 'DELETE' } : {
        method: 'PATCH', body: JSON.stringify({ isActive: !scheme.isActive }),
      });
      setDeleteId(null);
      setNotice(remove ? 'Scheme deleted.' : scheme.isActive ? 'Scheme paused.' : 'Scheme resumed.');
      await load();
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not update the scheme.'); }
    finally { setBusy(false); }
  };
  return <div className="mx-auto max-w-3xl space-y-4 text-base">
    <h1 className="text-2xl font-bold">{t("Product Schemes")}</h1>
    {error && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-rose-800">{error}</p>}
    {notice && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-emerald-900">{notice}</p>}
    {enabled === null && !error && <p role="status">{t("Loading schemes…")}</p>}
    {enabled !== null && <SchemeToggleCard enabled={enabled} onChanged={setEnabled} />}
    {enabled && manage && <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap gap-2" aria-label={t("Scheme type")}>
        {(Object.keys(labels) as SchemeType[]).map((entry) => <button type="button" key={entry} aria-pressed={entry === kind}
          className={entry === kind ? primary : button} disabled={busy} onClick={() => setKind(entry)}>{labels[entry]}</button>)}
      </div>
      <form key={kind} onSubmit={(event) => void save(event)} className="space-y-3">
        <label className="block font-semibold">{t("Scheme name")}<input name="title" required maxLength={120} className={input} /></label>
        {kind !== 'cash_discount' && <>
          <label className="block font-semibold">{t("Find a catalog product")}
            <input type="search" value={catalogSearch} onChange={(event) => setCatalogSearch(event.target.value)} className={input} />
          </label>
          <label className="block font-semibold">{t("Product")}<select name="productId" className={input} required={kind === 'quantity_free'}>
            <option value="">{kind === 'quantity_free' ? 'Select product' : 'All products'}</option>
            {products.map((product) => <option key={product.productId} value={product.productId}>{product.productName}</option>)}
          </select></label>
          {catalogError && <p role="alert" className="text-rose-800">{catalogError}</p>}
          <label className="block font-semibold">{t("Minimum base pieces")}<input name="minQuantity" type="number" inputMode="numeric" step="1" min="1" required={kind === 'quantity_free'} className={input} /></label>
        </>}
        {kind === 'quantity_free' ? <label className="block font-semibold">{t("Free base pieces")}<input name="freeQuantity" type="number" inputMode="numeric" step="1" min="1" required className={input} /></label>
          : <label className="block font-semibold">{t("Discount (%)")}<input name="discountPercent" type="number" inputMode="decimal" min="0.01" max={kind === 'cash_discount' ? 25 : 50} step="0.01" required className={input} /></label>}
        {kind === 'cash_discount' && <label className="block font-semibold">{t("Pay within (days)")}<input name="earlyPayDays" type="number" inputMode="numeric" min="1" max="90" step="1" required className={input} /></label>}
        <button type="submit" disabled={busy} className={primary}>{busy ? 'Saving…' : 'Save Scheme'}</button>
      </form>
    </section>}
    {enabled && <section className="space-y-2">
      <h2 className="text-lg font-bold">{t("Your Schemes")}</h2>
      {!schemes.length && <p className="text-slate-600">{t("No schemes yet.")}</p>}
      {schemes.map((scheme) => <article key={scheme.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white p-3">
        <div><h3 className="font-bold">{scheme.title}</h3><p className="text-slate-600">{labels[scheme.schemeType]} · {scheme.product?.productName || 'All products'} · {scheme.isActive ? 'Active' : 'Paused'}</p>
          <p className="text-slate-600">{scheme.schemeType === 'quantity_free' ? `Buy ${scheme.minQuantity} pcs, get ${scheme.freeQuantity} pcs free`
            : `${scheme.discountPercent}%${scheme.earlyPayDays ? ` within ${scheme.earlyPayDays} days` : ''}`}</p></div>
        {manage && <div className="flex flex-wrap gap-2">
          {deleteId === scheme.id ? <><button type="button" disabled={busy} className={button} onClick={() => void change(scheme, true)}>{t("Confirm Delete")}</button>
            <button type="button" className={button} onClick={() => setDeleteId(null)}>{t("Cancel")}</button></>
            : <><button type="button" disabled={busy} className={button} onClick={() => void change(scheme)}>{scheme.isActive ? 'Pause' : 'Resume'}</button>
              <button type="button" className={button + ' text-rose-800'} disabled={busy} onClick={() => setDeleteId(scheme.id)}>{t("Delete")}</button></>}
        </div>}
      </article>)}
    </section>}
  </div>;
}
