export class OfflineNetworkError extends Error {
  constructor() {
    super('No internet connection. Try again when you are online.');
    this.name = 'OfflineNetworkError';
  }
}

export function offlineEventId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Only a rejected fetch (or a known offline browser) becomes a network error.
export async function networkFetch(input: RequestInfo | URL, init?: RequestInit) {
  if (navigator.onLine === false) throw new OfflineNetworkError();
  try { return await fetch(input, init); }
  catch (error) {
    if (error instanceof TypeError) throw new OfflineNetworkError();
    throw error;
  }
}
