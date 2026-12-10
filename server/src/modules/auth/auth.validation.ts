import { z } from 'zod';

export const emailChangeRequestSchema = z.object({
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
}).strict();
export const emailChangeVerifySchema = emailChangeRequestSchema.extend({
  otp: z.string().regex(/^\d{6}$/, 'Enter the 6-digit verification code'),
});

const optionalGstin = z.string().trim().toUpperCase().regex(/^(?:[A-Z0-9]{15})?$/, 'GSTIN must contain exactly 15 alphanumeric characters');

export const registerSchema = z.object({
  fullName: z.string().trim().min(2, 'Full name must be at least 2 characters').max(120),
  phoneNumber: z.string().trim().regex(/^\d{10}$/, 'Phone number must contain exactly 10 digits'),
  email: z.preprocess(
    (value) => typeof value === 'string' && !value.trim() ? undefined : value,
    z.string().trim().email('Invalid email address').max(254).transform((value) => value.toLowerCase()).optional(),
  ),
  password: z.string()
    .min(8, 'Password must contain at least 8 characters')
    .max(72, 'Password must not exceed 72 characters')
    .regex(/[A-Za-z]/, 'Password must include a letter')
    .regex(/\d/, 'Password must include a number')
    .refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'Password must not exceed 72 UTF-8 bytes'),
  userType: z.enum(['retailer', 'wholesaler']).optional(),
  businessTier: z.enum(['factory', 'distributor', 'wholesaler', 'retailer']).optional(),
  businessName: z.string().trim().min(2, 'Business name must be at least 2 characters').max(160),
  // Profile specific fields
  gstNumber: optionalGstin.optional(),
  storeSize: z.enum(['small', 'medium', 'large']).optional(), // For retailer
  businessCategory: z.string().optional(),
}).refine((input) => input.businessTier || input.userType, { path: ['businessTier'], message: 'Select a business tier' });

export const updateBusinessProfileSchema = z.object({
  tradeName: z.string().trim().min(2).max(160).optional(),
  gstin: optionalGstin.nullable().optional(),
  whatsappNumber: z.string().trim().regex(/^(?:\d{10})?$/, 'Enter a 10-digit WhatsApp number').nullable().optional(),
  schemesEnabled: z.boolean().optional(),
  deliveryRadiusKm: z.number().int().min(0).max(500).nullable().optional(),
  address: z.object({
    addressLine1: z.string().trim().max(240).optional(),
    addressLine2: z.string().trim().max(240).nullable().optional(),
    city: z.string().trim().max(120).optional(),
    state: z.string().trim().max(120).optional(),
    postalCode: z.string().trim().max(16).optional(),
  }).nullable().optional(),
});

export type UpdateBusinessProfileInput = z.infer<typeof updateBusinessProfileSchema>;

export const loginSchema = z.object({
  identifier: z.string().trim().min(3, 'Please provide phone number or email').max(254),
  password: z.string().min(1, 'Password is required').max(72),
});

export const verifyEmailSchema = z.object({
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  otp: z.string().regex(/^\d{6}$/, 'Enter the 6-digit verification code'),
});

export const resendEmailOtpSchema = z.object({
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
});

export const verifyOwnerPinSchema = z.object({
  pin: z.string().length(4, 'PIN must be exactly 4 digits').regex(/^\d{4}$/, 'PIN must contain only numbers'),
});

export const updateOwnerPinSchema = z.object({
  currentPin: z.string().length(4, 'Current PIN must be 4 digits'),
  newPin: z.string().length(4, 'New PIN must be 4 digits').regex(/^\d{4}$/, 'New PIN must contain only numbers'),
});

export const createSubAccountSchema = z.object({
  fullName: z.string().min(2, 'Staff name must be at least 2 characters'),
  phoneNumber: z.string().min(10, 'Phone number must be at least 10 digits').max(15),
  email: z.string().email().max(254).optional(),
  roleName: z.enum(['cashier', 'retailer_manager', 'wholesaler_manager', 'godown_manager', 'field_agent']),
  password: z.string().min(12).max(72).optional(),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type VerifyOwnerPinInput = z.infer<typeof verifyOwnerPinSchema>;
export type UpdateOwnerPinInput = z.infer<typeof updateOwnerPinSchema>;
export type CreateSubAccountInput = z.infer<typeof createSubAccountSchema>;

