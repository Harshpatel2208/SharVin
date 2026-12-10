export interface PosUnitTier {
  id: string;
  tierName: string;
  tierLevel: number;
  conversionFactor: number;
  isBaseUnit: boolean;
  canLinkBarcode: boolean;
  barcode: string | null;
  retailPrice: number | null;
  wholesalePrice: number | null;
}

export interface PosProduct {
  inventoryId: string;
  productId: string;
  productName: string;
  brandName: string | null;
  searchAliases?: string | null;
  manufacturerBarcode?: string | null;
  systemGeneratedBarcode?: string | null;
  barcode: string;
  unitOfMeasure: string;
  currentStock: number;
  sellingPrice: number;
  costPrice: number;
  lowStockThreshold: number;
  isLowStock: boolean;
  hasWarranty: boolean;
  warrantyDurationMonths: number | null;
  unitTiers?: PosUnitTier[];
  gstRate?: number;
  nearestExpiryDate?: string | null;
  nearestMrp?: number | null;
}

export interface CartItem {
  product: PosProduct;
  quantity: number;
  discount: number;
  unitPrice: number;
  unitTierId?: string;
  unitName?: string;
  conversionFactor: number;
}

export interface SaleReceipt {
  offlineEventId?: string;
  offlineConflict?: string;
  saleId: string;
  billNumber: string;
  saleDate: string;
  isGstBill?: boolean;
  publicBillToken?: string;
  retailerWhatsappNumber?: string | null;
  totalAmount: number;
  discountAmount: number;
  taxAmount: number;
  netAmount: number;
  cgstAmount?: number;
  sgstAmount?: number;
  paymentMethod: 'cash' | 'upi' | 'card' | 'credit';
  customerName?: string;
  customerPhone?: string;
  items: Array<{
    id: string;
    productName: string;
    quantity: number;
    unitName?: string;
    unitPrice: number;
    discount?: number;
    subtotal: number;
    baseUnitQuantity?: number;
    gstRate?: number;
    remainingStock: number | null;
  }>;
  lowStockAlerts: Array<{
    productId: string;
    productName: string;
    remainingStock: number;
    threshold: number;
  }>;
}

export interface PublicRetailBill {
  shop: {
    businessName: string;
    address: string | null;
    phoneNumber: string | null;
    whatsappNumber: string | null;
    gstNumber?: string | null;
  };
  bill: {
    billNumber: string;
    saleDate: string;
    isGstBill: boolean;
    customerName: string | null;
    paymentMethod: string | null;
    totalAmount: number;
    discountAmount: number;
    taxAmount: number;
    netAmount: number;
    cgstAmount: number;
    sgstAmount: number;
    items: Array<{
      productName: string;
      unitName: string;
      quantity: number;
      unitPrice: number;
      discount: number;
      subtotal: number;
      gstRate: number;
    }>;
  };
}
