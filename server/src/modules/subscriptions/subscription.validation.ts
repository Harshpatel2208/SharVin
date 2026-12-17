import { z } from 'zod';

const paidPackage = z.enum(['retailer_full_pos', 'wholesaler_pro']);
const months = z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(12)]);

export const checkoutSchema = z.object({
  packageCode: paidPackage, billingMonths: months.default(1), simulatePayment: z.boolean().optional(),
}).strict();

export const webhookSchema = z.object({
  eventId: z.string().min(1).max(160),
  tenantId: z.string().min(1).max(160),
  packageCode: paidPackage,
  billingMonths: months,
  amountPaid: z.number().positive().max(100_000).multipleOf(0.01),
  paymentReference: z.string().min(1).max(160),
}).strict();

export type CheckoutInput = z.infer<typeof checkoutSchema>;
export type SubscriptionPayment = z.infer<typeof webhookSchema>;

const razorpayNotes = z.object({
  tenantId: z.string().min(1).max(160),
  packageCode: paidPackage,
  billingMonths: z.union([months, z.string().regex(/^(1|3|6|12)$/)]).optional(),
  quoteId: z.string().uuid().optional(),
});

export const razorpayWebhookSchema = z.object({
  event: z.string(),
  payload: z.object({
    payment: z.object({ entity: z.object({
      id: z.unknown().optional(), amount: z.unknown().optional(), currency: z.unknown().optional(),
      notes: z.unknown().optional(), status: z.unknown().optional(), captured: z.unknown().optional(),
    }) }),
    payment_link: z.object({ entity: z.object({ notes: z.unknown().optional(), status: z.literal('paid').optional() }) }).optional(),
  }),
});

export const razorpaySubscriptionCharge = z.object({
  id: z.string().min(1).max(160), amount: z.number().int().positive().max(10_000_000),
  currency: z.literal('INR'), status: z.literal('captured').optional(), captured: z.literal(true).optional(),
});

export function readRazorpayNotes(body: z.infer<typeof razorpayWebhookSchema>) {
  const { payment, payment_link: link } = body.payload;
  const linkNotes = body.event === 'payment_link.paid' && razorpayNotes.safeParse(link?.entity.notes);
  return linkNotes && linkNotes.success ? linkNotes : razorpayNotes.safeParse(payment.entity.notes);
}

/** UTF-8 JSON with these six fields in this order, without whitespace. */
export function canonicalSubscriptionPayment(payment: SubscriptionPayment) {
  const { eventId, tenantId, packageCode, billingMonths, amountPaid, paymentReference } = payment;
  return JSON.stringify({ eventId, tenantId, packageCode, billingMonths, amountPaid, paymentReference });
}
