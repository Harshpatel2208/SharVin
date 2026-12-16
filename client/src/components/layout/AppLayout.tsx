import { useCartCounts } from '../../modules/cart/useCartCounts';
import type { TranslationKey } from '../../i18n/types';
import { useI18n } from '../../i18n/I18nContext';
import { LanguageSwitcher } from '../ui/LanguageSwitcher';
import React, { useEffect, useMemo, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  BarChart3,
  Bell,
  BookOpen,
  Boxes,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  ClipboardList,
  Columns3,
  CreditCard,
  FileSpreadsheet,
  Home,
  Inbox,
  LifeBuoy,
  LogOut,
  Menu,
  Package,
  Settings,
  ShoppingCart,
  Store,
  Truck,
  Users,
  X,
  Zap,
} from 'lucide-react';
import { useRole } from '../../context/RoleContext';
import { EARLY_ACCESS_UNLOCK_ALL } from '../../modules/subscriptions/UpgradeRequiredBanner';
import { isSharVinAndroidApp } from '../../modules/public/androidApp';
import { OwnerPinModal } from '../auth/OwnerPinModal';
import { ModalBackdrop } from '../ui/DismissOnOutsideClick';
import { CaGstr1ExportModal } from '../../modules/invoice/CaGstr1ExportModal';
import { ShiftCloseModal } from '../../modules/pos/ShiftCloseModal';
import { subscriptionChanged, subscriptionService } from '../../modules/subscriptions/subscriptionService';
import { canViewBilling, SubscriptionSummary } from '../../modules/subscriptions/types';
import { NotificationToast } from '../../modules/notifications/NotificationToast';
import { useNotificationRouteResolver } from '../../modules/notifications/useNotificationRouteResolver';
import { SyncStatus } from '../../offline/SyncStatus';
import { supportService } from '../../modules/support/supportService';
import { SiteNotice } from '../../modules/public/SiteNotice';
import { useSupportCopy } from '../../modules/support/supportCopy';
import {
  ActivityItem,
  BadgeCounts,
  badgeCountForPath,
  emptyBadges,
  fetchActivityAndBadges,
  formatActivityTime,
} from '../../modules/notifications/notificationService';

interface NavigationItem {
  to: string;
  label: TranslationKey;
  icon: React.ComponentType<{ className?: string }>;
  permission: string;
}

const retailerTabs: NavigationItem[] = [
  { to: '/pos', label: 'POS Billing', icon: Store, permission: 'pos.sell' },
  { to: '/network', label: 'Catalog', icon: Boxes, permission: 'orders.read' },
  { to: '/orders', label: 'Orders', icon: ClipboardList, permission: 'orders.read' },
  { to: '/ledger', label: 'Khata', icon: BookOpen, permission: 'ledger.read' },
];

const wholesalerTabs: NavigationItem[] = [
  { to: '/wholesaler/orders', label: 'Home', icon: Home, permission: 'orders.read' },
  { to: '/wholesaler/catalog', label: 'Inventory', icon: Package, permission: 'catalog.read' },
  { to: '/orders', label: 'Kanban', icon: Columns3, permission: 'orders.read' },
  { to: '/ledger', label: 'Khata', icon: BookOpen, permission: 'ledger.read' },
];

const activityColor: Record<ActivityItem['category'], string> = {
  notification: 'bg-blue-500',
  stock_alert: 'bg-rose-500',
  order: 'bg-violet-500',
  rate: 'bg-amber-500',
  delivery: 'bg-emerald-500',
};

const sidebarPreferenceKey = 'sharvin_sidebar_collapsed';
const overlayEvent = 'sharvin:close-overlays';

function readCollapsed() {
  try { return localStorage.getItem(sidebarPreferenceKey) === 'true'; } catch { return false; }
}

export const AppLayout: React.FC = () => {
  const { t } = useI18n();
  const supportCopy = useSupportCopy();
  const { role, profile, user, logout, hasPermission, requiresCounterSecurity, retailerSubRole } = useRole();
  const notification = useNotificationRouteResolver(user?.id);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [gstrOpen, setGstrOpen] = useState(false);
  const [shiftCloseOpen, setShiftCloseOpen] = useState(false);
  const [signOutError, setSignOutError] = useState('');
  const [activities, setActivities] = useState<ActivityItem[]>([]);
  const [badges, setBadges] = useState<BadgeCounts>(emptyBadges);
  const [subscription, setSubscription] = useState<SubscriptionSummary>();
  const [adminDestination, setAdminDestination] = useState<'workspace' | 'support' | null>(null);
  const billingAllowed = !isSharVinAndroidApp && canViewBilling(user?.roleName) && role !== 'driver';
  const location = useLocation();
  const canBill = role === 'retailer' && hasPermission('pos.sell');
  const canCart = user?.canBuy === true && hasPermission('orders.manage');
  const { total: cartCount } = useCartCounts(canCart ? user?.id : undefined);
  const cartActive = location.pathname === '/inventory' && new URLSearchParams(location.search).get('tab') === 'cart';
  const navigate = useNavigate();

  useEffect(() => {
    setAdminDestination(null);
    if (user?.principalKind !== 'owner') return;
    const controller = new AbortController();
    void supportService.adminAccess(controller.signal).then(({ allowed, workspaceAllowed }) => {
      if (!controller.signal.aborted) setAdminDestination(workspaceAllowed ? 'workspace' : allowed ? 'support' : null);
    }).catch(() => { /* Admin access is unavailable while offline. */ });
    return () => controller.abort();
  }, [user?.id, user?.principalKind]);

  useEffect(() => {
    setSubscription(undefined);
    if (!user?.id || !billingAllowed) return;
    let controller: AbortController;
    const load = () => {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      void subscriptionService.me(request.signal).then((result) => {
        if (!request.signal.aborted) setSubscription(result);
      }).catch(() => { if (!request.signal.aborted) setSubscription(undefined); });
    };
    load();
    window.addEventListener(subscriptionChanged, load);
    return () => { controller.abort(); window.removeEventListener(subscriptionChanged, load); };
  }, [user?.id, billingAllowed]);

  const tabs = useMemo(
    () => (role === 'retailer' ? retailerTabs : wholesalerTabs).filter((item) =>
      hasPermission(item.permission) && (item.to !== '/network' || user?.canBuy === true)),
    [role, hasPermission, user?.canBuy],
  );

  useEffect(() => {
    let active = true;
    const load = async () => {
      const result = await fetchActivityAndBadges();
      if (!active || !result) return;
      setActivities(result.activities);
      setBadges(result.badges);
    };
    void load();
    const interval = window.setInterval(load, 30_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [role, location.pathname]);

  useEffect(() => { setDrawerOpen(false); }, [location.pathname, location.search]);

  useEffect(() => {
    const close = () => setDrawerOpen(false);
    window.addEventListener(overlayEvent, close);
    return () => window.removeEventListener(overlayEvent, close);
  }, []);

  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 1024px)');
    const close = () => setDrawerOpen(false);
    desktop.addEventListener('change', close);
    return () => desktop.removeEventListener('change', close);
  }, []);

  const openDrawer = () => {
    window.dispatchEvent(new Event(overlayEvent));
    setDrawerOpen(true);
  };
  const closeMobileDrawer = () => setDrawerOpen(false);

  const toggleSidebar = () => {
    const next = !collapsed;
    setCollapsed(next);
    try { localStorage.setItem(sidebarPreferenceKey, String(next)); } catch { /* Session fallback. */ }
  };

  const go = (path: string) => {
    closeMobileDrawer();
    navigate(path);
  };

  const signOut = async () => {
    setSignOutError('');
    try {
      await logout();
      navigate('/login', { replace: true, state: null });
    } catch {
      setSignOutError('Could not sign out. Please try again.');
    }
  };

  const handleLogoutRequest = () => {
    if (requiresCounterSecurity && user?.principalKind === 'retailer_staff' && retailerSubRole === 'cashier') {
      closeMobileDrawer();
      setShiftCloseOpen(true);
      return;
    }
    void signOut();
  };

  const handleShiftClose = (expectedCash: number) => {
    console.log('[EOD Galla] Shift close discrepancy', {
      expectedCash,
      recordedCash: null,
      discrepancy: null,
      note: 'Recorded cash total will be connected in the backend phase.',
    });
    setShiftCloseOpen(false);
    void signOut();
  };

  const initials = (profile.ownerName || user?.fullName || 'SV')
    .split(' ')
    .filter(Boolean)
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  const secondaryItems: NavigationItem[] = role === 'retailer'
    ? [
        { to: '/network', label: 'Find Distributors', icon: Boxes, permission: 'orders.read' },
        { to: '/inventory', label: 'Stock & Restock', icon: Zap, permission: 'inventory.read' },
        { to: '/deliveries', label: 'Deliveries', icon: Truck, permission: 'delivery.read' },
        { to: '/returns', label: 'Monthly Returns', icon: Package, permission: 'delivery.read' },
        { to: '/reports', label: 'Reports / Hisab', icon: BarChart3, permission: 'ledger.read' },
        { to: '/settings/business', label: 'Business Settings', icon: Settings, permission: '*' },
      ]
    : [
        { to: '/deliveries', label: 'Driver Dispatch', icon: Truck, permission: 'delivery.read' },
        { to: '/returns', label: 'Monthly Returns', icon: Package, permission: 'delivery.read' },
        { to: '/reports', label: 'Reports / Hisab', icon: BarChart3, permission: 'ledger.read' },
        { to: '/connections', label: 'Connection Requests', icon: Users, permission: 'orders.read' },
        { to: '/wholesaler/schemes', label: 'Product Schemes', icon: Zap, permission: 'catalog.read' },
        { to: '/network', label: 'My Suppliers', icon: Boxes, permission: 'orders.read' },
        { to: '/settings/business', label: 'Business Settings', icon: Settings, permission: '*' },
      ];
  const visibleSecondaryItems = secondaryItems.filter((item) =>
    (hasPermission(item.permission) || (item.to === '/returns' && hasPermission('inventory.read'))) &&
    (!(item.to === '/network' || item.to === '/cart') || user?.canBuy === true) &&
    (item.to !== '/connections' || user?.canSell === true) &&
    (item.to !== '/wholesaler/schemes' || (user?.canSell === true && (user.schemesEnabled ?? user.profile?.schemesEnabled) === true)));
  if (billingAllowed) visibleSecondaryItems.push({ to: '/billing', label: 'Plan & Billing', icon: CreditCard, permission: '*' });
  const desktopItems = [...tabs.filter((item) => !visibleSecondaryItems.some((secondary) => item.to === secondary.to)), ...visibleSecondaryItems];
  const canExport = role === 'wholesaler' && hasPermission('ledger.manage');
  const CollapseIcon = collapsed ? ChevronsRight : ChevronsLeft;
  const collapseLabel = collapsed ? t('Expand sidebar') : t('Collapse sidebar');
  const desktopRow = 'flex min-h-10 w-full items-center gap-2 rounded-lg px-3 text-left text-sm font-medium hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-blue-700';
  const expired = subscription?.effectiveStatus === 'expired';
  const expiringTrial = subscription?.effectiveStatus === 'trial' && subscription.daysRemaining <= 7;

  return (
    <div className={`min-h-screen overflow-x-hidden bg-slate-50 text-slate-900 [--app-sidebar-offset:0rem] ${collapsed ? 'lg:[--app-sidebar-offset:64px]' : 'lg:[--app-sidebar-offset:220px]'}`}>
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-[var(--app-sidebar-offset)] flex-col border-r border-slate-200 bg-white transition-[width] duration-300 ease-out lg:flex">
        <div className={`flex h-14 shrink-0 items-center border-b border-slate-200 ${collapsed ? 'justify-center' : 'gap-2 px-3'}`}>
          {!collapsed && <>
            <img src="/logo_icon.png" alt="" width={28} height={28} className="rounded-full" />
            <span className="flex-1 font-bold tracking-tight">Shar<span className="text-blue-700">Vin</span></span>
          </>}
          <button type="button" onClick={toggleSidebar} title={collapseLabel} aria-label={collapseLabel} aria-expanded={!collapsed} className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-slate-700 hover:bg-slate-100">
            <CollapseIcon className="h-5 w-5" />
          </button>
        </div>
        <nav className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2" aria-label={t('Primary navigation')}>
          {desktopItems.map(({ to, label, icon: Icon }) => (
            <NavLink key={to} to={to} end title={collapsed ? t(label) : undefined} aria-label={t(label)}
              className={({ isActive }) => `${desktopRow} ${collapsed ? 'justify-center px-0' : ''} ${isActive ? 'bg-blue-50 text-blue-800' : 'text-slate-700'}`}>
              <Icon className="h-[18px] w-[18px] shrink-0" />
              {!collapsed && <span className="truncate">{t(label)}</span>}
            </NavLink>
          ))}
          {canExport && <button type="button" onClick={() => setGstrOpen(true)} title={collapsed ? t('Export GSTR-1') : undefined} aria-label={t('Export GSTR-1')} className={`${desktopRow} ${collapsed ? 'justify-center px-0' : ''}`}>
            <FileSpreadsheet className="h-[18px] w-[18px] shrink-0" />{!collapsed && t('Export GSTR-1')}
          </button>}
        </nav>
        <div className="border-t border-slate-200 p-2">
          <button type="button" onClick={handleLogoutRequest} title={collapsed ? t('Sign out') : undefined} aria-label={t('Sign out')} className={`${desktopRow} text-rose-700 ${collapsed ? 'justify-center px-0' : ''}`}>
            <LogOut className="h-[18px] w-[18px] shrink-0" />{!collapsed && t('Sign out')}
          </button>
        </div>
      </aside>
      <header className="sticky top-0 z-30 h-14 border-b border-slate-200 bg-white/95 backdrop-blur transition-[margin] duration-300 ease-out lg:ml-[var(--app-sidebar-offset)]">
        <div className="mx-auto flex h-full max-w-6xl items-center justify-between px-3 sm:px-5">
          <button type="button" onClick={drawerOpen ? closeMobileDrawer : openDrawer} className="grid h-10 w-10 shrink-0 place-items-center rounded-full text-slate-700 active:bg-slate-100 lg:hidden" aria-label={drawerOpen ? t('Close profile and settings') : t('Open profile and settings')} aria-expanded={drawerOpen}>
            <Menu className="h-6 w-6" />
          </button>

          <div className="flex min-w-0 flex-1 items-center gap-3 px-2 text-left">
            <span className="flex shrink-0 items-center gap-2">
              <img src="/logo_icon.png" alt="" width={32} height={32} className="h-8 w-8 rounded-full object-cover" />
              <span className="hidden text-lg font-bold tracking-tight text-slate-900 sm:inline lg:hidden">Shar<span className="text-blue-700">Vin</span></span>
            </span>
            <span className="hidden min-w-0 border-l border-slate-200 pl-3 sm:block lg:border-0 lg:pl-0">
              <span className="block truncate text-[10px] font-medium text-slate-500">{role === 'retailer' ? t('Retail shop') : t('Wholesale business')}</span>
              <span className="block truncate text-sm font-bold leading-tight text-slate-900">{profile.businessName}</span>
            </span>
          </div>

          <div className="mr-2 hidden shrink-0 md:flex"><LanguageSwitcher /></div>
          {adminDestination && <Link to={adminDestination === 'workspace' ? '/admin/users' : '/admin/support'} title="Admin workspace" aria-label="Admin workspace" className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-blue-700 hover:bg-blue-50"><Inbox className="h-5 w-5" /></Link>}
          <Link to="/help" state={{ from: location.pathname }} title={supportCopy.contact} aria-label={supportCopy.contact} className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-slate-600 hover:bg-slate-100"><LifeBuoy className="h-5 w-5" /></Link>
          {canBill && <Link to="/pos" aria-current={location.pathname === '/pos' ? 'page' : undefined}
            className={`mx-1 hidden min-h-10 items-center whitespace-nowrap rounded-lg px-3 font-semibold text-white lg:inline-flex ${location.pathname === '/pos' ? 'bg-blue-800' : 'bg-blue-600 hover:bg-blue-700'}`}>+ {t('New Bill')}</Link>}
          {canCart && <Link to="/inventory?tab=cart" aria-current={cartActive ? 'page' : undefined} aria-label={t('Cart') + (cartCount ? ' (' + cartCount + ')' : '')}
            className={`relative mx-1 inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-lg px-2 font-semibold text-blue-800 ${cartActive ? 'bg-blue-100' : 'hover:bg-blue-50'}`}>
            <ShoppingCart className="h-5 w-5" aria-hidden="true" /><span className="hidden lg:inline">{t('Cart')}</span>
            {cartCount > 0 && <span className="rounded-full bg-blue-700 px-1.5 text-xs text-white">{cartCount}</span>}
          </Link>}
          <SyncStatus key={user?.id} tenantId={user?.id} />
          <button type="button" onClick={openDrawer} className="relative grid h-10 w-10 shrink-0 place-items-center rounded-full bg-blue-600 text-sm font-bold text-white" aria-label={t('Open account menu')}>
            {initials}
            {notification.unreadCount > 0 && <span className="absolute -right-0.5 -top-0.5 h-3 w-3 rounded-full border-2 border-white bg-rose-500" />}
          </button>
        </div>
      </header>
      {signOutError && <p role="alert" className="bg-rose-50 px-4 py-2 text-sm text-rose-700 lg:ml-[var(--app-sidebar-offset)]">{signOutError}</p>}

      <main className="min-h-[calc(100vh-3.5rem)] w-auto transition-[margin] duration-300 ease-out lg:ml-[var(--app-sidebar-offset)]">
        <div className="mx-auto w-full max-w-6xl px-3 pb-24 pt-3 sm:px-5 sm:pt-5 lg:pb-8">
          {!EARLY_ACCESS_UNLOCK_ALL && (expired || expiringTrial) && <aside className={`mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-base font-semibold ${expired
            ? 'border-rose-200 bg-rose-50 text-rose-900' : 'border-amber-200 bg-amber-50 text-amber-950'}`}>
            <p>{expired ? `${subscription?.isTrial ? t('Your 60-day trial ended') : t('Your subscription ended')} — ${role === 'retailer'
              ? t('Renew or switch to Free Basic Plan') : t('Renew Wholesaler Pro')}`
              : t("{count} days left in your 60-day free trial — 0% Commission", { count: subscription?.daysRemaining ?? 0 })}</p>
            <Link to="/billing" className="inline-flex min-h-12 items-center rounded-lg bg-white px-3 text-blue-800 ring-1 ring-blue-200">{t('View Plans')}</Link>
          </aside>}
          <SiteNotice />
          <Outlet />
        </div>
      </main>

      <nav className="fixed inset-x-0 bottom-0 z-40 border-t border-slate-200 bg-white/98 pb-[env(safe-area-inset-bottom)] shadow-[0_-2px_12px_rgba(15,23,42,0.06)] lg:hidden" aria-label={t('Primary navigation')}>
        <div className="mx-auto grid h-16 max-w-xl grid-cols-4">
          {tabs.map((item) => {
            const Icon = item.icon;
            const count = badgeCountForPath(item.to, role, badges);
            return (
              <NavLink key={item.to} to={item.to} end className={({ isActive }) => `relative flex min-w-0 flex-col items-center justify-center gap-0.5 px-1 transition-colors ${isActive ? 'text-blue-600' : 'text-slate-500 active:bg-slate-50'}`}>
                {({ isActive }) => (
                  <>
                    <span className={`relative grid h-8 min-w-11 place-items-center rounded-full px-3 ${isActive ? 'bg-blue-50' : ''}`}>
                      <Icon className={`h-6 w-6 ${isActive ? 'stroke-[2.4]' : 'stroke-2'}`} />
                      {count > 0 && <span className="absolute right-0 top-0 min-w-4 rounded-full bg-rose-500 px-1 text-center text-[9px] font-bold leading-4 text-white">{count > 99 ? '99+' : count}</span>}
                    </span>
                    <span className={`w-full break-words text-center text-xs leading-tight ${isActive ? 'font-bold' : 'font-medium'}`}>{t(item.label)}</span>
                  </>
                )}
              </NavLink>
            );
          })}
        </div>
      </nav>

      {drawerOpen && (
        <ModalBackdrop onClose={closeMobileDrawer} className="fixed inset-0 top-0 z-50 flex h-dvh justify-start bg-slate-950/35 lg:justify-end">
          <section data-modal-regions data-modal-card className="pointer-events-auto flex h-dvh w-[88%] max-w-sm flex-col bg-white shadow-2xl" role="dialog" aria-modal="true" aria-label={t('Profile and settings')}>
            <div data-modal-header className="border-b border-slate-100 p-4">
              <div className="flex items-center justify-between">
                <div className="grid h-12 w-12 place-items-center rounded-full bg-blue-600 text-base font-bold text-white">{initials}</div>
                <button type="button" onClick={closeMobileDrawer} className="grid h-10 w-10 place-items-center rounded-full text-slate-500 active:bg-slate-100" aria-label={t('Close menu')}><X className="h-6 w-6" /></button>
              </div>
              <h2 className="mt-3 truncate text-lg font-bold">{profile.businessName}</h2>
              <p className="truncate text-sm text-slate-500">{user?.fullName} · {user?.roleName?.replaceAll('_', ' ') || role}</p>
            </div>
<div data-modal-body>

            <div className="flex-1 overflow-y-auto p-3">
              <div className="mb-2 px-3 md:hidden"><LanguageSwitcher /></div>
              <p className="px-3 pb-2 pt-1 text-[11px] font-bold uppercase tracking-wider text-slate-500 lg:hidden">{t('More')}</p>
              <div className="space-y-1 lg:hidden">
                {visibleSecondaryItems.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button key={item.to} type="button" onClick={() => go(item.to)} className="flex min-h-12 w-full items-center gap-3 rounded-xl px-3 text-left text-sm font-semibold text-slate-700 active:bg-slate-100">
                      <span className="grid h-9 w-9 place-items-center rounded-full bg-slate-100 text-slate-600"><Icon className="h-5 w-5" /></span>
                      <span className="flex-1">{t(item.label)}</span>
                      <ChevronRight className="h-4 w-4 text-slate-400" />
                    </button>
                  );
                })}

                {role === 'wholesaler' && hasPermission('ledger.manage') && (
                  <button type="button" onClick={() => { closeMobileDrawer(); setGstrOpen(true); }} className="flex min-h-12 w-full items-center gap-3 rounded-xl px-3 text-left text-sm font-semibold text-slate-700 active:bg-slate-100">
                    <span className="grid h-9 w-9 place-items-center rounded-full bg-slate-100 text-slate-600"><FileSpreadsheet className="h-5 w-5" /></span>
                    <span className="flex-1">{t('Export GSTR-1')}</span>
                    <ChevronRight className="h-4 w-4 text-slate-400" />
                  </button>
                )}
              </div>

              {notification.rows.length > 0 && <div className="mt-4 border-t border-slate-100 pt-3">
                <div className="flex items-center justify-between px-3">
                  <h3 className="text-sm font-semibold">{t('Notifications')}</h3>
                  <button type="button" disabled={!notification.unreadCount} onClick={notification.readAll}
                    className="min-h-10 px-1 text-xs font-semibold text-blue-700 disabled:text-slate-400">{t('Mark all read')}</button>
                </div>
                {notification.rows.slice(0, 10).map((item) => <button type="button" key={item.id}
                  onClick={() => { notification.open(item); closeMobileDrawer(); }}
                  className="block w-full rounded-lg px-3 py-2 text-left hover:bg-slate-50">
                  <strong className="block truncate text-sm">{!item.isRead && <span className="mr-2 inline-block size-2 rounded-full bg-rose-500" />}{item.title}</strong>
                  <span className="block truncate text-xs text-slate-600">{item.message}</span>
                </button>)}
              </div>}
              <div className="mt-5 border-t border-slate-100 pt-4">
                <div className="flex items-center gap-2 px-3 pb-2">
                  <Bell className="h-4 w-4 text-slate-500" />
                  <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">{t('Recent activity')}</p>
                </div>
                <div className="space-y-1">
                  {activities.length === 0 ? <p className="px-3 py-4 text-sm text-slate-400">{t('No recent activity')}</p> : activities.slice(0, 4).map((activity) => (
                    <div key={activity.id} className="flex gap-3 rounded-xl px-3 py-2.5">
                      <span className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${activityColor[activity.category]}`} />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-slate-800">{activity.title}</p>
                        <p className="line-clamp-2 text-xs text-slate-500">{activity.message}</p>
                        <p className="mt-0.5 text-[10px] text-slate-400">{formatActivityTime(activity.createdAt)}</p>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            </div>
<div data-modal-footer className="border-t border-slate-100 p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] lg:hidden">
              <button type="button" onClick={handleLogoutRequest} className="flex min-h-12 w-full items-center gap-3 rounded-xl px-3 text-left text-sm font-bold text-rose-600 active:bg-rose-50">
                <span className="grid h-9 w-9 place-items-center rounded-full bg-rose-50"><LogOut className="h-5 w-5" /></span>
                {t('Sign out')}
              </button>
            </div>
          </section>
        </ModalBackdrop>
      )}

      {notification.toast && <NotificationToast item={notification.toast} open={() => notification.toast && notification.open(notification.toast)} dismiss={notification.dismiss} />}
      {gstrOpen && <CaGstr1ExportModal onClose={() => setGstrOpen(false)} />}
      {requiresCounterSecurity && shiftCloseOpen && (
        <ShiftCloseModal
          onCancel={() => setShiftCloseOpen(false)}
          onSubmit={handleShiftClose}
        />
      )}
      <OwnerPinModal />
    </div>
  );
};
