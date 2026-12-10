import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { useRole } from '../../context/RoleContext';
import { useI18n } from '../../i18n/I18nContext';
import { ModalBackdrop } from '../../components/ui/DismissOnOutsideClick';
import {
  ExpiryStatus, formatBaseUnitsAsTiers, InventoryService, ProductUnitTier, StockBatch, UnitTierInput,
} from './inventoryService';

export type UnitBatchMode = 'packing' | 'batch';
export type UnitBatchProduct = { productId: string; productName: string; baseName?: string };

const field = 'mt-1 block min-h-12 w-full rounded-lg border border-slate-300 bg-white px-3 text-base text-slate-900';
export const inventoryAction = 'min-h-12 rounded-lg border border-blue-200 px-3 text-base font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50';
const activeTab = 'min-h-12 rounded-lg bg-blue-700 px-2 text-base font-semibold text-white';
const inactiveTab = 'min-h-12 rounded-lg px-2 text-base font-semibold text-slate-800 hover:bg-white';
const singleNames = ['Piece', 'Pouch', 'Bottle', 'Packet', 'Kg', 'Tin', 'Box'] as const;
const packNames = ['Peti', 'Box', 'Dozen', 'Carton'] as const;

type PackingRow = {
  key: string; tierName: string; factor: string; price: string; barcode: string; showBarcode: boolean;
  retailPrice: number | null; wholesalePrice: number | null;
};

function makePackingRows(tiers: ProductUnitTier[], baseName: string | undefined, retailer: boolean): PackingRow[] {
  const blankBase: PackingRow = { key: 'base', tierName: baseName || 'Piece', factor: '1', price: '', barcode: '', showBarcode: false, wholesalePrice: null, retailPrice: null };
  const rows = [...tiers].sort((first, second) => Number(second.isBaseUnit) - Number(first.isBaseUnit) || first.tierLevel - second.tierLevel).map((tier) => {
    const price = retailer ? tier.retailPrice : tier.wholesalePrice;
    return {
      key: tier.id, tierName: tier.tierName, factor: String(tier.conversionFactor), price: price == null ? '' : String(price),
      barcode: tier.barcode ?? '', showBarcode: !!tier.barcode,
      wholesalePrice: tier.wholesalePrice == null ? null : Number(tier.wholesalePrice),
      retailPrice: tier.retailPrice == null ? null : Number(tier.retailPrice),
    };
  });
  return tiers.some((tier) => tier.isBaseUnit) ? rows : [blankBase, ...rows];
}

const expiryPills: Record<ExpiryStatus, { label: import('../../i18n/types').TranslationKey; tone: string }> = {
  EXPIRED: { label: 'Expired', tone: 'bg-rose-100 text-rose-800' },
  CRITICAL_15D: { label: 'Expires within 15 days', tone: 'bg-rose-100 text-rose-800' },
  WARNING_30D: { label: 'Expires within 30 days', tone: 'bg-amber-100 text-amber-900' },
  FRESH: { label: 'Fresh', tone: 'bg-emerald-100 text-emerald-800' },
};

export function BatchExpiryPill({ batch }: { batch: StockBatch }) {
  const { t } = useI18n();
  const status = expiryPills[batch.expiryStatus];
  return <span className={`inline-flex rounded-full px-2.5 py-1 text-sm font-medium ${status.tone}`}>
    {t(batch.expiryDate ? status.label : 'No expiry date')}
  </span>;
}

function optionalNumber(value: FormDataEntryValue | null) {
  return value === null || value === '' ? undefined : Number(value);
}

export function UnitBatchModal({ product, initialMode, onClose, onSaved }: {
  product: UnitBatchProduct;
  initialMode: UnitBatchMode;
  onClose: () => void;
  onSaved: () => void;
}) {
  const titleId = useId();
  const { t } = useI18n();
  const { role } = useRole();
  const isRetailer = role === 'retailer';
  const priceLabel = t(isRetailer ? 'Selling Price (₹)' : 'Wholesale Rate (₹)');
  const nextPackId = useRef(0);
  const [draft, setDraft] = useState<PackingRow[]>([]);

  function resetPacking(next: ProductUnitTier[]) {
    setDraft(makePackingRows(next, product.baseName, isRetailer));
  }
  const [mode, setMode] = useState(initialMode);
  const [tiers, setTiers] = useState<ProductUnitTier[]>([]);
  const [batches, setBatches] = useState<StockBatch[]>([]);
  const [tierId, setTierId] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    Promise.all([
      InventoryService.getProductUnitTiers(product.productId, controller.signal),
      InventoryService.getProductBatches(product.productId, controller.signal),
    ]).then(([unitTiers, stockBatches]) => {
      if (controller.signal.aborted) return;
      setTiers(unitTiers);
      resetPacking(unitTiers);
      setBatches(stockBatches);
      setTierId(unitTiers.find((tier) => tier.isBaseUnit)?.id ?? '');
      setLoading(false);
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return;
      setError(failure instanceof Error ? failure.message : t('Could not load packing units and batches.'));
    });
    return () => controller.abort();
  }, [product.productId, product.baseName, isRetailer, loadAttempt]);

  const unit = draft[0]?.tierName.trim() || product.baseName || t('Piece');
  const baseUnits = Number(quantity) * (tiers.find((tier) => tier.id === tierId)?.conversionFactor ?? 1);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || loading) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    setError('');
    setFeedback('');
    setSaving(true);
    try {
      if (mode === 'packing') {
        const entries: UnitTierInput[] = draft.map((row, index) => {
          const tierName = row.tierName.trim();
          const factor = Number(row.factor);
          if (!tierName || (index > 0 && (!Number.isSafeInteger(factor) || factor < 2))) {
            throw new Error(t('Enter both a name and a quantity for each pack.'));
          }
          const price = row.price === '' ? null : Number(row.price);
          return {
            tierName, tierLevel: index, isBaseUnit: index === 0, conversionFactor: index === 0 ? 1 : factor,
            barcode: row.barcode.trim() || null, wholesalePrice: isRetailer ? row.wholesalePrice : price,
            retailPrice: isRetailer ? price : row.retailPrice,
          };
        });
        const savedTiers = await InventoryService.saveProductUnitTiers(product.productId, entries);
        setTiers(savedTiers);
        resetPacking(savedTiers);
        setTierId(savedTiers.find((tier) => tier.isBaseUnit)?.id ?? '');
        setFeedback(t('Packing units saved.'));
      } else {
        const savedBatch = await InventoryService.addStockBatch(product.productId, {
          unitTierId: tierId || undefined,
          quantity: Number(quantity),
          batchNumber: String(values.get('batchNumber') ?? '').trim(),
          expiryDate: String(values.get('expiryDate') || '') || undefined,
          mrp: optionalNumber(values.get('mrp')),
          costPrice: optionalNumber(values.get('costPrice')),
        });
        form.reset();
        setQuantity('1');
        setBatches((previous) => [...previous, savedBatch].sort((a, b) =>
          (a.expiryDate ?? '9999').localeCompare(b.expiryDate ?? '9999'),
        ));
        setFeedback(t('Stock batch added.'));
      }
      onSaved();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('Could not save inventory.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalBackdrop onClose={() => { if (!saving) onClose(); }} className="fixed inset-0 z-50 grid place-items-center bg-slate-950/40 p-3">
      <section data-modal-regions data-modal-card role="dialog" aria-modal="true" aria-labelledby={titleId} className="max-h-[92dvh] w-full max-w-lg space-y-4 overflow-y-auto rounded-2xl bg-white p-4 text-base text-slate-900 shadow-xl sm:p-6">
        <header data-modal-header className="flex items-start justify-between gap-3">
          <div>
            <h2 id={titleId} className="text-xl font-bold">{t(mode === 'packing' ? 'Units & Packing' : 'Add Stock Batch')}</h2>
            <p className="text-slate-600">{product.productName}</p>
          </div>
          <button type="button" onClick={onClose} disabled={saving} className={inventoryAction}>{t('Close')}</button>
        </header>
<div data-modal-body>
        </div>
<div data-modal-footer className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1">
          <button type="button" aria-pressed={mode === 'packing'} disabled={saving} onClick={() => { setMode('packing'); setFeedback(''); }} className={mode === 'packing' ? activeTab : inactiveTab}>{t('Packing Units')}</button>
          <button type="button" aria-pressed={mode === 'batch'} disabled={saving} onClick={() => { setMode('batch'); setFeedback(''); }} className={mode === 'batch' ? activeTab : inactiveTab}>{t('Add Stock Batch')}</button>
        </div>
        {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-rose-800">{error}</p>}
        {feedback && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-emerald-800">{feedback}</p>}
        {loading ? error
          ? <button type="button" className={inventoryAction} onClick={() => setLoadAttempt((attempt) => attempt + 1)}>{t('Try again')}</button>
          : <p role="status" className="text-slate-600">{t('Loading stock details…')}</p>
          : <form key={mode} onSubmit={save} className="space-y-4">
            <fieldset disabled={saving} className="space-y-4">
              {mode === 'packing' ? <>
                {draft.map((row, index) => {
                  const base = index === 0;
                  const change = (patch: Partial<PackingRow>) => setDraft((current) =>
                    current.map((entry, rowIndex) => index === rowIndex ? { ...entry, ...patch } : entry));
                  const count = Number(row.factor);
                  return <div key={row.key} className="space-y-3 rounded-xl border border-slate-200 p-3">
                    {!base && <button type="button" onClick={() => setDraft((current) => current.filter((entry) => entry.key !== row.key))}
                      className="min-h-10 font-semibold text-rose-700">{t('Remove pack')}</button>}
                    <div className={base ? '' : 'grid grid-cols-2 gap-2'}>
                      <label className="min-w-0">{t(base ? 'Smallest unit you sell' : 'Pack name')}
                        <input className={field} required maxLength={60} value={row.tierName} onChange={(event) => change({ tierName: event.target.value })} />
                      </label>
                      {!base && <label className="min-w-0">{t('How many in one pack?')}
                        <input className={field} type="number" inputMode="numeric" required min={2} step={1} value={row.factor} onChange={(event) => change({ factor: event.target.value })} />
                      </label>}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {(base ? singleNames : packNames).map((name) => <button key={name} type="button" aria-pressed={row.tierName === t(name)}
                        onClick={() => change({ tierName: t(name) })} className={`min-h-10 rounded-full border px-3 font-medium ${row.tierName === t(name) ? 'border-blue-300 bg-blue-50 text-blue-800' : 'border-slate-200 text-slate-800 hover:bg-slate-50'}`}>
                        {t(name)}
                      </button>)}
                    </div>
                    <label className="block">{priceLabel}
                      <input className={field} type="number" inputMode="decimal" min={0} step="0.01" value={row.price} onChange={(event) => change({ price: event.target.value })} />
                    </label>
                    {!base && row.tierName.trim() && count > 1 && <p aria-live="polite" className="rounded-lg bg-emerald-50 p-2 font-medium tabular-nums text-emerald-900">
                      {t('1 {pack} = {count} × {unit}', { pack: row.tierName, count, unit })}
                      {row.price !== '' && ` · ${t('₹{price} per {unit}', { price: (Number(row.price) / count).toFixed(2), unit })}`}
                      {` · ${t('Uses {count} from stock', { count })}`}
                    </p>}
                    {row.showBarcode ? <label className="block">{t('Barcode')}
                      <input className={field} maxLength={128} value={row.barcode} onChange={(event) => change({ barcode: event.target.value })} />
                    </label> : <button type="button" className={inventoryAction} onClick={() => change({ showBarcode: true })}>
                      {t(base ? '+ Add Single-Item Barcode' : '+ Pack Barcode')}
                    </button>}
                  </div>;
                })}
                {draft.length < 3 && <button type="button" className={inventoryAction} onClick={() => setDraft((current) => [...current,
                  { key: `new-pack-${++nextPackId.current}`, tierName: '', factor: '', price: '', barcode: '', showBarcode: false, wholesalePrice: null, retailPrice: null },
                ])}>{t('+ Add Bigger Pack (Peti / Box / Dozen)')}</button>}
              </> : <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label>{t('Packing unit')} <select className={field} value={tierId} onChange={(event) => setTierId(event.target.value)}>
                    {!tiers.length && <option value="">{product.baseName || 'Piece'}</option>}
                    {tiers.map((tier) => <option key={tier.id} value={tier.id}>{tier.tierName}</option>)}
                  </select></label>
                  <label>{t('Quantity')} <input type="number" inputMode="numeric" min="1" step="1" required className={field} value={quantity} onChange={(event) => setQuantity(event.target.value)} /></label>
                </div>
                <p aria-live="polite" className="font-semibold text-slate-700">{t('{count} × {unit}', { count: baseUnits.toLocaleString('en-IN'), unit })}</p>
                <label className="block">{t('Batch number')} <input name="batchNumber" required className={field} /></label>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label>{t('MRP per base unit (₹)')} <input name="mrp" type="number" inputMode="decimal" min="0" step="0.01" className={field} /></label>
                  <label>{t('Cost per selected unit (₹)')} <input name="costPrice" type="number" inputMode="decimal" min="0" step="0.01" className={field} /></label>
                </div>
                <label className="block">{t('Expiry date')} <input name="expiryDate" type="date" className={field} /></label>
              </>}
            </fieldset>
            <button type="submit" disabled={saving} className="min-h-12 w-full rounded-lg bg-blue-700 px-4 text-base font-semibold text-white hover:bg-blue-800 disabled:opacity-50">
              {t(saving ? 'Saving…' : mode === 'packing' ? 'Save Packing Units' : 'Add Batch to Stock')}
            </button>
          </form>}
        {mode === 'batch' && !loading && <section className="space-y-2">
          <h3 className="font-semibold">{t('Available Batches')}</h3>
          {!batches.length && <p className="text-slate-600">{t('No batches with stock.')}</p>}
          {batches.map((batch) => <div key={batch.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 p-3">
            <div><p className="font-semibold">{batch.batchNumber}</p><p className="text-slate-600">{formatBaseUnitsAsTiers(batch.remainingBaseQty, tiers)}</p>
              {batch.expiryDate && <p className="text-slate-600">{t('Expiry date')} {batch.expiryDate.slice(0, 10)}</p>}</div>
            <BatchExpiryPill batch={batch} />
          </div>)}
        </section>}
      </section>
    </ModalBackdrop>
  );
}
