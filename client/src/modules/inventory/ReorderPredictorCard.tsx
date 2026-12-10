import { useState, useEffect } from 'react';
import { useI18n } from '../../i18n/I18nContext';
import { notifyCartUpdated } from '../cart/useCartCounts';
import { ReorderPrediction } from './types';
import { InventoryService } from './inventoryService';
import { Link } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';
import { autoDraftStock, networkRequest } from '../wholesaler/networkApi';

export function SmartReorderAction({ item, onNavigateToCart, onDrafted }: {
  item: ReorderPrediction; onNavigateToCart?: () => void; onDrafted?: () => void;
}) {
  const { t } = useI18n();
  const { hasPermission, user } = useRole();
  const [supplier, setSupplier] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const requiresChoice = item.needsSupplierChoice || (!item.recommendedPack && item.availableSuppliers.length > 1);
  const option = item.availableSuppliers.find((option) => option.wholesalerId === supplier) ?? item.recommendedPack
    ?? (item.availableSuppliers.length === 1 ? item.availableSuppliers[0] : null);
  const minimum = option ? Math.max(1, Math.ceil(option.minimumOrderQuantity / option.conversionFactor)) : 0;
  const recommendation = option && item.unitsSoldLast7Days === 0
    ? { ...option, recommendedPackQty: minimum, totalBaseUnits: minimum * option.conversionFactor }
    : option;
  const canFill = Boolean(recommendation && recommendation.stockQuantity >= recommendation.totalBaseUnits);
  const canOrder = user?.canBuy === true && hasPermission('orders.manage');
  const add = async () => {
    if (busy || !canFill || (requiresChoice && !supplier)) return;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      if (item.unitsSoldLast7Days === 0 && recommendation) {
        await networkRequest('/api/v1/cart/items', { method: 'POST', body: JSON.stringify({
          wholesalerId: recommendation.wholesalerId, productId: item.productId,
          quantity: recommendation.recommendedPackQty, unitTierId: recommendation.recommendedTierId ?? undefined,
        }) });
        notifyCartUpdated();
        setNotice('Added to your wholesale cart.');
        onDrafted?.();
        return;
      }
      const result = await autoDraftStock({
        productIds: [item.productId],
        supplierOverrides: supplier ? { [item.productId]: supplier } : undefined,
      });
      notifyCartUpdated();
      if (result.needsSupplierChoice.length || result.unmatchedItems.length) {
        setError('Supplier availability changed. Refresh the stock list and try again.');
      } else {
        setNotice(result.addedItems.length ? 'Added to your wholesale cart.' : 'Your cart already covers this recommendation.');
        onDrafted?.();
      }
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not draft this item.'); }
    finally { setBusy(false); }
  };
  return <div className="min-w-0 space-y-2 text-base">
    {requiresChoice && canOrder && <label className="block font-semibold text-slate-800">
      Choose Your Preferred Supplier
      <select value={supplier} onChange={(event) => { setSupplier(event.target.value); setNotice(''); }}
        className="mt-1 min-h-12 w-full rounded-xl border border-slate-300 bg-white px-3" disabled={busy}>
        <option value="">Select a supplier</option>
        {item.availableSuppliers.map((option) => <option key={option.wholesalerId} value={option.wholesalerId}
          disabled={option.stockQuantity < (item.unitsSoldLast7Days === 0 ? Math.max(1, Math.ceil(option.minimumOrderQuantity / option.conversionFactor)) * option.conversionFactor : option.totalBaseUnits)}>
          {option.businessName}
        </option>)}
      </select>
    </label>}
    {recommendation && <p className="rounded-lg bg-blue-50 p-2 font-semibold text-blue-900">
      {t('Suggested: {qty} × {pack} ({pieces} pcs)', { qty: recommendation.recommendedPackQty, pack: recommendation.recommendedTierName, pieces: recommendation.totalBaseUnits })}
    </p>}
    {recommendation && !canFill && <p className="text-slate-600">This supplier has fewer pieces than the recommendation.</p>}
    {canOrder && recommendation && <button type="button" disabled={busy || !canFill || (requiresChoice && !supplier)}
      onClick={() => void add()} className="min-h-12 rounded-xl whitespace-nowrap bg-blue-600 px-4 font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
      {busy ? 'Drafting…' : t('Add to Cart')}
    </button>}
    {!recommendation && !requiresChoice && <p className="text-slate-600">No paired supplier can fill this recommendation.</p>}
    {error && <p role="alert" className="text-rose-800">{error}</p>}
    {notice && <p role="status" className="text-emerald-800">{notice}{' '}
      {canOrder && (onNavigateToCart ? <button type="button" className="min-h-12 font-semibold underline" onClick={onNavigateToCart}>Go to Cart</button>
        : <Link to="/cart" className="inline-flex min-h-12 items-center font-semibold underline">Go to Cart</Link>)}
    </p>}
  </div>;
}


export function hasRealSalesVelocity(item: ReorderPrediction) {
  return item.unitsSoldLast7Days > 0 && Number.isFinite(item.dailyVelocity) && item.dailyVelocity > 0;
}

function runsOutSoon(item: ReorderPrediction) {
  return hasRealSalesVelocity(item) && Number.isFinite(item.daysRemaining) && item.daysRemaining >= 0 && item.daysRemaining <= 30;
}

export function ReorderAlertSummary({ item }: { item: ReorderPrediction }) {
  const { t } = useI18n();
  const supplier = item.recommendedPack?.businessName ?? item.suggestedWholesaler?.businessName;
  return <div className="min-w-0 space-y-1">
    {(runsOutSoon(item) || item.currentStock <= item.lowStockThreshold) && <span className="inline-flex rounded-full bg-amber-50 px-2 py-1 text-sm font-semibold text-amber-900">
      {runsOutSoon(item) ? t('Runs out in ~{days} days', { days: Math.ceil(item.daysRemaining) }) : t('Low Stock · {stock} left', { stock: item.currentStock })}
    </span>}
    <p className="break-words text-sm text-slate-600">{t('Sold {sold} in 7 days · {stock} left', { sold: item.unitsSoldLast7Days, stock: item.currentStock })}{supplier && <> · {t('Supplier')}: {supplier}</>}</p>
  </div>;
}

export function ReorderPredictorCard({ onNavigateToCart, excludedProductIds }: { onNavigateToCart?: () => void; excludedProductIds: string[] }) {
  const { t } = useI18n();
  const [predictions, setPredictions] = useState<ReorderPrediction[]>([]);
  useEffect(() => {
    let request: AbortController;
    const refresh = () => {
      request?.abort();
      const next = new AbortController();
      request = next;
      void InventoryService.getReorderPredictions(next.signal).then(({ predictions }) => {
        if (!next.signal.aborted) setPredictions(predictions);
      }).catch(() => {});
    };
    refresh();
    window.addEventListener('sharvin:inventory-refresh', refresh);
    return () => { request.abort(); window.removeEventListener('sharvin:inventory-refresh', refresh); };
  }, []);
  const visible = predictions.filter((item) => hasRealSalesVelocity(item) && !excludedProductIds.includes(item.productId) &&
    (item.currentStock <= item.lowStockThreshold || runsOutSoon(item)));
  if (!visible.length) return null;
  return <section className="space-y-3">
    <h2 className="text-lg font-bold">{t('Low Stock & Reorder Alerts')}</h2>
    {visible.map((item) => <article key={item.productId} className="grid min-w-0 gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,18rem)]">
      <div className="min-w-0 space-y-1">
        <h3 className="break-words font-bold">{item.productName}</h3>
        <ReorderAlertSummary item={item} />
        {item.barcode?.trim() && <p className="break-all text-sm text-slate-600">{item.barcode}</p>}
      </div>
      <SmartReorderAction item={item} onNavigateToCart={onNavigateToCart} />
    </article>)}
  </section>;
}
