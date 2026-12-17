export type AdminUser = {
  id: string; fullName: string; businessName: string | null; phoneNumber: string | null; email: string | null;
  userType: string; businessTier: string | null; isActive: boolean; isEmailVerified: boolean; approvalStatus: string;
  approvalReviewedAt: string | null; businessReviewedAt: string | null; createdAt: string; lastLoginAt: string | null;
  retailerProfile?: { businessCategory: string | null; storeSize: string | null; gstNumber: string | null } | null;
  wholesalerProfile?: { businessCategory: string | null; gstNumber: string | null; description: string | null } | null;
};
export type CatalogItem = { id: string; productName: string; brandName: string | null; category: { categoryName: string } | null };
export type AdminPayment = { id: string; amount: string | number; createdAt?: string; paymentDate?: string; paymentStatus?: string;
  packageCode?: string; billingMonths?: number; baseAmount?: string | number; paymentMethod?: string | null;
  user?: { fullName: string; businessName: string | null }; retailer?: { fullName: string; businessName: string | null };
  wholesaler?: { fullName: string; businessName: string | null } };
export type AdminNote = { id: string; body: string; createdAt: string };
export type AuditEvent = { id: string; actorId: string; action: string; targetId: string | null; details: unknown; createdAt: string };

export async function adminRequest<T>(path: string, method = 'GET', body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/v1/admin' + path, { method, credentials: 'include', signal,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success) throw new Error(typeof result?.error === 'string' ? result.error : result?.error?.message || 'Could not complete the request.');
  return result.data as T;
}

export const money = (amount: string | number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(Number(amount));
export const localDate = (value: string | null | undefined) => value ? new Date(value).toLocaleString() : '—';
export const adminButton = 'inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-300 bg-white px-4 font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50';
export const adminPrimary = 'inline-flex min-h-11 items-center justify-center rounded-xl bg-blue-700 px-4 font-semibold text-white hover:bg-blue-800 disabled:opacity-50';
export const adminInput = 'min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-slate-900';
