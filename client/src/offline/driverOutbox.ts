import { liveQuery } from 'dexie';
import { DeliveryService } from '../modules/delivery/deliveryService';
import type { DriverPortalDetailsResponse, HandoverVerificationResult } from '../modules/delivery/types';
import { offlineEventId, OfflineNetworkError } from './networkFetch';
import { sharvinDb, type DriverAction, type DriverQueueRow } from './sharvinDb';

const flights = new Map<string, Promise<void>>();
const snapshotTtl = 24 * 60 * 60 * 1000;
const otpTtl = snapshotTtl;

export function cacheDriverPortal(token: string, data: DriverPortalDetailsResponse) {
  return sharvinDb.driverSnapshot.put({ token, data, cachedAt: Date.now() });
}

export async function readCachedDriverPortal(token: string) {
  const snapshot = await sharvinDb.driverSnapshot.get(token);
  if (!snapshot) return null;
  if (Date.now() - snapshot.cachedAt >= snapshotTtl) {
    await sharvinDb.driverSnapshot.delete(token);
    return null;
  }
  return snapshot.data;
}

export function watchDriverOutbox(token: string, listener: (rows: DriverQueueRow[]) => void, onError: () => void) {
  const subscription = liveQuery(() => sharvinDb.driverOutbox.where('token').equals(token).toArray())
    .subscribe({ next: listener, error: onError });
  return () => subscription.unsubscribe();
}

export async function enqueueDriverAction(token: string, action: DriverAction, eventId = offlineEventId()) {
  const id = await sharvinDb.transaction('rw', sharvinDb.driverOutbox, async () => {
    const recorded = await sharvinDb.driverOutbox.where('eventId').equals(eventId).first();
    if (recorded) {
      if (recorded.token !== token) throw new Error('This update belongs to a different delivery.');
      return recorded.eventId;
    }
    const pending = await sharvinDb.driverOutbox.where('token').equals(token).and((row) => row.status === 'pending').toArray();
    const prior = pending.find((row) => row.actionType === 'verify-otp' && action.actionType === 'verify-otp');
    if (prior) return prior.eventId;
    await sharvinDb.driverOutbox.add({ eventId, token, actionType: action.actionType, action,
      clientTimestamp: new Date().toISOString(), status: 'pending' });
    return eventId;
  });
  if (navigator.onLine) void flushDriverOutbox(token).catch(() => {});
  return id;
}

export async function migrateLegacyDriverOutbox(token: string) {
  const key = 'sharvin_offline_delivery_queue';
  let entries: Array<{ token: string; payload: Extract<DriverAction, { actionType: 'verify-otp' }>['payload'] }>;
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '[]');
    entries = Array.isArray(saved) ? saved : [];
  } catch { return; }
  const entry = entries.find((row) => row?.token === token && /^\d{6}$/.test(row?.payload?.otpCode));
  if (!entry) return;
  await enqueueDriverAction(token, { actionType: 'verify-otp', payload: entry.payload }, `legacy-otp:${token}`);
  const remaining = entries.filter((row) => row?.token !== token);
  if (remaining.length) localStorage.setItem(key, JSON.stringify(remaining));
  else localStorage.removeItem(key);
}

async function send(token: string, action: DriverAction): Promise<HandoverVerificationResult | undefined> {
  switch (action.actionType) {
    case 'location': {
      const { latitude, longitude, speed } = action.payload;
      await DeliveryService.updateDriverLocation(token, latitude, longitude, speed);
      return;
    }
    case 'milestone': {
      const { milestone, hubName, notes } = action.payload;
      await DeliveryService.updateDriverMilestone(token, milestone, hubName, notes);
      return;
    }
    case 'verify-otp': return DeliveryService.verifyDriverOtp(token, action.payload);
  }
}

async function syncDriver(token: string) {
  const rows = (await sharvinDb.driverOutbox.where('token').equals(token).and((row) => row.status === 'pending').toArray())
    .sort((a, b) => a.clientTimestamp.localeCompare(b.clientTimestamp) || a.localId! - b.localId!);
  for (const row of rows) {
    if (!navigator.onLine) break;
    if (!row.action) continue;
    if (row.actionType === 'verify-otp' && Date.now() - Date.parse(row.clientTimestamp) >= otpTtl) {
      await sharvinDb.driverOutbox.update(row.localId!, {
        status: 'conflict', action: undefined, errorMessage: 'The saved handover code expired. Ask for a new code.',
      });
      continue;
    }
    try {
      const result = await send(token, row.action);
      await sharvinDb.transaction('rw', sharvinDb.driverOutbox, sharvinDb.driverSnapshot, async () => {
        await sharvinDb.driverOutbox.update(row.localId!, { status: 'applied', action: undefined, result });
        const snapshot = await sharvinDb.driverSnapshot.get(token);
        if (result && snapshot) await sharvinDb.driverSnapshot.update(token, { data: {
          ...snapshot.data, isVerified: true, deliveryStatus: 'delivered', orderStatus: 'delivered', verifiedAt: result.verifiedAt,
        } });
      });
    } catch (error) {
      if (error instanceof OfflineNetworkError) break;
      await sharvinDb.driverOutbox.update(row.localId!, {
        status: 'conflict', action: undefined, errorMessage: error instanceof Error ? error.message : 'Could not send this delivery update.',
      });
    }
  }
}

export function flushDriverOutbox(token: string) {
  const running = flights.get(token);
  if (running) return running;
  if (!navigator.onLine) return Promise.resolve();
  const work = navigator.locks
    ? navigator.locks.request(`sharvin-driver-${token}`, { ifAvailable: true }, async (lock) => { if (lock) await syncDriver(token); })
    : syncDriver(token);
  const flight = work.finally(() => flights.delete(token));
  flights.set(token, flight);
  return flight;
}
