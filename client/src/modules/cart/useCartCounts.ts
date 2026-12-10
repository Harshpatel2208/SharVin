import { useEffect, useState } from 'react';
import { networkRequest } from '../wholesaler/networkApi';
import type { WholesaleSupplierCart } from './types';

const eventName = 'sharvin:cart-updated';
export function notifyCartUpdated() {
  window.dispatchEvent(new CustomEvent(eventName));
}

export function useCartCounts(tenantId: string | undefined) {
  const [snapshot, setSnapshot] = useState<{ tenantId: string; counts: Record<string, number> }>();
  useEffect(() => {
    if (!tenantId) return;
    let controller: AbortController;
    const refresh = () => {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      void networkRequest<{ carts: WholesaleSupplierCart[] }>('/api/v1/cart', { signal: request.signal })
        .then(({ carts }) => {
          if (request.signal.aborted) return;
          const counts: Record<string, number> = {};
          for (const cart of carts) {
            const key = cart.wholesaler.wholesalerId;
            counts[key] = (counts[key] ?? 0) + cart.items.length;
          }
          setSnapshot({ tenantId, counts });
        }).catch(() => {});
    };
    refresh();
    window.addEventListener(eventName, refresh);
    window.addEventListener('online', refresh);
    return () => {
      controller.abort();
      window.removeEventListener(eventName, refresh);
      window.removeEventListener('online', refresh);
    };
  }, [tenantId]);
  const counts = tenantId && snapshot?.tenantId === tenantId ? snapshot.counts : {};
  return { counts, total: Object.values(counts).reduce((sum, count) => sum + count, 0) };
}
