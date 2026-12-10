import { notifyCartUpdated, useCartCounts } from '../cart/useCartCounts';
import { matchesProductQuery } from '../../utils/phoneticSearch';
import { useI18n } from '../../i18n/I18nContext';
import { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';
import { networkRequest, repeatLastOrder, type NetworkPartners, type NetworkConnection, type RepeatOrder, type SupplierCatalog, type SupplierCatalogItem } from './networkApi';

const primary = 'inline-flex min-h-12 items-center justify-center rounded-xl bg-blue-700 px-4 text-base font-semibold text-white hover:bg-blue-800 disabled:opacity-50';
const secondary = 'inline-flex min-h-12 items-center justify-center rounded-xl border border-slate-300 px-4 text-base font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50';
const money = (value: number) => value.toLocaleString('en-IN', { style: 'currency', currency: 'INR' });
const STOCK_REFRESH_INTERVAL_MS = 10_000;

function ProductCard({ item, supplierId, canOrder }: { item: SupplierCatalogItem; supplierId: string; canOrder: boolean }) {
  const { t } = useI18n();
  const base = { id: '', tierName: item.unitOfMeasure || 'Piece', conversionFactor: 1, wholesalePrice: null };
  const tiers = item.unitTiers.some((tier) => tier.isBaseUnit) ? item.unitTiers : [base, ...item.unitTiers];
  const [tierId, setTierId] = useState(tiers[0].id);
  const [quantity, setQuantity] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const tier = tiers.find((entry) => entry.id === tierId) ?? tiers[0];
  const minimum = Math.max(1, Math.ceil(item.minimumOrderQuantity / tier.conversionFactor));
  const max = item.stockQuantity === null ? Infinity : Math.floor(item.stockQuantity / tier.conversionFactor);
  const packQty = Math.max(minimum, Math.min(quantity ?? minimum, max));
  const add = async () => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await networkRequest('/api/v1/cart/items', { method: 'POST', body: JSON.stringify({
        wholesalerId: supplierId, productId: item.productId, quantity: packQty, unitTierId: tier.id || undefined,
      }) });
      notifyCartUpdated();
      setMessage(`Added ${packQty} × ${tier.tierName} to cart.`);
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not add product.'); }
    finally { setBusy(false); }
  };
  return <article className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 text-base shadow-sm">
    <div><h2 className="text-xl font-bold text-slate-900">{item.productName}</h2>{item.brandName && <p className="text-slate-600">{item.brandName}</p>}</div>
    <div className="flex flex-wrap gap-2">
      <span className={`rounded-lg px-2 py-1 ${item.isOutOfStock ? 'bg-rose-50 text-rose-800' : 'bg-emerald-50 text-emerald-800'}`}>
        {item.isOutOfStock ? 'Out of stock' : item.stockQuantity === null ? 'Confirm stock with supplier' : `${item.stockQuantity} pcs available`}
      </span>
      {item.nearestExpiryDate && item.expiryStatus !== 'FRESH' && <span className="rounded-lg bg-amber-50 px-2 py-1 text-amber-900">
        {item.expiryStatus === 'EXPIRED' ? 'Expired batch' : 'Near expiry'} · {item.nearestExpiryDate.slice(0, 10)}
      </span>}
    </div>
    <div className="flex flex-wrap gap-2" aria-label={t('Packing unit')}>
      {tiers.map((entry) => <button key={entry.id} type="button" aria-pressed={entry.id === tier.id}
        onClick={() => { setTierId(entry.id); setQuantity(null); }}
        className={entry.id === tier.id ? primary : secondary}>
        {entry.tierName} · {money(entry.wholesalePrice ?? item.basePrice * entry.conversionFactor)}
      </button>)}
    </div>
    <p className="text-slate-600">Minimum {minimum} × {tier.tierName} · {minimum * tier.conversionFactor} pcs</p>
    {canOrder && <div className="mt-auto flex flex-wrap items-center gap-2">
      <button type="button" className={secondary} aria-label={t('Decrease quantity')} disabled={busy || packQty <= minimum} onClick={() => setQuantity(packQty - 1)}>−</button>
      <output aria-label={t('Quantity')} className="px-2 font-bold">{packQty}</output>
      <button type="button" className={secondary} aria-label={t('Increase quantity')} disabled={busy || packQty >= max} onClick={() => setQuantity(packQty + 1)}>+</button>
      <button type="button" disabled={busy || max < minimum} className={primary} onClick={() => void add()}>{busy ? 'Adding…' : 'Add to Cart'}</button>
    </div>}
    {error && <p role="alert" className="text-rose-800">{error}</p>}
    {message && <p role="status" className="text-emerald-800">{message}</p>}
  </article>;
}

export function SupplierCatalogBrowseView() {
  const { t } = useI18n();
  const { supplierId = '' } = useParams();
  const { user, hasPermission } = useRole();
  const navigate = useNavigate();
  const [suppliers, setSuppliers] = useState<NetworkConnection[]>([]);
  const [switching, setSwitching] = useState(false);
  const canRead = hasPermission('orders.read') || hasPermission('catalog.read');
  const canOrder = user?.canBuy === true && hasPermission('orders.manage');
  const { counts } = useCartCounts(canOrder ? user?.id : undefined);
  useEffect(() => {
    if (!canRead) return;
    const request = new AbortController();
    setSuppliers([]);
    void networkRequest<NetworkPartners>('/api/v1/network/partners', { signal: request.signal })
      .then(({ suppliers }) => { if (!request.signal.aborted) setSuppliers(suppliers.filter((entry) => entry.connectionStatus === 'active')); })
      .catch(() => {});
    return () => request.abort();
  }, [canRead, user?.id]);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [catalog, setCatalog] = useState<SupplierCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [repeatError, setRepeatError] = useState('');
  const [repeat, setRepeat] = useState<RepeatOrder | null>(null);
  const [repeating, setRepeating] = useState(false);
  useEffect(() => {
    if (!canRead) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    const params = new URLSearchParams({ search, page: String(page) });
    const path = `/api/v1/network/suppliers/${encodeURIComponent(supplierId)}/catalog?${params}`;
    let inFlight = false;
    let initialRequestStarted = false;

    const load = async (initial: boolean) => {
      if (inFlight || controller.signal.aborted) return;
      inFlight = true;
      try {
        const data = await networkRequest<SupplierCatalog>(path, { signal: controller.signal, cache: 'no-store' });
        if (controller.signal.aborted) return;
        setCatalog(data);
        setError('');
      } catch (failure) {
        if (!controller.signal.aborted && initial) {
          setError(failure instanceof Error ? failure.message : 'Could not load supplier catalog.');
          setCatalog(null);
        }
      } finally {
        inFlight = false;
        if (initial && !controller.signal.aborted) setLoading(false);
      }
    };

    const refresh = () => {
      if (initialRequestStarted && document.visibilityState === 'visible' && navigator.onLine) void load(false);
    };
    const timeout = window.setTimeout(() => {
      initialRequestStarted = true;
      void load(true);
    }, 200);
    const interval = window.setInterval(refresh, STOCK_REFRESH_INTERVAL_MS);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [supplierId, page, search, canRead, user?.id]);
  if (!canRead) return <Navigate to="/forbidden" replace />;
  const supplier = catalog?.supplier.id === supplierId ? catalog.supplier : undefined;
  const repeatOrder = async () => {
    setRepeating(true);
    setRepeatError('');
    try { setRepeat(await repeatLastOrder(supplierId)); notifyCartUpdated(); }
    catch (failure) { setRepeatError(failure instanceof Error ? failure.message : 'Could not repeat this order.'); }
    finally { setRepeating(false); }
  };
  const visibleItems = catalog?.items.filter((item) => matchesProductQuery(item, search)) ?? [];
  return <main className="mx-auto max-w-5xl space-y-4 text-base">
    <nav className="flex flex-wrap gap-2">
      {hasPermission('orders.read') && <Link to="/network" className={secondary}>{t('Connected Suppliers')}</Link>}
      {canOrder && <Link to="/cart" className={secondary}>{t('Go to Cart')}</Link>}
    </nav>
    {supplier && <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="min-w-0 flex-1"><div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="break-words text-2xl font-bold">{supplier.businessName}</h1>
        {suppliers.length >= 2 && <button type="button" aria-expanded={switching} className={secondary}
          onClick={() => setSwitching(!switching)}>{t('Switch Supplier')} ▾</button>}
      </div>
      {switching && suppliers.length >= 2 && <ul className="my-2 max-h-72 overflow-y-auto rounded-xl border border-slate-200 divide-y">
        {suppliers.map(({ partner, creditLimit, paymentTermDays }) => <li key={partner.id}>
          <button type="button" aria-current={partner.id === supplierId ? 'true' : undefined}
            className="flex w-full flex-wrap items-center justify-between gap-2 p-3 text-start hover:bg-blue-50"
            onClick={() => {
              setSwitching(false);
              if (partner.id === supplierId) return;
              setPage(1); setRepeat(null); setRepeatError(''); setCatalog(null); setLoading(true);
              navigate('/network/supplier/' + encodeURIComponent(partner.id), { replace: true });
            }}>
            <span className="min-w-0 break-words"><strong>{partner.businessName}</strong> · {partner.businessTier}
              <span className="block text-sm text-slate-600">{t('{amount} credit · {days} days', { amount: money(creditLimit), days: paymentTermDays })}</span>
            </span>
            <span className="flex items-center gap-2">{counts[partner.id] > 0 && <span className="rounded-full bg-blue-100 px-2 text-blue-900">{t('{count} in cart', { count: counts[partner.id] })}</span>}{partner.id === supplierId && '✓'}</span>
          </button>
        </li>)}
      </ul>}
        <p className="capitalize text-slate-600">{supplier.businessTier} · {t('{amount} credit · {days} days', { amount: money(supplier.creditLimit), days: supplier.paymentTermDays })}</p>
        {catalog?.lastOrderNumber && <p className="text-slate-600">Last order {catalog.lastOrderNumber} {catalog.lastOrderDate && `· ${new Date(catalog.lastOrderDate).toLocaleDateString('en-IN')}`}</p>}
      </div>
      {canOrder && catalog?.hasLastOrder && <button type="button" className={primary} disabled={repeating} onClick={() => void repeatOrder()}>
        {repeating ? t('Repeating…') : t('Repeat Last Order')}
      </button>}
    </header>}
    {repeatError && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-rose-800">{repeatError}</p>}
    {repeat && <div role="status" className="rounded-xl bg-emerald-50 p-3 text-emerald-900">
      <p>{repeat.addedItems.length} added · {repeat.skippedItems.length} skipped from {repeat.sourceOrderNumber}.</p>
      {repeat.skippedItems.map((item, index) => <p key={index}>{item.productName} · {item.reason === 'discontinued' ? 'Discontinued' : 'Insufficient stock'}</p>)}
      {canOrder && repeat.addedItems.length > 0 && <Link to="/cart" className={secondary}>{t('Go to Cart')}</Link>}
    </div>}
    <label className="block font-semibold">{t('Search catalog')}
      <input type="search" value={search} maxLength={100} onChange={(event) => { setSearch(event.target.value); setPage(1); }}
        placeholder={t('Product, brand, or barcode')} className="mt-1 min-h-12 w-full rounded-xl border border-slate-300 bg-white px-3 font-normal" />
    </label>
    {error && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-rose-800">{error}</p>}
    {loading ? <p role="status">{t('Loading catalog…')}</p> : supplier && catalog && <>
      {!visibleItems.length && <p>{t('No products match this search.')}</p>}
      <div className="grid gap-4 lg:grid-cols-2">{visibleItems.map((item) => <ProductCard key={item.wholesalerProductId} item={item} supplierId={supplierId} canOrder={canOrder} />)}</div>
      {catalog.total > catalog.limit && <nav aria-label={t("Catalog pages")} className="flex gap-2">
        <button type="button" className={secondary} disabled={page <= 1} onClick={() => setPage(page - 1)}>{t('Previous')}</button>
        <button type="button" className={secondary} disabled={page * catalog.limit >= catalog.total} onClick={() => setPage(page + 1)}>{t('Next')}</button>
      </nav>}
    </>}
  </main>;
}
