import type { UserRole } from '../../context/RoleContext';

export interface ActivityItem {
  id: string;
  category: 'notification' | 'stock_alert' | 'order' | 'rate' | 'delivery';
  title: string;
  message: string;
  createdAt: string;
}

export interface BadgeCounts {
  activeAlerts: number;
  openPos: number;
  activeOrders: number;
  pendingDeliveries: number;
  newOrders: number;
  unreadNotifications: number;
}

export interface ActivityResponse {
  activities: ActivityItem[];
  badges: BadgeCounts;
}

/** Relative "x ago" formatter for the recent-activity feed. */
export const formatActivityTime = (iso: string): string => {
  const diffMs = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
};

/**
 * Fetches the tenant's real activities and sidebar badge counters from the API.
 * Returns null when the request fails so callers can keep their previous state.
 */
export const fetchActivityAndBadges = async (): Promise<ActivityResponse | null> => {
  try {
    const response = await fetch('/api/v1/notifications/activity', {
      credentials: 'include',
    });
    if (!response.ok) return null;
    const body = await response.json();
    if (!body.success || !body.data) return null;
    return body.data as ActivityResponse;
  } catch {
    return null;
  }
};

export const emptyBadges: BadgeCounts = {
  activeAlerts: 0,
  openPos: 0,
  activeOrders: 0,
  pendingDeliveries: 0,
  newOrders: 0,
  unreadNotifications: 0,
};

export const badgeCountForPath = (path: string, role: UserRole, badges: BadgeCounts): number => {
  if (role === 'retailer') {
    if (path === '/inventory') return badges.activeAlerts;
    if (path === '/cart') return badges.openPos;
    if (path === '/orders') return badges.activeOrders;
    if (path === '/deliveries') return badges.pendingDeliveries;
    return 0;
  }
  if (role === 'wholesaler') {
    if (path === '/wholesaler/orders') return badges.newOrders;
    if (path === '/orders') return badges.activeOrders;
    if (path === '/deliveries') return badges.pendingDeliveries;
  }
  return 0;
};

export interface SmartNotification {
  id: string;
  category: 'ORDER' | 'STOCK' | 'PAYMENT' | 'CONNECTION' | 'GENERAL';
  targetUrl: string | null;
  entityId: string | null;
  title: string;
  message: string;
  isRead: boolean;
  actionTakenAt: string | null;
  lastRemindedAt: string | null;
  createdAt: string;
}

async function request<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch('/api/v1/notifications' + path, {
    method, credentials: 'include', ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error('Notification request failed');
  return (await response.json()).data as T;
}

export const notices = {
  feed: () => request<{ notifications: SmartNotification[]; unreadCount: number }>('/'),
  read: (id: string, acted: boolean) => request<{ unreadCount: number }>(`/${encodeURIComponent(id)}/${acted ? 'action-taken' : 'read'}`, 'PATCH'),
  readAll: () => request<{ unreadCount: number }>('/read-all', 'PATCH'),
  resolve: (route: string) => request<{ unreadCount: number }>('/resolve-by-context', 'POST', { route }),
  pending: () => request<SmartNotification[]>('/pending-reminders'),
  remind: (id: string) => request<{ claimed: boolean }>(`/${encodeURIComponent(id)}/reminded`, 'PATCH'),
};

export function notificationContext(route: string, notice: SmartNotification) {
  const url = new URL(route, window.location.origin);
  const config = {
    '/orders': ['ORDER', 'orderId'], '/wholesaler/orders': ['ORDER', 'orderId'], '/inventory': ['STOCK', 'productId'],
    '/ledger': ['PAYMENT', 'partnerId'], '/connections': ['CONNECTION', 'connectionId'],
  } as Record<string, [SmartNotification['category'], string]>;
  const entry = config[url.pathname];
  if (!entry || entry[0] !== notice.category) return false;
  const tab = url.searchParams.get('tab');
  if (notice.category === 'STOCK' && tab && !['alerts', 'restock'].includes(tab)) return false;
  const entity = url.searchParams.get(entry[1]);
  return !entity || entity === notice.entityId;
}
