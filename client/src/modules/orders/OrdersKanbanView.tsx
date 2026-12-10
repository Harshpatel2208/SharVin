import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Search, Truck, X } from 'lucide-react';
import { LiveNegotiationView } from '../chat/LiveNegotiationView';
import { chatSocketService } from '../chat/chatSocketService';
import { ApiOrder } from './orderService';
import { ModalShell } from '../../components/ui/ModalShell';
import { useRole } from '../../context/RoleContext';
import { GstInvoiceModal } from '../invoice/GstInvoiceModal';
import { RetailerCreditSettingsModal } from '../ledger/RetailerCreditSettingsModal';
import { B2BLedgerView } from '../ledger/B2BLedgerView';
import { OrderCard } from './OrderCard';
import { useI18n } from '../../i18n/I18nContext';

export interface KanbanOrder {
  id: string;
  paymentStatus?: ApiOrder['paymentStatus'];
  connectionId: string;
  orderNumber: string;
  status: 'quoted' | 'bargaining' | 'locked' | 'in_transit' | 'delivered' | 'cancelled';
  retailerName: string;
  wholesalerName: string;
  itemsCount: number;
  itemsSummary: string;
  quotedAmount: number;
  currentAmount: number;
  activeRatePerUnit: number;
  marginFloor: number;
  unreadCount?: number;
  deliveryOtp?: string;
  driverName?: string;
  lastUpdated: string;
}

export interface NegotiationLineItem {
  id: string;
  productId: string;
  productName: string;
  quantity: number;
  unit: string;
  quotedUnitPrice: number;
  proposedUnitPrice: number;
  marginFloor: number;
  moq: number;
  godownStock: number;
  isContested: boolean;
}

type TabKey = 'all' | 'bargaining' | 'in_transit' | 'completed' | 'paid';

export const OrdersKanbanView: React.FC = () => {
  const { t } = useI18n();
  const { role, user, hasPermission } = useRole();
  const canUseCart = user?.canBuy === true && hasPermission('orders.manage');
  const canSettleOrders = hasPermission('ledger.read') && ['owner', 'retailer_manager', 'wholesaler_manager'].includes(user?.roleName ?? '');
  const canViewDelivery = hasPermission('delivery.read');
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [orders, setOrders] = useState<KanbanOrder[]>([]);
  const [isLoadingOrders, setIsLoadingOrders] = useState(true);
  const [orderRevision, setOrderRevision] = useState(0);
  const [fulfillmentOrders, setFulfillmentOrders] = useState<ApiOrder[]>([]);
  const [orderLoadError, setOrderLoadError] = useState<string | null>(null);

  // Big-Tab Selection & Search
  const [payingOrder, setPayingOrder] = useState<ApiOrder>();
  const [activeTab, setActiveTab] = useState<TabKey>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const activeChatOrder = orders.find((order) => order.id === searchParams.get('orderId'));
  const [selectedInvoiceOrder, setSelectedInvoiceOrder] = useState<{ id: string; orderNumber: string } | null>(null);
  const [creditOrder, setCreditOrder] = useState<ApiOrder>();
  const setChatOrder = (orderId?: string) => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      if (orderId) next.set('orderId', orderId);
      else next.delete('orderId');
      return next;
    }, { replace: true });
  };

  useEffect(() => {
    const socket = chatSocketService.connect();
    const refresh = () => setOrderRevision((value) => value + 1);
    socket.on('partial_dispatch_alert', refresh);
    socket.on('negotiation:updated', refresh);
    socket.on('ledger:settlement_confirmed', refresh);
    socket.on('ledger_updated', refresh);
    socket.on('delivery_status_changed', refresh);
    socket.on('order_submitted', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('socket:reconnected', refresh);
    return () => {
      socket.off('partial_dispatch_alert', refresh);
      socket.off('negotiation:updated', refresh);
      socket.off('ledger:settlement_confirmed', refresh);
      socket.off('ledger_updated', refresh);
      socket.off('delivery_status_changed', refresh);
      socket.off('order_submitted', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('socket:reconnected', refresh);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const loadOrders = async () => {
      setIsLoadingOrders(true);
      setOrderLoadError(null);
      try {
        const rows: ApiOrder[] = [];
        let offset: number | null = 0;
        while (offset !== null) {
          const response: Response = await fetch(`/api/v1/orders?offset=${offset}`, { credentials: 'include', signal: controller.signal });
          const body: { success: boolean; data: ApiOrder[]; nextOffset?: number | null; error?: { message?: string } } = await response.json();
          if (!response.ok || !body.success) throw new Error(body.error?.message || 'Could not load orders.');
          rows.push(...body.data);
          offset = body.nextOffset ?? null;
        }
        setFulfillmentOrders(rows);
        const loadedOrders = rows.map((order): KanbanOrder => {
            const lifecycle = String(order.lifecycleStatus || '').toLowerCase();
            const legacyStatus = String(order.orderStatus || '').toLowerCase();
            const status: KanbanOrder['status'] =
              ['cancelled', 'rejected'].includes(lifecycle) || ['cancelled', 'rejected'].includes(legacyStatus)
                ? 'cancelled'
                : lifecycle === 'delivered' || lifecycle === 'partially_fulfilled' || legacyStatus === 'delivered'
                ? 'delivered'
                : lifecycle === 'dispatched' || ['in_transit', 'out_for_delivery', 'dispatched'].includes(legacyStatus)
                ? 'in_transit'
                : lifecycle === 'accepted' || lifecycle === 'picking' || ['price_locked', 'deal_locked', 'confirmed', 'packing', 'ready_for_dispatch'].includes(legacyStatus)
                ? 'locked'
                : lifecycle === 'submitted' || legacyStatus === 'negotiating'
                ? 'bargaining'
                : 'quoted';
            const orderItems = Array.isArray(order.orderItems) ? order.orderItems : [];
            const quotedAmount = orderItems.reduce(
              (sum, item) =>
                sum + Number(item.lineTotal || Number(item.quotedUnitPrice || 0) * Number(item.quantity || 0)),
              0
            );
            return {
              id: order.id,
              paymentStatus: order.paymentStatus,
              connectionId: order.connectionId ?? '',
              orderNumber: order.orderNumber,
              status,
              retailerName: order.retailer?.businessName || order.retailer?.fullName || 'Retailer',
              wholesalerName: order.wholesaler?.businessName || order.wholesaler?.fullName || 'Wholesaler',
              itemsCount: orderItems.length,
              itemsSummary: orderItems
                .map((item) => `${item.product?.productName || 'Product'} × ${item.quantity}`)
                .join(', '),
              quotedAmount,
              currentAmount: Number(order.finalPrice ?? order.subtotal ?? quotedAmount),
              activeRatePerUnit: Number(orderItems[0]?.finalUnitPrice ?? orderItems[0]?.quotedUnitPrice ?? 0),
              marginFloor: Number(
                orderItems[0]?.wholesalerProduct?.marginFloorPrice ?? orderItems[0]?.wholesalerProduct?.basePrice ?? 0
              ),
              lastUpdated: order.updatedAt ? new Date(order.updatedAt).toLocaleDateString() : '',
            };
          });
        setOrders(loadedOrders);
      } catch (error) {
        if (!controller.signal.aborted) {
          setOrders([]);
          setOrderLoadError(error instanceof Error ? error.message : 'Could not load orders.');
        }
      } finally {
        if (!controller.signal.aborted) setIsLoadingOrders(false);
      }
    };
    void loadOrders();
    return () => controller.abort();
  }, [orderRevision]);

  // Tab counts
  const counts = useMemo(() => {
    return {
      all: orders.length,
      bargaining: orders.filter((o) => o.status === 'quoted' || o.status === 'bargaining' || o.status === 'locked').length,
      in_transit: orders.filter((o) => o.status === 'in_transit').length,
      completed: orders.filter((o) => o.status === 'delivered' && o.paymentStatus !== 'PAID').length,
      paid: orders.filter((o) => o.status === 'delivered' && o.paymentStatus === 'PAID').length,
    };
  }, [orders]);

  // Filtered orders based on active tab and search query
  const displayedOrders = useMemo(() => {
    let list = orders;
    if (activeTab === 'bargaining') {
      list = list.filter((o) => o.status === 'quoted' || o.status === 'bargaining' || o.status === 'locked');
    } else if (activeTab === 'in_transit') {
      list = list.filter((o) => o.status === 'in_transit');
    } else if (activeTab === 'completed') {
      list = list.filter((o) => o.status === 'delivered' && o.paymentStatus !== 'PAID');
    } else if (activeTab === 'paid') {
      list = list.filter((o) => o.status === 'delivered' && o.paymentStatus === 'PAID');
    }

    const q = searchQuery.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (o) =>
          o.orderNumber.toLowerCase().includes(q) ||
          o.wholesalerName.toLowerCase().includes(q) ||
          o.retailerName.toLowerCase().includes(q) ||
          o.itemsSummary.toLowerCase().includes(q)
      );
    }
    return list;
  }, [orders, activeTab, searchQuery]);

  const tabList = [
    { key: 'all' as TabKey, label: t('All'), count: counts.all },
    { key: 'bargaining' as TabKey, label: t('New / Negotiating'), count: counts.bargaining },
    { key: 'in_transit' as TabKey, label: t('On the Way') || 'On the Way', count: counts.in_transit },
    { key: 'completed' as TabKey, label: t('Completed & Unpaid'), count: counts.completed },
    { key: 'paid' as TabKey, label: t('Completed & Paid'), count: counts.paid },
  ];

  return (
    <div className="space-y-6 max-w-full overflow-x-hidden pb-32">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <h1 className="text-2xl font-bold text-slate-950 sm:text-3xl">
            {t('Orders')}
          </h1>
        </div>

        {canUseCart && <button type="button"
          onClick={() => navigate('/cart')}
          className="inline-flex min-h-[48px] whitespace-nowrap items-center gap-2 px-5 py-2.5 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white font-black text-base transition shadow-sm active:scale-[0.99]"
        >
          + {t('Create New Restock PO') || 'Create New Restock PO'}
        </button>}
      </div>

      {/* 5 Big Readable Status Tabs (Older-User Friendly) */}
      <div role="group" aria-label={t('Order status')} className="flex flex-wrap gap-2 pt-1">
        {tabList.map((tab) => {
          const isActive = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              aria-pressed={isActive}
              onClick={() => setActiveTab(tab.key)}
              className={`flex min-h-[48px] items-center gap-2.5 rounded-2xl px-5 py-2 text-base font-black transition active:scale-[0.99] ${
                isActive
                  ? 'bg-blue-600 text-white shadow-md shadow-blue-600/20'
                  : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-bold tabular-nums ${
                  isActive ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600'
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Big Search Bar */}
      <div className="relative">
        <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-slate-400" />
        <input
          type="search"
          aria-label={t('Search orders by partner, PO number, or item…')}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={t('Search orders by partner, PO number, or item…') || 'Search orders by partner, PO number, or item…'}
          className="h-14 w-full appearance-none rounded-2xl border border-slate-200 bg-white pl-12 pr-14 text-base font-semibold text-slate-900 shadow-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 [&::-webkit-search-cancel-button]:hidden"
        />
        {searchQuery && (
          <button
            type="button"
            onClick={() => setSearchQuery('')}
            aria-label={t('Clear search')}
            className="touch-target absolute right-1 top-1/2 grid -translate-y-1/2 place-items-center rounded-full text-slate-600 hover:bg-slate-100"
          >
            <X className="h-5 w-5" />
          </button>
        )}
      </div>

      {/* Loading & Error States */}
      {isLoadingOrders && (
        <div className="rounded-3xl border border-slate-200 bg-white p-12 text-center text-base font-bold text-slate-500">
          {t('Loading…')}
        </div>
      )}

      {!isLoadingOrders && orderLoadError && (
        <div role="alert" className="rounded-3xl border border-rose-200 bg-rose-50 p-6 text-base font-bold text-rose-800">
          {orderLoadError}
        </div>
      )}

      {/* Empty State */}
      {!isLoadingOrders && !orderLoadError && displayedOrders.length === 0 && (
        <div className="rounded-3xl border-2 border-dashed border-slate-200 bg-white p-12 text-center shadow-sm">
          <Truck className="mx-auto mb-3 h-10 w-10 text-slate-300" />
          <h2 className="text-xl font-bold text-slate-900">
            {searchQuery
              ? t('No matching orders found.')
              : t('No orders found in this tab')}
          </h2>
          <p className="mt-1 text-sm text-slate-500">
            {searchQuery
              ? t('Try another order number, shop, or item.')
              : t('New orders will appear here.')}
          </p>
        </div>
      )}

      {/* Responsive Card Grid (zero horizontal scroll on mobile, 2 columns on tablet/desktop) */}
      {!isLoadingOrders && !orderLoadError && displayedOrders.length > 0 && (
        <div className="grid grid-cols-1 gap-4">
          {displayedOrders.map((order) => {
            const fulfillment = fulfillmentOrders.find((row) => row.id === order.id);
            return (
              <OrderCard
                key={order.id}
                order={order}
                fulfillmentOrder={fulfillment}
                userRole={fulfillment?.retailer?.id === user?.id ? 'retailer' : role}
                onPay={fulfillment?.retailer?.id === user?.id && canSettleOrders ? setPayingOrder : undefined}
                onOpenChat={(selected) => setChatOrder(selected.id)}
                onCredit={fulfillment?.wholesaler?.id === user?.id && hasPermission('credit.manage') ? setCreditOrder : undefined}
                onOpenInvoice={(inv) => setSelectedInvoiceOrder(inv)}
                onNavigateDeliveries={canViewDelivery ? (orderId) => navigate(`/deliveries?orderId=${encodeURIComponent(orderId)}`) : undefined}
                onOrderChanged={() => setOrderRevision((value) => value + 1)}
              />
            );
          })}
        </div>
      )}

      {activeChatOrder && <ModalShell title={activeChatOrder.orderNumber} footer={null} onClose={() => setChatOrder()}>
        <LiveNegotiationView key={activeChatOrder.id} orderId={activeChatOrder.id} />
      </ModalShell>}

      {payingOrder?.partnerId && <B2BLedgerView key={payingOrder.id} partnerId={payingOrder.partnerId} orderId={payingOrder.id}
        checkout={{ amount: payingOrder.remainingDue ?? 0, orderNumber: payingOrder.orderNumber,
          onClose: () => setPayingOrder(undefined),
          onSubmitted: () => { setPayingOrder(undefined); setOrderRevision((value) => value + 1); } }} />}
      {/* Immutable B2B GST Tax Invoice Modal */}
      {selectedInvoiceOrder && (
        <GstInvoiceModal
          orderId={selectedInvoiceOrder.id}
          orderNumber={selectedInvoiceOrder.orderNumber}
          onClose={() => setSelectedInvoiceOrder(null)}
        />
      )}

      {creditOrder?.connectionId && <RetailerCreditSettingsModal
        partnerId={creditOrder.connectionId} orderId={creditOrder.id} onClose={() => setCreditOrder(undefined)}
        onUpdated={() => setOrderRevision((value) => value + 1)} />}
    </div>
  );
};
