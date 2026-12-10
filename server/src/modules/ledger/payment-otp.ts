import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getJwtSecret } from '../../config/security';

export type PaymentOtpData = {
  otp: string; attempts: number; notes?: string; settlementCycle?: '7_days' | '15_days' | 'on_demand';
};

function secret() {
  const configured = process.env.OTP_SALT?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === 'production') throw new Error('OTP_SALT is required for offline payments');
  return getJwtSecret();
}

function encryptionKey() {
  return createHmac('sha256', secret()).update('sharvin:offline-payment:aes:v1').digest();
}

export function hashPaymentOtp(paymentId: string, otp: string) {
  return createHmac('sha256', secret()).update(`${paymentId}:${otp}`).digest('hex');
}

export function matchesPaymentOtp(paymentId: string, otp: string, stored: string | null) {
  if (!stored || !/^[a-f0-9]{64}$/.test(stored)) return false;
  return timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(hashPaymentOtp(paymentId, otp), 'hex'));
}

export function encryptPaymentOtp(paymentId: string, issuer: string, data: PaymentOtpData) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(JSON.stringify([paymentId, issuer])));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.');
}

export function decryptPaymentOtp(paymentId: string, issuer: string, payload: string): PaymentOtpData {
  const [iv, tag, encrypted] = payload.split('.').map((part) => Buffer.from(part, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv);
  decipher.setAAD(Buffer.from(JSON.stringify([paymentId, issuer])));
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')) as PaymentOtpData;
}
