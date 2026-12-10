import React from 'react';
import { Radio, Truck, Store, Share2, Copy, Check, ExternalLink } from 'lucide-react';
import { DeliveryStatusResponse, DriverAccessLinkResponse } from './types';
import { useI18n } from '../../i18n/I18nContext';

export type DeliveryViewData = DeliveryStatusResponse & Partial<DriverAccessLinkResponse>;

export interface DeliveryTrackingCardProps {
  deliveryData: DeliveryViewData | null;
  isVerified: boolean;
  copiedDriverLink: boolean;
  onCopyDriverLink: () => void;
}

export const DeliveryTrackingCard: React.FC<DeliveryTrackingCardProps> = ({
  deliveryData,
  isVerified,
  copiedDriverLink,
  onCopyDriverLink,
}) => {
  const { t } = useI18n();
  const isRegional = deliveryData?.trackingMode === 'regional';
  const driverLink = deliveryData?.driverAccessToken
    ? `${window.location.origin}/driver/dispatch/${deliveryData.driverAccessToken}`
    : '';
  const driverPhone = (deliveryData?.driverPhone ?? '').replace(/\D/g, '');
  const recipient = /^(?:91)?[6-9]\d{9}$/.test(driverPhone)
    ? driverPhone.length === 10 ? `91${driverPhone}` : driverPhone
    : '';

  return (
    <div className="p-5 sm:p-6 rounded-3xl bg-white border border-slate-200 shadow-sm space-y-4">
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
        <div className="flex items-center gap-2">
          <Radio className="w-5 h-5 text-blue-600 animate-pulse" />
          <div>
            <h3 className="text-base font-bold text-slate-900">
              {t(isRegional ? 'Highway Milestones' : 'Live GPS')}
            </h3>
            <p className="text-xs text-slate-500">
              {isRegional
                ? 'Milestone checkpoint tracking to conserve mobile bandwidth'
                : 'Live GPS coordinate telemetry with dynamic tempo movement'}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`text-xs px-3 py-1 rounded-full font-bold uppercase tracking-wider ${
              isRegional
                ? 'bg-purple-50 text-purple-700 border border-purple-200'
                : 'bg-blue-50 text-blue-700 border border-blue-200'
            }`}
          >
            {isRegional ? 'Regional Freight' : 'Local Tempo'}
          </span>
          {deliveryData?.distanceKm != null && <span className="rounded-full bg-slate-100 px-3 py-1 text-sm font-bold text-slate-700 tabular-nums">
            {deliveryData.distanceKm} km
          </span>}
        </div>
      </div>

      {/* Local Mode: Moving Tempo Visualization */}
      {!isRegional ? (
        <div className="bg-slate-50 p-4 sm:p-5 rounded-2xl border border-slate-200 space-y-4">
          <div className="relative pt-6 pb-2">
            {/* Progress Line */}
            <div className="h-2.5 w-full bg-slate-200 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-blue-500 via-indigo-500 to-emerald-500 transition-all duration-700 rounded-full"
                style={{ width: isVerified ? '100%' : '65%' }}
              />
            </div>

            {/* Moving Tempo Icon */}
            <div
              className="absolute right-0 top-0 flex flex-col items-end"
            >
              <div className="px-2.5 py-0.5 bg-blue-600 text-white rounded-md text-[11px] font-bold shadow-md whitespace-nowrap mb-1 animate-bounce">
                {t(isVerified ? 'Delivered' : 'On the Way')}
              </div>
              <div className="w-8 h-8 rounded-full bg-blue-600 border-2 border-white flex items-center justify-center text-white shadow-lg">
                <Truck className="w-4 h-4" />
              </div>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between text-xs text-slate-600 pt-2 border-t border-slate-200 gap-2">
            <div className="flex items-center gap-1.5 font-medium">
              <Store className="w-4 h-4 text-blue-600" />
              <span>{deliveryData?.wholesalerBusinessName ?? '—'}</span>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2 font-medium">
              <span className="text-emerald-700 font-bold flex items-center gap-1">
                <Radio className="w-3.5 h-3.5 text-emerald-600" />
                Live GPS Beacon
              </span>
              <span>•</span>
              <span className="min-w-0 max-w-xs [overflow-wrap:anywhere]">Destination: {deliveryData?.destinationAddress || 'Address unavailable'}</span>
            </div>
          </div>
        </div>
      ) : (
        /* Regional Mode: 4-stage Checkpoint Stepper */
        <div className="bg-slate-50 p-4 sm:p-5 rounded-2xl border border-slate-200 space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { id: 'dispatched', label: t('1. Godown Dispatched'), sub: deliveryData?.wholesalerBusinessName },
              { id: 'in_transit_hub', label: t('2. Regional Logistics Hub'), sub: deliveryData?.currentHubName },
              { id: 'out_for_delivery', label: t('3. Out for Local Delivery') },
              { id: 'delivered', label: t('4. Delivered to Retailer'), sub: deliveryData?.retailerBusinessName },
            ].map((step, idx) => {
              const isPassed =
                deliveryData?.trackingMilestone === step.id ||
                step.id === 'dispatched' ||
                (deliveryData?.trackingMilestone === 'in_transit_hub' && idx <= 1) ||
                (deliveryData?.trackingMilestone === 'out_for_delivery' && idx <= 2) ||
                isVerified;

              return (
                <div
                  key={step.id}
                  className={`p-3.5 rounded-xl border text-xs ${
                    isPassed
                      ? 'bg-purple-50 border-purple-200 text-purple-900 font-bold'
                      : 'bg-white border-slate-200 text-slate-500 font-medium'
                  }`}
                >
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold ${
                        isPassed ? 'bg-purple-600 text-white' : 'bg-slate-200 text-slate-600'
                      }`}
                    >
                      {isPassed ? '✓' : idx + 1}
                    </span>
                    <span>{step.label}</span>
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1 pl-6 font-normal">{step.sub}</div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Tokenized Driver Web Link Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-blue-200 bg-blue-50 p-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-blue-600 flex items-center justify-center text-white shrink-0">
            <Share2 className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <span className="font-extrabold text-slate-900 text-sm">{t('Driver Mobile Link')}</span>
            <div className="text-slate-700 font-mono text-xs truncate max-w-sm sm:max-w-md mt-0.5">
              {driverLink || t('Driver link unavailable')}
            </div>
          </div>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onCopyDriverLink}
            disabled={!driverLink}
            className="flex min-h-12 items-center gap-1.5 rounded-xl bg-blue-700 px-4 py-2 text-base font-bold text-white hover:bg-blue-800 disabled:opacity-50"
          >
            {copiedDriverLink ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
            <span>{t(copiedDriverLink ? 'Copied!' : 'Copy Driver Link')}</span>
          </button>
          {driverLink && (
            <a
              href={driverLink}
              target="_blank"
              rel="noopener noreferrer"
              className="flex min-h-12 items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 py-2 text-base font-bold text-slate-800 hover:bg-slate-100"
            >
              <ExternalLink className="w-4 h-4" />
              <span>{t('Open Driver View')}</span>
            </a>
          )}
          {driverLink && recipient && <a
            href={`https://wa.me/${recipient}?text=${encodeURIComponent(driverLink)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="flex min-h-12 items-center gap-1.5 rounded-xl border border-emerald-300 bg-white px-4 py-2 text-base font-bold text-emerald-900 hover:bg-emerald-50"
          >
            <Share2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            {t('Share on WhatsApp')}
          </a>}
        </div>
      </div>
    </div>
  );
};
