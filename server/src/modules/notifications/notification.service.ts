import { LedgerService } from '../ledger/ledger.service';
import { Prisma, DeliveryStatus, OrderLifecycleStatus } from '@prisma/client';
import { prisma } from '../../db';
import { JwtAuthPayload } from '../../types/auth.types';

export const notificationCategories = ['ORDER', 'STOCK', 'PAYMENT', 'CONNECTION', 'GENERAL'] as const;
export type NotificationCategory = typeof notificationCategories[number];

const routes: Record<string, NotificationCategory> = {
  '/orders': 'ORDER', '/wholesaler/orders': 'ORDER', '/inventory': 'STOCK', '/ledger': 'PAYMENT', '/connections': 'CONNECTION',
};
const noticeSelect = {
  id: true, category: true, targetUrl: true, entityId: true, title: true, message: true,
  isRead: true, actionTakenAt: true, lastRemindedAt: true, createdAt: true,
} satisfies Prisma.NotificationSelect;

export interface ActivityItem {
  id: string;
  category: 'notification' | 'stock_alert' | 'order' | 'rate' | 'delivery';
  title: string;
  message: string;
  createdAt: string;
}

/**
 * Tenant-scoped, DB-backed activity feed and sidebar badge counters.
 * All reads are filtered by the authenticated principal's tenantId;
 * nothing here is mocked or seeded.
 */
export class NotificationService {
  private static owned(tenantId: string) { return { userId: tenantId, isDeleted: false }; }

  static async feed(tenantId: string) {
    const where = this.owned(tenantId);
    const [notifications, unreadCount] = await prisma.$transaction([
      prisma.notification.findMany({ where, select: noticeSelect, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50 }),
      prisma.notification.count({ where: { ...where, isRead: false } }),
    ]);
    return { notifications, unreadCount };
  }

  static async mark(tenantId: string, id?: string, action = false) {
    const where = { ...this.owned(tenantId), ...(id ? { id } : {}) };
    const now = new Date();
    return prisma.$transaction(async (tx) => {
      if (action) await tx.notification.updateMany({ where: { ...where, actionTakenAt: null }, data: { actionTakenAt: now } });
      await tx.notification.updateMany({ where: { ...where, isRead: false }, data: { isRead: true, readAt: now } });
      return { unreadCount: await tx.notification.count({ where: { ...this.owned(tenantId), isRead: false } }) };
    });
  }

  static async resolveContext(tenantId: string, input: { route: string; category?: NotificationCategory; entityId?: string }) {
    const route = new URL(input.route, 'https://sharvin.local');
    const category = route.origin === 'https://sharvin.local' && input.route.startsWith('/') && !input.route.startsWith('//') ? routes[route.pathname] : undefined;
    if (!category || (input.category && input.category !== category) ||
      (category === 'STOCK' && route.searchParams.has('tab') && !['alerts', 'restock'].includes(route.searchParams.get('tab')!))) {
      return { unreadCount: await prisma.notification.count({ where: { ...this.owned(tenantId), isRead: false } }) };
    }
    const entityId = input.entityId ?? route.searchParams.get(category === 'ORDER' ? 'orderId' : category === 'PAYMENT' ? 'partnerId' : 'productId');
    const where = { ...this.owned(tenantId), category, ...(entityId ? { entityId } : {}) };
    const now = new Date();
    return prisma.$transaction(async (tx) => {
      await tx.notification.updateMany({ where: { ...where, actionTakenAt: null }, data: { actionTakenAt: now } });
      await tx.notification.updateMany({ where: { ...where, isRead: false }, data: { isRead: true, readAt: now } });
      return { unreadCount: await tx.notification.count({ where: { ...this.owned(tenantId), isRead: false } }) };
    });
  }

  private static due(tenantId: string): Prisma.NotificationWhereInput {
    const cutoff = new Date(Date.now() - 30 * 60_000);
    return { ...this.owned(tenantId), category: { in: ['ORDER', 'STOCK'] }, actionTakenAt: null,
      OR: [{ lastRemindedAt: { lte: cutoff } }, { lastRemindedAt: null, createdAt: { lte: cutoff } }] };
  }

  static async pending(tenantId: string) {
    const candidates = await prisma.notification.findMany({ where: this.due(tenantId), select: noticeSelect,
      orderBy: [{ lastRemindedAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }], take: 100 });
    if (!candidates.length) return [];
    const ids = (category: string) => candidates.flatMap((item) => item.category === category && item.entityId ? [item.entityId] : []);
    const [orders, inventory] = await Promise.all([
      prisma.order.findMany({ where: { id: { in: ids('ORDER') }, OR: [{ retailerId: tenantId }, { wholesalerId: tenantId }] },
        select: { id: true, retailerId: true, wholesalerId: true, connectionId: true, lifecycleStatus: true, orderStatus: true } }),
      prisma.retailerInventory.findMany({ where: { retailerId: tenantId, productId: { in: ids('STOCK') } },
        select: { productId: true, currentStock: true, lowStockThreshold: true } }),
    ]);
    const delivered = orders.filter((o) => o.lifecycleStatus === 'delivered' || o.lifecycleStatus === 'partially_fulfilled' || o.orderStatus === 'delivered');
    const payments = await LedgerService.orderPaymentSummaries(delivered);
    const orderIds = new Set(orders.filter((o) => !['cancelled', 'rejected', 'returned'].includes(o.orderStatus) &&
      !['cancelled', 'rejected'].includes(o.lifecycleStatus) && payments.get(o.id)?.paymentStatus !== 'PAID').map((o) => o.id));
    const stockIds = new Set(inventory.filter((row) => row.currentStock <= row.lowStockThreshold).map((row) => row.productId));
    const pending = candidates.filter((item) => item.entityId && (item.category === 'ORDER' ? orderIds : stockIds).has(item.entityId));
    const pendingIds = new Set(pending.map((item) => item.id));
    const stale = candidates.filter((item) => !pendingIds.has(item.id)).map((item) => item.id);
    if (stale.length) {
      const now = new Date();
      await prisma.notification.updateMany({ where: { ...this.due(tenantId), id: { in: stale } }, data: { actionTakenAt: now, isRead: true, readAt: now } });
    }
    return pending;
  }

  static async reminded(tenantId: string, id: string) {
    const result = await prisma.notification.updateMany({ where: { ...this.due(tenantId), id }, data: { lastRemindedAt: new Date() } });
    return { claimed: result.count === 1 };
  }

  /** Open order buckets used for sidebar badges. */
  private static readonly draftStatuses: OrderLifecycleStatus[] = ['draft'];
  private static readonly completedStatuses: OrderLifecycleStatus[] = ['delivered', 'partially_fulfilled', 'rejected', 'cancelled'];
  private static readonly settledDeliveryStatuses: DeliveryStatus[] = ['delivered', 'failed', 'returned'];

  static async getTenantActivity(auth: JwtAuthPayload): Promise<{
    activities: ActivityItem[];
    badges: {
      activeAlerts: number;
      openPos: number;
      activeOrders: number;
      pendingDeliveries: number;
      newOrders: number;
      unreadNotifications: number;
    };
  }> {
    const tenantId = auth.tenantId;
    const userType = auth.userType;
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [
      notificationRows,
      stockAlertRows,
      orderEventRows,
      priceHistoryRows,
      deliveryRows,
      activeAlertCount,
      openPoCount,
      activeOrderCount,
      pendingDeliveryCount,
      newOrderCount,
      unreadNotificationCount,
    ] = await Promise.all([
      prisma.notification.findMany({
        where: { userId: tenantId, isDeleted: false },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      userType === 'retailer'
        ? prisma.stockAlert.findMany({
            where: { retailerId: tenantId, triggeredAt: { gte: since } },
            include: { product: { select: { productName: true } } },
            orderBy: { triggeredAt: 'desc' },
            take: 10,
          })
        : Promise.resolve([]),
      prisma.orderEvent.findMany({
        where: { createdAt: { gte: since }, order: { OR: [{ retailerId: tenantId }, { wholesalerId: tenantId }] } },
        include: { order: { select: { orderNumber: true } } },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      prisma.orderPriceHistory.findMany({
        where: { createdAt: { gte: since }, order: { OR: [{ retailerId: tenantId }, { wholesalerId: tenantId }] } },
        include: { order: { select: { orderNumber: true } }, orderItem: { include: { product: { select: { productName: true } } } } },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      prisma.delivery.findMany({
        where: { updatedAt: { gte: since }, order: { OR: [{ retailerId: tenantId }, { wholesalerId: tenantId }] } },
        include: { order: { select: { orderNumber: true } } },
        orderBy: { updatedAt: 'desc' },
        take: 10,
      }),
      userType === 'retailer'
        ? prisma.stockAlert.count({ where: { retailerId: tenantId, actionTaken: 'pending' } })
        : Promise.resolve(0),
      prisma.order.count({
        where: {
          OR: [{ retailerId: tenantId }, { wholesalerId: tenantId }],
          lifecycleStatus: { notIn: NotificationService.draftStatuses },
        },
      }),
      prisma.order.count({
        where: {
          OR: [{ retailerId: tenantId }, { wholesalerId: tenantId }],
          lifecycleStatus: { notIn: [...NotificationService.draftStatuses, ...NotificationService.completedStatuses] },
        },
      }),
      prisma.delivery.count({
        where: {
          deliveryStatus: { notIn: NotificationService.settledDeliveryStatuses },
          order: { OR: [{ retailerId: tenantId }, { wholesalerId: tenantId }] },
        },
      }),
      // Orders awaiting first wholesaler action (submitted) or in bargaining/lock stages.
      prisma.order.count({
        where: { wholesalerId: tenantId, lifecycleStatus: { in: ['submitted', 'accepted', 'picking'] as OrderLifecycleStatus[] } },
      }),
      prisma.notification.count({ where: { userId: tenantId, isDeleted: false, isRead: false } }),
    ]);

    const activities: ActivityItem[] = [
      ...notificationRows.map((n) => ({
        id: `notif-${n.id}`,
        category: 'notification' as const,
        title: n.title,
        message: n.message,
        createdAt: n.createdAt.toISOString(),
      })),
      ...stockAlertRows.map((a) => ({
        id: `alert-${a.id}`,
        category: 'stock_alert' as const,
        title: a.currentStock <= 0 ? 'Stock Depleted' : 'Low Stock Threshold Breached',
        message: `${a.product.productName} down to ${a.currentStock} (threshold ${a.lowStockThreshold})`,
        createdAt: a.triggeredAt.toISOString(),
      })),
      ...orderEventRows.map((e) => ({
        id: `event-${e.id}`,
        category: 'order' as const,
        title: `Order ${NotificationService.humanize(e.toStatus)}`,
        message: `${e.order.orderNumber} moved to ${NotificationService.humanize(e.toStatus)}${NotificationService.jsonMessage(e.reason) ? ` — ${NotificationService.jsonMessage(e.reason)}` : ''}`,
        createdAt: e.createdAt.toISOString(),
      })),
      ...priceHistoryRows.map((p) => ({
        id: `rate-${p.id}`,
        category: 'rate' as const,
        title: p.changeType === 'price_locked' || p.changeType === 'deal_locked' ? 'Rate Locked' : 'Counter Rate Proposed',
        message: `${p.orderItem?.product?.productName ? `${p.orderItem.product.productName} on ` : ''}${p.order.orderNumber} at ₹${p.newPrice ?? '—'}`,
        createdAt: p.createdAt.toISOString(),
      })),
      ...deliveryRows.map((d) => ({
        id: `delivery-${d.id}`,
        category: 'delivery' as const,
        title: d.deliveryStatus === 'delivered' ? 'Delivery Handover Confirmed' : `Delivery ${NotificationService.humanize(d.deliveryStatus)}`,
        message: `${d.order.orderNumber} — ${NotificationService.humanize(d.deliveryStatus).toLowerCase()}${d.driverName ? ` by ${d.driverName}` : ''}`,
        createdAt: d.updatedAt.toISOString(),
      })),
    ]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, 20);

    return {
      activities,
      badges: {
        activeAlerts: activeAlertCount,
        openPos: openPoCount,
        activeOrders: activeOrderCount,
        pendingDeliveries: pendingDeliveryCount,
        newOrders: newOrderCount,
        unreadNotifications: unreadNotificationCount,
      },
    };
  }

  private static humanize(value: string): string {
    return value.replaceAll('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }

  /** Safely extracts the `message` field from a JSON reason payload. */
  private static jsonMessage(value: Prisma.JsonValue): string | null {
    if (value && typeof value === 'object' && !Array.isArray(value) && 'message' in value) {
      const message = (value as { message: unknown }).message;
      return typeof message === 'string' ? message : null;
    }
    return null;
  }
}

