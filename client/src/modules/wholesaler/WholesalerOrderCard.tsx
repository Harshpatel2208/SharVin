import { useI18n } from '../../i18n/I18nContext';
import React from 'react';
import {
  Store,
  ShieldCheck,
  MessageSquare,
  Clock,
  AlertTriangle,
  CheckCircle2,
  Truck,
  FileText
} from 'lucide-react';
import { WholesalerOrder } from './WholesalerWorkspaceView';

export interface WholesalerOrderCardProps {
  order: WholesalerOrder;
  onSelect: (order: WholesalerOrder) => void;
  onPrimaryAction: (order: WholesalerOrder) => void;
  onOpenChat: (orderId: string) => void;
  onDemandPayment?: (orderId: string) => void;
  onOverrideDispatch?: (order: WholesalerOrder) => void;
}

export const WholesalerOrderCard: React.FC<WholesalerOrderCardProps> = ({
  order,
  onSelect,
  onPrimaryAction,
  onOpenChat,
  onDemandPayment,
  onOverrideDispatch,
}) => {
  const { t } = useI18n();
  const hasStockDeficit = order.items.some(
    (i) => i.godownAvailableStock < i.requestedQty
  );

  const primaryLabel =
    order.status === 'locked'
      ? 'Dispatch Order'
      : order.status === 'delivered'
        ? 'View GST Invoice'
        : order.status === 'dispatched'
          ? 'Track Delivery'
          : 'Review Offer';

  return (
    <article
      className="min-w-0 rounded-2xl bg-white p-5 border border-slate-200 shadow-sm transition hover:shadow-md hover:border-slate-300 active:scale-[0.99] flex flex-col justify-between space-y-4"
    >
      <div>
        {/* Header row: Retailer name + Status pill */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-xs text-slate-500 font-medium">
              <Store className="w-3.5 h-3.5 text-amber-600 shrink-0" />
              <span className="font-mono font-bold text-blue-700">{order.orderNumber}</span>
              {order.retailerLocation && (
                <span className="truncate">({order.retailerLocation})</span>
              )}
            </div>
            <h3 className="mt-1 text-lg font-bold text-slate-900">
              <button type="button" onClick={() => onSelect(order)} className="min-h-12 text-left [overflow-wrap:anywhere] hover:underline">
                {order.retailerName}
              </button>
            </h3>
            {order.retailerOwner && order.retailerOwner !== order.retailerName && (
              <p className="text-xs text-slate-500 truncate">{order.retailerOwner}</p>
            )}
          </div>

          <div className="flex flex-col items-end gap-1 shrink-0">
            {order.status === 'locked' && (
              <span className="px-3 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-bold flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" /> {t('Rate Locked')}
              </span>
            )}
            {order.status === 'bargaining' && (
              <span className="px-3 py-1 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-xs font-bold flex items-center gap-1.5 animate-pulse">
                <MessageSquare className="w-3.5 h-3.5 text-amber-600" /> {t('Bargaining')}
              </span>
            )}
            {order.status === 'quoted' && (
              <span className="px-3 py-1 rounded-full bg-blue-50 border border-blue-200 text-blue-700 text-xs font-bold flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-blue-600" /> {t('Quoted')}
              </span>
            )}
            {order.status === 'delivered' && (
              <span className="px-3 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-bold flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" /> {t('Delivered')}
              </span>
            )}
            {order.status === 'dispatched' && (
              <span className="px-3 py-1 rounded-full bg-purple-50 border border-purple-200 text-purple-700 text-xs font-bold flex items-center gap-1.5">
                <Truck className="w-3.5 h-3.5 text-purple-600" /> {t('On the Way')}
              </span>
            )}

            {hasStockDeficit && (
              <span className="px-2 py-0.5 rounded-full bg-rose-50 border border-rose-200 text-rose-700 text-[10px] font-bold flex items-center gap-1">
                <AlertTriangle className="w-3 h-3 text-rose-600" /> Deficit
              </span>
            )}
          </div>
        </div>

        {/* Credit Risk warning strip */}
        {order.hasCreditRisk && !order.creditOverridden && (
          <div className="mt-3 p-3 rounded-xl bg-rose-50 border border-rose-300 flex flex-wrap items-center justify-between gap-2 text-base text-rose-900">
            <div className="flex items-center gap-1.5 min-w-0">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
              <span className="font-bold truncate">{t('Credit Override Needed')}: {order.creditRiskReason || 'Limit Exceeded'}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {onDemandPayment && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDemandPayment(order.id);
                  }}
                  className="min-h-12 px-3 py-1 rounded-lg bg-white border border-rose-300 hover:bg-rose-100 text-rose-800 font-bold text-base"
                >
                  {t('Demand payment')}
                </button>
              )}
              {onOverrideDispatch && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOverrideDispatch(order);
                  }}
                  className="min-h-12 px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold text-base shadow-xs"
                >
                  {t('Credit Override')}
                </button>
              )}
            </div>
          </div>
        )}

        {/* Credit Overridden Notice */}
        {order.creditOverridden && (
          <div className="mt-3 p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center gap-2 text-xs text-emerald-900 font-bold">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
            <span className="truncate">Overridden by Seth: &quot;{order.creditOverrideReason}&quot;</span>
          </div>
        )}

        {/* Item count & Price block */}
        <div className="mt-4 pt-3 border-t border-slate-100 flex flex-wrap items-baseline justify-between gap-2">
          <div className="text-xs text-slate-500">
            <span className="font-bold text-slate-800 tabular-nums">{order.items.length}</span> item(s) &bull;{' '}
            <span className="font-mono text-[11px]">{order.createdAt}</span>
          </div>
          <div className="text-right">
            <span className="text-[10px] uppercase font-bold text-slate-400 tracking-wider block">
              PO Value
            </span>
            <div className="text-2xl font-black tracking-tight text-slate-950 tabular-nums">
              ₹{order.currentOfferValue.toLocaleString('en-IN', { minimumFractionDigits: 0 })}
            </div>
          </div>
        </div>
      </div>

      {/* Action buttons (min-h-[48px] for older users) */}
      <div className="space-y-2 pt-1">
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onPrimaryAction(order);
          }}
          className="min-h-[48px] w-full rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-base shadow-sm transition active:scale-95 flex items-center justify-center gap-2"
        >
          {order.status === 'locked' && <Truck className="w-4 h-4" />}
          {order.status === 'delivered' && <FileText className="w-4 h-4" />}
          <span>{t(primaryLabel)}</span>
        </button>

        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onOpenChat(order.id);
          }}
          className="min-h-[48px] w-full rounded-xl border border-slate-300 hover:bg-slate-50 text-slate-800 font-bold text-base transition active:scale-95 flex items-center justify-center gap-2"
        >
          <MessageSquare className="w-4 h-4 text-emerald-600" />
          <span>{t('Open Live Chat')}</span>
        </button>
      </div>
    </article>
  );
};
