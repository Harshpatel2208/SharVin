import React from 'react';
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { I18nProvider } from './i18n/I18nContext';
import { RoleProvider, useRole } from './context/RoleContext';
import { AppLayout } from './components/layout/AppLayout';
import { ReleaseNotesView } from './modules/public/SiteNotice';
import { RequireAuth, ProtectedViewGuard } from './components/auth/ProtectedViewGuard';
import { SessionExpiryWarning } from './components/auth/SessionExpiryWarning';
import { AppErrorBoundary } from './components/ui/AppErrorBoundary';
import { PageLoadingFallback } from './components/ui/PageLoadingFallback';
import { canViewBilling } from './modules/subscriptions/types';
import { isSharVinAndroidApp } from './modules/public/androidApp';

// Lazy-loaded route views
const LandingPageView = React.lazy(() =>
  import('./modules/public/LandingPageView').then((m) => ({ default: m.LandingPageView }))
);
const LoginView = React.lazy(() =>
  import('./modules/auth/LoginView').then((m) => ({ default: m.LoginView }))
);
const SignupView = React.lazy(() =>
  import('./modules/auth/SignupView').then((m) => ({ default: m.SignupView }))
);
const BusinessSettingsView = React.lazy(() =>
  import('./modules/auth/BusinessSettingsView').then((m) => ({ default: m.BusinessSettingsView }))
);
const PosBillingView = React.lazy(() =>
  import('./modules/pos/PosBillingView').then((m) => ({ default: m.PosBillingView }))
);
const LowStockAlertsView = React.lazy(() =>
  import('./modules/inventory/LowStockAlertsView').then((m) => ({ default: m.LowStockAlertsView }))
);
const OrdersKanbanView = React.lazy(() =>
  import('./modules/orders/OrdersKanbanView').then((m) => ({ default: m.OrdersKanbanView }))
);
const DeliveryHandoverView = React.lazy(() =>
  import('./modules/delivery/DeliveryHandoverView').then((m) => ({ default: m.DeliveryHandoverView }))
);
const B2BLedgerView = React.lazy(() =>
  import('./modules/ledger/B2BLedgerView').then((m) => ({ default: m.B2BLedgerView }))
);
const WholesalerWorkspaceView = React.lazy(() =>
  import('./modules/wholesaler/WholesalerWorkspaceView').then((m) => ({ default: m.WholesalerWorkspaceView }))
);
const WarehouseCatalogView = React.lazy(() =>
  import('./modules/wholesaler/WarehouseCatalogView').then((m) => ({ default: m.WarehouseCatalogView }))
);
const NetworkDiscoveryView = React.lazy(() =>
  import('./modules/wholesaler/NetworkDiscoveryView')
);
const ConnectionRequestsView = React.lazy(() =>
  import('./modules/wholesaler/ConnectionRequestsView')
);
const SchemesManagerView = React.lazy(() =>
  import('./modules/wholesaler/SchemesManagerView').then((m) => ({ default: m.SchemesManagerView }))
);
const SupplierCatalogBrowseView = React.lazy(() =>
  import('./modules/wholesaler/SupplierCatalogBrowseView').then((m) => ({ default: m.SupplierCatalogBrowseView }))
);
const ReturnBucketView = React.lazy(() =>
  import('./modules/returns/ReturnBucketView').then((m) => ({ default: m.ReturnBucketView }))
);
const LiveNegotiationView = React.lazy(() =>
  import('./modules/chat/LiveNegotiationView').then((m) => ({ default: m.LiveNegotiationView }))
);
const OrderFulfillmentLink = React.lazy(() =>
  import('./modules/orders/OrderFulfillmentActions').then((m) => ({ default: m.OrderFulfillmentLink }))
);
const PublicInvoiceVerifyView = React.lazy(() =>
  import('./modules/invoice/PublicInvoiceVerifyView').then((m) => ({ default: m.PublicInvoiceVerifyView }))
);
const PublicRetailBillView = React.lazy(() =>
  import('./modules/pos/PublicRetailBillView').then((m) => ({ default: m.PublicRetailBillView }))
);
const DriverMobileDispatchView = React.lazy(() =>
  import('./modules/delivery/DriverMobileDispatchView').then((m) => ({ default: m.DriverMobileDispatchView }))
);
const E2EWorkflowTourView = import.meta.env.DEV ? React.lazy(() =>
  import('./modules/e2e/E2EWorkflowTourView').then((m) => ({ default: m.E2EWorkflowTourView }))
) : null;
const ReportsDashboardView = React.lazy(() =>
  import('./modules/reports/ReportsDashboardView').then((module) => ({ default: module.ReportsDashboardView }))
);
const SubscriptionBillingView = React.lazy(() =>
  import('./modules/subscriptions/SubscriptionBillingView').then((module) => ({ default: module.SubscriptionBillingView }))
);
const ContactSharVinView = React.lazy(() =>
  import('./modules/support/ContactSharVinView').then((module) => ({ default: module.ContactSharVinView }))
);
const AdminSupportView = React.lazy(() =>
  import('./modules/support/AdminSupportView').then((module) => ({ default: module.AdminSupportView }))
);
const AdminWorkspaceView = React.lazy(() =>
  import('./modules/admin/AdminWorkspaceView').then((module) => ({ default: module.AdminWorkspaceView }))
);
const EngagementView = React.lazy(() => import('./modules/engagement/EngagementView').then((m) => ({ default: m.EngagementView })));

function BillingRoute() {
  const { user } = useRole();
  if (isSharVinAndroidApp) return <Navigate to="/" replace />;
  return canViewBilling(user?.roleName) ? (
    <SubscriptionBillingView />
  ) : (
    <Navigate to="/forbidden" replace />
  );
}

const PublicHomeRoute: React.FC = () => {
  const { ready, isAuthenticated, role } = useRole();
  if (!ready) {
    return <PageLoadingFallback />;
  }
  if (isAuthenticated) {
    return <Navigate to={role === 'wholesaler' ? '/wholesaler/orders' : role === 'retailer' ? '/pos' : '/forbidden'} replace />;
  }
  return <LandingPageView />;
};

const ForbiddenView: React.FC = () => {
  const { role, user, hasPermission } = useRole();
  const location = useLocation();
  if (user?.principalKind === 'owner' && hasPermission('*') && (role === 'retailer' || role === 'wholesaler')) return <Navigate to="/" replace />;
  return (
    <main className="min-h-screen grid place-items-center bg-slate-50 p-6">
      <section className="max-w-md rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
        <h1 className="text-xl font-bold text-slate-900">Access not granted</h1>
        <p className="mt-2 text-sm text-slate-600">Your {user?.roleName || role} account does not have permission to open this page.</p>
        <p className="mt-1 break-all text-xs text-slate-400">{location.state?.from || ''}</p>
        <a href="/" className="mt-5 inline-flex rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white">Return to your workspace</a>
      </section>
    </main>
  );
};

const TradeRoute: React.FC<{ capability: 'canBuy' | 'canSell'; children: React.ReactNode }> = ({ capability, children }) => {
  const { user } = useRole();
  return user?.[capability] === true ? <>{children}</> : <Navigate to="/forbidden" replace />;
};

function LegacyCartRoute() {
  const location = useLocation();
  const search = new URLSearchParams(location.search);
  search.set('tab', 'cart');
  return <Navigate to={{ pathname: '/inventory', search: search.toString(), hash: location.hash }} state={location.state} replace />;
}

function StockAndRestockRoute() {
  return <LowStockAlertsView />;
}

function OrdersRoute() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const orderId = params.get('orderId');
  if (!orderId) return <OrdersKanbanView />;
  return (
    <div className="space-y-3">
      <OrderFulfillmentLink key={`${orderId}-fulfillment`} orderId={orderId} />
      <LiveNegotiationView
        key={orderId}
        orderId={orderId}
        onBackToOverview={() => navigate('/orders')}
        onProceedToDelivery={(id) => navigate(`/deliveries?orderId=${encodeURIComponent(id)}`)}
      />
    </div>
  );
}

function ReturnsRoute() {
  const { hasPermission } = useRole();
  return hasPermission('inventory.read') || hasPermission('delivery.read')
    ? <ReturnBucketView /> : <Navigate to="/forbidden" replace />;
}

export default function App() {
  return (
    <BrowserRouter>
      <RoleProvider>
        <I18nProvider>
          <AppErrorBoundary>
            <SessionExpiryWarning />
            <React.Suspense fallback={<PageLoadingFallback />}>
              <Routes>
                <Route path="/" element={<PublicHomeRoute />} />
                <Route path="/login" element={<LoginView />} />
                <Route path="/signup" element={<SignupView />} />
                <Route path="/verify-email" element={<SignupView verificationOnly />} />
                <Route path="/contact" element={<ContactSharVinView />} />
                <Route path="/updates" element={<ReleaseNotesView />} />
                <Route path="/verify/invoice/:invoiceId" element={<PublicInvoiceVerifyView />} />
                <Route path="/bill/:billToken" element={<PublicRetailBillView />} />
                <Route path="/driver/dispatch/:token" element={<DriverMobileDispatchView />} />
                <Route element={<RequireAuth />}>
                  <Route path="/admin" element={<Navigate to="/admin/users" replace />} />
                  <Route path="/admin/support" element={<AdminSupportView />} />
                  <Route path="/admin/:section" element={<AdminWorkspaceView />} />
                  <Route path="/forbidden" element={<ForbiddenView />} />
                  <Route element={<AppLayout />}>
                    <Route element={<React.Suspense fallback={<PageLoadingFallback />}><Outlet /></React.Suspense>}>
                    <Route path="help" element={<EngagementView />} />
                    <Route path="settings/business" element={<ProtectedViewGuard permission="*"><BusinessSettingsView /></ProtectedViewGuard>} />
                    <Route path="pos" element={<ProtectedViewGuard permission="pos.sell" allowedRoles={['retailer']}><PosBillingView /></ProtectedViewGuard>} />
                    <Route path="inventory" element={<StockAndRestockRoute />} />
                    <Route path="cart" element={<LegacyCartRoute />} />
                    <Route path="orders" element={<ProtectedViewGuard permission="orders.read"><OrdersRoute /></ProtectedViewGuard>} />
                    <Route path="deliveries" element={<ProtectedViewGuard permission="delivery.read"><DeliveryHandoverView /></ProtectedViewGuard>} />
                    <Route path="returns" element={<ReturnsRoute />} />
                    <Route path="ledger" element={<ProtectedViewGuard permission="ledger.read"><B2BLedgerView /></ProtectedViewGuard>} />
                    <Route path="billing" element={<BillingRoute />} />
                    <Route path="reports" element={<ProtectedViewGuard permission="ledger.read"><ReportsDashboardView /></ProtectedViewGuard>} />
                    <Route path="wholesaler/orders" element={<ProtectedViewGuard permission="orders.read" allowedRoles={['wholesaler']}><WholesalerWorkspaceView /></ProtectedViewGuard>} />
                    <Route path="wholesaler/catalog" element={<ProtectedViewGuard permission="catalog.read" allowedRoles={['wholesaler']}><WarehouseCatalogView /></ProtectedViewGuard>} />
                    <Route path="wholesaler/schemes" element={<ProtectedViewGuard permission="catalog.read"><TradeRoute capability="canSell"><SchemesManagerView /></TradeRoute></ProtectedViewGuard>} />
                    <Route path="network" element={<ProtectedViewGuard permission="orders.read"><TradeRoute capability="canBuy"><NetworkDiscoveryView /></TradeRoute></ProtectedViewGuard>} />
                    <Route path="network/supplier/:supplierId" element={<TradeRoute capability="canBuy"><SupplierCatalogBrowseView /></TradeRoute>} />
                    <Route path="connections" element={<ProtectedViewGuard permission="orders.read"><TradeRoute capability="canSell"><ConnectionRequestsView /></TradeRoute></ProtectedViewGuard>} />
                    <Route path="wholesaler/requests" element={<Navigate to="/connections" replace />} />
                    </Route>
                  </Route>
                  {import.meta.env.DEV && E2EWorkflowTourView && <Route path="/dev/smoke" element={<ProtectedViewGuard permission="*"><E2EWorkflowTourView onFinishTour={() => { window.location.href = '/'; }} /></ProtectedViewGuard>} />}
                </Route>
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </React.Suspense>
          </AppErrorBoundary>
        </I18nProvider>
      </RoleProvider>
    </BrowserRouter>
  );
}
