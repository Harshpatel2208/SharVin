import { useEffect, useSyncExternalStore } from 'react';
import { liveQuery } from 'dexie';
import type { PosProduct, SaleReceipt } from '../modules/pos/types';
import { networkFetch, offlineEventId, OfflineNetworkError } from './networkFetch';
import { sharvinDb, type EventType, type OutboxEvent, type SyncResult } from './sharvinDb';
export { cacheDriverPortal, enqueueDriverAction, flushDriverOutbox, readCachedDriverPortal, watchDriverOutbox } from './driverOutbox';
export { offlineEventId } from './networkFetch';

export interface SyncState {
  isOnline: boolean; isSyncing: boolean; pendingCount: number; conflictCount: number;
  lastSyncedAt: string | null; recentConflicts: OutboxEvent[]; pendingEvents: OutboxEvent[]; lastError?: string;
}
type TenantStore = { state: SyncState; listeners: Set<() => void> };
type StockChange = { productId: string; baseUnitQuantity: number };
type BatchResult = { clientEventId: string; status: 'applied' | 'duplicate' | 'conflict'; result?: SyncResult; errorMessage?: string };
const empty: SyncState = { isOnline: true, isSyncing: false, lastSyncedAt: null, pendingCount: 0, conflictCount: 0, recentConflicts: [], pendingEvents: [] };
const stores = new Map<string, TenantStore>();
const flights = new Map<string, Promise<void>>();
const queued = (row: OutboxEvent) => row.status === 'pending' || row.status === 'syncing';
const isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;
let fallbackDeviceId: string | undefined;

function deviceId() {
  try {
    const previous = localStorage.getItem('sharvin_device_id');
    if (previous) return previous;
    const id = offlineEventId();
    localStorage.setItem('sharvin_device_id', id);
    return id;
  } catch { return fallbackDeviceId ??= offlineEventId(); }
}

function store(tenantId: string) {
  const previous = stores.get(tenantId);
  if (previous) return previous;
  const next = { state: { ...empty, isOnline: isOnline() }, listeners: new Set<() => void>() };
  stores.set(tenantId, next);
  return next;
}

function update(tenantId: string, patch: Partial<SyncState>) {
  const subject = store(tenantId);
  subject.state = { ...subject.state, ...patch };
  subject.listeners.forEach((listener) => listener());
}

export function subscribeSyncState(tenantId: string, listener: () => void) {
  const subject = store(tenantId);
  subject.listeners.add(listener);
  return () => { subject.listeners.delete(listener); };
}

export function useOfflineSync(tenantId?: string) {
  const state = useSyncExternalStore(
    (listener) => tenantId ? subscribeSyncState(tenantId, listener) : () => {},
    () => tenantId ? store(tenantId).state : empty,
    () => empty,
  );
  useEffect(() => {
    if (!tenantId) return;
    const query = liveQuery(() => sharvinDb.outboxEvents.where('tenantId').equals(tenantId).toArray()).subscribe({
      next(rows) {
        const pending = rows.filter(queued).sort(byTime);
        const conflicts = rows.filter((row) => row.status === 'conflict').sort((a, b) => byTime(b, a));
        const last = rows.reduce<string | null>((date, row) => row.syncedAt && (!date || row.syncedAt > date) ? row.syncedAt : date, null);
        update(tenantId, { pendingCount: pending.length, conflictCount: conflicts.length, lastSyncedAt: last,
          pendingEvents: pending.slice(0, 25), recentConflicts: conflicts.slice(0, 25) });
      },
      error: () => update(tenantId, { lastError: 'Offline storage is unavailable on this device.' }),
    });
    const refreshConnection = () => {
      update(tenantId, { isOnline: isOnline() });
      if (isOnline()) void flushOutbox(tenantId);
    };
    const timer = window.setInterval(() => {
      if (isOnline() && store(tenantId).state.pendingCount > 0) void flushOutbox(tenantId);
    }, 45_000);
    window.addEventListener('online', refreshConnection);
    window.addEventListener('offline', refreshConnection);
    refreshConnection();
    return () => {
      query.unsubscribe();
      window.clearInterval(timer);
      window.removeEventListener('online', refreshConnection);
      window.removeEventListener('offline', refreshConnection);
    };
  }, [tenantId]);
  return state;
}

const byTime = (a: OutboxEvent, b: OutboxEvent) => a.clientTimestamp.localeCompare(b.clientTimestamp) || (a.localId ?? 0) - (b.localId ?? 0);
const productKey = (tenantId: string, productId: string) => `${tenantId}:${productId}`;

export async function cachePosCatalog(tenantId: string, products: PosProduct[]) {
  await sharvinDb.transaction('rw', sharvinDb.catalogCache, sharvinDb.outboxEvents, async () => {
    // Keep the locally reserved quantities until the server has answered every queued sale.
    if (await sharvinDb.outboxEvents.where('tenantId').equals(tenantId).and((row) => queued(row) && row.eventType === 'pos_sale').count()) return;
    await sharvinDb.catalogCache.where('tenantId').equals(tenantId).delete();
    await sharvinDb.catalogCache.bulkPut(products.map((product) => ({ ...product, tenantId, id: productKey(tenantId, product.productId) })));
  });
}

export async function readCachedPosCatalog(tenantId: string): Promise<PosProduct[]> {
  return (await sharvinDb.catalogCache.where('tenantId').equals(tenantId).toArray()).map(({ id: _id, tenantId: _tenant, ...product }) => product);
}

export function watchOfflineReceipt(tenantId: string, eventId: string, listener: (row?: OutboxEvent) => void) {
  const subscription = liveQuery(async () => {
    const row = await sharvinDb.outboxEvents.where('clientEventId').equals(eventId).first();
    return row?.tenantId === tenantId ? row : undefined;
  }).subscribe({ next: listener, error: () => {} });
  return () => subscription.unsubscribe();
}

export async function applyLocalCatalogStockDelta(tenantId: string, items: readonly StockChange[]) {
  const quantities = new Map<string, number>();
  for (const item of items) {
    if (!Number.isSafeInteger(item.baseUnitQuantity) || item.baseUnitQuantity <= 0) throw new Error('Enter a valid billing quantity.');
    quantities.set(item.productId, (quantities.get(item.productId) ?? 0) + item.baseUnitQuantity);
  }
  await sharvinDb.transaction('rw', sharvinDb.catalogCache, async () => {
    for (const [productId, quantity] of quantities) {
      const id = productKey(tenantId, productId);
      const row = await sharvinDb.catalogCache.get(id);
      if (!row || !Number.isSafeInteger(quantity) || row.currentStock < quantity) throw new Error('Saved stock is too low for this bill.');
      const currentStock = row.currentStock - quantity;
      await sharvinDb.catalogCache.update(id, { currentStock, isLowStock: currentStock <= row.lowStockThreshold });
    }
  });
}

export async function enqueueOfflineEvent(tenantId: string, eventType: EventType, payload: object, options: {
  clientEventId?: string; stock?: readonly StockChange[]; receipt?: SaleReceipt;
} = {}) {
  const clientEventId = options.clientEventId ?? offlineEventId();
  await sharvinDb.transaction('rw', sharvinDb.catalogCache, sharvinDb.outboxEvents, async () => {
    const prior = await sharvinDb.outboxEvents.where('clientEventId').equals(clientEventId).first();
    if (prior) {
      if (prior.tenantId !== tenantId || prior.eventType !== eventType) throw new Error('This saved action belongs to a different session.');
      return;
    }
    if (options.stock?.length) await applyLocalCatalogStockDelta(tenantId, options.stock);
    await sharvinDb.outboxEvents.add({ tenantId, eventType, clientEventId, clientTimestamp: new Date().toISOString(),
      status: 'pending', payload, receipt: options.receipt });
  });
  if (isOnline()) void flushOutbox(tenantId);
  return clientEventId;
}

function bodyFor(rows: OutboxEvent[]) {
  return JSON.stringify({ deviceId: deviceId(), events: rows.map(({ clientEventId, clientTimestamp, eventType, payload }) =>
    ({ clientEventId, clientTimestamp, eventType, payload })) });
}

async function syncTenant(tenantId: string) {
  update(tenantId, { isSyncing: true, lastError: undefined });
  let refreshInventory = false;
  try {
    const pending = (await sharvinDb.outboxEvents.where('tenantId').equals(tenantId).and(queued).toArray()).sort(byTime);
    for (let index = 0; index < pending.length && isOnline();) {
      let end = Math.min(index + 50, pending.length);
      let body = bodyFor(pending.slice(index, end));
      while (end > index + 1 && new TextEncoder().encode(body).length > 95_000) body = bodyFor(pending.slice(index, --end));
      if (new TextEncoder().encode(body).length > 95_000) {
        await sharvinDb.outboxEvents.update(pending[index++].localId!, { status: 'conflict', errorMessage: 'This saved action is too large to sync.' });
        continue;
      }
      const response = await networkFetch('/api/v1/sync/batch', {
        credentials: 'include', method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sharvin-Sync-Tenant': tenantId }, body,
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.success) {
        throw new Error(typeof result?.error === 'string' ? result.error : result?.error?.message ?? 'Could not sync saved actions.');
      }
      const rows = pending.slice(index, end);
      const results = new Map<string, BatchResult>((result.data?.results ?? []).map((row: BatchResult) => [row.clientEventId, row]));
      if (rows.some((row) => !results.has(row.clientEventId))) throw new Error('Sync returned an incomplete response. Try again.');
      await sharvinDb.transaction('rw', sharvinDb.outboxEvents, async () => {
        for (const row of rows) {
          const outcome = results.get(row.clientEventId)!;
          const current = await sharvinDb.outboxEvents.get(row.localId!);
          if (!current || current.status === 'applied') continue;
          if (outcome.status === 'applied' || outcome.status === 'duplicate') {
            await sharvinDb.outboxEvents.update(row.localId!, { status: 'applied', syncedAt: result.data.serverTimestamp,
              payload: undefined, receipt: undefined, result: outcome.result, errorMessage: undefined });
            refreshInventory = true;
          } else {
            await sharvinDb.outboxEvents.update(row.localId!, { status: 'conflict', errorMessage: outcome.errorMessage ?? 'This action could not sync.' });
          }
          refreshInventory ||= row.eventType === 'pos_sale' || row.eventType === 'stock_adjust';
        }
      });
      index = end;
    }
  } catch (error) {
    update(tenantId, { lastError: error instanceof OfflineNetworkError ? undefined : 'Saved actions could not sync. Check your session and try again.' });
  } finally {
    update(tenantId, { isSyncing: false });
    if (refreshInventory) window.dispatchEvent(new CustomEvent('sharvin:inventory-refresh', { detail: { tenantId } }));
  }
}

export function flushOutbox(tenantId: string) {
  const running = flights.get(tenantId);
  if (running) return running;
  if (!tenantId || !isOnline()) return Promise.resolve();
  const work = navigator.locks
    ? navigator.locks.request(`sharvin-sync-${tenantId}`, { ifAvailable: true }, async (lock) => { if (lock) await syncTenant(tenantId); })
    : syncTenant(tenantId);
  const flight = work.catch(() => update(tenantId, { isSyncing: false, lastError: 'Offline sync is unavailable on this device.' }))
    .finally(() => flights.delete(tenantId));
  flights.set(tenantId, flight);
  return flight;
}

export async function dismissConflict(localId: number, tenantId: string) {
  await sharvinDb.outboxEvents.where('tenantId').equals(tenantId).and((row) =>
    row.localId === localId && row.status === 'conflict').delete();
}

export async function retryConflict(localId: number, tenantId: string) {
  await sharvinDb.outboxEvents.where('tenantId').equals(tenantId).and((row) =>
    row.localId === localId && row.status === 'conflict').modify({ status: 'pending', errorMessage: undefined });
  await flushOutbox(tenantId);
}
