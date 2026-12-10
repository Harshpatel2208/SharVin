import { LowStockItem, ReorderPredictionsResponse } from './types';

export interface StockValues {
  currentStock: number;
  costPrice: number;
  sellingPrice: number;
  lowStockThreshold: number;
}

export interface StockProduct extends StockValues {
  productId: string;
  productName: string;
  barcode: string | null;
  version: number;
}

export interface UnitTierInput {
  tierName: string;
  tierLevel: number;
  conversionFactor: number;
  isBaseUnit: boolean;
  barcode?: string | null;
  wholesalePrice?: number | null;
  retailPrice?: number | null;
}

export interface ProductUnitTier extends Omit<UnitTierInput, 'wholesalePrice' | 'retailPrice'> {
  id: string;
  wholesalePrice?: string | number | null;
  retailPrice?: string | number | null;
}

export type ExpiryStatus = 'EXPIRED' | 'CRITICAL_15D' | 'WARNING_30D' | 'FRESH';

export interface StockBatchInput {
  batchNumber: string;
  quantity: number;
  mrp?: number;
  costPrice?: number;
  expiryDate?: string;
  unitTierId?: string;
  sourceOrderId?: string;
}

export interface StockBatch {
  id: string;
  batchNumber: string;
  expiryDate: string | null;
  expiryStatus: ExpiryStatus;
  remainingBaseQty: number;
  receivedBaseQty: number;
  mrp: string | number | null;
  costPrice: string | number | null;
}

export type StockStatus = 'OUT_OF_STOCK' | 'LOW_STOCK' | 'IN_STOCK';

export interface StockListItem {
  inventoryId: string;
  productId: string;
  productName: string;
  brandName: string | null;
  barcode: string;
  unitOfMeasure: string;
  currentStock: number;
  lowStockThreshold: number;
  reorderQuantity: number | null;
  recommendedRestockQuantity: number;
  stockDeficit: number;
  costPrice: number;
  sellingPrice: number;
  mrp: number | null;
  version: number;
  lastRestockedAt: string | null;
  lastSoldAt: string | null;
  predictedStockoutDate: string | null;
  isOutOfStock: boolean;
  isLowStock: boolean;
  stockStatus: StockStatus;
  nearestBatch: StockBatch | null;
  daysUntilExpiry: number | null;
  unitTiers: ProductUnitTier[];
}

function pluralize(unit: string, quantity: number) {
  if (quantity === 1 || /s$/i.test(unit)) return unit;
  if (/box$/i.test(unit)) return unit + 'es';
  return unit + 's';
}

export function formatBaseUnitsAsTiers(baseQty: number, tiers: readonly Pick<UnitTierInput, 'tierName' | 'conversionFactor' | 'isBaseUnit'>[]) {
  const baseTier = tiers.find((tier) => tier.isBaseUnit)?.tierName ?? 'Piece';
  const packs = tiers.filter((tier) => tier.conversionFactor > 1).sort((a, b) => b.conversionFactor - a.conversionFactor);
  const parts: string[] = [];
  let remaining = baseQty;
  for (const { conversionFactor, tierName } of packs) {
    const count = Math.floor(remaining / conversionFactor);
    if (count > 0) {
      parts.push(`${count} ${pluralize(tierName, count)}`);
      remaining %= conversionFactor;
    }
  }
  const hasPacks = parts.length > 0;
  if (remaining || !hasPacks) parts.push(`${remaining} ${pluralize(baseTier, remaining)}`);
  return hasPacks ? `${parts.join(' + ')} (${baseQty} total)` : parts.join('');
}

export class InventoryService {
  private static getHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
    };
  }

  private static async read<T>(response: Response): Promise<T> {
    const body = await response.json();
    if (!response.ok || !body.success) {
      throw new Error(typeof body.error === 'string' ? body.error : body.error?.message || 'The inventory request could not be completed.');
    }
    return body.data as T;
  }

  private static async productInventory<T>(productId: string, resource: 'unit-tiers' | 'batches', init?: RequestInit) {
    return this.read<T>(await fetch(`/api/v1/inventory/products/${encodeURIComponent(productId)}/${resource}`, {
      ...init, credentials: 'include', headers: this.getHeaders(),
    }));
  }

  static getProductUnitTiers(productId: string, signal?: AbortSignal) {
    return this.productInventory<ProductUnitTier[]>(productId, 'unit-tiers', { signal });
  }

  static saveProductUnitTiers(productId: string, tiers: UnitTierInput[]) {
    return this.productInventory<ProductUnitTier[]>(productId, 'unit-tiers', { method: 'PUT', body: JSON.stringify({ tiers }) });
  }

  static async attachTierBarcode(tierId: string, barcode: string) {
    return this.read<ProductUnitTier>(await fetch(`/api/v1/inventory/unit-tiers/${encodeURIComponent(tierId)}/barcode`, {
      method: 'PATCH', credentials: 'include', headers: this.getHeaders(), body: JSON.stringify({ barcode }),
    }));
  }

  static getProductBatches(productId: string, signal?: AbortSignal) {
    return this.productInventory<StockBatch[]>(productId, 'batches', { signal });
  }

  static addStockBatch(productId: string, batch: StockBatchInput) {
    return this.productInventory<StockBatch>(productId, 'batches', { method: 'POST', body: JSON.stringify(batch) });
  }

  static async getStockProducts(signal?: AbortSignal): Promise<StockListItem[]> {
    const response = await fetch('/api/v1/inventory/stock', { credentials: 'include', signal });
    return this.read<StockListItem[]>(response);
  }

  static async getLowStock(): Promise<{ count: number; items: LowStockItem[]; hasActiveWholesalers: boolean; activeWholesalersCount: number }> {
    const response = await fetch('/api/v1/inventory/low-stock', { credentials: 'include' });
    return this.read(response);
  }

  static async getReorderPredictions(signal?: AbortSignal): Promise<ReorderPredictionsResponse> {
    const response = await fetch('/api/v1/inventory/reorder-predictions', {
      credentials: 'include',
      signal,
    });
    return this.read(response);
  }

  static async findStockProducts(query: string, signal?: AbortSignal) {
    const params = new URLSearchParams({ q: query });
    const response = await fetch(`/api/v1/pos/products?${params}`, { credentials: 'include', signal });
    return this.read<StockProduct[]>(response);
  }

  static async addStockProduct(input: StockValues & { productName: string; barcode?: string }) {
    const { currentStock, ...product } = input;
    const response = await fetch('/api/v1/pos/products', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...product, initialStock: currentStock, createOnly: true }),
    });
    return this.read<{ productId: string }>(response);
  }

  static async updateStockProduct(product: StockProduct, values: StockValues) {
    const response = await fetch(`/api/v1/pos/products/${encodeURIComponent(product.productId)}`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...values, version: product.version }),
    });
    return this.read<{ productId: string }>(response);
  }

  static async simulateVelocity(payload: { productId?: string; unitsSoldLast7Days?: number; currentStock?: number; reset?: boolean }) {
    const response = await fetch('/api/v1/inventory/simulate-velocity', {
      method: 'POST', credentials: 'include', headers: this.getHeaders(), body: JSON.stringify(payload),
    });
    return this.read(response);
  }

  static async quickRestock(productId: string, quantity?: number, wholesalerId?: string) {
    const response = await fetch('/api/v1/inventory/restock/quick-add', {
      method: 'POST', credentials: 'include', headers: this.getHeaders(), body: JSON.stringify({ productId, quantity, wholesalerId }),
    });
    return this.read<{ orderNumber: string; quantityAdded: number; wholesalerName: string }>(response);
  }

  static async updateThreshold(productId: string, lowStockThreshold: number, reorderQuantity?: number) {
    const response = await fetch('/api/v1/inventory/threshold', {
      method: 'PATCH', credentials: 'include', headers: this.getHeaders(), body: JSON.stringify({ productId, lowStockThreshold, reorderQuantity }),
    });
    return this.read(response);
  }
}
