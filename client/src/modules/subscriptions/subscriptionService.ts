import { BillingMonths, CheckoutIntent, PaidPlanCode, Plan, PlanCode, SubscriptionOffer, SubscriptionSummary, UpgradeDetails } from './types';

export const subscriptionChanged = 'sharvin:subscription-changed';

export class UpgradeRequiredError extends Error {
  constructor(message: string, readonly details: UpgradeDetails) {
    super(message);
    this.name = 'UpgradeRequiredError';
  }
}

export function subscriptionApiError(status: number, error: unknown, fallback: string) {
  const apiError = typeof error === 'object' && error !== null ? error as { message?: string; details?: UpgradeDetails } : undefined;
  const message = (typeof error === 'string' ? error : apiError?.message) || fallback;
  if (status === 402) return new UpgradeRequiredError(message, apiError?.details ?? { code: 'PLAN_UPGRADE_REQUIRED' });
  return new Error(message);
}

async function request<T>(path: string, signal?: AbortSignal, body?: object): Promise<T> {
  const response = await fetch(`/api/v1/subscriptions/${path}`, {
    credentials: 'include', signal,
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success) throw subscriptionApiError(response.status, result?.error, 'Could not load your subscription.');
  return result.data as T;
}

export const subscriptionService = {
  me: (signal?: AbortSignal) => request<SubscriptionSummary>('me', signal),
  plans: (signal?: AbortSignal) => request<{ plans: Plan[]; recommendedPlan: PlanCode; offer: SubscriptionOffer | null }>('plans', signal),
  async selectBasic() {
    const summary = await request<SubscriptionSummary>('select-free-basic', undefined, {});
    window.dispatchEvent(new Event(subscriptionChanged));
    return summary;
  },
  async checkout(packageCode: PaidPlanCode, billingMonths: BillingMonths, simulatePayment = false) {
    const result = await request<CheckoutIntent | { activated: true; subscription: SubscriptionSummary }>(
      'checkout', undefined, { packageCode, billingMonths, ...(simulatePayment && { simulatePayment }) },
    );
    if ('activated' in result) window.dispatchEvent(new Event(subscriptionChanged));
    return result;
  },
};
