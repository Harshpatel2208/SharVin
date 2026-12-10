import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { chatSocketService } from '../chat/chatSocketService';
import { notices, notificationContext, type SmartNotification } from './notificationService';

const contextPaths = new Set(['/orders', '/wholesaler/orders', '/inventory', '/ledger', '/connections']);

export function useNotificationRouteResolver(tenantId?: string) {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const [rows, setRows] = useState<SmartNotification[]>([]);
  const currentRows = useRef<SmartNotification[]>([]);
  currentRows.current = rows;
  const [unreadCount, setUnreadCount] = useState(0);
  const [toast, setToast] = useState<SmartNotification>();
  const queued = useRef<SmartNotification[]>([]);
  const activeToast = useRef<SmartNotification>(undefined);
  const route = useRef('');
  route.current = pathname + search;
  const seen = useRef(new Set<string>());
  const initialized = useRef(false);
  const generation = useRef(0);
  const reminderInFlight = useRef(false);

  const show = useCallback((item?: SmartNotification) => {
    activeToast.current = item;
    setToast(item);
  }, []);
  const refresh = useCallback(async (announce = false) => {
    const request = ++generation.current;
    try {
      const data = await notices.feed();
      if (request !== generation.current) return;
      const next = data.notifications.filter((item) => !seen.current.has(item.id) && !item.isRead && !item.actionTakenAt).reverse();
      seen.current = new Set(data.notifications.map((item) => item.id));
      setRows(data.notifications);
      setUnreadCount(data.unreadCount);
      const unread = new Set(data.notifications.filter((item) => !item.isRead && !item.actionTakenAt).map((item) => item.id));
      queued.current = queued.current.filter((item) => unread.has(item.id));
      if (announce && initialized.current && !document.hidden) queued.current.push(...next);
      if (activeToast.current && data.notifications.some((item) => item.id === activeToast.current?.id && item.actionTakenAt)) show();
      if (!activeToast.current && !document.hidden && queued.current.length) show(queued.current.shift());
      initialized.current = true;
    } catch { /* Next focus or poll retries. */ }
  }, [show]);

  const optimistic = useCallback((matches: (item: SmartNotification) => boolean, acted: boolean) => {
    generation.current++;
    setRows((current) => current.map((item) => matches(item) ? {
      ...item, isRead: true, actionTakenAt: acted ? item.actionTakenAt ?? new Date().toISOString() : item.actionTakenAt,
    } : item));
    queued.current = queued.current.filter((item) => !matches(item));
    if (activeToast.current && matches(activeToast.current)) show(document.hidden ? undefined : queued.current.shift());
  }, [show]);

  const mark = useCallback((item: SmartNotification, acted: boolean) => {
    if (!(currentRows.current.find((row) => row.id === item.id)?.isRead ?? item.isRead)) setUnreadCount((count) => Math.max(0, count - 1));
    optimistic((row) => row.id === item.id, acted);
    void notices.read(item.id, acted).finally(() => refresh()).catch(() => {});
  }, [optimistic, refresh]);

  const open = (item: SmartNotification) => {
    mark(item, true);
    if (!item.targetUrl?.startsWith('/') || item.targetUrl.startsWith('//')) return;
    const target = new URL(item.targetUrl, window.location.origin);
    if (target.origin === window.location.origin) navigate(target.pathname + target.search + target.hash);
  };

  const readAll = () => {
    setUnreadCount(0);
    optimistic(() => true, false);
    void notices.readAll().finally(() => refresh()).catch(() => {});
  };

  useEffect(() => {
    if (!tenantId) return;
    setRows([]);
    setUnreadCount(0);
    seen.current = new Set();
    queued.current = [];
    initialized.current = false;
    show();
    let active = true;
    const socket = chatSocketService.connect();
    const check = async () => {
      if (document.hidden || reminderInFlight.current || activeToast.current) return;
      reminderInFlight.current = true;
      try {
        const pending = await notices.pending();
        const item = pending.find((candidate) => !notificationContext(route.current, candidate));
        if (active && item && !activeToast.current && !document.hidden && !notificationContext(route.current, item)) {
          const result = await notices.remind(item.id);
          if (result.claimed && active && !activeToast.current && !notificationContext(route.current, item)) show(item);
        }
      } catch { /* Next focus or interval retries. */ }
      finally { reminderInFlight.current = false; if (active) void refresh(true); }
    };
    const incoming = () => { if (!document.hidden) void refresh(true); };
    const focus = () => { if (!document.hidden) { incoming(); void check(); } };
    void refresh();
    void check();
    socket.on('notification:new', incoming);
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', focus);
    const timer = window.setInterval(focus, 60_000);
    return () => {
      active = false;
      generation.current++;
      socket.off('notification:new', incoming);
      window.removeEventListener('focus', focus);
      document.removeEventListener('visibilitychange', focus);
      window.clearInterval(timer);
    };
  }, [tenantId, refresh, show]);

  useEffect(() => {
    if (!tenantId || !contextPaths.has(pathname)) return;
    const currentRoute = pathname + search;
    const matchingUnread = currentRows.current.filter((item) => !item.isRead && notificationContext(currentRoute, item)).length;
    setUnreadCount((count) => Math.max(0, count - matchingUnread));
    optimistic((item) => notificationContext(currentRoute, item), true);
    void notices.resolve(currentRoute).then(({ unreadCount: count }) => {
      if (route.current === currentRoute) setUnreadCount(count);
    }).finally(() => refresh()).catch(() => {});
  }, [pathname, search, tenantId, optimistic, refresh]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => mark(toast, false), 8000);
    return () => window.clearTimeout(timer);
  }, [toast, mark]);

  return { rows, unreadCount, toast, open, readAll, dismiss: () => { if (toast) mark(toast, false); } };
}
