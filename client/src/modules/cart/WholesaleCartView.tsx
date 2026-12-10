import { notifyCartUpdated } from './useCartCounts';
import { useI18n } from '../../i18n/I18nContext';
import { useNavigate } from 'react-router-dom';
import { useRole } from '../../context/RoleContext';
import React, { useState, useMemo, useEffect, useRef } from 'react';
import { 
  ShoppingCart, 
  Building2, 
  Truck, 
  CheckCircle2, 
  AlertTriangle, 
  Trash2, 
  Plus, 
  Minus, 
  ArrowRight, 
  ArrowLeft, 
  MessageSquare, 
  Store, 
  Sparkles, 
  FileText, 
  Package, 
  X
} from 'lucide-react';
import { 
  WholesaleSupplierCart, 
  SubmittedWholesaleOrder 
} from './types';
import { CreditProfileSummary } from '../ledger/types';
import { RetailerCreditFreezeModal } from '../ledger/RetailerCreditFreezeModal';
import { LedgerService } from '../ledger/ledgerService';
import { ModalBackdrop } from '../../components/ui/DismissOnOutsideClick';
import { Link } from 'react-router-dom';
import { networkRequest, repeatLastOrder, type NetworkPartners, type NetworkConnection } from '../wholesaler/networkApi';

async function requestCartApi<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
  const body = await response.json();
  if (!response.ok || !body.success) throw new Error((typeof body.error === 'string' ? body.error : body.error?.message) || 'The cart request could not be completed.');
  return body.data as T;
}

type CartLine = WholesaleSupplierCart['items'][number];

function withQuantity(item: CartLine, quantity: number): CartLine {
  const factor = item.baseUnitQuantity != null && item.quantity > 0 ? item.baseUnitQuantity / item.quantity : 1;
  const pieces = quantity * factor;
  return {
    ...item, quantity, baseUnitQuantity: item.baseUnitQuantity == null ? item.baseUnitQuantity : pieces,
    lineTotal: Math.round(quantity * item.quotedUnitPrice * 100) / 100,
    isMoqSatisfied: quantity >= item.minimumOrderQuantity,
    isStockSufficient: !item.isOutOfStock && (item.stockAvailable == null || quantity <= item.stockAvailable),
  };
}

function summarize(cart: WholesaleSupplierCart, items: CartLine[]): WholesaleSupplierCart {
  const moqViolations = items.filter((item) => !item.isMoqSatisfied).map((item) => {
    const currentQuantity = item.quantity;
    return { productName: item.productName, currentQuantity, minimumOrderQuantity: item.minimumOrderQuantity, deficit: item.minimumOrderQuantity - currentQuantity };
  });
  return { ...cart, items, summary: { ...cart.summary,
    totalQuantity: items.reduce((total, item) => total + item.quantity, 0),
    subtotal: Math.round(items.reduce((total, item) => total + item.lineTotal, 0) * 100) / 100,
    allMoqSatisfied: !moqViolations.length, moqViolations,
    canSubmit: items.length > 0 && !moqViolations.length && items.every((item) => item.isStockSufficient),
  } };
}

interface WholesaleCartViewProps {
  embedded?: boolean;
  onBackToPos?: () => void;
  onBackToRestock?: () => void;
  onBackToOverview?: () => void;
  onOpenLiveNegotiation?: (orderId: string, orderNumber: string) => void;
}

export const WholesaleCartView: React.FC<WholesaleCartViewProps> = ({
  embedded = false,
  onBackToPos,
  onBackToRestock,
  onOpenLiveNegotiation,
}) => {
  const navigate = useNavigate();
  const { t } = useI18n();
  const { role, hasPermission } = useRole();
  const canUsePos = role === 'retailer' && hasPermission('pos.sell');
  const canViewStock = role === 'retailer' && hasPermission('inventory.read');
  const openRestock = onBackToRestock ?? (() => navigate('/inventory'));
  const openChat = (id: string, number: string) => {
    if (onOpenLiveNegotiation) onOpenLiveNegotiation(id, number);
    else navigate(`/orders?orderId=${encodeURIComponent(id)}`);
  };
  const [confirmedCarts, setCarts] = useState<WholesaleSupplierCart[]>([]);
  const [pending, setPending] = useState<Record<string, number>>({});
  const [lineErrors, setLineErrors] = useState<Record<string, string>>({});
  const queue = useRef(new Map<string, { quantity: number; confirmed: number; timer?: ReturnType<typeof setTimeout>; saving: boolean }>());
  const mounted = useRef(true);
  const carts = useMemo(() => confirmedCarts.map((cart) => {
    if (!cart.items.some((item) => pending[item.orderItemId] !== undefined)) return cart;
    const items = cart.items.map((item) => {
      const quantity = pending[item.orderItemId];
      if (quantity === undefined) return item;
      return withQuantity(item, quantity);
    });
    return summarize(cart, items);
  }), [confirmedCarts, pending]);
  const [selectedWholesalerId, setSelectedWholesalerId] = useState<string>('');
  const [isLoadingCarts, setIsLoadingCarts] = useState(true);
  const [cartError, setCartError] = useState<string | null>(null);
  const [pairedSuppliers, setPairedSuppliers] = useState<NetworkConnection[]>([]);
  const [repeatNotice, setRepeatNotice] = useState('');
  const [repeatingSupplier, setRepeatingSupplier] = useState<string | null>(null);
  
  // Modal state for submitting order
  const [submittingCart, setSubmittingCart] = useState<WholesaleSupplierCart | null>(null);
  const [submittedOrders, setSubmittedOrders] = useState<SubmittedWholesaleOrder[]>([]);
  const [successOrder, setSuccessOrder] = useState<SubmittedWholesaleOrder | null>(null);

  // Credit Limit & Overdue Freeze states (Phase 3 Task 6)
  const [blockedCreditProfile, setBlockedCreditProfile] = useState<CreditProfileSummary | null>(null);
  const [submissionWarning, setSubmissionWarning] = useState('');
  const [isCheckingCredit, setIsCheckingCredit] = useState(false);
  const [isSubmittingOrder, setIsSubmittingOrder] = useState(false);

  const loadCarts = async () => {
    if (queue.current.size) return;
    setIsLoadingCarts(true);
    setCartError(null);
    try {
      const data = await requestCartApi<{ totalCarts: number; carts: WholesaleSupplierCart[] }>('/api/v1/cart');
      const loadedCarts = data.carts || [];
      setCarts(loadedCarts);
      setSelectedWholesalerId((current) => loadedCarts.some((cart) => cart.wholesaler.wholesalerId === current)
        ? current
        : loadedCarts[0]?.wholesaler.wholesalerId || '');
    } catch (error) {
      setCartError(error instanceof Error ? error.message : 'Could not load wholesale carts.');
      setCarts([]);
    } finally {
      setIsLoadingCarts(false);
    }
  };

  useEffect(() => { void loadCarts(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    networkRequest<NetworkPartners>('/api/v1/network/partners', { signal: controller.signal })
      .then((partners) => { if (!controller.signal.aborted) setPairedSuppliers(partners.suppliers); })
      .catch(() => { if (!controller.signal.aborted) setPairedSuppliers([]); });
    return () => controller.abort();
  }, []);

  const repeatOrder = async (supplierId: string) => {
    if (queue.current.size) return;
    if (repeatingSupplier) return;
    setRepeatingSupplier(supplierId);
    setRepeatNotice('');
    setCartError(null);
    try {
      const result = await repeatLastOrder(supplierId);
      setRepeatNotice(`${result.addedItems.length} added from ${result.sourceOrderNumber}. ${result.skippedItems.length} skipped${result.skippedItems.length ? ` (${result.skippedItems.map((item) => item.productName).join(', ')})` : ''}.`);
      if (result.addedItems.length) {
        setSelectedWholesalerId(supplierId);
        notifyCartUpdated();
        await loadCarts();
      }
    } catch (failure) { setCartError(failure instanceof Error ? failure.message : 'Could not repeat the last order.'); }
    finally { setRepeatingSupplier(null); }
  };
  const repeatButton = (supplierId: string) => <button type="button" disabled={!!repeatingSupplier}
    className="min-h-12 rounded-xl border border-blue-200 px-3 text-base font-semibold text-blue-800 hover:bg-blue-50 disabled:opacity-50"
    onClick={() => void repeatOrder(supplierId)}>{repeatingSupplier === supplierId ? 'Repeating…' : 'Repeat Last Order'}</button>;

  // Active selected cart
  const currentCart = useMemo(() => {
    return carts.find((c) => c.wholesaler.wholesalerId === selectedWholesalerId) || carts[0] || null;
  }, [carts, selectedWholesalerId]);

  // Aggregate stats across all supplier carts
  const overallStats = useMemo(() => {
    const totalSuppliers = carts.length;
    let totalItems = 0;
    let totalUnits = 0;
    let totalValue = 0;
    let allCompliant = true;

    carts.forEach((cart) => {
      totalItems += cart.items.length;
      cart.items.forEach((item) => {
        totalUnits += item.quantity;
        totalValue += item.lineTotal;
        if (!item.isMoqSatisfied) {
          allCompliant = false;
        }
      });
    });

    return {
      totalSuppliers,
      totalItems,
      totalUnits,
      totalValue,
      allCompliant,
    };
  }, [carts]);

  async function saveQuantity(orderItemId: string) {
    const entry = queue.current.get(orderItemId);
    if (!entry || entry.saving) return;
    entry.saving = true;
    entry.timer = undefined;
    const quantity = entry.quantity;
    try {
      await requestCartApi(`/api/v1/cart/items/${encodeURIComponent(orderItemId)}`, {
        method: 'PATCH', body: JSON.stringify({ quantity }),
      });
      entry.confirmed = quantity;
      if (mounted.current) setCarts((previous) => previous.map((cart) => cart.items.some((item) => item.orderItemId === orderItemId)
        ? summarize(cart, cart.items.map((item) => item.orderItemId === orderItemId ? withQuantity(item, quantity) : item))
        : cart));
      notifyCartUpdated();
    } catch (error) {
      if (entry.quantity === quantity && mounted.current) setLineErrors((previous) => ({
        ...previous, [orderItemId]: error instanceof Error ? error.message : 'Could not update the cart item.',
      }));
    } finally {
      entry.saving = false;
      if (entry.quantity !== quantity && entry.quantity !== entry.confirmed) {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => void saveQuantity(orderItemId), mounted.current ? 300 : 0);
      } else {
        clearTimeout(entry.timer);
        queue.current.delete(orderItemId);
        if (mounted.current) setPending((previous) => {
          const next = { ...previous };
          delete next[orderItemId];
          return next;
        });
      }
    }
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const [id, entry] of queue.current) {
        clearTimeout(entry.timer);
        if (!entry.saving) void saveQuantity(id);
      }
    };
  }, []);

  const handleUpdateQuantity = (_wholesalerId: string, orderItemId: string, newQty: number) => {
    const item = confirmedCarts.flatMap((cart) => cart.items).find((line) => line.orderItemId === orderItemId);
    if (!item || !Number.isSafeInteger(newQty) || newQty < 1) return;
    const entry = queue.current.get(orderItemId) ?? { quantity: newQty, confirmed: item.quantity, saving: false };
    entry.quantity = newQty;
    queue.current.set(orderItemId, entry);
    setPending((previous) => ({ ...previous, [orderItemId]: newQty }));
    setLineErrors((previous) => ({ ...previous, [orderItemId]: '' }));
    clearTimeout(entry.timer);
    if (!entry.saving) entry.timer = setTimeout(() => void saveQuantity(orderItemId), 300);
  };

  // Fix MOQ to minimum requirement with 1-click
  const handleFixMoq = (wholesalerId: string, orderItemId: string) => {
    const item = carts.find((cart) => cart.wholesaler.wholesalerId === wholesalerId)?.items.find((cartItem) => cartItem.orderItemId === orderItemId);
    if (item) void handleUpdateQuantity(wholesalerId, orderItemId, item.minimumOrderQuantity);
  };

  // Fix all MOQs for current supplier
  const handleFixAllMoqs = (wholesalerId: string) => {
    const cart = carts.find((candidate) => candidate.wholesaler.wholesalerId === wholesalerId);
    if (!cart || queue.current.size) return;
    void Promise.all(cart.items.filter((item) => !item.isMoqSatisfied).map((item) =>
      requestCartApi(`/api/v1/cart/items/${encodeURIComponent(item.orderItemId)}`, {
        method: 'PATCH', body: JSON.stringify({ quantity: item.minimumOrderQuantity }),
      }).then(notifyCartUpdated)
    )).then(loadCarts).catch((error) => setCartError(error instanceof Error ? error.message : 'Could not update cart quantities.'));
  };

  // Remove single line item
  const handleRemoveItem = async (_wholesalerId: string, orderItemId: string) => {
    if (queue.current.size) return;
    try {
      await requestCartApi(`/api/v1/cart/items/${encodeURIComponent(orderItemId)}`, { method: 'DELETE' });
      notifyCartUpdated();
      await loadCarts();
    } catch (error) {
      setCartError(error instanceof Error ? error.message : 'Could not remove the cart item.');
    }
  };

  // Clear entire cart for a supplier
  const handleClearSupplierCart = async (wholesalerId: string) => {
    if (queue.current.size) return;
    try {
      await requestCartApi(`/api/v1/cart/wholesaler/${encodeURIComponent(wholesalerId)}`, { method: 'DELETE' });
      notifyCartUpdated();
      await loadCarts();
    } catch (error) {
      setCartError(error instanceof Error ? error.message : 'Could not clear this supplier cart.');
    }
  };

  // Update delivery method
  const handleSetDeliveryMethod = (
    wholesalerId: string, 
    method: 'local_driver' | 'threePL_shipping'
  ) => {
    setCarts((prevCarts) =>
      prevCarts.map((cart) => {
        if (cart.wholesaler.wholesalerId !== wholesalerId) return cart;
        return {
          ...cart,
          deliveryMethod: method,
        };
      })
    );
  };

  // Initiate order submission with Credit Limit & Overdue verification gate
  const handleInitiateOrderSubmission = async (cart: WholesaleSupplierCart) => {
    if (queue.current.size) return;
    setIsCheckingCredit(true);
    setSubmissionWarning('');
    try {
      const profile = await LedgerService.getCreditProfile(cart.connectionId ?? cart.wholesaler.wholesalerId,
        { cartTotal: cart.summary.subtotal, orderId: cart.orderId });

      if (!(profile.canOrder ?? !profile.isBlocked)) {
        setBlockedCreditProfile(profile);
        setIsCheckingCredit(false);
        return;
      }
      if (profile.canSubmitWithWarning) setSubmissionWarning('You can submit this order. Your wholesaler must approve the overdue balance before the deal can be locked.');
      else if (profile.overdueAction === 'reminder_only') setSubmissionWarning('Some Khata bills are overdue. You can still submit this order.');
    } catch (e) {
      setCartError(e instanceof Error ? e.message : 'Credit eligibility could not be checked.');
      setIsCheckingCredit(false);
      return;
    }
    setIsCheckingCredit(false);
    setSubmittingCart(cart);
  };

  // Confirm order submission to live bargaining
  const handleConfirmOrderSubmission = async () => {
    if (!submittingCart) return;
    setIsSubmittingOrder(true);
    setCartError(null);
    try {
      const submitted = await requestCartApi<SubmittedWholesaleOrder>(`/api/v1/cart/wholesaler/${encodeURIComponent(submittingCart.wholesaler.wholesalerId)}/submit`, {
        method: 'POST',
        body: JSON.stringify({ deliveryMethod: submittingCart.deliveryMethod || 'local_driver' }),
      });
      const recorded = { ...submitted, submittedAt: new Date().toLocaleString(), deliveryMethod: submittingCart.deliveryMethod || 'local_driver' };
      const submittedSupplierId = submittingCart.wholesaler.wholesalerId;
      setCarts((prev) => prev.filter((cart) => cart.wholesaler.wholesalerId !== submittedSupplierId));
      setSubmittingCart(null);
      notifyCartUpdated();
      await loadCarts();
      if (onOpenLiveNegotiation) {
        onOpenLiveNegotiation(recorded.orderId, recorded.orderNumber);
      } else {
        setSubmittedOrders((prev) => [recorded, ...prev]);
        setSuccessOrder(recorded);
      }
    } catch (error) {
      setCartError(error instanceof Error ? error.message : 'Could not submit this order.');
    } finally {
      setIsSubmittingOrder(false);
    }
  };

  return (
    <div className="space-y-8 animate-in fade-in duration-300">
      {!embedded && (
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-200 pb-6">
        <div className="space-y-1">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-amber-50 border border-amber-200 text-amber-600 flex items-center justify-center shadow-lg shadow-amber-500/10">
              <ShoppingCart className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-2xl font-black text-slate-900 tracking-tight">
                {t("Wholesale Restock Carts")}
              </h1>
              <p className="text-xs text-slate-400">
                {t('Review supplier carts before you submit an order.')}
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {canViewStock && <button type="button"
            onClick={openRestock}
            className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white border border-slate-200 hover:border-slate-300 text-slate-700 text-xs font-semibold transition"
          >
            <ArrowLeft className="w-3.5 h-3.5" /> {t("Back to Restock Alerts")}
          </button>}
          {canUsePos && <button type="button"
            onClick={onBackToPos ?? (() => navigate('/pos'))}
            className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white border border-slate-200 hover:border-slate-300 text-slate-700 text-xs font-semibold transition"
          >
            <Store className="w-3.5 h-3.5 text-amber-600" /> {t("POS Billing")}
          </button>}
          <button type="button" onClick={() => void loadCarts()} disabled={isLoadingCarts} className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white border border-slate-200 text-slate-700 hover:bg-slate-50 text-xs font-medium transition disabled:opacity-50">
            {t("Refresh carts")}
          </button>
        </div>
      </div>)}

{cartError && <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{cartError}</div>}
      {repeatNotice && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-base text-emerald-900">{repeatNotice}</p>}

      {/* Aggregate Carts Summary Banner */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 rounded-2xl bg-white border border-slate-200 flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-amber-50 text-amber-600 border border-amber-200 flex items-center justify-center">
            <Building2 className="w-6 h-6" />
          </div>
          <div>
            <span className="text-[10px] uppercase font-bold text-slate-500 tracking-wider">{t("Suppliers Active")}</span>
            <div className="text-xl font-black text-slate-900">{overallStats.totalSuppliers} {t("Distributors")}</div>
            <span className="text-[11px] text-slate-400">{t("Isolated order drafts")}</span>
          </div>
        </div>

        <div className="p-4 rounded-2xl bg-white border border-slate-200 flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-blue-50 text-blue-600 border border-blue-200 flex items-center justify-center">
            <Package className="w-6 h-6" />
          </div>
          <div>
            <span className="text-[10px] uppercase font-bold text-slate-500 tracking-wider">{t("Total Restock Units")}</span>
            <div className="text-xl font-black text-slate-900">{overallStats.totalUnits} {t("Units")}</div>
            <span className="text-[11px] text-slate-400">{overallStats.totalItems} distinct line items</span>
          </div>
        </div>

        <div className="p-4 rounded-2xl bg-white border border-slate-200 flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-emerald-50 text-emerald-600 border border-emerald-200 flex items-center justify-center">
            <Sparkles className="w-6 h-6" />
          </div>
          <div>
            <span className="text-[10px] uppercase font-bold text-slate-500 tracking-wider">{t("Total Cart Estimate")}</span>
            <div className="text-xl font-black text-emerald-600">
              ₹{overallStats.totalValue.toLocaleString('en-IN')}
            </div>
            <span className="text-[11px] text-slate-400">{t("Before live bargaining")}</span>
          </div>
        </div>

        <div className="p-4 rounded-2xl bg-white border border-slate-200 flex items-center gap-4">
          <div className={`w-12 h-12 rounded-xl flex items-center justify-center ${
            overallStats.allCompliant 
              ? 'bg-emerald-50 text-emerald-600 border border-emerald-200' 
              : 'bg-rose-50 text-rose-600 border border-rose-200'
          }`}>
            {overallStats.allCompliant ? (
              <CheckCircle2 className="w-6 h-6" />
            ) : (
              <AlertTriangle className="w-6 h-6" />
            )}
          </div>
          <div>
            <span className="text-[10px] uppercase font-bold text-slate-500 tracking-wider">{t("MOQ Compliance")}</span>
            <div className={`text-base font-bold ${overallStats.allCompliant ? 'text-emerald-600' : 'text-rose-600'}`}>
              {overallStats.allCompliant ? '100% Satisfied' : 'MOQ Deficit Found'}
            </div>
            <span className="text-[11px] text-slate-400">
              {overallStats.allCompliant ? 'Ready for live rate locking' : 'Adjust unit quantities'}
            </span>
          </div>
        </div>
      </div>

      {/* Main Multi-Supplier View Area */}
      {isLoadingCarts ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-500">{t("Loading your wholesale carts…")}</div>
      ) : carts.every((cart) => cart.items.length === 0) ? (
        <div className="rounded-3xl bg-white border border-slate-200 p-12 text-center space-y-4">
          <div className="w-16 h-16 rounded-2xl bg-slate-100 text-slate-500 flex items-center justify-center mx-auto">
            <ShoppingCart className="w-8 h-8" />
          </div>
          <div className="max-w-md mx-auto space-y-2">
            <h3 className="text-lg font-bold text-slate-900">{t("All Wholesale Carts Are Empty")}</h3>
            <p className="text-xs text-slate-400">
              {t('Add products from a connected supplier or a low-stock alert.')}
            </p>
          </div>
          <div className="pt-2 flex justify-center gap-3">
            {hasPermission('orders.read') && <Link to="/network" className="inline-flex min-h-12 items-center rounded-xl bg-blue-700 px-4 text-base font-semibold text-white">{t("Browse Connected Suppliers")}</Link>}
          </div>
          {pairedSuppliers.map((entry) => <div key={entry.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 p-3 text-left">
            <Link to={`/network/supplier/${encodeURIComponent(entry.partner.id)}`} className="text-base font-semibold text-blue-800">{entry.partner.businessName}</Link>
            {repeatButton(entry.partner.id)}
          </div>)}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          {/* Left Column: Supplier Tabs List (4 Cols) */}
          <div className="lg:col-span-4 space-y-3">
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-bold text-slate-400 uppercase tracking-wider">
                {t('Choose supplier ({count})', { count: carts.length })}
              </span>
              <span className="text-[11px] text-slate-500">Click to inspect</span>
            </div>

            <div className="space-y-2.5">
              {carts.map((cart) => {
                const isSelected = cart.wholesaler.wholesalerId === currentCart?.wholesaler.wholesalerId;
                const hasViolations = cart.summary.moqViolations.length > 0;

                return (
                  <div
                    key={cart.wholesaler.wholesalerId}
                    onClick={() => setSelectedWholesalerId(cart.wholesaler.wholesalerId)}
                    className={`p-4 rounded-2xl cursor-pointer transition-all border text-left flex flex-col justify-between space-y-3 ${
                      isSelected
                        ? 'bg-white border-blue-500 shadow-sm ring-1 ring-blue-500/20'
                        : 'bg-white border-slate-200 hover:border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    <div>
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-mono font-bold text-amber-600">
                          {cart.orderNumber}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {hasViolations ? (
                            <span className="text-[10px] px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 font-semibold">
                              {t("MOQ Deficit")}
                            </span>
                          ) : (
                            <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold">
                              {t("MOQ Met")}
                            </span>
                          )}
                        </div>
                      </div>

                      <h3 className="font-bold text-slate-900 text-sm mt-1.5 line-clamp-1">
                        {cart.wholesaler.businessName}
                      </h3>
                      <p className="text-[11px] text-slate-400">
                        {cart.wholesaler.businessCategory || 'FMCG Distributor'} &bull; {cart.items.length} items
                      </p>
                    </div>

                    <div className="pt-2 border-t border-slate-200 flex items-center justify-between text-xs">
                      <div>
                        <span className="text-[10px] text-slate-500 block">{t("Draft Subtotal")}</span>
                        <span className="font-extrabold text-slate-900">
                          ₹{cart.summary.subtotal.toLocaleString('en-IN')}
                        </span>
                      </div>

                      <div className="text-right">
                        <span className="text-[10px] text-slate-500 block">{t("Total Qty")}</span>
                        <span className="font-semibold text-slate-700">
                          {cart.summary.totalQuantity} {t("Units")}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Submitted Orders History Preview */}
            {submittedOrders.length > 0 && (
              <div className="mt-6 p-4 rounded-2xl bg-emerald-50 border border-emerald-200 space-y-3">
                <div className="flex items-center gap-2 text-emerald-600 text-xs font-bold uppercase tracking-wider">
                  <CheckCircle2 className="w-4 h-4" /> Submitted to Live Bargaining ({submittedOrders.length})
                </div>
                <div className="space-y-2">
                  {submittedOrders.map((sub) => (
                    <div key={sub.orderId} className="p-2.5 rounded-xl bg-slate-50 border border-emerald-200 text-xs space-y-1">
                      <div className="flex justify-between items-center">
                        <span className="font-mono font-bold text-emerald-600">{sub.orderNumber}</span>
                        <span className="text-[10px] text-slate-400">{sub.submittedAt}</span>
                      </div>
                      <div className="text-slate-800 font-medium truncate">{sub.wholesalerName}</div>
                      <div className="flex justify-between text-[11px] text-slate-400">
                        <span>{sub.totalItems} items ({sub.deliveryMethod})</span>
                        <span className="font-bold text-emerald-700">₹{sub.subtotal.toLocaleString('en-IN')}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Right Column: Selected Supplier Cart Details & Actions (8 Cols) */}
          {currentCart && (
            <div className="lg:col-span-8 space-y-6">
              {/* Supplier Header Card */}
              <div className="p-6 rounded-3xl bg-white border border-slate-200 space-y-4 shadow-sm">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 pb-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-mono font-bold text-amber-600 bg-amber-50 px-2 py-0.5 rounded border border-amber-200">
                        {currentCart.orderNumber}
                      </span>
                      <span className="text-xs px-2 py-0.5 rounded bg-blue-50 text-blue-600 border border-blue-200 font-medium">
                        Status: Negotiating / Draft
                      </span>
                    </div>
                    <h2 className="text-xl font-black text-slate-900 mt-1">
                      {currentCart.wholesaler.businessName}
                    </h2>
                    <div className="text-xs text-slate-400 flex flex-wrap items-center gap-x-3 gap-y-1 mt-1">
                      {currentCart.wholesaler.phoneNumber && (
                        <span>Phone: <span className="text-slate-700">{currentCart.wholesaler.phoneNumber}</span></span>
                      )}
                      {currentCart.wholesaler.gstNumber && (
                        <span>GST: <span className="font-mono text-slate-700">{currentCart.wholesaler.gstNumber}</span></span>
                      )}
                      <span>Category: <span className="text-slate-700">{currentCart.wholesaler.businessCategory || 'FMCG Goods'}</span></span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {repeatButton(currentCart.wholesaler.wholesalerId)}
                    <button
                      onClick={() => handleClearSupplierCart(currentCart.wholesaler.wholesalerId)}
                      className="px-3 py-1.5 rounded-xl text-xs font-semibold text-rose-600 hover:text-rose-700 bg-rose-50 hover:bg-rose-50 border border-rose-200 transition flex items-center gap-1.5"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> {t("Clear Supplier Cart")}
                    </button>
                  </div>
                </div>

                {/* Delivery Method Selector */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
                  <div>
                    <span className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                      <Truck className="w-4 h-4 text-amber-600" /> Fulfillment Delivery Method:
                    </span>
                    <span className="text-[11px] text-slate-500">Select how this wholesaler will dispatch goods</span>
                  </div>

                  <div className="flex items-center gap-2 bg-slate-50 p-1 rounded-xl border border-slate-200 text-xs">
                    <button
                      onClick={() => handleSetDeliveryMethod(currentCart.wholesaler.wholesalerId, 'local_driver')}
                      className={`px-3 py-1.5 rounded-lg font-semibold transition ${
                        (currentCart.deliveryMethod ?? 'local_driver') === 'local_driver'
                          ? 'bg-blue-600 text-white shadow-sm font-bold'
                          : 'text-slate-400 hover:text-slate-800'
                      }`}
                    >
                      {t("Local Van / Tempo")}
                    </button>
                    <button
                      onClick={() => handleSetDeliveryMethod(currentCart.wholesaler.wholesalerId, 'threePL_shipping')}
                      className={`px-3 py-1.5 rounded-lg font-semibold transition ${
                        currentCart.deliveryMethod === 'threePL_shipping'
                          ? 'bg-blue-600 text-white shadow-sm font-bold'
                          : 'text-slate-400 hover:text-slate-800'
                      }`}
                    >
                      {t("3PL Shipping / Courier")}
                    </button>
                  </div>
                </div>

                {/* MOQ Violation Warning Banner */}
                {!currentCart.summary.allMoqSatisfied && (
                  <div className="p-4 rounded-2xl bg-rose-50 border border-rose-200 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                    <div className="flex items-start gap-3">
                      <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
                      <div>
                        <h4 className="text-sm font-bold text-rose-700">{t("Minimum Order Quantity (MOQ) Not Met")}</h4>
                        <p className="text-xs text-rose-600/80 mt-0.5">
                          {currentCart.summary.moqViolations.length} item(s) are below the supplier's wholesale threshold. You must satisfy MOQs before locking rates.
                        </p>
                      </div>
                    </div>
                    <button
                      onClick={() => handleFixAllMoqs(currentCart.wholesaler.wholesalerId)}
                      className="px-3.5 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs transition shrink-0 shadow-sm"
                    >
                      {t("Fix All MOQs")}
                    </button>
                  </div>
                )}
              </div>

              {/* Line Items Table / List */}
              <div className="space-y-3">
                <div className="flex items-center justify-between px-1">
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <Package className="w-4 h-4 text-amber-600" /> Cart Line Items ({currentCart.items.length})
                  </h3>
                  <span className="text-xs text-slate-400">
                    Calculated at wholesale quote rates
                  </span>
                </div>

                <div className="space-y-2.5">
                  {currentCart.items.map((item) => {
                    const isBelowMoq = !item.isMoqSatisfied;
                    const deficit = item.minimumOrderQuantity - item.quantity;

                    return (
                      <div
                        key={item.orderItemId}
                        className={`p-4 rounded-2xl border transition-all ${
                          isBelowMoq
                            ? 'bg-rose-50 border-rose-200'
                            : 'bg-white border-slate-200 hover:border-slate-300'
                        }`}
                      >
                        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                          {/* Item Info */}
                          <div className="space-y-1.5 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              {item.brandName && (
                                <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-slate-50 text-slate-600 border border-slate-200">
                                  {item.brandName}
                                </span>
                              )}
                              {item.barcode?.trim() && <span className="text-xs font-mono text-slate-500">#{item.barcode}</span>}

                              {/* Yellow Near-Expiry Badge (<= 45 days) */}
                              {item.isNearExpiryWarning && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200 shadow-xs">
                                  <AlertTriangle className="w-3 h-3 text-amber-600" />
                                  ⚠️ Near-Expiry: {item.daysUntilExpiry} days left {item.batchNumber ? `(${item.batchNumber})` : ''}
                                </span>
                              )}

                              {/* Near-Expiry Clearance Tag (<= 60 days) */}
                              {item.isNearExpiryClearance && !item.isNearExpiryWarning && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-md bg-orange-50 text-orange-800 border border-orange-200">
                                  <Sparkles className="w-3 h-3 text-orange-600" />
                                  {t("Near-Expiry Clearance")} {item.batchNumber ? `[Batch: ${item.batchNumber}]` : ''}
                                </span>
                              )}

                              {/* Out of Stock in Godown Badge */}
                              {(item.isOutOfStock || item.stockAvailable === 0) && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-md bg-rose-50 text-rose-700 border border-rose-200">
                                  <AlertTriangle className="w-3 h-3 text-rose-600" />
                                  {t("Out of Stock in Wholesaler Godown")}
                                </span>
                              )}
                            </div>

                            <h4 className="font-bold text-slate-900 text-base">
                              {item.productName}
                            </h4>

                            <div className="text-xs text-slate-400 flex flex-wrap items-center gap-x-3 gap-y-1">
                              <span>
                                Quoted Price: <span className="font-bold text-slate-800">₹{item.quotedUnitPrice.toFixed(2)}</span> / {item.unitName || item.unitOfMeasure}
                              </span>
                              <span>&bull;</span>
                              <span>
                                Wholesaler MOQ: <span className="font-bold text-amber-600">{item.minimumOrderQuantity} × {item.unitName || item.unitOfMeasure}</span>
                                {item.baseUnitQuantity != null && item.unitName && <> · {item.quantity} × {item.unitName} = {item.baseUnitQuantity} pcs</>}
                              </span>
                              <span>&bull;</span>
                              <span className={item.stockAvailable === 0 ? 'text-rose-600 font-bold' : 'text-slate-500'}>
                                In Supplier Stock: {item.stockAvailable ?? 0}
                              </span>
                              {item.batchNumber && (
                                <>
                                  <span>&bull;</span>
                                  <span className="font-mono text-slate-400 text-[11px]">Batch: {item.batchNumber}</span>
                                </>
                              )}
                              {item.expiryDate && (
                                <>
                                  <span>&bull;</span>
                                  <span className="text-slate-400 text-[11px]">Expiry: {item.expiryDate}</span>
                                </>
                              )}
                            </div>
                          </div>

                          {/* Stepper Controls & Actions */}
                          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 border-t border-slate-200 pt-3 md:justify-end md:border-t-0 md:pt-0">
                            {/* Quantity Stepper */}
                            <div className="flex flex-col items-center gap-1">
                              <div className="flex items-center gap-2 bg-slate-50 p-1 rounded-xl border border-slate-200">
                                <button
                                  onClick={() => handleUpdateQuantity(
                                    currentCart.wholesaler.wholesalerId, 
                                    item.orderItemId, 
                                    item.quantity - 1
                                  )}
                                  disabled={item.quantity <= 1 || item.isOutOfStock || item.stockAvailable === 0}
                                  aria-label={t('Decrease quantity')}
                                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-800 transition hover:bg-slate-200 disabled:opacity-40"
                                >
                                  <Minus className="w-3.5 h-3.5" />
                                </button>
                                
                                <input
                                  type="number"
                                  disabled={item.isOutOfStock || item.stockAvailable === 0}
                                  value={item.quantity}
                                  onChange={(e) => {
                                    const val = parseInt(e.target.value, 10);
                                    if (!isNaN(val) && val >= 1) {
                                      handleUpdateQuantity(currentCart.wholesaler.wholesalerId, item.orderItemId, val);
                                    }
                                  }}
                                  className="w-14 text-center font-bold text-sm bg-transparent text-slate-900 focus:outline-none disabled:text-slate-500"
                                />

                                <button
                                  onClick={() => handleUpdateQuantity(
                                    currentCart.wholesaler.wholesalerId, 
                                    item.orderItemId, 
                                    item.quantity + 1
                                  )}
                                  disabled={item.isOutOfStock || item.stockAvailable === 0 || (item.stockAvailable !== null && item.quantity >= item.stockAvailable!)}
                                  title={item.isOutOfStock || item.stockAvailable === 0 ? 'Item out of stock in wholesaler godown' : 'Increase quantity'}
                                  aria-label={t('Increase quantity')}
                                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-800 transition hover:bg-slate-200 disabled:opacity-40"
                                >
                                  <Plus className="w-3.5 h-3.5" />
                                </button>
                              </div>

                              {pending[item.orderItemId] !== undefined && <span role="status" className="text-xs text-slate-500">{t('Saving…')}</span>}
                              {lineErrors[item.orderItemId] && <p role="alert" className="max-w-52 break-words text-xs text-rose-800">{lineErrors[item.orderItemId]}</p>}
                              {/* MOQ Status Badge & 1-Click Fix */}
                              {isBelowMoq ? (
                                <div className="flex items-center gap-1.5">
                                  <span className="text-[10px] font-bold text-rose-600">
                                    Below MOQ (-{deficit})
                                  </span>
                                  <button
                                    onClick={() => handleFixMoq(currentCart.wholesaler.wholesalerId, item.orderItemId)}
                                    className="text-[10px] font-bold text-rose-700 underline hover:text-slate-900"
                                  >
                                    Bump to {item.minimumOrderQuantity}
                                  </button>
                                </div>
                              ) : (
                                <span className="text-[10px] font-semibold text-emerald-600 flex items-center gap-1">
                                  <CheckCircle2 className="w-3 h-3" /> {t("MOQ Satisfied")}
                                </span>
                              )}
                            </div>

                            {/* Line Total */}
                            <div className="min-w-0 flex-1 break-words text-right">
                              <span className="text-[10px] text-slate-500 block uppercase tracking-wider">{t("Line Total")}</span>
                              <span className="text-base font-black text-amber-600">
                                ₹{item.lineTotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </span>
                            </div>

                            {/* Trash Button */}
                            <button
                              onClick={() => handleRemoveItem(currentCart.wholesaler.wholesalerId, item.orderItemId)}
                              aria-label={t("Remove item from draft order")}
                              className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-slate-500 transition hover:bg-rose-50 hover:text-rose-600"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Order Submission Action Footer */}
              <div className="p-6 rounded-3xl bg-white border border-slate-200 space-y-5 shadow-sm">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 pb-5">
                  <div className="space-y-1">
                    <span className="text-xs uppercase font-bold text-slate-400 tracking-wider">
                      {t("Supplier Order Breakdown")}
                    </span>
                    <div className="text-xs text-slate-400">
                      Total Units: <span className="text-slate-900 font-semibold">{currentCart.summary.totalQuantity} {currentCart.items.length === 1 ? 'item' : 'items'}</span> &bull; 
                      Dispatch: <span className="text-slate-900 font-semibold">{currentCart.deliveryMethod === 'threePL_shipping' ? '3PL Shipping' : 'Local Van Delivery'}</span>
                    </div>
                  </div>

                  <div className="text-right">
                    <span className="text-xs text-slate-400 block">{t("Total Quoted Subtotal")}</span>
                    <span className="text-2xl font-black text-amber-600">
                      ₹{currentCart.summary.subtotal.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                    </span>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
                  <div className="text-xs text-slate-400 flex items-center gap-2">
                    <FileText className="w-4 h-4 text-slate-500" />
                    <span>{t('Sending this order opens a negotiation with your supplier.')}</span>
                  </div>

                  <button
                    id="btn-submit-cart"
                    onClick={() => handleInitiateOrderSubmission(currentCart)}
                    disabled={!currentCart.summary.canSubmit || Object.keys(pending).length > 0 || isCheckingCredit || isSubmittingOrder}
                    className={`w-full sm:w-auto px-6 py-3 rounded-2xl font-black text-sm flex items-center justify-center gap-2 shadow-lg transition-all transform active:scale-95 ${
                      currentCart.summary.canSubmit
                        ? 'bg-blue-600 hover:bg-blue-700 text-white shadow-sm cursor-pointer'
                        : 'bg-slate-100 text-slate-400 border border-slate-200 cursor-not-allowed shadow-none'
                    }`}
                  >
                    <MessageSquare className="w-4 h-4" />
                    {isCheckingCredit ? 'Verifying Credit Line...' : 'Submit for Live Price Bargaining'}
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Order Submission Confirmation Modal */}
      {submittingCart && (
        <ModalBackdrop onClose={() => { if (!isSubmittingOrder) setSubmittingCart(null); }} className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div data-modal-regions data-modal-card className="bg-white border border-slate-200 rounded-3xl max-w-lg w-full p-6 sm:p-8 space-y-6 shadow-2xl animate-in zoom-in-95 duration-200">
            <div data-modal-header className="flex items-center justify-between border-b border-slate-200 pb-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-amber-50 text-amber-600 border border-amber-200 flex items-center justify-center">
                  <MessageSquare className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-black text-slate-900 text-lg">{t("Submit Restock Order")}</h3>
                  <span className="text-xs font-mono text-amber-600">{submittingCart.orderNumber}</span>
                </div>
              </div>
              <button 
                disabled={isSubmittingOrder} onClick={() => setSubmittingCart(null)}
                className="p-1 rounded-xl text-slate-400 hover:text-slate-900 hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
<div data-modal-body>

            <div className="space-y-4 text-xs">
              {submissionWarning && <p role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-base text-amber-950">{submissionWarning}</p>}
              <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-2">
                <div className="flex justify-between">
                  <span className="text-slate-400">Wholesaler:</span>
                  <span className="font-bold text-slate-900">{submittingCart.wholesaler.businessName}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Total Items:</span>
                  <span className="font-bold text-slate-900">{submittingCart.items.length} Products ({submittingCart.summary.totalQuantity} units)</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Fulfillment Method:</span>
                  <span className="font-bold text-amber-600">
                    {submittingCart.deliveryMethod === 'threePL_shipping' ? '3PL Shipping / Courier' : 'Local Van / Tempo Handover'}
                  </span>
                </div>
                <div className="flex justify-between pt-2 border-t border-slate-200 text-sm">
                  <span className="text-slate-400 font-semibold">Initial Cart Total:</span>
                  <span className="font-black text-amber-600">₹{submittingCart.summary.subtotal.toLocaleString('en-IN')}</span>
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-blue-50 border border-blue-200 text-blue-800 space-y-1">
                <div className="font-bold text-blue-900 flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5" /> {t("What happens next?")}
                </div>
                <p className="text-[11px] text-blue-800/80 leading-relaxed">
                  {t('Negotiate with {supplier} and confirm the final rate together before dispatch.', { supplier: submittingCart.wholesaler.businessName })}
                </p>
              </div>
            </div>

            </div>
<div data-modal-footer className="flex items-center justify-end gap-3 pt-2">
              <button
                disabled={isSubmittingOrder} onClick={() => setSubmittingCart(null)}
                className="px-4 py-2.5 rounded-xl text-slate-700 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 text-xs font-semibold transition"
              >
                {t("Cancel")}
              </button>
              <button
                onClick={handleConfirmOrderSubmission}
                disabled={isSubmittingOrder}
                className="px-6 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-black text-xs shadow-sm transition"
              >
                {isSubmittingOrder ? 'Submitting RFQ…' : 'Confirm &amp; Start Live Bargaining'}
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}

      {/* Success Modal / Banner */}
      {successOrder && (
        <ModalBackdrop onClose={() => setSuccessOrder(null)} className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div data-modal-card className="bg-white border border-emerald-200 rounded-3xl max-w-md w-full p-6 sm:p-8 space-y-5 text-center shadow-2xl animate-in zoom-in-95 duration-200">
            <div className="w-16 h-16 rounded-3xl bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto shadow-lg shadow-emerald-500/20">
              <CheckCircle2 className="w-8 h-8" />
            </div>

            <div className="space-y-2">
              <h3 className="text-xl font-black text-slate-900">{t("Order Submitted for Negotiation!")}</h3>
              <p className="text-xs text-slate-400">
                {t("Draft")} <span className="font-mono text-amber-600">{successOrder.orderNumber}</span> sent to{' '}
                <strong className="text-slate-900">{successOrder.wholesalerName}</strong>.
              </p>
            </div>

            <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 text-xs space-y-2 text-left">
              <div className="flex justify-between">
                <span className="text-slate-400">Subtotal:</span>
                <span className="font-bold text-emerald-600">₹{successOrder.subtotal.toLocaleString('en-IN')}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Items:</span>
                <span className="font-semibold text-slate-800">{successOrder.totalItems} distinct line items</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Status:</span>
                <span className="font-bold text-amber-600">{t("Pending Live Price Bargaining")}</span>
              </div>
            </div>

            <div data-modal-footer className="pt-2 flex flex-col gap-2.5">
              {hasPermission('orders.read') && (
                <button
                  onClick={() => {
                    const oId = successOrder.orderId;
                    const oNum = successOrder.orderNumber;
                    setSuccessOrder(null);
                    openChat(oId, oNum);
                  }}
                  className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-black text-xs shadow-sm flex items-center justify-center gap-2 transition"
                >
                  <MessageSquare className="w-4 h-4" /> {t("Open Chat & Negotiate")}
                </button>
              )}
              <button
                onClick={() => {
                  setSuccessOrder(null);
                }}
                className="w-full py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs shadow-md transition"
              >
                {t("Continue Managing Wholesale Carts")}
              </button>
              {canUsePos && <button type="button"
                onClick={onBackToPos ?? (() => navigate('/pos'))}
                className="w-full py-2.5 rounded-xl bg-white hover:bg-slate-100 text-slate-400 hover:text-slate-800 font-semibold text-xs border border-slate-200 transition"
              >
                {t("Return to POS Billing Counter")}
              </button>}
            </div>
          </div>
        </ModalBackdrop>
      )}
      {/* High-Visibility Blocking Alert Modal (Phase 3 Task 6) */}
      {blockedCreditProfile && (
        <RetailerCreditFreezeModal
          creditProfile={blockedCreditProfile}
          onClose={() => setBlockedCreditProfile(null)}
        />
      )}
    </div>
  );
};
