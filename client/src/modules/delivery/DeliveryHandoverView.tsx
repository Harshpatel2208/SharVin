import React, { useState, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useI18n } from '../../i18n/I18nContext';
import { useRole } from '../../context/RoleContext';
import { ApiOrder, OrderService } from '../orders/orderService';
import {
  Truck,
  ShieldCheck,
  CheckCircle2,
  Phone,
  Check
} from 'lucide-react';
import { DeliveryService, getDeliveryErrorMessage } from './deliveryService';
import { 
  ActiveDispatchOrder,
  HandoverVerificationResult,
  RebalanceSummaryResult,
  LineItemInspectionPayload,
  CreditNoteDto
} from './types';
import { chatSocketService } from '../chat/chatSocketService';
import { GstInvoiceModal } from '../invoice/GstInvoiceModal';
import { CreditNoteModal } from './CreditNoteModal';
import { DeliveryDispatchPanel } from './DeliveryDispatchPanel';
import { DeliveryTrackingCard, DeliveryViewData } from './DeliveryTrackingCard';
import { DeliveryOtpVerifyPanel } from './DeliveryOtpVerifyPanel';

interface DeliveryHandoverViewProps {
  orderId?: string;
  orderNumber?: string;
  onBackToNegotiation?: () => void;
  onBackToOverview?: () => void;
  onProceedToLedger?: (orderId: string) => void;
  onOpenPos?: () => void;
}

export const DeliveryHandoverView: React.FC<DeliveryHandoverViewProps> = ({
  orderId: providedOrderId,
  orderNumber: requestedOrderNumber,
  onBackToNegotiation,
  onBackToOverview,
  onProceedToLedger,
  onOpenPos,
}) => {
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const requestedOrderId = providedOrderId ?? params.get('orderId');
  const { user, hasPermission } = useRole();
  const canDispatch = user?.userType === 'wholesaler' && hasPermission('orders.fulfill');
  const [ready, setReady] = useState<ApiOrder[]>([]);
  const [revision, setRevision] = useState(0);
  const readyOrder = ready.find((order) => order.id === requestedOrderId);

  useEffect(() => {
    if (!canDispatch) return;
    const abort = new AbortController();
    void OrderService.fetchWholesalerOrders(abort.signal).then((orders) => {
      if (abort.signal.aborted) return;
      setReady(orders.filter((order) => order.wholesaler?.id === user?.id &&
        ['deal_locked', 'confirmed', 'packing', 'ready_for_dispatch'].includes(order.orderStatus)));
    }).catch((error) => {
      if (!abort.signal.aborted) {
        console.warn('Could not load orders ready for dispatch:', error);
      }
    });
    return () => abort.abort();
  }, [canDispatch, user?.id, revision]);

  // Delivery Status State
  const [activeOrders, setActiveOrders] = useState<ActiveDispatchOrder[]>([]);
  const [activePersona] = useState<'retailer' | 'driver'>('retailer');
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(requestedOrderId || null);
  const [isLoadingOrders, setIsLoadingOrders] = useState(true);
  const [deliveryError, setDeliveryError] = useState<string | null>(null);
  const orderId = requestedOrderId || selectedOrderId || '';
  const activeOrder = activeOrders.find((order) => order.orderId === orderId) || null;
  const orderNumber = activeOrder?.orderNumber || requestedOrderNumber || '';
  const [deliveryData, setDeliveryData] = useState<DeliveryViewData | null>(null);
  const [handoverCode, setHandoverCode] = useState<string>('');
  const [copiedOtp, setCopiedOtp] = useState<boolean>(false);
  const [copiedDriverLink, setCopiedDriverLink] = useState<boolean>(false);

  // Driver Verification Form State
  const [enteredOtp, setEnteredOtp] = useState<string>('');
  const [cashCollected, setCashCollected] = useState<number>(0);
  const [splitSettlementResult, setSplitSettlementResult] = useState<any>(null);
  const [verifyNotes, setVerifyNotes] = useState<string>('');
  const [isVerifying, setIsVerifying] = useState<boolean>(false);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [verificationResult, setVerificationResult] = useState<HandoverVerificationResult | null>(null);
  const [rebalanceSummary, setRebalanceSummary] = useState<RebalanceSummaryResult | null>(null);
  const [showGstInvoiceModal, setShowGstInvoiceModal] = useState<boolean>(false);
  const [showCreditNoteModal, setShowCreditNoteModal] = useState<boolean>(false);
  const [activeCreditNote, setActiveCreditNote] = useState<CreditNoteDto | null>(null);

  // Multi-Item Inspection Line Items
  const [inspectionItems, setInspectionItems] = useState<LineItemInspectionPayload[]>([]);

  useEffect(() => {
    let mounted = true;
    setIsLoadingOrders(true);
    DeliveryService.getActiveOrders().then((orders) => {
      if (!mounted) return;
      setActiveOrders(orders);
      const selected = requestedOrderId ? orders.find((order) => order.orderId === requestedOrderId) : orders[0];
      if (!requestedOrderId && selected) setSelectedOrderId(selected.orderId);
      if (selected) {
        setInspectionItems(selected.items.map((item) => ({
          ...item,
          acceptedQuantity: item.orderedQuantity,
          rejectionReason: undefined,
        })));
      }
    }).catch((error) => {
      if (mounted) setDeliveryError(getDeliveryErrorMessage(error, 'Failed to load dispatches'));
    }).finally(() => { if (mounted) setIsLoadingOrders(false); });
    return () => { mounted = false; };
  }, [requestedOrderId, revision]);

  const totalDeliveredUnits = inspectionItems.reduce((acc, it) => acc + it.orderedQuantity, 0);
  const acceptedUnits = inspectionItems.reduce((acc, it) => acc + it.acceptedQuantity, 0);
  const totalRejectedUnits = inspectionItems.reduce((acc, it) => acc + it.rejectedQuantity, 0);

  const acceptedGoodsValue = inspectionItems.reduce((acc, it) => acc + (it.acceptedQuantity * it.unitPrice), 0);
  const rejectedTaxable = inspectionItems.reduce((acc, it) => acc + (it.rejectedQuantity * it.unitPrice), 0);
  const rejectedGst = Number(((rejectedTaxable * 0.05)).toFixed(2));
  const creditNoteDisputeValue = Number((rejectedTaxable + rejectedGst).toFixed(2));

  const effectiveInvoiceTotal = acceptedGoodsValue;
  const creditRemaining = Math.max(0, effectiveInvoiceTotal - cashCollected);

  // Load initial delivery status and handover OTP
  const fetchDeliveryData = async () => {
    if (!orderId) return;
    try {
      const data = await DeliveryService.getDeliveryStatus(orderId);
      setDeliveryData(data);

      try {
        const driverLink = await DeliveryService.getDriverAccessLink(orderId);
        setDeliveryData((current) => current ? { ...current, ...driverLink } : { ...data, ...driverLink });
      } catch {
        // Retailers and read-only staff intentionally cannot retrieve driver link
      }

      // Fetch confidential code only through retailer endpoint
      try {
        const codeRes = await DeliveryService.getHandoverCode(orderId);
        setHandoverCode(codeRes.handoverCode);
      } catch {
        setHandoverCode('');
      }

      if (data.isVerified) {
        setVerificationResult({
          success: true,
          orderId: data.orderId,
          orderNumber: data.orderNumber,
          deliveryStatus: 'delivered',
          isVerified: true,
          verifiedAt: data.verifiedAt || new Date().toISOString(),
          finalAmount: data.finalOrderAmount,
          message: 'Delivery verified successfully with two-way cryptographic OTP.',
          certificate: {
            verificationId: `CERT-${data.orderNumber}-${Date.now()}`,
            verifiedAt: data.verifiedAt || new Date().toISOString(),
            orderNumber: data.orderNumber,
            retailerName: data.retailerBusinessName,
            wholesalerName: data.wholesalerBusinessName,
            verifiedByDriver: data.driverName,
            totalAmount: data.finalOrderAmount,
          },
        });

        DeliveryService.getRebalanceSummary(orderId)
          .then(setRebalanceSummary)
          .catch((e) => console.warn('Could not load rebalance summary:', e.message));

        DeliveryService.getDispute(orderId)
          .then((disp) => {
            if (disp && disp.creditNote) {
              setActiveCreditNote(disp.creditNote);
              setVerificationResult((prev) => prev ? {
                ...prev,
                isPartialDelivery: true,
                creditNote: disp.creditNote,
                escrowHoldAmount: disp.escrowHoldAmount,
                damagedUnits: totalRejectedUnits,
                acceptedUnits,
              } : null);
            }
          })
          .catch((e) => console.warn('Could not load dispute info:', e.message));
      }
    } catch (err) {
      setDeliveryData(null);
      setHandoverCode('');
      setDeliveryError(getDeliveryErrorMessage(err, 'Could not load this dispatch.'));
    }
  };

  useEffect(() => {
    if (!orderId) return;
    fetchDeliveryData();
    const statusPoll = window.setInterval(() => { void fetchDeliveryData(); }, 30_000);

    const socket = chatSocketService.connect();
    const handleStatusChanged = (payload: any) => {
      if (payload.isVerified || payload.deliveryStatus === 'delivered') {
        fetchDeliveryData();
      }
    };

    const handleLocationUpdated = (payload: any) => {
      setDeliveryData(prev => prev ? {
        ...prev,
        currentLatitude: payload.latitude,
        currentLongitude: payload.longitude,
        lastLocationUpdatedAt: payload.timestamp,
      } : null);
    };

    const handleMilestoneUpdated = (payload: any) => {
      setDeliveryData(prev => prev ? {
        ...prev,
        trackingMilestone: payload.milestone,
        currentHubName: payload.hubName,
      } : null);
    };

    socket.on('delivery_status_changed', handleStatusChanged);
    socket.on('driver_location_updated', handleLocationUpdated);
    socket.on('delivery_milestone_updated', handleMilestoneUpdated);

    return () => {
      window.clearInterval(statusPoll);
      socket.off('delivery_status_changed', handleStatusChanged);
      socket.off('driver_location_updated', handleLocationUpdated);
      socket.off('delivery_milestone_updated', handleMilestoneUpdated);
    };
  }, [orderId]);

  const handleCopyOtp = () => {
    navigator.clipboard.writeText(handoverCode);
    setCopiedOtp(true);
    setTimeout(() => setCopiedOtp(false), 2500);
  };

  const handleCopyDriverLink = () => {
    const token = deliveryData?.driverAccessToken;
    if (!token) return;
    const link = `${window.location.origin}/driver/dispatch/${token}`;
    navigator.clipboard.writeText(link);
    setCopiedDriverLink(true);
    setTimeout(() => setCopiedDriverLink(false), 2500);
  };

  const handleItemAcceptedChange = (index: number, newAccepted: number) => {
    setInspectionItems((prev) => {
      const copy = [...prev];
      const item = { ...copy[index] };
      const safeAccepted = Math.max(0, Math.min(item.orderedQuantity, newAccepted));
      item.acceptedQuantity = safeAccepted;
      item.rejectedQuantity = item.orderedQuantity - safeAccepted;
      copy[index] = item;
      return copy;
    });
  };

  const handleItemReasonChange = (index: number, reason: string) => {
    setInspectionItems((prev) => {
      const copy = [...prev];
      copy[index] = { ...copy[index], rejectionReason: reason as any };
      return copy;
    });
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isVerifying) return;

    if (!enteredOtp || enteredOtp.trim().length !== 6) {
      setVerificationError('Please enter a valid 6-digit numeric OTP code');
      return;
    }

    if (totalRejectedUnits < 0) {
      setVerificationError('Damaged units cannot be negative.');
      return;
    }

    if (totalRejectedUnits > totalDeliveredUnits) {
      setVerificationError(`Damage logging overflow: Damaged quantity (${totalRejectedUnits}) cannot exceed total delivered quantity (${totalDeliveredUnits}).`);
      return;
    }

    if (cashCollected < 0 || cashCollected > effectiveInvoiceTotal) {
      setVerificationError(`Invalid cash amount: Cash collected (₹${cashCollected}) must be between ₹0 and ₹${effectiveInvoiceTotal}.`);
      return;
    }

    setIsVerifying(true);
    setVerificationError(null);

    try {
      const res = await DeliveryService.verifyHandover(
        orderId, 
        enteredOtp.trim(), 
        verifyNotes, 
        totalRejectedUnits,
        inspectionItems,
        verifyNotes
      );
      setVerificationResult(res);
      if (res.creditNote) {
        setActiveCreditNote(res.creditNote);
      }
      setDeliveryData((prev) => prev ? { ...prev, isVerified: true, deliveryStatus: 'delivered', verifiedAt: res.verifiedAt } : null);
      
      // Execute Split Payment Settlement at Counter
      try {
        const splitRes = await fetch(`/api/v1/ledger/orders/${orderId}/settle-split`, {
          credentials: 'include',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            totalOrderAmount: res.invoice?.totalInvoiceAmount ?? effectiveInvoiceTotal,
            cashPaid: cashCollected,
            idempotencyKey: `delivery-settlement:${orderId}`,
            partnerId: activeOrder?.retailerId || '',
            driverId: deliveryData?.driverName,
            notes: `Counter delivery handover: ${acceptedUnits} units good, ${totalRejectedUnits} units damaged, ₹${cashCollected.toLocaleString('en-IN')} cash collected.`,
          }),
        });
        const splitJson = await splitRes.json();
        if (splitJson.success) {
          setSplitSettlementResult(splitJson.data);
        }
      } catch (splitErr) {
        console.warn('Split settlement fallback:', splitErr);
        setVerificationError('Delivery was verified, but ledger settlement could not be recorded. Retry settlement from the ledger before closing this order.');
      }

      if (res.inventoryRebalanced && res.inventoryRebalanced.length > 0) {
        setRebalanceSummary({
          orderId: res.orderId,
          orderNumber: res.orderNumber,
          retailerName: res.certificate.retailerName,
          wholesalerName: res.certificate.wholesalerName,
          isDelivered: true,
          deliveredAt: res.verifiedAt,
          totalUnitsTransferred: res.inventoryRebalanced.reduce((acc, i) => acc + i.quantityAdded, 0),
          totalAlertsResolved: res.inventoryRebalanced.reduce((acc, i) => acc + i.alertsResolved, 0),
          items: res.inventoryRebalanced,
        });
      } else {
        DeliveryService.getRebalanceSummary(orderId)
          .then(setRebalanceSummary)
          .catch((e) => console.warn('Could not load rebalance summary:', e.message));
      }
    } catch (err) {
      setVerificationError(getDeliveryErrorMessage(err, 'OTP verification failed'));
      setDeliveryData((prev) => prev ? { 
        ...prev, 
        attemptsRemaining: Math.max(0, prev.attemptsRemaining - 1),
        isLocked: prev.attemptsRemaining <= 1,
      } : null);
    } finally {
      setIsVerifying(false);
    }
  };

  const isVerified = verificationResult?.isVerified || deliveryData?.isVerified;

  if (isLoadingOrders) return <div role="status" className="p-10 text-center font-medium text-slate-700">{t('Loading…')}</div>;

  if (canDispatch && readyOrder) {
    return (
      <DeliveryDispatchPanel
        readyOrder={readyOrder}
        onDispatched={() => {
          setReady((prev) => prev.filter((o) => o.id !== readyOrder.id));
          setRevision((v) => v + 1);
        }}
        onRevision={() => setRevision((v) => v + 1)}
        onDispatchSubmit={async (driver, phone, lines) => {
          await DeliveryService.dispatchOrder(
            readyOrder.id,
            driver,
            phone,
            undefined,
            undefined,
            undefined,
            lines
          );
          setReady((prev) => prev.filter((o) => o.id !== readyOrder.id));
          setRevision((v) => v + 1);
        }}
      />
    );
  }

  if (canDispatch && !activeOrder && ready.length) {
    return (
      <section className="space-y-3 rounded-2xl bg-white p-5 border border-slate-200 shadow-sm">
        <h1 className="text-xl font-bold text-slate-900">{t('Ready to dispatch')}</h1>
        {ready.map((order) => (
          <button
            key={order.id}
            type="button"
            onClick={() => setParams({ orderId: order.id })}
            className="block min-h-[48px] w-full rounded-xl border border-slate-300 px-4 text-left text-base font-semibold text-slate-800 hover:bg-slate-50 transition"
          >
            {order.orderNumber} · {order.retailer?.businessName || order.retailer?.fullName}
          </button>
        ))}
      </section>
    );
  }

  if (deliveryError && activeOrders.length === 0) {
    return (
      <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 p-8 text-center">
        <p className="font-bold text-rose-800">Active dispatches could not be loaded.</p>
        <p className="mt-1 text-sm text-rose-700">{deliveryError}</p>
      </div>
    );
  }

  if (!orderId || !activeOrder) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white p-12 text-center shadow-sm">
        <Truck className="mx-auto mb-3 h-10 w-10 text-slate-400" />
        <h2 className="text-lg font-bold text-slate-900">{t('No active dispatches.')}</h2>
        <p className="mt-1 text-base text-slate-600">{t('New orders will appear here.')}</p>
        {deliveryError && <p role="alert" className="mt-2 text-sm text-rose-700">{deliveryError}</p>}
      </div>
    );
  }

  return (
    <div className="space-y-6 animate-in fade-in duration-300 bg-slate-50">
      {/* Top Header & Breadcrumbs */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs text-slate-500 font-medium">
            {onBackToOverview && (
              <>
                <button onClick={onBackToOverview} className="hover:text-slate-800 transition">
                  Overview
                </button>
                <span>/</span>
              </>
            )}
            {onBackToNegotiation && (
              <>
                <button onClick={onBackToNegotiation} className="hover:text-slate-800 transition">
                  Live Bargaining
                </button>
                <span>/</span>
              </>
            )}
            <span className="text-emerald-700 font-bold">{t('Delivery Handover & OTP')}</span>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-black text-slate-900 tracking-tight flex items-center gap-2.5">
              <Truck className="w-6 h-6 text-emerald-700" />
              {t('Two-Way Delivery Handover Verification')}
            </h1>
            <span className="px-3 py-1 rounded-full bg-slate-100 border border-slate-200 text-xs font-mono font-bold text-emerald-700">
              {deliveryData?.orderNumber || orderNumber}
            </span>

            {isVerified ? (
              <span className="px-3 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-black flex items-center gap-1.5 shadow-sm">
                <CheckCircle2 className="w-4 h-4" /> DELIVERED &amp; VERIFIED
              </span>
            ) : (
              <span className="px-3 py-1 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-xs font-bold flex items-center gap-1.5 animate-pulse">
                <ShieldCheck className="w-4 h-4" /> AWAITING OTP HANDOVER
              </span>
            )}
          </div>
        </div>

        <div className="text-xs text-slate-500 font-medium">
          Delivery details for <strong className="text-slate-700">{deliveryData?.retailerBusinessName || activeOrder.retailerName}</strong>
        </div>
      </div>

      {/* Distance-Adaptive Live Route Tracking Banner */}
      <DeliveryTrackingCard
        deliveryData={deliveryData}
        isVerified={Boolean(isVerified)}
        copiedDriverLink={copiedDriverLink}
        onCopyDriverLink={handleCopyDriverLink}
      />

      {/* Main Grid: 2 Columns */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* LEFT COLUMN: Order Details, Driver Card & Physical Inspection Checklist (5 cols) */}
        <div className="min-w-0 space-y-6 lg:col-span-5">
          {/* Driver Contact & Dispatch Information */}
          <div className="p-5 sm:p-6 rounded-3xl bg-white border border-slate-200 shadow-sm space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <Truck className="w-5 h-5 text-emerald-700" />
                <h3 className="text-base font-bold text-slate-900">{t('Logistics & Driver Details')}</h3>
              </div>
              <span className="text-xs px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 font-mono font-bold">
                Local Dispatch
              </span>
            </div>

            <div className="flex items-center gap-3.5 p-3.5 rounded-2xl bg-slate-50 border border-slate-200">
              <div className="w-12 h-12 rounded-2xl bg-gradient-to-tr from-emerald-500 to-teal-600 flex items-center justify-center text-white font-black text-lg shadow-sm">
                RK
              </div>
              <div className="space-y-0.5">
                <div className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  {deliveryData?.driverName || 'Not assigned'}
                  {deliveryData?.driverName && <span className="w-2 h-2 rounded-full bg-emerald-500"></span>}
                </div>
                <div className="flex items-center gap-1.5 text-xs text-slate-500">
                  <Phone className="w-3.5 h-3.5 text-emerald-700" />
                  <span className="font-medium">{deliveryData?.driverPhone || 'Phone unavailable'}</span>
                </div>
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 text-xs space-y-2">
              <div className="flex justify-between text-slate-500 font-medium">
                <span>Wholesaler Supplier:</span>
                <span className="font-bold text-slate-900">{deliveryData?.wholesalerBusinessName || activeOrder.wholesalerName || '—'}</span>
              </div>
              <div className="flex justify-between text-slate-500 font-medium">
                <span>Receiving Retailer:</span>
                <span className="font-bold text-slate-900">{deliveryData?.retailerBusinessName || activeOrder.retailerName || '—'}</span>
              </div>
              <div className="flex justify-between text-slate-500 border-t border-slate-200 pt-2 font-medium">
                <span>Locked Order Total:</span>
                <span className="font-extrabold text-emerald-700 text-sm font-mono tabular-nums">
                  ₹{(deliveryData?.finalOrderAmount ?? activeOrder.finalOrderAmount).toLocaleString('en-IN')}
                </span>
              </div>
            </div>
          </div>

          {/* Physical Custody Inspection Checklist */}
          <div className="p-5 sm:p-6 rounded-3xl bg-white border border-slate-200 shadow-sm space-y-3">
            <h4 className="font-extrabold text-sm sm:text-base text-slate-900 flex items-center gap-2">
              <ShieldCheck className="w-5 h-5 text-amber-700" />
              On-Site Physical Inspection Guard
            </h4>
            <p className="text-xs text-slate-500 leading-relaxed">
              Before exchanging the OTP, retailer must inspect goods on the vehicle:
            </p>

            <div className="space-y-2 text-xs">
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center gap-2.5 text-slate-700 font-medium">
                <Check className="w-4 h-4 text-emerald-700 shrink-0" />
                <span>Verify bag/box count against the order invoice before sharing OTP.</span>
              </div>
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center gap-2.5 text-slate-700 font-medium">
                <Check className="w-4 h-4 text-emerald-700 shrink-0" />
                <span>Check seal integrity and ensure no torn packaging or water damage.</span>
              </div>
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center gap-2.5 text-slate-700 font-medium">
                <Check className="w-4 h-4 text-emerald-700 shrink-0" />
                <span>Confirm agreed rate lock price before sharing the secret code.</span>
              </div>
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN: Perspective-Specific Handover Interface (7 cols) */}
        <div className="lg:col-span-7 space-y-6">
          <DeliveryOtpVerifyPanel
            isVerified={Boolean(isVerified)}
            activePersona={activePersona}
            deliveryData={deliveryData}
            orderNumber={orderNumber}
            orderId={orderId}
            handoverCode={handoverCode}
            copiedOtp={copiedOtp}
            onCopyOtp={handleCopyOtp}
            enteredOtp={enteredOtp}
            onEnteredOtpChange={setEnteredOtp}
            cashCollected={cashCollected}
            onCashCollectedChange={setCashCollected}
            effectiveInvoiceTotal={effectiveInvoiceTotal}
            creditRemaining={creditRemaining}
            inspectionItems={inspectionItems}
            onItemAcceptedChange={handleItemAcceptedChange}
            onItemReasonChange={handleItemReasonChange}
            totalDeliveredUnits={totalDeliveredUnits}
            acceptedUnits={acceptedUnits}
            totalRejectedUnits={totalRejectedUnits}
            creditNoteDisputeValue={creditNoteDisputeValue}
            verifyNotes={verifyNotes}
            onVerifyNotesChange={setVerifyNotes}
            isVerifying={isVerifying}
            verificationError={verificationError}
            onSubmitVerify={handleVerifyOtp}
            verificationResult={verificationResult}
            splitSettlementResult={splitSettlementResult}
            rebalanceSummary={rebalanceSummary}
            onShowGstInvoice={() => setShowGstInvoiceModal(true)}
            onShowCreditNote={() => setShowCreditNoteModal(true)}
            onOpenPos={onOpenPos}
            onProceedToLedger={onProceedToLedger ?? (() => {
              const partnerId = user?.userType === 'retailer' ? activeOrder.wholesalerId : activeOrder.retailerId;
              navigate(`/ledger?partnerId=${encodeURIComponent(partnerId)}`);
            })}
            onBackToNegotiation={onBackToNegotiation}
          />
        </div>
      </div>

      {/* Immutable B2B GST Tax Invoice Modal */}
      {showGstInvoiceModal && (
        <GstInvoiceModal
          orderId={orderId}
          orderNumber={deliveryData?.orderNumber || orderNumber}
          onClose={() => setShowGstInvoiceModal(false)}
        />
      )}

      {/* Statutory B2B Credit Note Modal */}
      {showCreditNoteModal && (verificationResult?.creditNote || activeCreditNote) && (
        <CreditNoteModal
          creditNote={verificationResult?.creditNote || activeCreditNote!}
          userRole="retailer"
          onClose={() => setShowCreditNoteModal(false)}
          onDisputeResolved={() => {
            fetchDeliveryData();
          }}
        />
      )}
    </div>
  );
};
