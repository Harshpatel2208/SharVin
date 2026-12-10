import { useRole } from '../../context/RoleContext';
import { useI18n } from '../../i18n/I18nContext';
import React from 'react';
import { useNavigate } from 'react-router-dom';
import { ModalBackdrop } from '../../components/ui/DismissOnOutsideClick';
import { OrderFulfillmentActions } from '../orders/OrderFulfillmentActions';
import { WholesalerOrder } from './WholesalerWorkspaceView';
import {
  ShieldCheck,
  MessageSquare,
  Truck,
  FileText,
  SlidersHorizontal,
  X
} from 'lucide-react';

export interface WholesalerActionSheetProps {
  order: WholesalerOrder;
  onClose: () => void;
  onOpenCounterModal: (order: WholesalerOrder) => void;
  onAcceptAndLock: (orderId: string) => void;
  onRejectOrder: (orderId: string) => void;
  onViewInvoice: (order: WholesalerOrder) => void;
  onReloadOrders: () => void;
  pendingActionId: string | null;
}

export const WholesalerActionSheet: React.FC<WholesalerActionSheetProps> = ({
  order,
  onClose,
  onOpenCounterModal,
  onAcceptAndLock,
  onRejectOrder,
  onViewInvoice,
  onReloadOrders,
  pendingActionId,
}) => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { hasPermission } = useRole();

  return (
    <ModalBackdrop onClose={onClose} className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/45">
      <section data-modal-card
        role="dialog"
        aria-modal="true"
        aria-label={`Actions for ${order.retailerName}`}
        className="w-full rounded-t-3xl bg-white px-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] pt-3 shadow-2xl sm:mx-auto sm:max-w-xl max-h-[90vh] overflow-y-auto"
      >
        <div className="mx-auto mb-3 h-1.5 w-12 rounded-full bg-slate-300" />
        <div data-modal-header className="flex items-start justify-between gap-4 border-b border-slate-100 pb-3">
          <div className="min-w-0">
            <h2 className="truncate text-xl font-black text-slate-950">{order.retailerName}</h2>
            <p className="mt-0.5 text-xs text-slate-500 font-mono">PO #{order.orderNumber}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('Close')}
            className="touch-target grid place-items-center rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="py-3 flex items-baseline justify-between border-b border-slate-100">
          <div>
            <span className="text-xs uppercase font-bold text-slate-400 tracking-wider">Offered PO Value</span>
            <p className="text-3xl font-black tracking-tight text-slate-950 tabular-nums">
              ₹{order.currentOfferValue.toLocaleString('en-IN')}
            </p>
          </div>
          <span className="text-xs text-slate-500 font-medium">
            {order.items.length} line item(s)
          </span>
        </div>

        {/* Item table summary */}
        <div className="my-3 max-h-48 overflow-y-auto rounded-xl border border-slate-200 bg-slate-50 p-2 space-y-2">
          {order.items.map((item) => (
            <div key={item.itemId} className="p-2.5 rounded-lg bg-white border border-slate-200 text-xs flex items-center justify-between">
              <div>
                <p className="font-bold text-slate-900">{item.productName}</p>
                <p className="text-[11px] text-slate-500">
                  Qty: <span className="font-semibold tabular-nums">{item.requestedQty}</span> {item.unit} | Stock: <span className="font-semibold tabular-nums">{item.godownAvailableStock}</span>
                </p>
              </div>
              <div className="text-right">
                <p className="font-mono font-bold text-slate-900 tabular-nums">₹{item.currentOfferedPrice.toFixed(2)}</p>
                <p className="text-[10px] text-slate-400 font-mono tabular-nums">Floor: ₹{item.marginFloor.toFixed(2)}</p>
              </div>
            </div>
          ))}
        </div>

        {/* Action Grid (min-h-[48px] buttons) */}
        <div className="mt-4 grid grid-cols-2 gap-3 max-[400px]:grid-cols-1 max-[400px]:[&>*]:col-span-1">
          <button
            type="button"
            onClick={() => {
              onClose();
              navigate(`/orders?orderId=${encodeURIComponent(order.id)}`);
            }}
            className="min-h-[48px] rounded-xl bg-blue-600 px-4 text-base font-bold text-white hover:bg-blue-700 flex items-center justify-center gap-2 shadow-sm transition active:scale-95"
          >
            <MessageSquare className="w-4 h-4" />
            <span>{t('Open Live Chat')}</span>
          </button>

          {hasPermission('ledger.read') && <button
            type="button"
            onClick={() => {
              onClose();
              const partnerId = order.apiOrder?.retailer?.id;
              navigate(partnerId ? `/ledger?partnerId=${encodeURIComponent(partnerId)}` : '/ledger');
            }}
            className="min-h-[48px] rounded-xl bg-slate-100 hover:bg-slate-200 px-4 text-base font-bold text-slate-800 transition active:scale-95 flex items-center justify-center gap-2"
          >
            <span>{t('View Khata')}</span>
          </button>}

          {hasPermission('delivery.read') && (order.status === 'locked' || order.status === 'dispatched') && (
            <button
              type="button"
              onClick={() => {
                onClose();
                navigate(`/deliveries?orderId=${encodeURIComponent(order.id)}`);
              }}
              className="col-span-2 min-h-[48px] rounded-xl bg-emerald-600 hover:bg-emerald-700 px-4 text-base font-bold text-white shadow-sm transition active:scale-95 flex items-center justify-center gap-2"
            >
              <Truck className="w-4 h-4" />
              <span>{t(order.status === 'locked' ? 'Dispatch / Backorder' : 'Track Delivery')}</span>
            </button>
          )}

          {order.apiOrder && (
            <div className="col-span-2">
              <OrderFulfillmentActions
                order={order.apiOrder}
                onChanged={() => {
                  onClose();
                  onReloadOrders();
                }}
              />
            </div>
          )}

          {order.status === 'delivered' && (
            <button
              type="button"
              onClick={() => {
                onViewInvoice(order);
                onClose();
              }}
              className="col-span-2 min-h-[48px] rounded-xl bg-emerald-600 hover:bg-emerald-700 px-4 text-base font-bold text-white shadow-sm transition active:scale-95 flex items-center justify-center gap-2"
            >
              <FileText className="w-4 h-4" />
              <span>{t('View GST Invoice')}</span>
            </button>
          )}

          {(order.status === 'quoted' || order.status === 'bargaining') && (
            <>
              <button
                type="button"
                disabled={pendingActionId === order.id}
                onClick={() => {
                  onOpenCounterModal(order);
                  onClose();
                }}
                className="min-h-[48px] rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-300 px-4 text-base font-bold transition active:scale-95 flex items-center justify-center gap-2"
              >
                <SlidersHorizontal className="w-4 h-4" />
                <span>{t('Counter-Offer')}</span>
              </button>

              <button
                type="button"
                disabled={pendingActionId === order.id}
                onClick={() => {
                  onAcceptAndLock(order.id);
                  onClose();
                }}
                className="min-h-[48px] rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white px-4 text-base font-bold shadow-sm transition active:scale-95 flex items-center justify-center gap-2"
              >
                <ShieldCheck className="w-4 h-4" />
                <span>{t('Accept & Lock')}</span>
              </button>

              <button
                type="button"
                disabled={pendingActionId === order.id}
                onClick={() => {
                  onRejectOrder(order.id);
                  onClose();
                }}
                className="col-span-2 min-h-[48px] rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-800 border border-rose-300 px-4 text-base font-bold transition active:scale-95 flex items-center justify-center gap-2"
              >
                <X className="w-4 h-4" />
                <span>{t('Reject Order')}</span>
              </button>
            </>
          )}
        </div>
      </section>
    </ModalBackdrop>
  );
};
