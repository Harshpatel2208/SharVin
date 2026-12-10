import { ReturnBucketReason, ReturnBucketStatus } from '@prisma/client';
import { z } from 'zod';

const id = z.string().trim().min(1).max(128);
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const itemIds = z.array(id).min(1).max(200).refine((values) => new Set(values).size === values.length, 'Choose distinct return items');
export const returnItemSchema = z.object({
  wholesalerId: id, productId: id, orderId: id.optional(), batchId: id.optional(),
  batchNumber: z.string().trim().max(100).optional(), expiryDate: z.string().date().optional(),
  quantityBaseUnits: z.number().int().min(1).max(1_000_000),
  unitPrice: z.number().min(0).max(99_999_999.99).multipleOf(0.01),
  reason: z.nativeEnum(ReturnBucketReason), proofImageUrl: z.string().url().max(2048).optional(),
  batchMonth: month.optional(),
}).strict().refine((value) => !value.proofImageUrl || /^https?:\/\//i.test(value.proofImageUrl), 'Proof image must use HTTP or HTTPS');
export const bucketQuerySchema = z.object({ partnerId: id.optional(), batchMonth: month.optional(), status: z.nativeEnum(ReturnBucketStatus).optional() });
export const bucketStatusSchema = z.object({ itemIds, status: z.enum(['pickup_scheduled', 'picked_up', 'rejected']) }).strict();
export const bucketSettleSchema = z.object({
  retailerId: id, itemIds, notes: z.string().trim().max(500).optional(), idempotencyKey: z.string().trim().min(8).max(128),
}).strict();

export function returnMonth(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).formatToParts(date)
    .filter((part) => part.type === 'year' || part.type === 'month').map((part) => part.value).join('-');
}
