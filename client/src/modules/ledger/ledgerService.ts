import { 
  LedgerAccountSummary, 
  LedgerTransactionDto, 
  RecordPaymentPayload, 
  RecordPaymentResult,
  KhataSettlementVoucherDto,
  CreditProfileSummary, CreditPolicyTerms, LedgerRelationship, OfflinePaymentInput, PendingOfflinePayment,
} from './types';

export function extractErrorMessage(error: unknown, fallback = 'Unable to load settlement voucher'): string {
  if (typeof error === 'string' && error.trim() && error !== '[object Object]') return error;
  if (!error || typeof error !== 'object') return fallback;
  const value = error as { response?: { data?: unknown }; error?: unknown; message?: unknown };
  const payload = value.response?.data;
  const data = payload && typeof payload === 'object' ? payload as { error?: unknown; message?: unknown } : undefined;
  const nested = data?.error ?? value.error;
  const detail = nested && typeof nested === 'object' ? (nested as { message?: unknown }).message : nested;
  return [detail, data?.message, value.message].find((part): part is string =>
    typeof part === 'string' && !!part.trim() && part !== '[object Object]') ?? fallback;
}

export type PayoutFields = Record<'bankAccountName' | 'bankAccountNumber' | 'bankIfsc' | 'bankName' | 'bankBranch' | 'upiId', string | null>;
export type PayoutDetails = PayoutFields & { businessName: string; hasUpi: boolean; hasBankDetails: boolean };
export type DirectMethod = 'upi' | 'neft' | 'rtgs' | 'cheque';
export type DirectPending = { id: string; amount: string; paymentMethod: DirectMethod; paymentReferenceNumber: string; wholesalerId: string };
type DirectResult = { paymentId: string; paymentStatus: string; voucherId?: string };

export class LedgerService {
  static ownPayout() { return this.request<PayoutDetails>('/payment-details'); }
  static savePayout(data: PayoutFields) { return this.request<PayoutDetails>('/payment-details', 'PATCH', data); }
  static partnerPayout(id: string) { return this.request<PayoutDetails>(`/partners/${encodeURIComponent(id)}/payment-details`); }
  static pendingDirect(id: string) { return this.request<DirectPending[]>(`/direct-settlements/${encodeURIComponent(id)}`); }
  static submitDirect(data: { partnerId: string; amount: number; paymentMethod: DirectMethod; paymentReferenceNumber: string; idempotencyKey: string; orderId?: string; notes?: string; settlementCycle?: string }) {
    return this.request<DirectResult>('/direct-settlements', 'POST', data);
  }
  static decideDirect(id: string, reason?: string) {
    return this.request<DirectResult>(`/direct-settlements/${encodeURIComponent(id)}/${reason ? 'reject' : 'confirm'}`, 'POST', reason ? { reason } : undefined);
  }
  private static async request<T>(path: string, method = 'GET', payload?: unknown): Promise<T> {
    const response = await fetch(`/api/v1/ledger${path}`, {
      method, credentials: 'include', headers: this.getHeaders(), body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.success) throw new Error(extractErrorMessage(result, 'Could not update Khata.'));
    return result.data as T;
  }

  static listRelationships() { return this.request<LedgerRelationship[]>('/accounts'); }

  static sendCreditReminder(partnerId: string) {
    return this.request(`/credit-reminder/${encodeURIComponent(partnerId)}`, 'POST');
  }

  static initiateOfflinePayment(input: OfflinePaymentInput) {
    return this.request<{ paymentId: string; paymentStatus: string; confirmationExpiresAt: string; confirmationOtp: string | null }>(
      '/payments/offline-initiate', 'POST', input);
  }

  static pendingOfflinePayments(partnerId: string) {
    return this.request<PendingOfflinePayment[]>(`/payments/pending/${encodeURIComponent(partnerId)}`);
  }

  static verifyOfflinePayment(paymentId: string, otp: string) {
    return this.request<{ ledgerSummary: LedgerAccountSummary; voucher: KhataSettlementVoucherDto }>(
      `/payments/${encodeURIComponent(paymentId)}/verify-otp`, 'POST', { otp });
  }

  static rejectOfflinePayment(paymentId: string, reason: string) {
    return this.request(`/payments/${encodeURIComponent(paymentId)}/reject`, 'POST', { reason });
  }
  private static getHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
    };
  }

  /**
   * Fetch active ledger account summary with a trade partner.
   */
  static async getLedgerAccount(partnerId: string): Promise<LedgerAccountSummary> {
    const res = await fetch(`/api/v1/ledger/accounts/${partnerId}`, {
      credentials: 'include',
      headers: this.getHeaders(),
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(json.error || 'Failed to fetch ledger account');
    }
    return json.data;
  }

  /**
   * Fetch chronological transactions for the ledger account.
   */
  static async getLedgerTransactions(partnerId: string, limit: number = 50): Promise<LedgerTransactionDto[]> {
    const res = await fetch(`/api/v1/ledger/transactions/${partnerId}?limit=${limit}`, {
      credentials: 'include',
      headers: this.getHeaders(),
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(json.error || 'Failed to fetch ledger transactions');
    }
    return json.data;
  }

  /**
   * Record a settlement payment (Cash, UPI, Bank Transfer, Cheque).
   */
  static async recordPayment(payload: RecordPaymentPayload): Promise<RecordPaymentResult> {
    const res = await fetch(`/api/v1/ledger/payments`, {
      credentials: 'include',
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(typeof json.error === 'string' ? json.error : json.error?.message || 'Failed to record payment');
    }
    return json.data;
  }

  /**
   * Retrieve official B2B Khata Settlement Voucher with CA double-entry details.
   */
  static async getSettlementVoucher(voucherIdOrNumber: string): Promise<KhataSettlementVoucherDto> {
    const res = await fetch(`/api/v1/ledger/vouchers/${encodeURIComponent(voucherIdOrNumber)}`, {
      credentials: 'include',
      headers: this.getHeaders(),
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(extractErrorMessage(json));
    }
    return json.data;
  }

  /**
   * Download official B2B Khata Settlement Voucher as CSV.
   */
  static async downloadVoucherCsv(voucherIdOrNumber: string): Promise<void> {
    const res = await fetch(`/api/v1/ledger/vouchers/${encodeURIComponent(voucherIdOrNumber)}/csv`, {
      credentials: 'include',
      headers: this.getHeaders(),
    });
    if (!res.ok) {
      throw new Error('Failed to download voucher CSV');
    }
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Khata-Voucher-${voucherIdOrNumber}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
  }

  /**
   * Fetch credit risk assessment, limits, and overdue freeze status.
   */
  static async getCreditProfile(
    partnerId: string,
    options?: {
      cartTotal?: number;
      orderId?: string;
      simulateOverdue?: boolean;
      simulateCreditExceeded?: boolean;
    }
  ): Promise<CreditProfileSummary> {
    const params = new URLSearchParams();
    if (options?.cartTotal !== undefined) params.append('cartTotal', String(options.cartTotal));
    if (options?.orderId) params.append('orderId', options.orderId);
    if (options?.simulateOverdue) params.append('simulateOverdue', 'true');
    if (options?.simulateCreditExceeded) params.append('simulateCreditExceeded', 'true');

    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await fetch(`/api/v1/ledger/credit-profile/${partnerId}${qs}`, {
      credentials: 'include',
      headers: this.getHeaders(),
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(typeof json.error === 'string' ? json.error : json.error?.message || 'Failed to fetch credit profile');
    }
    return json.data;
  }

  /**
   * Wholesaler sets credit limit and payment terms days for a retailer.
   */
  static async updateCreditTerms(
    partnerId: string,
    creditLimit: number,
    paymentTermDays: number,
    terms: CreditPolicyTerms = {},
  ): Promise<{ success: boolean; creditLimit: number; paymentTermDays: number; message: string }> {
    const res = await fetch(`/api/v1/ledger/credit-terms/${partnerId}`, {
      credentials: 'include',
      method: 'PATCH',
      headers: this.getHeaders(),
      body: JSON.stringify({ creditLimit, paymentTermDays, ...terms }),
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(typeof json.error === 'string' ? json.error : json.error?.message || 'Failed to update credit terms');
    }
    return json.data;
  }

  /**
   * Wholesaler overrides credit limit / overdue freeze for a specific order.
   */
  static async overrideOrderCredit(
    orderId: string,
    reason: string
  ): Promise<{ success: boolean; orderId: string; reason: string; message: string }> {
    const res = await fetch(`/api/v1/ledger/orders/${orderId}/credit-override`, {
      credentials: 'include',
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify({ reason }),
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(json.error || 'Failed to override credit limit');
    }
    return json.data;
  }

  /**
   * Wholesaler freezes deal and demands payment before dispatch.
   */
  static async demandPayment(
    orderId: string,
    notes?: string
  ): Promise<{ success: boolean; orderId: string; message: string }> {
    const res = await fetch(`/api/v1/ledger/orders/${orderId}/demand-payment`, {
      credentials: 'include',
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify({ notes }),
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(json.error || 'Failed to issue payment demand');
    }
    return json.data;
  }

  /**
   * Simulation helper for instant overdue testing.
   */
  static async simulateOverdue(
    partnerId: string,
    daysOverdue: number = 7,
    amount: number = 14500.00,
    clear: boolean = false
  ): Promise<void> {
    await fetch(`/api/v1/ledger/simulate-overdue`, {
      credentials: 'include',
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify({ partnerId, daysOverdue, amount, clear }),
    });
  }
}

