import type { BusinessTier } from '../../context/RoleContext';
import type { SupplierPackRecommendation } from '../inventory/types';

export type NetworkConnection = {
  id: string;
  partner: { id: string; businessTier: BusinessTier | null; businessName: string; phoneNumber: string | null };
  creditLimit: number;
  paymentTermDays: number;
  overduePolicy: string;
  connectionStatus: string;
};

export type NetworkPartners = {
  suppliers: NetworkConnection[];
  buyers: NetworkConnection[];
  pendingIncomingRequests: NetworkConnection[];
};

export type SupplierTier = {
  id: string; tierName: string; tierLevel: number; conversionFactor: number; wholesalePrice: number | null;
  barcode: string | null; isBaseUnit: boolean;
};

export type SupplierCatalogItem = {
  productId: string; wholesalerProductId: string; productName: string; brandName: string | null;
  searchAliases?: string | null; manufacturerBarcode?: string | null; systemGeneratedBarcode?: string | null;
  unitOfMeasure: string; basePrice: number; minimumOrderQuantity: number; stockQuantity: number | null;
  isOutOfStock: boolean; nearestExpiryDate: string | null; expiryStatus: string; unitTiers: SupplierTier[];
};

export type SupplierCatalog = {
  supplier: NetworkConnection['partner'] & Pick<NetworkConnection, 'creditLimit' | 'paymentTermDays' | 'overduePolicy'>;
  hasLastOrder: boolean; lastOrderNumber: string | null; lastOrderDate: string | null;
  items: SupplierCatalogItem[]; total: number; page: number; limit: number;
};

export type DraftedItem = {
  productId: string; productName: string; wholesalerId: string; quantity: number; baseUnitQuantity: number;
  unitTierId: string | null; unitName: string; unitPrice: number; orderNumber: string;
};

export type RepeatOrder = {
  orderId: string | null; orderNumber: string | null; sourceOrderNumber: string;
  addedItems: DraftedItem[]; skippedItems: { productId: string; productName: string; reason: 'out_of_stock' | 'discontinued' }[];
  cartSubtotal: number;
};

export function repeatLastOrder(supplierId: string) {
  return networkRequest<RepeatOrder>(`/api/v1/cart/wholesaler/${encodeURIComponent(supplierId)}/repeat-last`, { method: 'POST' });
}

export type SupplierChoice = { productId: string; productName: string; availableSuppliers: SupplierPackRecommendation[] };

export function autoDraftStock(input: { productIds?: string[]; supplierOverrides?: Record<string, string> } = {}) {
  return networkRequest<{
    draftedCartsSummary: { orderId: string; orderNumber: string; wholesalerId: string; cartSubtotal: number; itemsAdded: number }[];
    addedItems: DraftedItem[];
    needsSupplierChoice: SupplierChoice[];
    unmatchedItems: { productId: string; productName: string; reason: string }[];
  }>('/api/v1/cart/auto-draft-low-stock', { method: 'POST', body: JSON.stringify(input) });
}

export async function networkRequest<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: init.body ? { 'Content-Type': 'application/json' } : undefined,
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.success) {
    const error = payload?.error;
    throw new Error((typeof error === 'string' ? error : error?.message) || 'The trade network request failed.');
  }
  return payload.data as T;
}
