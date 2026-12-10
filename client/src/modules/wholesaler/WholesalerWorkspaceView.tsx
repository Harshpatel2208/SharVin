import { useI18n } from '../../i18n/I18nContext';
import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Layers,
  CheckCircle2,
  AlertTriangle,
  Clock,
  MessageSquare,
  Truck,
  Building2,
  SlidersHorizontal,
  Search,
  FileSpreadsheet
} from 'lucide-react';
import { useRole } from '../../context/RoleContext';
import { GstInvoiceModal } from '../invoice/GstInvoiceModal';
import { CaGstr1ExportModal } from '../invoice/CaGstr1ExportModal';
import { LedgerService } from '../ledger/ledgerService';
import { OrderRequestError, OrderService, ApiOrder } from '../orders/orderService';
import { chatSocketService } from '../chat/chatSocketService';
import { RetailerCreditSettingsModal } from '../ledger/RetailerCreditSettingsModal';
import { WholesalerOrderCard } from './WholesalerOrderCard';
import { WholesalerActionSheet } from './WholesalerActionSheet';

export interface WholesalerOrder {
  connectionId?: string;
  apiOrder?: ApiOrder;
  id: string;
  orderNumber: string;
  retailerName: string;
  retailerOwner: string;
  retailerPhone: string;
  retailerLocation: string;
  status: 'quoted' | 'bargaining' | 'locked' | 'dispatched' | 'delivered';
  createdAt: string;
  items: Array<{
    itemId: string;
    productName: string;
    sku: string;
    requestedQty: number;
    unit: string;
    godownAvailableStock: number;
    quotedPrice: number;
    currentOfferedPrice: number;
    costPrice: number;
    marginFloor: number;
  }>;
  totalQuotedValue: number;
  version: number;
  wholesalerConfirmed: boolean;
  currentOfferValue: number;
  notes?: string;
  hasCreditRisk?: boolean;
  creditRiskReason?: string;
  retailerDebt?: number;
  retailerLimit?: number;
  creditOverridden?: boolean;
  creditOverrideReason?: string;
}

const toNum = (v: unknown): number =>
  v === null || v === undefined || v === '' ? 0 : Number(v) || 0;

function mapApiOrder(raw: ApiOrder): WholesalerOrder {
  const lifecycle = String(raw.lifecycleStatus || '').toLowerCase();
  const legacy = String(raw.orderStatus || '').toLowerCase();
  let status: WholesalerOrder['status'];
  if (lifecycle === 'delivered' || lifecycle === 'partially_fulfilled' || legacy === 'delivered') status = 'delivered';
  else if (lifecycle === 'dispatched' || ['in_transit', 'dispatched', 'out_for_delivery'].includes(legacy)) status = 'dispatched';
  else if (lifecycle === 'accepted' || lifecycle === 'picking' || ['price_locked', 'deal_locked', 'locked'].includes(legacy)) status = 'locked';
  else if (raw.negotiationState?.status === 'rate_proposed' || raw.negotiationState?.status === 'final_offer_locked' ||
      raw.negotiationState?.retailerConfirmed || raw.negotiationState?.wholesalerConfirmed) status = 'bargaining';
  else status = 'quoted';

  const items = (Array.isArray(raw.orderItems) ? raw.orderItems : []).map((oi) => {
    const factor = oi.quantity > 0 ? (oi.baseUnitQuantity ?? oi.quantity) / oi.quantity : 1;
    const base = toNum(oi.wholesalerProduct?.basePrice) * factor;
    const quotedPrice = oi.quotedUnitPrice != null ? toNum(oi.quotedUnitPrice) : base;
    const currentOfferedPrice = oi.finalUnitPrice != null ? toNum(oi.finalUnitPrice) : raw.negotiationState?.activeProposedPrices?.[oi.id] ?? quotedPrice;
    const marginFloor = oi.wholesalerProduct?.marginFloorPrice != null
      ? toNum(oi.wholesalerProduct.marginFloorPrice) * factor
      : Math.round(base * 0.7 * 100) / 100;
    return {
      itemId: oi.id,
      productName: oi.product?.productName || 'Product',
      sku: oi.product?.manufacturerBarcode || oi.product?.systemGeneratedBarcode || '',
      requestedQty: raw.negotiationState?.activeProposedQuantities?.[oi.id] ?? toNum(oi.quantity),
      unit: oi.unitName || oi.product?.unitOfMeasure || 'pcs',
      godownAvailableStock: oi.wholesalerProduct?.stockQuantity != null ? toNum(oi.wholesalerProduct.stockQuantity) : 0,
      quotedPrice,
      currentOfferedPrice,
      costPrice: base,
      marginFloor,
    };
  });

  const addr = raw.retailer?.addresses?.[0];
  return {
    apiOrder: raw,
    id: raw.id,
    connectionId: raw.connectionId,
    orderNumber: raw.orderNumber,
    retailerName: raw.retailer?.businessName || raw.retailer?.fullName || 'Retailer',
    retailerOwner: raw.retailer?.fullName || '',
    retailerPhone: raw.retailer?.phoneNumber || '',
    retailerLocation: addr ? [addr.city, addr.state].filter(Boolean).join(', ') : '',
    status,
    hasCreditRisk: raw.hasCreditRisk,
    creditOverridden: raw.creditOverridden,
    version: raw.negotiationState?.version ?? 1,
    wholesalerConfirmed: raw.negotiationState?.wholesalerConfirmed ?? false,
    createdAt: raw.createdAt ? new Date(raw.createdAt).toLocaleDateString() : '',
    items,
    totalQuotedValue: items.reduce((s, i) => s + i.quotedPrice * i.requestedQty, 0),
    currentOfferValue: raw.finalPrice != null ? Number(raw.finalPrice) : items.reduce((s, i) => s + i.currentOfferedPrice * i.requestedQty, 0),
  };
}

export const WholesalerWorkspaceView: React.FC = () => {
  const { t } = useI18n();
  const { profile, user, hasPermission } = useRole();
  const canViewDelivery = hasPermission('delivery.read');
  const sellerId = user?.id;
  const navigate = useNavigate();

  const [orders, setOrders] = useState<WholesalerOrder[]>([]);
  const [filterStatus, setFilterStatus] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  
  // CA GSTR-1 and GST Tax Invoice Modals
  const [showGstr1Modal, setShowGstr1Modal] = useState<boolean>(false);
  const [selectedInvoiceOrder, setSelectedInvoiceOrder] = useState<{ id: string; orderNumber: string } | null>(null);

  // Credit Terms & Override Modals
  const [overridingOrder, setOverridingOrder] = useState<WholesalerOrder | null>(null);

  // Counter-offer modal & Action Sheet
  const [actionSheetOrder, setActionSheetOrder] = useState<WholesalerOrder | null>(null);
  const [actionSuccessMessage, setActionSuccessMessage] = useState<string | null>(null);

  // Live pipeline state
  const [isLoadingOrders, setIsLoadingOrders] = useState<boolean>(true);
  const [orderLoadError, setOrderLoadError] = useState<string | null>(null);
  const [pendingActionId, setPendingActionId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const reloadOrders = useCallback(async () => {
    try {
      const raw = await OrderService.fetchWholesalerOrders();
      setOrders(raw.filter((order) => order.wholesaler?.id === sellerId && !['rejected', 'cancelled'].includes(order.lifecycleStatus)).map(mapApiOrder));
      setOrderLoadError(null);
    } catch (error) {
      setOrderLoadError(error instanceof Error ? error.message : 'Could not load purchase orders.');
    } finally {
      setIsLoadingOrders(false);
    }
  }, [sellerId]);

  useEffect(() => {
    void reloadOrders();
  }, [reloadOrders]);

  useEffect(() => {
    const socket = chatSocketService.connect();
    const events = [
      'order_submitted',
      'delivery_status_changed',
      'partial_dispatch_alert',
      'order_credit_overridden',
      'payment_demanded',
    ];
    const handleRefresh = () => void reloadOrders();
    events.forEach((event) => socket.on(event, handleRefresh));
    window.addEventListener('socket:reconnected', handleRefresh);
    return () => {
      events.forEach((event) => socket.off(event, handleRefresh));
      window.removeEventListener('socket:reconnected', handleRefresh);
    };
  }, [reloadOrders]);

  const orderRoomKey = orders.map((o) => o.id).join(',');
  useEffect(() => {
    if (!orderRoomKey) return;
    const ids = orderRoomKey.split(',');
    const socket = chatSocketService.connect();
    ids.forEach((id) => chatSocketService.joinOrder(id));
    const handleRefresh = () => void reloadOrders();
    socket.on('negotiation:updated', handleRefresh);
    const offProposal = chatSocketService.onRateProposed(handleRefresh);
    const offPending = chatSocketService.onRateConfirmationPending(handleRefresh);
    const offRateLocked = chatSocketService.onRateLocked(() => void reloadOrders());
    return () => {
      offProposal();
      offPending();
      socket.off('negotiation:updated', handleRefresh);
      offRateLocked();
      ids.forEach((id) => chatSocketService.leaveOrder(id));
    };
  }, [orderRoomKey, reloadOrders]);

  const notify = (msg: string) => {
    setActionError(null);
    setActionSuccessMessage(msg);
    setTimeout(() => setActionSuccessMessage(null), 4000);
  };

  const notifyError = (msg: string) => {
    setActionSuccessMessage(null);
    setActionError(msg);
    setTimeout(() => setActionError(null), 5000);
  };

  const handleDemandPayment = async (orderId: string) => {
    try {
      await LedgerService.demandPayment(orderId, 'Formal payment demand issued: Settle overdue invoices before dispatch.');
      notify('🛑 Formal payment demand issued for order. Bargaining and dispatch frozen until settlement.');
    } catch (e: any) {
      alert(e?.message || 'Failed to issue payment demand');
    }
  };

  const handleRateError = async (failure: unknown) => {
    if (failure instanceof OrderRequestError && failure.status === 409 && failure.code === 'OPTIMISTIC_LOCK_ERROR') {
      await reloadOrders();
      notifyError('Your partner changed the price. The latest offer is loaded. Review it before trying again.');
    } else {
      notifyError(failure instanceof Error ? failure.message : 'Could not update the offer.');
    }
  };

  const handleAcceptAndLock = async (orderId: string) => {
    const order = orders.find((entry) => entry.id === orderId);
    if (!order || pendingActionId) return;
    if (order.wholesalerConfirmed) {
      notify('Rate already confirmed. Waiting for the retailer.');
      return;
    }
    setPendingActionId(orderId);
    try {
      const result = await OrderService.confirmOrderRate(orderId, { clientVersion: order.version });
      await reloadOrders();
      notify(result.isDealLocked ? `Deal locked at ₹${result.finalPrice.toLocaleString('en-IN')}.` : 'Rate confirmed. Waiting for the retailer.');
    } catch (failure) { await handleRateError(failure); }
    finally { setPendingActionId(null); }
  };

  const handleRejectOrder = async (orderId: string) => {
    const order = orders.find((o) => o.id === orderId);
    if (!order) return;
    const reason = window.prompt(
      `Reject purchase order ${order.orderNumber}?\nEnter a short reason for ${order.retailerName}:`,
      'Not able to fulfil at the requested rate right now.',
    );
    if (reason === null) return;
    if (reason.trim().length < 3) {
      notifyError('A reason (minimum 3 characters) is required to reject an order.');
      return;
    }

    setPendingActionId(orderId);
    try {
      await OrderService.rejectOrder(orderId, { code: 'wholesaler_rejected', message: reason.trim() });
      setOrders((prev) => prev.filter((o) => o.id !== orderId));
      notify(`🚫 Rejected ${order.orderNumber}. ${order.retailerName} has been notified.`);
    } catch (e: any) {
      notifyError(e?.message || 'Failed to reject the order.');
    } finally {
      setPendingActionId(null);
    }
  };

  const filteredOrders = orders.filter((ord) => {
    if (filterStatus !== 'all' && ord.status !== filterStatus) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      return (
        ord.orderNumber.toLowerCase().includes(q) ||
        ord.retailerName.toLowerCase().includes(q) ||
        ord.items.some((i) => i.productName.toLowerCase().includes(q))
      );
    }
    return true;
  });

  const totalQueueValue = orders.reduce((sum, o) => sum + o.currentOfferValue, 0);
  const pendingReviewCount = orders.filter((o) => o.status === 'quoted' || o.status === 'bargaining').length;
  const lockedReadyCount = orders.filter((o) => o.status === 'locked').length;

  return (
    <div className="space-y-6 max-w-full overflow-x-hidden animate-in fade-in duration-300">
      {/* Action Notification Toast */}
      {actionSuccessMessage && (
        <div className="fixed bottom-6 right-6 z-50 px-4 py-3 rounded-xl bg-emerald-600 text-white font-bold text-xs shadow-xl flex items-center gap-2 animate-in slide-in-from-bottom-3">
          <CheckCircle2 className="w-4 h-4" />
          <span>{actionSuccessMessage}</span>
        </div>
      )}

      {/* Action Error Toast */}
      {actionError && (
        <div role="alert" className="fixed bottom-6 right-6 z-50 px-4 py-3 rounded-xl bg-rose-600 text-white font-bold text-xs shadow-xl flex items-center gap-2 animate-in slide-in-from-bottom-3">
          <AlertTriangle className="w-4 h-4" />
          <span>{actionError}</span>
        </div>
      )}

      {/* Top Banner Navigation & Summary */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <div className="flex items-center gap-2 text-xs font-bold text-blue-600 uppercase tracking-wider mb-1">
            <span>{t('Wholesaler Command Center')}</span> &bull; <span>{profile.businessName}</span>
          </div>
          <h1 className="text-2xl font-black text-slate-900 tracking-tight flex items-center gap-3">
            <Layers className="w-6 h-6 text-blue-600" />
            {t('Incoming Purchase Orders')}
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            id="btn-ca-gstr1-export"
            onClick={() => setShowGstr1Modal(true)}
            className="min-h-12 flex items-center gap-2 px-4 py-2 rounded-xl bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 text-base font-bold transition shadow-sm active:scale-95"
          >
            <FileSpreadsheet className="w-4 h-4 text-blue-600" />
            {t('Export GSTR-1')}
          </button>
          <button
            id="btn-credit-terms-settings"
            onClick={() => navigate('/ledger?side=customers')}
            className="min-h-12 flex items-center gap-2 px-4 py-2 rounded-xl bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 text-base font-bold transition shadow-sm active:scale-95"
          >
            <SlidersHorizontal className="w-4 h-4 text-amber-600" />
            {t('Credit & Terms')}
          </button>
          <button
            onClick={() => navigate('/orders')}
            className="min-h-12 flex items-center gap-2 px-4 py-2 rounded-xl bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 text-base font-bold transition shadow-sm active:scale-95"
          >
            <MessageSquare className="w-4 h-4 text-emerald-600" />
            {t('Orders')}
          </button>
          {canViewDelivery && <button
            onClick={() => navigate('/deliveries')}
            className="min-h-12 flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-base font-bold transition shadow-sm active:scale-95"
          >
            <Truck className="w-4 h-4" />
            {t('Dispatch Queue')}
          </button>}
        </div>
      </div>

      {/* 4 Top Metric Cards - Crisp White with tabular-nums */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {/* Card 1: {t('Active Pipeline')} */}
        <div className="p-5 rounded-2xl bg-white border border-slate-200 shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-blue-50 text-blue-600 border border-blue-200 flex items-center justify-center shrink-0">
            <Layers className="w-6 h-6" />
          </div>
          <div>
            <span className="text-base font-bold text-slate-700">Active Pipeline</span>
            <div className="text-xl font-black text-slate-900 tabular-nums">{t('{count} Purchase Orders', { count: orders.length })}</div>
            <span className="text-xs text-blue-600 font-bold tabular-nums">₹{totalQueueValue.toLocaleString('en-IN')} total</span>
          </div>
        </div>

        {/* Card 2: {t('Awaiting Decision')} */}
        <div className="p-5 rounded-2xl bg-white border border-slate-200 shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-amber-50 text-amber-600 border border-amber-200 flex items-center justify-center shrink-0">
            <Clock className="w-6 h-6" />
          </div>
          <div>
            <span className="text-base font-bold text-slate-700">Awaiting Decision</span>
            <div className="text-xl font-black text-amber-700 tabular-nums">{t('{count} in negotiation', { count: pendingReviewCount })}</div>
            <span className="text-xs text-slate-500 font-medium">Rate counter-offers open</span>
          </div>
        </div>

        {/* Locked orders */}
        <div className="p-5 rounded-2xl bg-white border border-slate-200 shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-emerald-50 text-emerald-600 border border-emerald-200 flex items-center justify-center shrink-0">
            <CheckCircle2 className="w-6 h-6" />
          </div>
          <div>
            <span className="text-base font-bold text-slate-700">{t('Rate Locked')}</span>
            <div className="text-xl font-black text-emerald-700 tabular-nums">{t('{count} ready to pack', { count: lockedReadyCount })}</div>
            <span className="text-xs text-emerald-700 font-bold">{t('Stock reserved')}</span>
          </div>
        </div>

        {/* Orders on the way */}
        <div className="p-5 rounded-2xl bg-white border border-slate-200 shadow-sm flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-sky-50 text-sky-600 border border-sky-200 flex items-center justify-center shrink-0">
            <Building2 className="w-6 h-6" />
          </div>
          <div>
            <span className="text-base font-bold text-slate-700">{t('On the Way')}</span>
            <div className="text-xl font-black text-slate-900 tabular-nums">{t('{count} on the way', { count: orders.filter((order) => order.status === 'dispatched').length })}</div>
          </div>
        </div>
      </div>

      {/* Filters and Search Bar */}
      <div className="flex flex-col items-stretch gap-3 bg-white p-3.5 rounded-2xl border border-slate-200 shadow-sm">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            aria-label={t('Search by order number, shop, or SKU…')} placeholder={t('Search by order number, shop, or SKU…')}
            className="w-full min-h-12 pl-10 pr-4 py-2 bg-slate-50 border border-slate-200 rounded-xl text-slate-900 placeholder-slate-500 text-base focus:bg-white focus:outline-none focus:border-blue-500 transition"
          />
        </div>

        <div role="group" aria-label={t('Order status')} className="flex flex-wrap items-center gap-2">
          {([
            ['all', 'All'], ['quoted', 'Quoted'], ['bargaining', 'Bargaining'],
            ['locked', 'Rate Locked'], ['dispatched', 'On the Way'], ['delivered', 'Delivered'],
          ] as const).map(([st, label]) => (
            <button
              key={t(label)}
              type="button"
              aria-pressed={filterStatus === st}
              onClick={() => setFilterStatus(st)}
              className={`min-h-12 px-3.5 py-1.5 rounded-xl text-base font-bold capitalize transition active:scale-95 ${
                filterStatus === st
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'bg-slate-50 text-slate-700 hover:text-slate-900 hover:bg-slate-100 border border-slate-200'
              }`}
            >
              {st}
            </button>
          ))}
        </div>
      </div>

      {/* Orders Grid */}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {isLoadingOrders && (
          <div className="rounded-2xl bg-white p-12 text-center text-sm font-medium text-slate-500 shadow-sm border border-slate-200 sm:col-span-2 xl:col-span-3">
            {t('Loading…')}
          </div>
        )}
        {!isLoadingOrders && orderLoadError && (
          <div role="alert" className="rounded-2xl bg-rose-50 p-8 text-center text-sm font-bold text-rose-700 border border-rose-200 sm:col-span-2 xl:col-span-3">
            {orderLoadError}
          </div>
        )}
        {!isLoadingOrders && !orderLoadError && filteredOrders.length === 0 && (
          <div className="rounded-2xl bg-white p-12 text-center shadow-sm border border-slate-200 sm:col-span-2 xl:col-span-3">
            <Layers className="mx-auto mb-3 h-10 w-10 text-slate-400" />
            <p className="text-base font-bold text-slate-900">{t('No purchase orders found')}</p>
            <p className="mt-1 text-xs text-slate-500">{t('New orders will appear here.')}</p>
          </div>
        )}
        {!isLoadingOrders &&
          !orderLoadError &&
          filteredOrders.map((order) => (
            <WholesalerOrderCard
              key={order.id}
              order={order}
              onSelect={(ord) => setActionSheetOrder(ord)}
              onPrimaryAction={(ord) => {
                if (ord.status === 'locked' || ord.status === 'dispatched') {
                  navigate(`/deliveries?orderId=${ord.id}`);
                } else if (ord.status === 'delivered') {
                  setSelectedInvoiceOrder(ord);
                } else {
                  setActionSheetOrder(ord);
                }
              }}
              onOpenChat={(orderId) => navigate(`/orders?orderId=${encodeURIComponent(orderId)}`)}
              onDemandPayment={handleDemandPayment}
              onOverrideDispatch={(ord) => setOverridingOrder(ord)}
            />
          ))}
      </div>

      {/* Wholesaler Bottom Action Sheet */}
      {actionSheetOrder && (
        <WholesalerActionSheet
          order={actionSheetOrder}
          onClose={() => setActionSheetOrder(null)}
          onOpenCounterModal={(ord) => { setActionSheetOrder(null); navigate(`/orders?orderId=${encodeURIComponent(ord.id)}`); }}
          onAcceptAndLock={(orderId) => handleAcceptAndLock(orderId)}
          onRejectOrder={(orderId) => handleRejectOrder(orderId)}
          onViewInvoice={(ord) => setSelectedInvoiceOrder(ord)}
          onReloadOrders={reloadOrders}
          pendingActionId={pendingActionId}
        />
      )}

      {overridingOrder?.connectionId && <RetailerCreditSettingsModal
        partnerId={overridingOrder.connectionId} orderId={overridingOrder.id}
        onClose={() => setOverridingOrder(null)} onUpdated={() => { void reloadOrders(); }} />}

      {/* GST Tax Invoice Modal */}
      {selectedInvoiceOrder && (
        <GstInvoiceModal
          orderId={selectedInvoiceOrder.id}
          orderNumber={selectedInvoiceOrder.orderNumber}
          onClose={() => setSelectedInvoiceOrder(null)}
        />
      )}

      {/* CA GSTR-1 Modal */}
      {showGstr1Modal && (
        <CaGstr1ExportModal onClose={() => setShowGstr1Modal(false)} />
      )}
    </div>
  );
};
