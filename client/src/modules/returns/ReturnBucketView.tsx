import { useI18n } from '../../i18n/I18nContext';
import { FormEvent, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';
import { ModalBackdrop } from '../../components/ui/DismissOnOutsideClick';

const reasons = {
  near_expiry: 'Near expiry', expired: 'Expired', defective: 'Defective',
  delivery_damage: 'Delivery damage', delivery_shortage: 'Delivery shortage',
};
const statuses = {
  open_in_bucket: 'In return bucket', pickup_scheduled: 'Pickup scheduled', picked_up: 'Picked up',
  settled_in_khata: 'Settled in Khata', rejected: 'Rejected',
};
type Item = { id: string; retailerId: string; wholesalerId: string; quantityBaseUnits: number;
  reason: keyof typeof reasons; status: keyof typeof statuses; totalValue: string; creditNoteId: string | null;
  product: { productName: string }; batchNumber?: string | null; expiryDate?: string | null };
type Options = { partners: Array<{ id: string; name: string; isSupplier: boolean }>;
  inventory: Array<{ productId: string; currentStock: number; costPrice: string | null; product: { productName: string } }>;
  batches: Array<{ id: string; productId: string; batchNumber: string; supplierId: string | null; expiryDate?: string | null; remainingBaseQty: number; costPrice: string | null }> };
type Bucket = { items: Item[]; summary: Array<{ openTotalValue: string; settledTotalValue: string; pickupScheduledCount: number }> };

const control = 'block min-h-12 w-full rounded-xl border border-slate-300 bg-white px-3 text-base';
const button = 'min-h-12 rounded-xl px-4 text-base font-semibold disabled:opacity-50';
const primary = button + ' bg-blue-700 text-white hover:bg-blue-800';
const neutral = button + ' border border-slate-300 bg-white text-slate-900';
const cash = (value: number | string) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(Number(value));
const monthNow = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' })
  .formatToParts().filter((part) => part.type === 'year' || part.type === 'month').map((part) => part.value).join('-');

async function api<T>(path: string, options: { method?: string; body?: object; signal?: AbortSignal } = {}) {
  const response = await fetch('/api/v1/returns' + path, {
    method: options.method, credentials: 'include', signal: options.signal,
    ...(options.body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.body) }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success) throw new Error(typeof result?.error === 'string'
    ? result.error : result?.error?.message ?? 'Could not update the return bucket.');
  return result.data as T;
}

export function ReturnBucketView() {
  const { t } = useI18n();
  const { user, hasPermission } = useRole();
  const [params, setParams] = useSearchParams();
  const initialProduct = params.get('productId') ?? '';
  const initialBatch = params.get('batchId') ?? '';
  const [month, setMonth] = useState(monthNow);
  const [partner, setPartner] = useState('');
  const [options, setOptions] = useState<Options>();
  const [bucket, setBucket] = useState<Bucket>({ items: [], summary: [] });
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [editor, setEditor] = useState(Boolean(initialProduct));
  const [supplierId, setSupplierId] = useState('');
  const [productId, setProductId] = useState(initialProduct);
  const [batchId, setBatchId] = useState(initialBatch);
  const [unitPrice, setUnitPrice] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [settling, setSettling] = useState<Item[]>();
  const settlementKey = useRef('');
  const canAdd = user?.canBuy && (hasPermission('inventory.manage') || hasPermission('delivery.manage'));
  useEffect(() => {
    const abort = new AbortController();
    void api<Options>('/options', { signal: abort.signal }).then((data) => {
      if (abort.signal.aborted) return;
      setOptions(data);
      const batch = data.batches.find((entry) => entry.id === initialBatch && entry.productId === initialProduct);
      if (batch?.supplierId && data.partners.some((entry) => entry.id === batch.supplierId && entry.isSupplier)) {
        setSupplierId(batch.supplierId);
        setProductId(initialProduct);
        setBatchId(initialBatch);
      }
    }).catch((failure: Error) => { if (!abort.signal.aborted) setError(failure.message); });
    return () => abort.abort();
  }, [revision, initialBatch, initialProduct]);
  useEffect(() => {
    const abort = new AbortController();
    const query = new URLSearchParams({ batchMonth: month });
    if (partner) query.set('partnerId', partner);
    setLoading(true);
    void api<Bucket>('/bucket?' + query, { signal: abort.signal }).then((data) => {
      if (!abort.signal.aborted) setBucket(data);
    }).catch((failure: Error) => {
      if (!abort.signal.aborted) { setBucket({ items: [], summary: [] }); setError(failure.message); }
    }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [month, partner, revision]);
  const supplierBatches = (options?.batches ?? []).filter((batch) => batch.supplierId === supplierId && batch.remainingBaseQty > 0);
  const products = (options?.inventory ?? []).filter((item) => item.currentStock > 0 && supplierBatches.some((batch) => batch.productId === item.productId));
  const inventory = products.find((item) => item.productId === productId);
  const batches = supplierBatches.filter((batch) => batch.productId === productId);
  const selectedBatch = batches.find((batch) => batch.id === batchId);
  const defaultPrice = selectedBatch?.costPrice ?? inventory?.costPrice ?? '';
  const totals = bucket.summary.reduce((value, row) => ({
    open: value.open + Number(row.openTotalValue), scheduled: value.scheduled + row.pickupScheduledCount,
    settled: value.settled + Number(row.settledTotalValue),
  }), { open: 0, scheduled: 0, settled: 0 });
  const writableRows = bucket.items.filter((item) => item.wholesalerId === user?.id && !item.creditNoteId &&
    ['open_in_bucket', 'pickup_scheduled', 'picked_up'].includes(item.status));
  const partnerGroups = [...new Set(writableRows.map((item) => item.retailerId))];
  const closeEditor = () => {
    if (busy) return;
    setEditor(false); setParams({}, { replace: true }); setError('');
  };
  const run = async (work: () => Promise<unknown>, message: string, finish?: () => void) => {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try { await work(); finish?.(); setNotice(message); setRevision((previous) => previous + 1); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not update returns.'); }
    finally { setBusy(false); }
  };
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedBatch) return;
    const values = new FormData(event.currentTarget);
    void run(() => api('/items', { method: 'POST', body: { wholesalerId: values.get('wholesalerId'), productId, batchId: batchId || undefined,
      quantityBaseUnits: Number(values.get('quantity')), unitPrice: Number(values.get('unitPrice')), reason: values.get('reason'), batchMonth: month } }),
    'Item moved into the return bucket.', () => { setEditor(false); setParams({}, { replace: true }); });
  };
  const editStatus = (items: Item[], status: 'pickup_scheduled' | 'picked_up') => {
    void run(() => api('/bucket/status', { method: 'PATCH', body: { itemIds: items.map((item) => item.id), status } }),
      status === 'pickup_scheduled' ? 'Monthly pickup scheduled.' : 'Returns marked picked up.');
  };
  const settleValue = (settling ?? []).reduce((sum, item) => sum + Math.round(Number(item.totalValue) * 100), 0) / 100;

  return <div className="space-y-5 text-base text-slate-900">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-bold">{t('Monthly Return Bucket')}</h1>
      {canAdd && <button type="button" className={primary} onClick={() => { setSupplierId(''); setProductId(''); setBatchId(''); setUnitPrice(null); setEditor(true); }}>
        {t('Add an item to returns')}
      </button>}
    </header>
    <div className="grid gap-3 sm:grid-cols-2">
      <label>{t("Month")}<input type="month" value={month} className={control} onChange={(event) => { if (event.target.value) setMonth(event.target.value); }} /></label>
      <label>{t("Partner")}<select value={partner} className={control} onChange={(event) => setPartner(event.target.value)}>
        <option value="">{t("All partners")}</option>
        {options?.partners.filter((entry, index, all) => all.findIndex((other) => other.id === entry.id) === index)
          .map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select></label>
    </div>
    <div className="grid gap-3 sm:grid-cols-3">
      {[['Open Return Value', cash(totals.open)], ['Pickup Scheduled', totals.scheduled], ['Settled in Khata', cash(totals.settled)]].map(([label, value]) =>
        <div key={label} className="rounded-xl border border-slate-200 bg-white p-4"><p>{label}</p><strong className="text-2xl">{value}</strong></div>)}
    </div>
    {error && !editor && !settling && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-rose-900">{error}</p>}
    {notice && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-emerald-900">{notice}</p>}
    {!loading && partnerGroups.map((id) => {
      const rows = writableRows.filter((item) => item.retailerId === id);
      const open = rows.filter((item) => item.status === 'open_in_bucket').slice(0, 200);
      const scheduled = rows.filter((item) => item.status === 'pickup_scheduled').slice(0, 200);
      return <section key={id} className="space-y-2 rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="font-bold">{options?.partners.find((entry) => entry.id === id)?.name ?? 'Buyer'}</h2>
        <div className="flex flex-wrap gap-2">
          {open.length > 0 && hasPermission('delivery.manage') && <button type="button" className={neutral} disabled={busy}
            onClick={() => editStatus(open, 'pickup_scheduled')}>{t('Schedule Monthly Pickup')} ({open.length})</button>}
          {scheduled.length > 0 && hasPermission('delivery.manage') && <button type="button" className={neutral} disabled={busy}
            onClick={() => editStatus(scheduled, 'picked_up')}>{t('Mark Picked Up')} ({scheduled.length})</button>}
          {(hasPermission('ledger.manage') || hasPermission('credit.manage')) && <button type="button"
            className={button + ' bg-emerald-700 text-white'} disabled={busy} onClick={() => {
              settlementKey.current = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
              setError(''); setSettling(rows.slice(0, 200));
            }}>{t('Settle Monthly Bucket in Khata')}</button>}
        </div>
      </section>;
    })}
    {loading ? <p>{t('Loading returns…')}</p> : bucket.items.length === 0 ? <p className="rounded-xl bg-white p-6">{t('No returns recorded for this month.')}</p> :
      <ul className="space-y-2">
        {bucket.items.map((item) => <li key={item.id} className="flex flex-wrap justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
          <div><p className="font-bold">{item.product.productName} · {item.quantityBaseUnits} pieces</p>
            <p className="text-slate-600">{reasons[item.reason]}{item.batchNumber && ` · Batch ${item.batchNumber}`}</p></div>
          <div><p className="font-semibold">{cash(item.totalValue)}</p>
            <p>{item.creditNoteId ? 'Credited at delivery · pickup tracking only' : statuses[item.status]}</p></div>
        </li>)}
      </ul>}
    {editor && canAdd && <ModalBackdrop onClose={closeEditor} className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <form data-modal-regions data-modal-card onSubmit={add} className="max-h-[90dvh] w-full max-w-lg space-y-3 overflow-auto rounded-2xl bg-white p-5">
        <h2 data-modal-header className="text-xl font-bold">{t('Add an item to returns')}</h2>
<div data-modal-body>
        <label>{t("Supplier")}<select name="wholesalerId" value={supplierId} required className={control} onChange={(event) => { setSupplierId(event.target.value); setProductId(''); setBatchId(''); setUnitPrice(null); }}>
          <option value="">{t("Choose a paired supplier")}</option>{options?.partners.filter((entry) => entry.isSupplier)
            .map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select></label>
        {supplierId && !products.length && <p role="status">{t("No returnable stock available from this supplier")}</p>}
        <label>{t("Product")}<select value={productId} required disabled={!supplierId || !products.length} className={control} onChange={(event) => {
          setProductId(event.target.value); setBatchId(''); setUnitPrice(null);
        }}>
          <option value="">{t("Choose a product")}</option>{products.map((item) =>
            <option key={item.productId} value={item.productId}>{item.product.productName} · {item.currentStock} pieces</option>)}
        </select></label>
        <label>{t("Batch")}<select value={batchId} required disabled={!productId || !batches.length} className={control} onChange={(event) => { setBatchId(event.target.value); setUnitPrice(null); }}>
          <option value="">{t("Batch")}</option>{batches.map((entry) =>
            <option key={entry.id} value={entry.id}>{entry.batchNumber} · {entry.expiryDate?.slice(0, 10) || "—"} · {entry.remainingBaseQty} pcs</option>)}
        </select></label>
        <label>{t("Reason")}<select name="reason" required defaultValue="near_expiry" className={control}>
          {Object.entries(reasons).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label>{t("Base pieces")}<input name="quantity" required min="1" max={selectedBatch?.remainingBaseQty} step="1" type="number" inputMode="numeric" className={control} /></label>
          <label>{t("Value per piece (₹)")}<input name="unitPrice" required min="0" step="0.01" type="number" inputMode="decimal"
            value={unitPrice ?? defaultPrice} onChange={(event) => setUnitPrice(event.target.value)} className={control} /></label>
        </div>
        {error && <p role="alert" className="text-rose-800">{error}</p>}
        </div>
<div data-modal-footer className="flex gap-2"><button type="button" className={neutral} onClick={closeEditor}>{t('Close')}</button>
          <button type="submit" disabled={busy || !selectedBatch} className={primary}>{busy ? t('Saving…') : t('Move to Return Bucket')}</button></div>
      </form>
    </ModalBackdrop>}
    {settling && <ModalBackdrop onClose={() => { if (!busy) setSettling(undefined); }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <section data-modal-regions data-modal-card className="w-full max-w-md space-y-4 rounded-2xl bg-white p-5">
        <h2 data-modal-header className="text-xl font-bold">{t('Confirm Khata Credit')}</h2>
<div data-modal-body>
        <p>{t('Credit {amount} for {count} return lines?', { amount: cash(settleValue), count: settling.length })}</p>
        {error && <p role="alert" className="text-rose-800">{error}</p>}
        </div>
<div data-modal-footer className="flex gap-2"><button type="button" className={neutral} disabled={busy} onClick={() => setSettling(undefined)}>{t('Go back')}</button>
          <button type="button" className={button + ' bg-emerald-700 text-white'} disabled={busy}
            onClick={() => void run(() => api('/bucket/settle', { method: 'POST', body: { retailerId: settling[0].retailerId,
              itemIds: settling.map((item) => item.id), idempotencyKey: settlementKey.current } }), 'Return credit posted to Khata.', () => setSettling(undefined))}>
            {busy ? t('Posting…') : t('Credit {amount}', { amount: cash(settleValue) })}
          </button></div>
      </section>
    </ModalBackdrop>}
  </div>;
}
