import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';

const placeholder = /^(?:change[_ -]?(?:me|this)|your[_ -]|replace[_ -]|example[_ -])/i;
const strong = (value: string | undefined, length: number) =>
  Boolean(value && value.trim().length >= length && !placeholder.test(value.trim()));

export function validateProductionEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  const issues: string[] = [];
  if (!env.DATABASE_URL?.trim()) issues.push('DATABASE_URL is required');
  if (!strong(env.JWT_SECRET, 32)) issues.push('JWT_SECRET requires a non-placeholder secret of at least 32 characters');
  if (!strong(env.OTP_SALT, 16) || env.OTP_SALT?.trim() === 'sharvin_otp_salt_v1') {
    issues.push('OTP_SALT requires a non-default secret of at least 16 characters');
  }
  const origin = env.FRONTEND_URL;
  try {
    const url = new URL(origin ?? '');
    if (url.protocol !== 'https:' || url.origin !== origin) throw new Error();
  } catch { issues.push('FRONTEND_URL must be an exact HTTPS origin without a trailing slash'); }

  function invoiceKey(name: 'INVOICE_PRIVATE_KEY' | 'INVOICE_PUBLIC_KEY'): KeyObject | undefined {
    try {
      const pem = env[name]?.trim().replace(/\\n/g, '\n');
      if (!pem || (name === 'INVOICE_PUBLIC_KEY' && !pem.startsWith('-----BEGIN PUBLIC KEY-----'))) throw new Error();
      const key = name === 'INVOICE_PRIVATE_KEY' ? createPrivateKey(pem) : createPublicKey(pem);
      if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error();
      return key;
    } catch { issues.push(`${name} must contain a valid ECDSA P-256 PEM key`); }
  }
  const privateKey = invoiceKey('INVOICE_PRIVATE_KEY');
  const publicKey = invoiceKey('INVOICE_PUBLIC_KEY');
  if (privateKey && publicKey && !createPublicKey(privateKey).equals(publicKey)) {
    issues.push('INVOICE_PUBLIC_KEY must match INVOICE_PRIVATE_KEY');
  }

  const canonical = env.SUBSCRIPTION_WEBHOOK_SECRET?.trim();
  const razorpay = env.RAZORPAY_WEBHOOK_SECRET?.trim();
  if (!canonical && !razorpay) issues.push('SUBSCRIPTION_WEBHOOK_SECRET or RAZORPAY_WEBHOOK_SECRET is required');
  if (canonical && !strong(canonical, 16)) issues.push('SUBSCRIPTION_WEBHOOK_SECRET requires at least 16 non-placeholder characters');
  if (razorpay && !strong(razorpay, 16)) issues.push('RAZORPAY_WEBHOOK_SECRET requires at least 16 non-placeholder characters');
  if (Boolean(env.RAZORPAY_KEY_ID?.trim()) !== Boolean(env.RAZORPAY_KEY_SECRET?.trim())) {
    issues.push('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be configured together');
  }
  if (issues.length) throw new Error(`Invalid production environment:\n- ${issues.join('\n- ')}`);
}
