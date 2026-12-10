import { z } from 'zod';

export const maxStockQuantity = 2_147_483_647;
const money = z.number().finite().min(0).max(99_999_999.99);
export const productIdSchema = z.string().trim().min(1).max(128);
export const barcodeSchema = z.string().trim().min(1).max(128);
export const unitTiersSchema = z.array(z.object({
  tierName: z.string().trim().min(1).max(60),
  tierLevel: z.number().int().min(0).max(20),
  conversionFactor: z.number().int().min(1).max(maxStockQuantity),
  isBaseUnit: z.boolean(),
  barcode: barcodeSchema.nullable().optional(),
  wholesalePrice: money.nullable().optional(),
  retailPrice: money.nullable().optional(),
})).min(1).max(20).superRefine((tiers, ctx) => {
  const bases = tiers.filter((tier) => tier.isBaseUnit);
  if (bases.length !== 1 || bases[0].conversionFactor !== 1 || bases[0].tierLevel !== 0 ||
      tiers.some((tier) => !tier.isBaseUnit && (tier.conversionFactor <= 1 || tier.tierLevel === 0))) {
    ctx.addIssue({ code: 'custom', message: 'Set exactly one base unit at level 0 with factor 1. All packs must contain at least two base units.' });
  }
  if (new Set(tiers.map((tier) => tier.tierName.toLowerCase())).size !== tiers.length) {
    ctx.addIssue({ code: 'custom', message: 'Packing unit names must be distinct.' });
  }
  const barcodes = tiers.flatMap((tier) => tier.barcode ? [tier.barcode] : []);
  if (new Set(barcodes).size !== barcodes.length) {
    ctx.addIssue({ code: 'custom', message: 'Each packing barcode must be distinct.' });
  }
});

const expiryDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD for expiry').refine((value) => {
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}, 'Enter a valid expiry date');
export const stockBatchSchema = z.object({
  productId: productIdSchema, batchNumber: z.string().trim().min(1).max(100),
  quantity: z.number().int().min(1).max(maxStockQuantity),
  expiryDate: expiryDate.nullable().optional(),
  costPrice: money.nullable().optional(), mrp: money.nullable().optional(),
  unitTierId: z.string().uuid().optional(), sourceOrderId: productIdSchema.optional(),
});
export type UnitTierInput = z.infer<typeof unitTiersSchema>[number];
export type StockBatchInput = z.infer<typeof stockBatchSchema>;
