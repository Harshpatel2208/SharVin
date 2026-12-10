import { notifyCartUpdated } from '../cart/useCartCounts';
import { useI18n } from '../../i18n/I18nContext';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import React, { useState, useMemo, useEffect, useRef } from 'react';
import { 
  AlertTriangle, 
  Zap,
  ShoppingCart,
  CheckCircle2,
  Search,
  SlidersHorizontal,
  Package,
  ShieldCheck,
  X,
  Plus,
  Minus,
  Sparkles
} from 'lucide-react';
import { LowStockItem, ReorderPrediction } from './types';
import { formatBaseUnitsAsTiers, InventoryService, ProductUnitTier, StockBatch, StockListItem, StockProduct } from './inventoryService';
import { BatchExpiryPill, inventoryAction, UnitBatchModal, UnitBatchMode, UnitBatchProduct } from './UnitBatchModal';
import { StockListView } from './StockListView';
import { GlobalBarcodeScanner } from '../../components/scanner/GlobalBarcodeScanner';
import { useRole } from '../../context/RoleContext';
import { hasRealSalesVelocity, ReorderAlertSummary, ReorderPredictorCard, SmartReorderAction } from './ReorderPredictorCard';
import { autoDraftStock, networkRequest, type SupplierChoice } from '../wholesaler/networkApi';
import type { WholesaleSupplierCart } from '../cart/types';
import { WholesaleCartView } from '../cart/WholesaleCartView';
import { ModalBackdrop } from '../../components/ui/DismissOnOutsideClick';

type SmartLowStockItem = LowStockItem & {
  prediction?: ReorderPrediction;
};

type ThresholdItem = Pick<LowStockItem, 'productId' | 'productName' | 'unitOfMeasure' | 'currentStock' | 'lowStockThreshold' | 'reorderQuantity' | 'recommendedRestockQuantity'>;
type WorkspaceTab = 'stock' | 'alerts' | 'cart';
type AlertFilter = 'all' | 'out' | 'low';

function BatchStockDetails({ item, revision }: { item: SmartLowStockItem; revision: number }) {
  const { t } = useI18n();
  const { user, hasPermission } = useRole();
  const target = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [details, setDetails] = useState<{ tiers: ProductUnitTier[]; nearest?: StockBatch }>();
  useEffect(() => {
    const node = target.current;
    if (!node || visible) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setVisible(true);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    Promise.all([
      InventoryService.getProductUnitTiers(item.productId, controller.signal),
      InventoryService.getProductBatches(item.productId, controller.signal),
    ]).then(([tiers, lots]) => {
      if (controller.signal.aborted) return;
      const nearest = lots.find((lot) => lot.expiryDate && lot.expiryStatus !== 'EXPIRED')
        ?? lots.find((lot) => lot.expiryDate);
      setDetails({ tiers, nearest });
    }).catch(() => { if (!controller.signal.aborted) setDetails(undefined); });
    return () => controller.abort();
  }, [item.productId, visible, revision]);
  return <div ref={target} className="flex min-h-px flex-wrap items-center gap-2">
    {!!details?.tiers.length && <span className="text-base font-semibold text-slate-800">{formatBaseUnitsAsTiers(item.currentStock, details.tiers)}</span>}
    {details?.nearest && <BatchExpiryPill batch={details.nearest} />}
    {user?.canBuy && (hasPermission('inventory.manage') || hasPermission('delivery.manage')) &&
      details?.nearest && ['CRITICAL_15D', 'WARNING_30D'].includes(details.nearest.expiryStatus) &&
      <Link to={`/returns?productId=${encodeURIComponent(item.productId)}&batchId=${encodeURIComponent(details.nearest.id)}`}
        className="inline-flex min-h-12 items-center rounded-xl border border-amber-300 bg-amber-50 px-3 text-base font-semibold text-amber-950">
        {t("Move to Return Bucket")}
      </Link>}
  </div>;
}

function ManualStockModal({ onClose, onSaved, onOpenBatch }: {
  onClose: () => void;
  onSaved: () => void;
  onOpenBatch: (product: UnitBatchProduct, mode: UnitBatchMode) => void;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<'add' | 'update'>('add');
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<StockProduct[]>([]);
  const [selected, setSelected] = useState<StockProduct | null>(null);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const searchTerm = query.trim();
  const fieldClass = 'mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900';

  useEffect(() => {
    if (mode !== 'update' || !searchTerm || selected) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const products = await InventoryService.findStockProducts(searchTerm, controller.signal);
        if (!controller.signal.aborted) setMatches(products);
      } catch (error) {
        if (!controller.signal.aborted) {
          setError(error instanceof Error ? error.message : 'Could not search inventory.');
        }
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [mode, searchTerm, selected]);

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || (mode === 'update' && !selected)) return;
    const form = new FormData(event.currentTarget);
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const addOpeningBatch = submitter?.value === 'opening-batch';
    const productName = String(form.get('productName') ?? '').trim();
    if (!productName) {
      setError('Enter a product name.');
      return;
    }
    const values = {
      currentStock: Number(form.get('currentStock')),
      costPrice: Number(form.get('costPrice')),
      sellingPrice: Number(form.get('sellingPrice')),
      lowStockThreshold: Number(form.get('lowStockThreshold')),
    };
    setError('');
    setSaving(true);
    try {
      if (selected) {
        await InventoryService.updateStockProduct(selected, values);
      } else {
        const barcode = String(form.get('barcode') ?? '').trim();
        const product = await InventoryService.addStockProduct({
          ...values, currentStock: addOpeningBatch ? 0 : values.currentStock, productName, barcode: barcode || undefined,
        });
        if (addOpeningBatch) {
          onOpenBatch({ productId: product.productId, productName }, 'batch');
          return;
        }
      }
      onSaved();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save stock.');
      setSaving(false);
    }
  };

  return (
    <ModalBackdrop onClose={() => { if (!saving) onClose(); }} className="fixed inset-0 z-50 grid place-items-center bg-slate-950/40 p-4">
      <section data-modal-card role="dialog" aria-modal="true" aria-labelledby="manual-stock-title" className="max-h-[90dvh] w-full max-w-lg space-y-4 overflow-y-auto rounded-2xl bg-white p-5 shadow-xl">
        <div data-modal-header className="flex items-center justify-between gap-3">
          <h2 id="manual-stock-title" className="text-lg font-bold text-slate-900">{t("Add Stock / Batch")}</h2>
          <button type="button" onClick={onClose} disabled={saving} aria-label={t("Close stock entry")} className="rounded-lg p-2 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        <label className="block text-sm font-medium text-slate-700">
          {t("Stock entry type")}
          <select className={fieldClass} value={mode} disabled={saving} onChange={(event) => {
            setMode(event.target.value === 'update' ? 'update' : 'add');
            setQuery('');
            setSelected(null);
            setMatches([]);
            setSearching(false);
            setError('');
          }}>
            <option value="add">{t("Add a new product")}</option>
            <option value="update">{t("Update existing stock")}</option>
          </select>
        </label>
        {mode === 'update' && (
          <div className="space-y-2">
            <label className="block text-sm font-medium text-slate-700">
              {t("Find an inventory product")}
              <input className={fieldClass} type="search" value={query} disabled={saving} onChange={(event) => {
                if (event.target.value.trim() !== searchTerm || selected) {
                  setMatches([]);
                  setSearching(!!event.target.value.trim());
                }
                setQuery(event.target.value);
                setSelected(null);
                setError('');
              }} placeholder={t("Product name or barcode")} />
            </label>
            {!selected && searchTerm && (
              searching ? <p role="status" className="text-sm text-slate-500">{t("Searching…")}</p> : matches.length ? (
                <ul className="max-h-40 overflow-y-auto rounded-lg border border-slate-200">
                  {matches.map((product) => (
                    <li key={product.productId}>
                      <button type="button" className="w-full border-b border-slate-100 px-3 py-2 text-left text-sm hover:bg-slate-50"
                        onClick={() => { setSelected(product); setError(''); }}>
                        {product.productName}{product.barcode && <span className="ml-2 text-slate-500">{product.barcode}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : !error && <p className="text-sm text-slate-500">{t("No matching products in your inventory.")}</p>
            )}
          </div>
        )}
        {selected && <div className="flex flex-wrap gap-2">
          <button type="button" className={inventoryAction} disabled={saving} onClick={() => onOpenBatch(selected, 'batch')}>{t("Add Stock / Batch")}</button>
          <button type="button" className={inventoryAction} disabled={saving} onClick={() => onOpenBatch(selected, 'packing')}>{t("Edit Packing Units")}</button>
        </div>}
        {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{error}</p>}
        {(mode === 'add' || selected) && (
          <form key={selected?.productId ?? 'new'} onSubmit={save}>
            <fieldset disabled={saving} className="grid gap-3 sm:grid-cols-2">
              <label className="text-sm font-medium text-slate-700">{t("Product Name")}
                <input name="productName" className={fieldClass} required defaultValue={selected?.productName} readOnly={mode === 'update'} />
              </label>
              <label className="text-sm font-medium text-slate-700">{t("Barcode / SKU (optional)")}
                <input name="barcode" className={fieldClass} defaultValue={selected?.barcode ?? ''} readOnly={mode === 'update'} />
              </label>
              <label className="text-sm font-medium text-slate-700">{t("Current Stock Qty")}
                <input name="currentStock" className={fieldClass} type="number" min="0" max="2147483647" required defaultValue={selected?.currentStock ?? 0} />
              </label>
              <label className="text-sm font-medium text-slate-700">{t("Low Stock Threshold")}
                <input name="lowStockThreshold" className={fieldClass} type="number" min="1" max="2147483647" required defaultValue={selected?.lowStockThreshold ?? 10} />
              </label>
              <label className="text-sm font-medium text-slate-700">{t("Cost Price (₹)")}
                <input name="costPrice" className={fieldClass} type="number" min="0" max="99999999.99" step="0.01" required defaultValue={selected?.costPrice} />
              </label>
              <label className="text-sm font-medium text-slate-700">{t("Selling Price (₹)")}
                <input name="sellingPrice" className={fieldClass} type="number" min="0" max="99999999.99" step="0.01" required defaultValue={selected?.sellingPrice} />
              </label>
            </fieldset>
            <button type="submit" disabled={saving} className="mt-4 min-h-12 w-full rounded-lg bg-blue-600 px-4 text-base font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
              {saving ? 'Saving…' : 'Save stock'}
            </button>
            {mode === 'add' && <button type="submit" value="opening-batch" disabled={saving} className={`mt-2 w-full ${inventoryAction}`}>{t("Create Product & Add Opening Batch")}</button>}
          </form>
        )}
      </section>
    </ModalBackdrop>
  );
}

export const LowStockAlertsView: React.FC = () => {
  const { role, hasPermission, user } = useRole();
  const { t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const [params] = useSearchParams();
  const canStock = role === 'retailer' && hasPermission('inventory.read');
  const canViewCart = user?.canBuy === true && hasPermission('orders.manage');
  const canDraft = canViewCart;
  const canManage = hasPermission('inventory.manage');
  const requestedTab = params.get('tab');
  const tab: WorkspaceTab | null = requestedTab === 'cart' ? (canViewCart ? 'cart' : null)
    : requestedTab === 'alerts' ? (canStock ? 'alerts' : null)
    : requestedTab === 'stock' ? (canStock ? 'stock' : null)
    : canStock ? 'stock' : canViewCart ? 'cart' : null;
  const openCart = canViewCart ? () => navigate('/inventory?tab=cart') : undefined;
  const [stockModalOpen, setStockModalOpen] = useState(false);
  const [unitBatch, setUnitBatch] = useState<{ product: UnitBatchProduct; mode: UnitBatchMode } | null>(null);
  const [batchRevision, setBatchRevision] = useState(0);
  const [stockSaved, setStockSaved] = useState(false);
  const [items, setItems] = useState<SmartLowStockItem[]>([]);
  const [stockItems, setStockItems] = useState<StockListItem[]>([]);
  const [stockLoading, setStockLoading] = useState(true);
  const [stockError, setStockError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [filter, setFilter] = useState<AlertFilter>('all');
  const [draftTotals, setDraftTotals] = useState({ units: 0, carts: 0, lines: 0 });
  
  const [choices, setChoices] = useState<SupplierChoice[]>([]);
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [draftBusy, setDraftBusy] = useState(false);
  const [draftNotice, setDraftNotice] = useState('');
  const [draftError, setDraftError] = useState('');

  // Edit threshold modal state
  const [editingItem, setEditingItem] = useState<ThresholdItem | null>(null);
  const [tempThreshold, setTempThreshold] = useState<number>(10);
  const [tempReorderQty, setTempReorderQty] = useState<number>(25);
  const [thresholdError, setThresholdError] = useState('');


  const loadItems = async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const [result, predictionResult] = await Promise.all([
        InventoryService.getLowStock(),
        InventoryService.getReorderPredictions().catch(() => null),
      ]);
      const predictionsByProduct = new Map(predictionResult?.predictions.filter(hasRealSalesVelocity).map((prediction) => [prediction.productId, prediction]));
      setItems((result.items || []).map((item) => ({
        ...item,
        prediction: predictionsByProduct.get(item.productId),
      })));
    } catch (error) {
      setItems([]);
      setLoadError(error instanceof Error ? error.message : 'Could not load inventory alerts.');
    } finally {
      setIsLoading(false);
    }
  };

  const loadStock = async (signal?: AbortSignal) => {
    setStockLoading(true);
    setStockError(null);
    try {
      const rows = await InventoryService.getStockProducts(signal);
      if (!signal?.aborted) setStockItems(rows);
    } catch (error) {
      if (signal?.aborted) return;
      setStockItems([]);
      setStockError(error instanceof Error ? error.message : 'Could not load stock.');
    } finally {
      if (!signal?.aborted) setStockLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void loadItems();
    void loadStock(controller.signal);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const refresh = () => {
      void loadItems();
      void loadStock();
    };
    window.addEventListener('sharvin:inventory-refresh', refresh);
    window.addEventListener('focus', refresh);
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('sharvin:inventory-refresh', refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  // Filtered list
  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      const matchesSearch = 
        !searchQuery.trim() ||
        item.productName.toLowerCase().includes(searchQuery.toLowerCase()) ||
        item.barcode.includes(searchQuery) ||
        (item.brandName && item.brandName.toLowerCase().includes(searchQuery.toLowerCase()));

      if (!matchesSearch) return false;
      if (filter === 'out') return item.currentStock <= 0;
      if (filter === 'low') return item.currentStock > 0 && item.currentStock <= item.lowStockThreshold;
      return true;
    });
  }, [items, searchQuery, filter]);

  const outOfStockCount = items.filter((item) => item.currentStock <= 0).length;
  const lowStockCount = items.length - outOfStockCount;
  const stockValue = useMemo(() => stockItems.reduce((sum, item) => sum + item.currentStock * item.costPrice, 0), [stockItems]);

  const loadDraftTotals = async (signal?: AbortSignal) => {
    if (!canDraft) return;
    try {
      const { carts } = await networkRequest<{ carts: WholesaleSupplierCart[] }>('/api/v1/cart', { signal });
      const units = carts.reduce((sum, cart) => sum + cart.items.reduce((subtotal, line) => subtotal + (line.baseUnitQuantity ?? line.quantity), 0), 0);
      const lines = carts.reduce((sum, cart) => sum + cart.items.length, 0);
      if (!signal?.aborted) setDraftTotals({ units, carts: carts.filter((cart) => cart.items.length).length, lines });
    } catch { /* Cart totals are optional on the stock alerts screen. */ }
  };
  useEffect(() => {
    const controller = new AbortController();
    const refresh = () => void loadDraftTotals(controller.signal);
    refresh();
    window.addEventListener('sharvin:cart-updated', refresh);
    return () => {
      controller.abort();
      window.removeEventListener('sharvin:cart-updated', refresh);
    };
  }, [canDraft]);

  if (!tab) return <Navigate to="/forbidden" replace />;

  const handleStockAddToCart = async (item: StockListItem) => {
    const result = await InventoryService.quickRestock(item.productId);
    notifyCartUpdated();
    return t('Added to {supplier} cart.', { supplier: result.wholesalerName });
  };

  const handleRestockAll = async (useChoices = false) => {
    if (draftBusy || !canDraft) return;
    setDraftBusy(true);
    setDraftError('');
    try {
      const result = await autoDraftStock(useChoices ? {
        productIds: choices.map((item) => item.productId), supplierOverrides: picks,
      } : {});
      setChoices(result.needsSupplierChoice);
      notifyCartUpdated();
      void loadDraftTotals();
      setPicks({});
      const unmatched = result.unmatchedItems.map((item) => item.productName);
      const drafted = result.addedItems.length;
      setDraftNotice(`${drafted} item${drafted === 1 ? '' : 's'} added to carts.${result.draftedCartsSummary.some((cart) => cart.itemsAdded === 0) ? ' Some carts already cover the recommendation.' : ''}${unmatched.length ? ` No eligible stock for ${unmatched.join(', ')}.` : ''}`);
      if (useChoices) void loadItems();
    } catch (failure) { setDraftError(failure instanceof Error ? failure.message : 'Could not draft low-stock items.'); }
    finally { setDraftBusy(false); }
  };

  // Open threshold editor
  const openThresholdEditor = (item: ThresholdItem) => {
    setEditingItem(item);
    setTempThreshold(item.lowStockThreshold);
    setTempReorderQty(item.reorderQuantity || item.recommendedRestockQuantity);
    setThresholdError('');
  };

  // Save updated threshold
  const saveThreshold = async () => {
    if (!editingItem) return;
    setThresholdError('');

    try {
      await InventoryService.updateThreshold(editingItem.productId, tempThreshold, tempReorderQty);
    } catch (error) {
      setThresholdError(error instanceof Error ? error.message : 'Could not update this threshold.');
      return;
    }

    setItems((prev) =>
      prev.map((item) =>
        item.productId === editingItem.productId
          ? {
              ...item,
              lowStockThreshold: tempThreshold,
              reorderQuantity: tempReorderQty,
              recommendedRestockQuantity: tempReorderQty,
              stockDeficit: Math.max(0, tempThreshold - item.currentStock),
            }
          : item
      )
    );
    setStockItems((prev) => prev.map((item) => item.productId === editingItem.productId ? {
      ...item,
      lowStockThreshold: tempThreshold,
      reorderQuantity: tempReorderQty,
      recommendedRestockQuantity: tempReorderQty,
      stockDeficit: Math.max(0, tempThreshold - item.currentStock),
      isLowStock: item.currentStock > 0 && item.currentStock <= tempThreshold,
      stockStatus: item.currentStock <= 0 ? 'OUT_OF_STOCK' : item.currentStock <= tempThreshold ? 'LOW_STOCK' : 'IN_STOCK',
    } : item));
    window.dispatchEvent(new CustomEvent('sharvin:inventory-refresh'));
    setEditingItem(null);
  };

  const tabHref = (target: WorkspaceTab) => {
    const next = new URLSearchParams(params);
    next.set('tab', target);
    return { pathname: '/inventory', search: `?${next.toString()}` };
  };

  return (
    <div className="space-y-6 animate-fadeIn bg-slate-50">
      <header className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0">
            <h1 className="text-2xl font-extrabold tracking-tight text-slate-900">{t('Stock & Restock')}</h1>
            <p className="mt-1 text-sm text-slate-500">{t('Live stock, low-stock alerts, and supplier cart.')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canStock && <GlobalBarcodeScanner />}
            {canManage && (
              <button type="button" onClick={() => { setStockSaved(false); setStockModalOpen(true); }}
                className="inline-flex min-h-12 items-center gap-2 rounded-xl bg-blue-600 px-4 text-base font-semibold text-white hover:bg-blue-700">
                <Plus className="h-4 w-4" aria-hidden="true" /> {t('Add Stock / Batch')}
              </button>
            )}
          </div>
        </div>
        <nav className="mt-5 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-4">
          {canStock && (
            <Link to={tabHref('stock')} state={location.state} aria-current={tab === 'stock' ? 'page' : undefined}
              className={`inline-flex min-h-11 items-center gap-2 rounded-xl px-4 text-sm font-semibold transition ${
                tab === 'stock' ? 'bg-blue-700 text-white shadow-sm' : 'border border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}>
              <Package className="h-4 w-4" /> {t('Stock')}
              <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${tab === 'stock' ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600'}`}>{stockItems.length}</span>
            </Link>
          )}
          {canStock && (
            <Link to={tabHref('alerts')} state={location.state} aria-current={tab === 'alerts' ? 'page' : undefined}
              className={`inline-flex min-h-11 items-center gap-2 rounded-xl px-4 text-sm font-semibold transition ${
                tab === 'alerts' ? 'bg-rose-700 text-white shadow-sm' : 'border border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}>
              <AlertTriangle className="h-4 w-4" /> {t('Low Alert')}
              {items.length > 0 && <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${tab === 'alerts' ? 'bg-white text-rose-700' : 'bg-rose-600 text-white'}`}>{items.length}</span>}
            </Link>
          )}
          {canViewCart && (
            <Link to={tabHref('cart')} state={location.state} aria-current={tab === 'cart' ? 'page' : undefined}
              className={`inline-flex min-h-11 items-center gap-2 rounded-xl px-4 text-sm font-semibold transition ${
                tab === 'cart' ? 'bg-blue-700 text-white shadow-sm' : 'border border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}>
              <ShoppingCart className="h-4 w-4" /> {t('Cart')}
              {draftTotals.lines > 0 && <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${tab === 'cart' ? 'bg-white/20 text-white' : 'bg-slate-900 text-white'}`}>{draftTotals.lines}</span>}
            </Link>
          )}
        </nav>
      </header>

      {stockSaved && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-700">{t('Stock saved.')}</p>}
      {stockModalOpen && (
        <ManualStockModal onClose={() => setStockModalOpen(false)} onOpenBatch={(product, mode) => {
          setStockModalOpen(false);
          setUnitBatch({ product, mode });
          void loadItems();
        }} onSaved={() => {
          setStockModalOpen(false);
          setStockSaved(true);
          window.dispatchEvent(new CustomEvent('sharvin:inventory-refresh'));
          void loadItems();
        }} />
      )}
      {unitBatch && <UnitBatchModal product={unitBatch.product} initialMode={unitBatch.mode} onClose={() => setUnitBatch(null)} onSaved={() => {
        setBatchRevision((revision) => revision + 1);
        window.dispatchEvent(new CustomEvent('sharvin:inventory-refresh'));
        void loadItems();
      }} />}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="flex items-center justify-between rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div>
            <span className="text-xs font-medium text-slate-500">{t('Total SKUs')}</span>
            <div className="mt-1 text-2xl font-extrabold text-slate-900">{stockItems.length}</div>
            <span className="text-[11px] font-medium text-slate-500">{t('All products in your shop')}</span>
          </div>
          <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-blue-200 bg-blue-50 text-blue-600"><Package className="h-6 w-6" /></div>
        </div>
        <div className="flex items-center justify-between rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div>
            <span className="text-xs font-medium text-slate-500">{t('Low / Out of Stock')}</span>
            <div className={`mt-1 text-2xl font-extrabold ${items.length ? 'text-rose-700' : 'text-slate-900'}`}>{items.length}</div>
            <span className="text-[11px] font-medium text-slate-500">{t('Needs restocking')}</span>
          </div>
          <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-rose-200 bg-rose-50 text-rose-600"><AlertTriangle className="h-6 w-6" /></div>
        </div>
        <div className="flex items-center justify-between rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div>
            <span className="text-xs font-medium text-slate-500">{t('Stock Value')}</span>
            <div className="mt-1 text-2xl font-extrabold text-slate-900">{stockLoading ? '…' : `₹${stockValue.toLocaleString('en-IN')}`}</div>
            <span className="text-[11px] font-medium text-slate-500">{t('At cost price')}</span>
          </div>
          <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-emerald-200 bg-emerald-50 text-emerald-600"><ShieldCheck className="h-6 w-6" /></div>
        </div>
        <div className="flex items-center justify-between rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div>
            <span className="text-xs font-medium text-slate-500">{t('Items in Cart')}</span>
            <div className="mt-1 text-2xl font-extrabold text-slate-900">{draftTotals.units.toLocaleString('en-IN')}</div>
            <span className="text-[11px] font-medium text-slate-500">{t('In supplier carts')}</span>
          </div>
          <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-slate-700"><ShoppingCart className="h-6 w-6" /></div>
        </div>
      </div>

      {tab === 'stock' && (
        <StockListView
          items={stockItems}
          loading={stockLoading}
          error={stockError}
          canManage={canManage}
          canOrder={canDraft}
          onRetry={() => void loadStock()}
          onAddToCart={handleStockAddToCart}
          onOpenBatch={(product) => setUnitBatch({ product, mode: 'batch' })}
          onEditThreshold={openThresholdEditor}
        />
      )}

      {tab === 'cart' && <WholesaleCartView embedded />}

      {tab === 'alerts' && <>
      <ReorderPredictorCard onNavigateToCart={openCart} excludedProductIds={items.map((item) => item.productId)} />

      <div className="rounded-2xl border border-slate-200 bg-white p-2 shadow-sm flex flex-col items-center justify-between gap-4 md:flex-row">
        <div className="relative w-full max-w-md flex-1">
          <Search className="absolute left-3 top-3 h-4 w-4 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('Filter depleted items by name, brand, barcode...')}
            className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-9 pr-4 text-sm text-slate-900 placeholder-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
          />
        </div>
        <div className="flex w-full flex-wrap items-center justify-end gap-2 md:w-auto">
          {([
            { key: 'all', label: 'All', count: items.length },
            { key: 'out', label: 'Out of Stock', count: outOfStockCount },
            { key: 'low', label: 'Low Stock', count: lowStockCount },
          ] as const).map((chip) => (
            <button key={chip.key} type="button" onClick={() => setFilter(chip.key)}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                filter === chip.key ? 'bg-blue-600 text-white shadow-sm' : 'border border-slate-200 text-slate-600 hover:bg-slate-50'
              }`}>
              {t(chip.label)} ({chip.count})
            </button>
          ))}
        </div>
      </div>

      {canDraft && <div className="flex justify-end">
        <button type="button" onClick={() => void handleRestockAll()} disabled={draftBusy || isLoading || !!loadError}
          className="flex min-h-12 items-center gap-2 rounded-xl bg-blue-700 px-4 text-base font-semibold text-white disabled:opacity-50">
          <Zap className="h-4 w-4" /> {draftBusy ? 'Drafting…' : 'Auto-Draft All Low Stock'}
        </button>
      </div>}

      {isLoading && (
        <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          {t("Loading your inventory alerts…")}
        </div>
      )}
      {!isLoading && loadError && (
        <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-center">
          <p className="text-sm font-medium text-rose-800">{t("Inventory alerts could not be loaded.")}</p>
          <p className="mt-1 text-xs text-rose-700">{loadError}</p>
          <button type="button" onClick={() => void loadItems()} className="mt-3 rounded-lg bg-blue-600 px-3 py-2 text-xs font-medium text-white hover:bg-blue-700">{t("Try again")}</button>
        </div>
      )}
      {!isLoading && !loadError && items.length === 0 && (
        <div className="rounded-2xl border border-emerald-200 bg-white p-8 text-center shadow-sm">
          <CheckCircle2 className="mx-auto mb-3 h-8 w-8 text-emerald-700" />
          <h2 className="text-base font-semibold text-slate-900">{t("Stock levels are healthy. No replenishment needed.")}</h2>
        </div>
      )}

      {draftNotice && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-emerald-900">
        {draftNotice} {canViewCart && <Link to="/inventory?tab=cart" state={location.state} className="inline-flex min-h-12 items-center font-semibold underline">{t("Go to Cart")}</Link>}
      </p>}
      {draftError && !choices.length && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-rose-800">{draftError}</p>}
      {!!choices.length && <ModalBackdrop onClose={() => { if (!draftBusy) setChoices([]); }} className="fixed inset-0 z-50 grid place-items-center bg-slate-950/40 p-4">
        <section data-modal-regions data-modal-card role="dialog" aria-modal="true" aria-labelledby="supplier-choice-title" className="max-h-[90dvh] w-full max-w-lg space-y-4 overflow-y-auto rounded-2xl bg-white p-5 text-base">
          <h2 data-modal-header id="supplier-choice-title" className="text-xl font-bold">{t("Choose Your Preferred Suppliers")}</h2>
<div data-modal-body>
          {choices.map((item) => <label key={item.productId} className="block font-semibold">
            {item.productName}
            <select value={picks[item.productId] ?? ''} disabled={draftBusy}
              onChange={(event) => setPicks((current) => ({ ...current, [item.productId]: event.target.value }))}
              className="mt-1 min-h-12 w-full rounded-xl border border-slate-300 bg-white px-3">
              <option value="">{t("Select a supplier")}</option>
              {item.availableSuppliers.map((supplier) => <option key={supplier.wholesalerId} value={supplier.wholesalerId}
                disabled={supplier.stockQuantity < supplier.totalBaseUnits}>
                {supplier.businessName} · {supplier.recommendedPackQty} × {supplier.recommendedTierName}{supplier.stockQuantity < supplier.totalBaseUnits ? ' · Insufficient stock' : ''}
              </option>)}
            </select>
          </label>)}
          {draftError && <p role="alert" className="text-rose-800">{draftError}</p>}
          </div>
<div data-modal-footer className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void handleRestockAll(true)} disabled={draftBusy || choices.some((item) => !picks[item.productId])}
              className="min-h-12 rounded-xl bg-blue-700 px-4 font-semibold text-white disabled:opacity-50">{t("Save Suppliers & Draft")}</button>
            <button type="button" onClick={() => setChoices([])} disabled={draftBusy} className={inventoryAction}>{t("Close")}</button>
          </div>
        </section>
      </ModalBackdrop>}

      {/* Main Grid: Depleted Products */}
      {isLoading ? (
        <div className="rounded-2xl bg-white border border-slate-200 p-8 text-center text-sm text-slate-500">{t("Loading stock alerts…")}</div>
      ) : filteredItems.length === 0 ? items.length > 0 ? (
        <div className="rounded-2xl bg-white border border-slate-200 p-8 text-center text-sm text-slate-500">{t("No depleted products match this filter.")}</div>
      ) : null : (
      <div className="grid grid-cols-1 gap-4">
        {filteredItems.map((item) => {
          const percentRemaining = item.lowStockThreshold > 0 ? Math.min(100, Math.round((item.currentStock / item.lowStockThreshold) * 100)) : 0;
          const isCritical = item.currentStock <= 3;

          return (
            <div
              key={item.productId}
              className={`rounded-2xl border p-5 grid min-w-0 gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,18rem)] transition-all relative ${
                isCritical 
                  ? 'bg-white border-rose-200 hover:border-rose-300 shadow-sm' 
                  : 'bg-white border-slate-200 hover:border-slate-300 shadow-sm'
              }`}
            >
              {/* Card Header */}
              <div className="min-w-0">
                <div className="flex flex-wrap items-start justify-between gap-2 mb-2">
                  <div>
                    {item.brandName && <span className="text-sm text-slate-600">{item.brandName}</span>}
                    <h3 className="break-words text-base font-bold text-slate-900 mt-1.5 leading-snug">
                      {item.productName}
                    </h3>
                  </div>

                  {!item.prediction && <span className={`text-xs px-2 py-0.5 rounded-lg font-bold ${
                    isCritical 
                      ? 'bg-rose-50 text-rose-700 border border-rose-200' 
                      : 'bg-amber-50 text-amber-800 border border-amber-200'
                  }`}>
                    {t('Low Stock · {stock} left', { stock: item.currentStock })}
                  </span>}
                </div>
                {item.prediction && <ReorderAlertSummary item={item.prediction} />}
                <BatchStockDetails item={item} revision={batchRevision} />

                <div className="flex flex-wrap items-center gap-1.5 mb-2">
                  <div className="text-[11px] font-mono text-slate-400">
                    {item.barcode?.trim() && <>Barcode: {item.barcode} &bull; </>}Selling: ₹{item.sellingPrice}
                  </div>

                  {/* Yellow Near-Expiry Warning Badge (<= 45 days) */}
                  {item.isNearExpiryWarning && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200 shadow-xs">
                      <AlertTriangle className="w-3 h-3 text-amber-600" />
                      ⚠️ Batch Expiring in {item.daysUntilExpiry}d {item.batchNumber ? `(${item.batchNumber})` : ''}
                    </span>
                  )}

                  {/* Near-Expiry Clearance Tag (<= 60 days) */}
                  {item.isNearExpiryClearance && !item.isNearExpiryWarning && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200">
                      <Sparkles className="w-3 h-3 text-orange-600" />
                      {t("Near-Expiry Clearance")}
                    </span>
                  )}

                  {/* Wholesaler Godown Out of Stock */}
                  {(item.isOutOfStockAtWholesaler || item.wholesalerStock === 0) && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-md bg-rose-50 text-rose-700 border border-rose-200">
                      <AlertTriangle className="w-3 h-3 text-rose-600" />
                      {t("Wholesaler Out of Stock")}
                    </span>
                  )}
                </div>

                {/* Stock Gauge Progress Bar */}
                <div className="space-y-1.5 mb-5 bg-slate-50 p-3 rounded-xl border border-slate-200">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-500">Threshold: <strong className="text-slate-900">{item.lowStockThreshold} {item.unitOfMeasure}</strong></span>
                    <span className={isCritical ? 'text-rose-700 font-bold' : 'text-amber-800 font-semibold'}>
                      Deficit: -{item.stockDeficit} {item.unitOfMeasure}
                    </span>
                  </div>

                  <div className="w-full h-2 rounded-full bg-slate-200 overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-500 ${
                        isCritical ? 'bg-rose-500' : 'bg-amber-500'
                      }`}
                      style={{ width: `${Math.max(0, percentRemaining)}%` }}
                    />
                  </div>

                  <div className="flex items-center justify-between text-[10px] text-slate-500 pt-1">
                    <span>Stock Level: {percentRemaining}%</span>
                    <button
                      onClick={() => openThresholdEditor(item)}
                      className="text-blue-700 hover:text-blue-800 font-semibold flex items-center gap-1"
                    >
                      <SlidersHorizontal className="w-3 h-3" /> {t("Adjust Threshold")}
                    </button>
                  </div>
                </div>

                </div>

                {item.prediction && <SmartReorderAction item={item.prediction} onNavigateToCart={openCart} onDrafted={() => void loadDraftTotals()} />}
            </div>
          );
        })}
      </div>
      )}
      </>}


      {/* Adjust Threshold Modal */}
      {editingItem && (
        <ModalBackdrop onClose={() => setEditingItem(null)} className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
              <div data-modal-regions data-modal-card className="bg-white border border-slate-200 rounded-3xl max-w-md w-full p-6 space-y-5 shadow-xl">
            <div data-modal-header className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div>
                <h3 className="font-bold text-slate-900 text-base">{t("Adjust Threshold & Batch")}</h3>
                <p className="text-xs text-slate-400 truncate max-w-xs">{editingItem.productName}</p>
              </div>
              <button 
                onClick={() => setEditingItem(null)}
                className="p-1 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
<div data-modal-body>

            <div className="space-y-4 text-xs">
              <div>
                <label className="text-slate-700 font-semibold block mb-1">
                  Low-Stock Trigger Threshold ({editingItem.unitOfMeasure}):
                </label>
                <div className="flex items-center gap-3">
                  <button
                    onClick={() => setTempThreshold((v) => Math.max(1, v - 1))}
                    className="p-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700"
                  >
                    <Minus className="w-4 h-4" />
                  </button>
                  <input
                    type="number"
                    value={tempThreshold}
                    onChange={(e) => setTempThreshold(Number(e.target.value))}
                    className="flex-1 bg-white border border-slate-300 rounded-xl px-3 py-2 text-center text-slate-900 font-bold"
                  />
                  <button
                    onClick={() => setTempThreshold((v) => v + 1)}
                    className="p-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700"
                  >
                    <Plus className="w-4 h-4" />
                  </button>
                </div>
                <p className="text-[10px] text-slate-500 mt-1">
                  {t('When current stock falls below this quantity, restock alerts trigger automatically.')}
                </p>
              </div>

              <div>
                <label className="text-slate-700 font-semibold block mb-1">
                  Default 1-Click Restock Quantity ({editingItem.unitOfMeasure}):
                </label>
                <div className="flex items-center gap-3">
                  <button
                    onClick={() => setTempReorderQty((v) => Math.max(1, v - 5))}
                    className="p-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700"
                  >
                    <Minus className="w-4 h-4" />
                  </button>
                  <input
                    type="number"
                    value={tempReorderQty}
                    onChange={(e) => setTempReorderQty(Number(e.target.value))}
                    className="flex-1 bg-white border border-slate-300 rounded-xl px-3 py-2 text-center text-slate-900 font-bold"
                  />
                  <button
                    onClick={() => setTempReorderQty((v) => v + 5)}
                    className="p-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700"
                  >
                    <Plus className="w-4 h-4" />
                  </button>
                </div>
                <p className="text-[10px] text-slate-500 mt-1">
                  {t('Standard reorder batch size packed into supplier cart during 1-click restock.')}
                </p>
              </div>
              {thresholdError && <p role="alert" className="rounded-lg bg-rose-50 p-2 text-rose-700">{thresholdError}</p>}
            </div>

            </div>
<div data-modal-footer className="flex items-center justify-end gap-3 pt-3 border-t border-slate-200">
              <button
                onClick={() => setEditingItem(null)}
                className="px-4 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 text-xs font-semibold"
              >
                {t("Cancel")}
              </button>
              <button
                onClick={saveThreshold}
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium shadow-sm"
              >
                {t("Save Changes")}
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}
    </div>
  );
};
