import { z } from 'zod';

const quantity = z.number().int().min(1).max(2_147_483_647).nullable().optional();
const date = z.string().datetime({ offset: true }).nullable().optional();
const percent = (min: number, max: number) => z.number().min(min).max(max).multipleOf(0.01);
const fields = z.object({
  title: z.string().trim().min(1).max(120),
  productId: z.string().trim().min(1).max(128).nullable().optional(),
  minQuantity: quantity,
  freeQuantity: quantity,
  discountPercent: percent(0.01, 50).nullable().optional(),
  earlyPayDays: z.number().int().min(1).max(90).nullable().optional(),
  isActive: z.boolean().optional(),
  validFrom: date,
  validUntil: date,
}).strict();

export const patchSchemeSchema = fields.partial().refine((input) => Object.keys(input).length > 0, 'Enter a scheme change');
export const createSchemeSchema = fields.extend({
  schemeType: z.enum(['quantity_free', 'percentage_discount', 'cash_discount']),
}).superRefine((input, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (input.validFrom && input.validUntil && Date.parse(input.validFrom) > Date.parse(input.validUntil)) issue('End date must follow the start date');
  if (input.schemeType === 'quantity_free' && (!input.productId || !input.minQuantity || !input.freeQuantity)) {
    issue('Select a product and enter both quantities in base pieces');
  }
  if (input.schemeType === 'percentage_discount' && !input.discountPercent) issue('Enter a discount between 0.01% and 50%');
  if (input.schemeType === 'cash_discount' &&
      (input.productId || !input.discountPercent || input.discountPercent > 25 || !input.earlyPayDays)) {
    issue('Early payment requires an order-wide discount up to 25% and 1 to 90 days');
  }
});

export const toggleSchema = z.object({ enabled: z.boolean() }).strict();
export const cashDiscountSchema = z.object({
  cashDiscountPercent: percent(0, 25), cashDiscountDays: z.number().int().min(0).max(90),
}).strict();

export type SchemeInput = z.infer<typeof createSchemeSchema>;
export type SchemePatch = z.infer<typeof patchSchemeSchema>;
