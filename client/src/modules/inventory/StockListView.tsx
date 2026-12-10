import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Package, Plus, Search, ShoppingCart, SlidersHorizontal } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { formatBaseUnitsAsTiers, StockListItem } from './inventoryService';
import { BatchExpiryPill, UnitBatchProduct } from './UnitBatchModal';

type StockFilter = 'all' | 'in' | 'expiry';

function isExpiringSoon(item: StockListItem) {
  return item.daysUntilExpiry !== null && item.daysUntilExpiry >= 0 && item.daysUntilExpiry <= 60;
}

interface StockListViewProps {
  items: StockListItem[];
  loading: boolean;
  error: string | null;
  canManage: boolean;
  canOrder: boolean;
  onRetry: () => void;
  onAddToCart: (item: StockListItem) => Promise<string>;
  onOpenBatch: (product: UnitBatchProduct) => void;
  onEditThreshold: (item: StockListItem) => void;
}

const statusTone: Record<StockListItem['stockStatus'], string> = {
  OUT_OF_STOCK: 'border-rose-200 bg-rose-50 text-rose-800',
  LOW_STOCK: 'border-amber-200 bg-amber-50 text-amber-900',
  IN_STOCK: 'border-emerald-200 bg-emerald-50 text-emerald-800',
};

export function StockListView({
  items,
  loading,
  error,
  canManage,
  canOrder,
  onRetry,
  onAddToCart,
  onOpenBatch,
  onEditThreshold,
}: StockListViewProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<StockFilter>('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');

  const counts = useMemo(() => ({
    all: items.length,
    in: items.filter((item) => item.stockStatus === 'IN_STOCK').length,
    expiry: items.filter(isExpiringSoon).length,
  }), [items]);

  const filtered = useMemo(() => {
    const search = query.trim().toLowerCase();
    return items.filter((item) => {
      if (filter === 'in' && item.stockStatus !== 'IN_STOCK') return false;
      if (filter === 'expiry' && !isExpiringSoon(item)) return false;
      if (!search) return true;
      return item.productName.toLowerCase().includes(search) ||
        (item.brandName?.toLowerCase().includes(search) ?? false) ||
        item.barcode.toLowerCase().includes(search) ||
        item.unitTiers.some((tier) => tier.barcode?.toLowerCase().includes(search));
    });
  }, [filter, items, query]);

  const addToCart = async (item: StockListItem) => {
    if (busyId) return;
    setBusyId(item.productId);
    setNotice('');
    setActionError('');
    try {
      setNotice(await onAddToCart(item));
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : t('Could not add this item to the cart.'));
    } finally {
      setBusyId(null);
    }
  };

  const filterChips: { key: StockFilter; label: string; count: number }[] = [
    { key: 'all', label: t('All'), count: counts.all },
    { key: 'in', label: t('In Stock'), count: counts.in },
    { key: 'expiry', label: t('Expiring Soon'), count: counts.expiry },
  ];

  return (
    <div className="space-y-4">
      {notice && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-base text-emerald-900">{notice}</p>}
      {actionError && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-base text-rose-800">{actionError}</p>}
      <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-2 shadow-sm md:flex-row md:items-center md:justify-between">
        <div className="relative w-full md:max-w-md">
          <label htmlFor="stock-search" className="mb-1 block px-1 text-sm font-semibold text-slate-700">
            {t('Search stock by name, brand, or barcode')}
          </label>
          <div className="relative">
            <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              id="stock-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('Search stock by name, brand, or barcode')}
              className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-9 pr-4 text-base text-slate-900 placeholder-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 md:justify-end">
          {filterChips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              onClick={() => setFilter(chip.key)}
              className={`min-h-10 rounded-lg px-3 text-sm font-semibold transition ${
                filter === chip.key ? 'bg-blue-700 text-white shadow-sm' : 'border border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}
            >
              {chip.label} ({chip.count})
            </button>
          ))}
        </div>
      </div>

      {loading && <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-base text-slate-500">{t('Loading stock…')}</div>}
      {!loading && error && (
        <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-center">
          <p className="text-base font-semibold text-rose-800">{t('Could not load stock.')}</p>
          <p className="mt-1 text-sm text-rose-700">{error}</p>
          <button type="button" onClick={onRetry} className="mt-3 min-h-10 rounded-lg bg-blue-700 px-4 text-sm font-semibold text-white hover:bg-blue-800">{t('Try again')}</button>
        </div>
      )}
      {!loading && !error && filtered.length === 0 && (
        <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center">
          <Package className="mx-auto mb-3 h-8 w-8 text-slate-400" />
          <p className="text-base font-semibold text-slate-800">{items.length ? t('No products found.') : t('No stock items yet.')}</p>
          {items.length ? <button type="button" onClick={() => { setQuery(''); setFilter('all'); }} className="mt-3 min-h-10 rounded-lg border border-slate-200 px-4 text-sm font-semibold text-slate-700 hover:bg-slate-50">{t('Show all stock')}</button> : null}
        </div>
      )}

      {!loading && !error && filtered.length > 0 && (
        <div className="space-y-3">
          {filtered.map((item) => {
            const batch = item.nearestBatch;
            const stockText = item.unitTiers.length
              ? formatBaseUnitsAsTiers(item.currentStock, item.unitTiers)
              : `${item.currentStock} ${item.unitOfMeasure}`;
            return (
              <article key={item.productId} className="grid gap-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      {item.brandName && <p className="text-sm font-medium text-slate-500">{item.brandName}</p>}
                      <h3 className="break-words text-lg font-bold leading-snug text-slate-900">{item.productName}</h3>
                    </div>
                    <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-sm font-bold ${statusTone[item.stockStatus]}`}>
                      {item.stockStatus === 'OUT_OF_STOCK' ? <AlertTriangle className="h-3.5 w-3.5" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                      {t(item.stockStatus === 'OUT_OF_STOCK' ? 'Out of Stock' : item.stockStatus === 'LOW_STOCK' ? 'Low Stock' : 'In Stock')}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-600">
                    {item.barcode && <span className="font-mono">{t('Barcode')}: {item.barcode}</span>}
                    {canManage && <span>{t('Cost Price (₹)')}: ₹{item.costPrice.toLocaleString('en-IN')}</span>}
                    <span>{t('Selling Price (₹)')}: ₹{item.sellingPrice.toLocaleString('en-IN')}</span>
                  </div>
                  <div className="grid gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm sm:grid-cols-2">
                    <div>
                      <p className="font-medium text-slate-500">{t('Current Stock')}</p>
                      <p className="text-base font-bold text-slate-900">{stockText}</p>
                    </div>
                    <div>
                      <p className="font-medium text-slate-500">{t('Low Stock Threshold')}</p>
                      <p className="text-base font-bold text-slate-900">{item.lowStockThreshold} {item.unitOfMeasure}</p>
                    </div>
                    <div>
                      <p className="font-medium text-slate-500">{t('Batch')}</p>
                      <p className="text-base font-semibold text-slate-900">{batch?.batchNumber ?? t('No batch yet')}</p>
                    </div>
                    <div>
                      <p className="font-medium text-slate-500">{t('Nearest Expiry')}</p>
                      <div className="mt-1">{batch ? <BatchExpiryPill batch={batch} /> : <span className="text-sm text-slate-500">{t('No expiry date')}</span>}</div>
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap content-start items-start gap-2 sm:flex-col sm:items-stretch">
                  {canOrder && (
                    <button type="button" disabled={busyId === item.productId} onClick={() => void addToCart(item)}
                      className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-blue-700 px-4 text-base font-semibold text-white hover:bg-blue-800 disabled:opacity-50">
                      <ShoppingCart className="h-4 w-4" /> {busyId === item.productId ? t('Adding…') : t('Order More')}
                    </button>
                  )}
                  {canManage && (
                    <>
                      <button type="button" onClick={() => onOpenBatch({ productId: item.productId, productName: item.productName, baseName: item.unitOfMeasure })}
                        className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl border border-blue-200 px-4 text-base font-semibold text-blue-800 hover:bg-blue-50">
                        <Plus className="h-4 w-4" /> {t('Add Stock / Batch')}
                      </button>
                      <button type="button" onClick={() => onEditThreshold(item)}
                        className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl border border-slate-200 px-4 text-base font-semibold text-slate-700 hover:bg-slate-50">
                        <SlidersHorizontal className="h-4 w-4" /> {t('Adjust Threshold')}
                      </button>
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
