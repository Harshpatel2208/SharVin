import { z } from 'zod';
import { updateCartItemSchema } from '../cart/cart.validation';

export const syncEventSchema = z.object({
  clientEventId: z.string().trim().min(8).max(100),
  eventType: z.enum(['pos_sale', 'cart_add_item', 'cart_update_qty', 'stock_adjust']),
  clientTimestamp: z.iso.datetime(),
  payload: z.record(z.string(), z.unknown()),
}).strict();
export const syncBatchSchema = z.object({
  deviceId: z.string().trim().min(3).max(120),
  events: z.array(syncEventSchema).min(1).max(50),
}).strict();

export const syncCartUpdateSchema = updateCartItemSchema.extend({ orderItemId: z.string().uuid() }).strict();
export const stockAdjustSchema = z.object({
  productId: z.string().uuid(), deltaBaseUnits: z.number().int().min(-100_000).max(100_000).refine((qty) => qty !== 0, 'Stock change cannot be zero'),
  reason: z.string().trim().max(500).optional(),
}).strict();

export type SyncBatch = z.infer<typeof syncBatchSchema>;
export type SyncEvent = z.infer<typeof syncEventSchema>;
