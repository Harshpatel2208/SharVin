import { PosProduct, PosUnitTier, PublicRetailBill, SaleReceipt } from './types';
import { subscriptionApiError } from '../subscriptions/subscriptionService';
import { networkFetch } from '../../offline/networkFetch';

const authHeaders = () => {
  const token = sessionStorage.getItem('sharvin_token');
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
};

async function readResponse<T>(response: Response): Promise<T> {
  const body = await response.json();
  if (!response.ok || !body.success) {
    throw subscriptionApiError(response.status, body.error, 'The request could not be completed.');
  }
  return body.data as T;
}

export interface CreateRetailProductInput {
  productName: string;
  brandName?: string;
  barcode?: string;
  unitOfMeasure: string;
  costPrice: number;
  sellingPrice: number;
  initialStock: number;
  lowStockThreshold: number;
}

export class PosService {
  static async listProducts(tenantId?: string): Promise<PosProduct[]> {
    const response = await networkFetch('/api/v1/pos/products', {
      headers: { ...authHeaders(), ...(tenantId && { 'X-Sharvin-Sync-Tenant': tenantId }) }, credentials: 'include',
    });
    return readResponse<PosProduct[]>(response);
  }

  static async createProduct(input: CreateRetailProductInput): Promise<PosProduct> {
    const response = await fetch('/api/v1/pos/products', {
      method: 'POST',
      headers: authHeaders(),
      credentials: 'include',
      body: JSON.stringify(input),
    });
    return readResponse<PosProduct>(response);
  }

  static async recordSale(input: {
    customerName?: string;
    customerPhone?: string;
    paymentMethod: SaleReceipt['paymentMethod'];
    discountAmount: number;
    taxAmount: number;
    isGstBill?: boolean;
    clientEventId?: string;
    items: Array<{ productId: string; quantity: number; unitPrice: number; discount: number; unitTierId?: string }>;
  }, tenantId?: string): Promise<SaleReceipt> {
    const response = await networkFetch('/api/v1/pos/sales', {
      method: 'POST',
      headers: { ...authHeaders(), ...(tenantId && { 'X-Sharvin-Sync-Tenant': tenantId }) },
      credentials: 'include',
      body: JSON.stringify(input),
    });
    return readResponse<SaleReceipt>(response);
  }

  static async lookupBarcode(barcode: string) {
    const response = await fetch(`/api/v1/inventory/barcode-lookup/${encodeURIComponent(barcode)}`, {
      headers: authHeaders(),
      credentials: 'include',
    });
    if (response.status === 404) return null;
    const result = await readResponse<{
      product: { id: string };
      matchedTier: Omit<PosUnitTier, 'id' | 'retailPrice' | 'wholesalePrice' | 'canLinkBarcode'> & {
        id: string | null; retailPrice?: string | number | null; wholesalePrice?: string | number | null;
      };
    }>(response);
    const tier = result.matchedTier;
    return {
      product: result.product,
      matchedTier: {
        ...tier,
        canLinkBarcode: false,
        retailPrice: tier.retailPrice == null ? null : Number(tier.retailPrice),
        wholesalePrice: tier.wholesalePrice == null ? null : Number(tier.wholesalePrice),
      },
    };
  }

  static async attachTierBarcode(tierId: string, barcode: string) {
    const response = await fetch(`/api/v1/inventory/unit-tiers/${tierId}/barcode`, {
      method: 'PATCH',
      headers: authHeaders(),
      credentials: 'include',
      body: JSON.stringify({ barcode }),
    });
    return readResponse<{ id: string; barcode: string }>(response);
  }

  static async getPublicBill(billToken: string): Promise<PublicRetailBill> {
    const response = await fetch(`/api/v1/pos/public-bill/${encodeURIComponent(billToken)}`, {
      credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    return readResponse<PublicRetailBill>(response);
  }
}
