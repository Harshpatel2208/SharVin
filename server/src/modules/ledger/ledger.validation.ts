import { z } from 'zod';

export const recordPaymentSchema = z.object({
  partnerId: z.string().min(1, 'Partner ID is required'),
  amount: z.number().positive('Payment amount must be greater than zero'),
  idempotencyKey: z.string().trim().min(8).max(128),
  paymentMethod: z.enum(['cash', 'bank_transfer', 'upi', 'cheque'] as const),
  paymentReferenceNumber: z.string().optional(),
  settlementCycle: z.enum(['7_days', '15_days', 'on_demand']).optional(),
  orderId: z.string().optional(),
  notes: z.string().optional(),
  collectedByDriverId: z.string().optional(),
});

export const splitSettlementSchema = z.object({
  totalOrderAmount: z.number().positive(),
  cashPaid: z.number().nonnegative(),
  idempotencyKey: z.string().trim().min(8).max(128),
  partnerId: z.string().optional(),
  notes: z.string().max(1000).optional(),
  driverId: z.string().optional(),
});

export const postOrderSchema = z.object({
  orderId: z.string().min(1, 'Order ID is required'),
  notes: z.string().optional(),
});

export const updateCreditTermsSchema = z.object({
  partnerId: z.string().min(1, 'Partner ID is required'),
  creditLimit: z.number().min(0, 'Credit limit must be at least 0'),
  paymentTermDays: z.number().int().min(1, 'Payment terms must be at least 1 day').max(180, 'Payment terms cannot exceed 180 days'),
  overduePolicy: z.enum(['auto_block', 'soft_warning_approval', 'reminder_only']).optional(),
  cashDiscountPercent: z.number().min(0).max(25).multipleOf(0.01).nullable().optional(),
  cashDiscountDays: z.number().int().min(0).max(90).nullable().optional(),
});

export const offlinePaymentSchema = recordPaymentSchema.pick({
  partnerId: true, idempotencyKey: true, settlementCycle: true,
}).extend({
  amount: z.number().positive().max(9_999_999_999.99).multipleOf(0.01),
  orderId: z.string().uuid().optional(),
  paymentMethod: z.enum(['cash', 'cheque']),
  windowHours: z.union([z.literal(24), z.literal(48)]).default(48),
  paymentReferenceNumber: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(1000).optional(),
  collectedByType: z.enum(['driver', 'sales_person']).optional(),
}).strict();

export const verifyPaymentSchema = z.object({
  otp: z.string().regex(/^\d{6}$/),
  settlementCycle: z.enum(['7_days', '15_days', 'on_demand']).optional(),
}).strict();

export const rejectPaymentSchema = z.object({ reason: z.string().trim().min(3).max(1000) }).strict();
export type OfflinePaymentInput = z.infer<typeof offlinePaymentSchema>;

export const creditOverrideSchema = z.object({
  orderId: z.string().min(1, 'Order ID is required'),
  reason: z.string().min(3, 'Override reason must be at least 3 characters'),
});

export const demandPaymentSchema = z.object({
  orderId: z.string().min(1, 'Order ID is required'),
  notes: z.string().optional(),
});


export const payoutDetailsSchema = z.object({
  bankAccountName: z.string().trim().min(2).max(120).nullable(),
  bankAccountNumber: z.string().trim().regex(/^\d{9,18}$/).nullable(),
  bankIfsc: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/).nullable(),
  bankName: z.string().trim().min(2).max(120).nullable(),
  bankBranch: z.string().trim().min(2).max(120).nullable(),
  upiId: z.string().trim().regex(/^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/).nullable(),
}).strict().refine((data) => ![data.bankAccountName, data.bankAccountNumber, data.bankIfsc, data.bankName, data.bankBranch].some(Boolean)
  || !!(data.bankAccountName && data.bankAccountNumber && data.bankIfsc), { message: 'Enter account holder, account number, and IFSC together.' });

export const directSettlementSchema = recordPaymentSchema.pick({ partnerId: true, idempotencyKey: true, settlementCycle: true }).extend({
  orderId: z.string().uuid().optional(),
  amount: offlinePaymentSchema.shape.amount,
  paymentMethod: z.enum(['upi', 'neft', 'rtgs', 'cheque']),
  paymentReferenceNumber: z.string().trim().regex(/^[a-zA-Z0-9]{6,80}$/).toUpperCase(),
  notes: z.string().trim().max(1000).optional(),
}).strict();
export type DirectSettlementInput = z.infer<typeof directSettlementSchema>;
