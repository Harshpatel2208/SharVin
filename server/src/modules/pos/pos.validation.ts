import { z } from 'zod';

export const upsertProductSchema = z.object({
  productName: z.string().min(1, 'Product name is required'),
  barcode: z.string().optional(),
  brandName: z.string().optional(),
  searchAliases: z.string().trim().max(500).optional(),
  unitOfMeasure: z.string().default('piece'),
  costPrice: z.number().min(0, 'Cost price must be non-negative').optional(),
  sellingPrice: z.number().min(0, 'Selling price must be non-negative'),
  initialStock: z.number().int().min(0).default(0),
  createOnly: z.boolean().optional(),
  lowStockThreshold: z.number().int().min(1).default(10),
  hasWarranty: z.boolean().default(false),
  warrantyDurationMonths: z.number().int().min(1).optional(),
});

export const updateStockSchema = z.object({
  currentStock: z.number().int().min(0).max(2147483647),
  costPrice: z.number().min(0).max(99999999.99),
  sellingPrice: z.number().min(0).max(99999999.99),
  lowStockThreshold: z.number().int().min(1).max(2147483647),
  version: z.number().int().min(1).max(2147483647),
});
export type UpdateStockInput = z.infer<typeof updateStockSchema>;

export const saleItemSchema = z.object({
  productId: z.string().min(1, 'Invalid product ID'),
  quantity: z.number().int().min(1, 'Quantity must be at least 1'),
  unitPrice: z.number().min(0, 'Unit price must be non-negative'),
  discount: z.number().min(0).default(0),
  unitTierId: z.string().uuid().optional(),
});

export const createSaleSchema = z.object({
  customerName: z.string().optional(),
  customerPhone: z
    .string()
    .trim()
    .regex(/^[6-9]\d{9}$/, 'Customer phone must be a valid 10-digit mobile number')
    .optional()
    .or(z.literal(''))
    .optional(),
  customerEmail: z.string().email().optional().or(z.literal('')).optional(),
  customerAddress: z.string().optional(),
  paymentMethod: z.enum(['cash', 'upi', 'card', 'credit']).default('cash'),
  discountAmount: z.number().min(0).default(0),
  taxAmount: z.number().min(0).default(0),
  isGstBill: z.boolean().default(false),
  clientEventId: z.string().trim().min(8).max(120).optional(),
  items: z.array(saleItemSchema).min(1, 'Bill must have at least one line item'),
});

export type UpsertProductInput = z.infer<typeof upsertProductSchema>;
export type CreateSaleInput = z.infer<typeof createSaleSchema>;
