import React from 'react';
import {
  Building2,
  FileText,
  Lock,
  MessageSquare,
  Store,
  Truck,
  AlertCircle,
  XCircle,
} from 'lucide-react';
import { KanbanOrder } from './OrdersKanbanView';
import { ApiOrder } from './orderService';
import { OrderFulfillmentActions } from './OrderFulfillmentActions';
import { useI18n } from '../../i18n/I18nContext';

export interface OrderCardProps {
  order: KanbanOrder;
  fulfillmentOrder?: ApiOrder;
  userRole?: string;
  onCredit?: (order: ApiOrder) => void;
  onPay?: (order: ApiOrder) => void;
  onOpenChat: (order: KanbanOrder) => void;
  onOpenInvoice: (order: { id: string; orderNumber: string }) => void;
  onNavigateDeliveries?: (orderId: string) => void;
  onOrderChanged: () => void;
}

export const OrderCard: React.FC<OrderCardProps> = ({
  order,
  fulfillmentOrder,
  userRole,
  onOpenChat, onPay, onCredit,
  onOpenInvoice,
  onNavigateDeliveries,
  onOrderChanged,
}) => {
  const { t } = useI18n();

  const partnerName = userRole === 'retailer' ? order.wholesalerName : order.retailerName;
  const isRetailer = userRole === 'retailer';

  // Status Pill Helpers
  const getStatusBadge = () => {
    switch (order.status) {
      case 'quoted':
      case 'bargaining':
        return {
          label: t('Bargaining') || 'Bargaining',
          bg: 'bg-amber-100 text-amber-900 border-amber-300',
          icon: MessageSquare,
        };
      case 'locked':
        return {
          label: fulfillmentOrder?.tempoLoadedAt
            ? t('Tempo Loaded') || 'Tempo Loaded'
            : t('Rate Locked') || 'Rate Locked',
          bg: 'bg-emerald-100 text-emerald-900 border-emerald-300',
          icon: Lock,
        };
      case 'in_transit':
        return {
          label: t('On the Way') || 'On the Way',
          bg: 'bg-blue-100 text-blue-900 border-blue-300',
          icon: Truck,
        };
      case 'delivered':
        return {
          label: t(fulfillmentOrder?.lifecycleStatus === 'partially_fulfilled' ? 'Partially fulfilled' : 'Delivered'),
          bg: 'bg-emerald-100 text-emerald-900 border-emerald-300',
          icon: FileText,
        };
      case 'cancelled':
        return {
          label: t('Cancelled'),
          bg: 'bg-slate-100 text-slate-700 border-slate-300',
          icon: XCircle,
        };
    }
  };

  const statusBadge = getStatusBadge();
  const StatusIcon = statusBadge.icon;

  const hasPendingBackorders =
    fulfillmentOrder?.orderItems?.some(
      (line) => line.backorderStatus === 'pending_buyer_decision'
    ) ?? false;

  const needsCreditOverride = fulfillmentOrder?.hasCreditRisk && !fulfillmentOrder.creditOverridden;
  const preview = fulfillmentOrder?.orderItems?.slice(0, 3) ?? [];

  return (
    <article className="min-w-0 space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      {onCredit && fulfillmentOrder?.connectionId && needsCreditOverride && <button type="button"
        className="min-h-12 rounded-xl border border-blue-600 px-4 font-semibold text-blue-800" onClick={() => onCredit(fulfillmentOrder)}>
        {t('Credit Settings')}
      </button>}
      {fulfillmentOrder?.paymentStatus && <div className="flex flex-wrap items-center gap-3">
        <span className={`rounded-full px-3 py-1 font-bold ${fulfillmentOrder.paymentStatus === 'PAID' ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-900'}`}>
          {t(fulfillmentOrder.paymentStatus === 'PAID' ? 'Paid' : fulfillmentOrder.paymentStatus === 'PARTIALLY_PAID' ? 'Partially Paid' : 'Unpaid')}
          {!!fulfillmentOrder.remainingDue && ` · ₹${fulfillmentOrder.remainingDue.toLocaleString('en-IN')}`}
        </span>
        {onPay && order.status === 'delivered' && fulfillmentOrder.partnerId && !!fulfillmentOrder.remainingDue &&
          <button type="button" className="min-h-12 rounded-xl bg-blue-700 px-4 font-bold text-white" onClick={() => onPay(fulfillmentOrder)}>
            {t('Pay Now')} (₹{fulfillmentOrder.remainingDue.toLocaleString('en-IN')})
          </button>}
      </div>}
      {/* Top Bar: Order ID + Status Badge */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="max-w-full break-all rounded-lg bg-slate-100 px-2.5 py-1 text-base font-bold text-slate-900 tabular-nums">
            {order.orderNumber}
          </span>
          {order.lastUpdated && (
            <span className="hidden text-xs text-slate-600 sm:inline">
              {order.lastUpdated}
            </span>
          )}
        </div>

        <span
          className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-black border ${statusBadge.bg}`}
        >
          <StatusIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {statusBadge.label}
        </span>
      </div>

      {/* Partner Name & Order Total */}
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-slate-900">
            {isRetailer ? (
              <Building2 className="h-5 w-5 text-indigo-600 shrink-0" />
            ) : (
              <Store className="h-5 w-5 text-amber-600 shrink-0" />
            )}
            <h2 className="text-lg font-bold [overflow-wrap:anywhere]">{partnerName}</h2>
          </div>
          <p className="mt-1 text-base text-slate-600 tabular-nums">{t('{count} order items', { count: order.itemsCount })}</p>
        </div>

        <div className="sm:text-right shrink-0">
          <span className="block text-sm font-semibold text-slate-600">
            {t('Order total')}
          </span>
          <span className="break-all text-2xl font-bold text-slate-950 tabular-nums">
            ₹{order.currentAmount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
          </span>
        </div>
      </div>

      {preview.length > 0 && <ul className="space-y-1 text-base text-slate-700">
        {preview.map((line) => <li key={line.id} className="flex flex-wrap items-baseline justify-between gap-x-3 [overflow-wrap:anywhere]">
          <span>{line.product?.productName ?? '—'}</span>
          <span className="font-semibold tabular-nums">
            {line.unitName || line.product?.unitOfMeasure
              ? `${line.quantity} ${line.unitName || line.product?.unitOfMeasure}`
              : t('{count} pcs', { count: line.quantity })}
            {line.baseUnitQuantity != null && line.baseUnitQuantity !== line.quantity &&
              <> · {t('{count} pcs', { count: line.baseUnitQuantity })}</>}
          </span>
        </li>)}
      </ul>}

      {/* Alert Strips for Older Users */}
      {hasPendingBackorders && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-3 text-xs sm:text-sm font-bold text-amber-950 flex items-center gap-2">
          <AlertCircle className="h-5 w-5 text-amber-700 shrink-0" />
          <span>{t('Pending Backorder Decision')}</span>
        </div>
      )}

      {needsCreditOverride && order.status !== 'cancelled' && (
        <div className="rounded-2xl border border-rose-300 bg-rose-50 p-3 text-xs sm:text-sm font-bold text-rose-950 flex items-center gap-2">
          <AlertCircle className="h-5 w-5 text-rose-700 shrink-0" />
          <span>{t('Credit Override Needed')}</span>
        </div>
      )}

      {/* Action Buttons: Large 48px Touch Targets */}
      {order.status !== 'cancelled' && <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 pt-2">
        {(order.status === 'quoted' || order.status === 'bargaining') && (
          <button
            type="button"
            onClick={() => onOpenChat(order)}
            className="flex-1 min-h-[48px] rounded-2xl bg-amber-500 hover:bg-amber-600 px-5 text-base font-black text-slate-950 shadow-sm active:scale-[0.99] transition flex items-center justify-center gap-2"
          >
            <MessageSquare className="h-5 w-5" />
            {t('Open Chat & Negotiate') || 'Open Chat & Negotiate'}
          </button>
        )}

        {onNavigateDeliveries && order.status === 'locked' && (
          <button
            type="button"
            onClick={() => onNavigateDeliveries(order.id)}
            className="flex-1 min-h-[48px] rounded-2xl bg-emerald-600 hover:bg-emerald-700 px-5 text-base font-black text-white shadow-sm active:scale-[0.99] transition flex items-center justify-center gap-2"
          >
            <Truck className="h-5 w-5" />
            {isRetailer ? t('Track Delivery') || 'Track Delivery' : t('Dispatch Order') || 'Dispatch Order'}
          </button>
        )}

        {onNavigateDeliveries && order.status === 'in_transit' && (
          <button
            type="button"
            onClick={() => onNavigateDeliveries(order.id)}
            className="flex-1 min-h-[48px] rounded-2xl bg-blue-600 hover:bg-blue-700 px-5 text-base font-black text-white shadow-sm active:scale-[0.99] transition flex items-center justify-center gap-2"
          >
            <Truck className="h-5 w-5" />
            {t('Track Delivery') || 'Track Delivery'}
          </button>
        )}

        {order.status === 'delivered' && (
          <button
            type="button"
            onClick={() => onOpenInvoice({ id: order.id, orderNumber: order.orderNumber })}
            className="flex-1 min-h-[48px] rounded-2xl bg-slate-900 hover:bg-slate-800 px-5 text-base font-black text-white shadow-sm active:scale-[0.99] transition flex items-center justify-center gap-2"
          >
            <FileText className="h-5 w-5" />
            {t('View GST Invoice') || 'View GST Invoice'}
          </button>
        )}
      </div>}

      {/* Fulfillment Actions (Backorder buttons & cancel dialogs) */}
      {fulfillmentOrder && (
        <div className="pt-1">
          <OrderFulfillmentActions
            order={fulfillmentOrder}
            onChanged={onOrderChanged}
            showCancel={true}
          />
        </div>
      )}
    </article>
  );
};
