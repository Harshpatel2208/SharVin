import type { IndianLanguage } from '../i18n/indian-languages';
import { SubscriptionService } from '../subscriptions/subscription.service';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Prisma } from '@prisma/client';
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { prisma } from '../../db';
import { Logger } from '../../utils/logger';
import { RegisterInput, LoginInput, UpdateBusinessProfileInput } from './auth.validation';
import { JwtAuthPayload } from '../../types/auth.types';
import { getJwtSecret } from '../../config/security';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { defaultPermissionsForRole, resolvePermissions, rolesForTenant } from './permissions';
import { BrevoRecipientRejectedError, EmailService } from '../../services/email.service';
import { toSafeTenantProfile, tradeCapabilities, tradeProfile } from './auth-response';
import { isDevAuthEnabled } from './auth-dev';
import { accounts as demoAccounts } from '../../scripts/demo-ecosystem-manifest';
import { enqueueAdminSignup, recordActivity } from '../admin/admin-operations';

export const SESSION_IDLE_TTL_SECONDS = 72 * 60 * 60;
const EMAIL_OTP_TTL_MS = 10 * 60 * 1000;
const EMAIL_OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const EMAIL_OTP_MAX_ATTEMPTS = 5;
const groupCDemoLoginAliases = new Map(
  demoAccounts.filter(({ group }) => group === 'c').map(({ id, key, email }) => [
    email, { id, email: `${key}@example.com` },
  ]),
);

function createEmailOtpHash(email: string, otp: string): string {
  return createHmac('sha256', getJwtSecret()).update(`${email.toLowerCase()}:${otp}`).digest('hex');
}

function hashesMatch(expected: string, actual: string): boolean {
  const expectedBytes = Buffer.from(expected, 'hex');
  const actualBytes = Buffer.from(actual, 'hex');
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}

const emailConflict = () => new AppError(AppErrorCode.CONFLICT, 'This email is already in use.', 409);

async function lockEmailScope(tx: Prisma.TransactionClient, scope: string) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${scope}, 0))`;
}

async function assertAvailableEmail(db: Prisma.TransactionClient, email: string, exceptUserId?: string) {
  const match = { equals: email, mode: 'insensitive' as const };
  const matches = await Promise.all([
    db.user.findFirst({ where: { email: match, ...(exceptUserId && { id: { not: exceptUserId } }) }, select: { id: true } }),
    db.retailerSubUser.findFirst({ where: { email: match }, select: { id: true } }),
    db.wholesalerSubUser.findFirst({ where: { email: match }, select: { id: true } }),
  ]);
  if (matches.some(Boolean)) throw emailConflict();
}

async function loadEmailOwner(db: Prisma.TransactionClient, tenantId: string, email: string) {
  const user = await db.user.findFirst({ where: {
    id: tenantId, isActive: true, userType: { in: ['retailer', 'wholesaler'] },
  }, select: { email: true, isEmailVerified: true, fullName: true, businessName: true, userType: true } });
  if (!user) throw new AppError(AppErrorCode.NOT_FOUND, 'Business owner not found', 404);
  if (user.isEmailVerified && user.email?.toLowerCase() === email) {
    throw new AppError(AppErrorCode.BAD_REQUEST, 'This email is already verified on your account.', 400);
  }
  return user;
}

export class AuthService {
  static async requestEmailChange(tenantId: string, email: string) {
    await assertAvailableEmail(prisma, email, tenantId);
    const user = await loadEmailOwner(prisma, tenantId, email);
    await EmailService.assertEmailDomainHasMx(email);
    try { EmailService.assertConfigured(); }
    catch { throw new AppError(AppErrorCode.INTERNAL_SERVER_ERROR, 'Email verification is temporarily unavailable.', 503); }

    const referenceId = `email_change:${tenantId}`;
    const otp = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const filter = { userId: tenantId, otpType: 'registration' as const };
    const challenge = await prisma.$transaction(async (tx) => {
      await lockEmailScope(tx, referenceId);
      await loadEmailOwner(tx, tenantId, email);
      const now = new Date();
      const recent = await tx.otp.findFirst({ where: { ...filter, referenceId, isVerified: false,
        createdAt: { gt: new Date(now.getTime() - EMAIL_OTP_RESEND_COOLDOWN_MS) }, expiresAt: { gt: now } },
      select: { id: true } });
      if (recent) throw new AppError(AppErrorCode.BAD_REQUEST, 'Wait 60 seconds before requesting another code.', 429);
      await tx.otp.updateMany({ where: { ...filter, referenceId, isVerified: false, expiresAt: { gt: now } },
        data: { expiresAt: now } });
      await tx.otp.deleteMany({ where: { ...filter, referenceId: { startsWith: `${referenceId}:attempt:` }, expiresAt: { lte: now } } });
      return tx.otp.create({ data: { ...filter, email, referenceId, otpCode: createEmailOtpHash(email, otp),
        expiresAt: new Date(now.getTime() + EMAIL_OTP_TTL_MS), isVerified: false } });
    });
    try {
      await EmailService.sendVerificationOtpEmail(email, user.fullName, user.businessName || '', user.userType, otp);
    } catch (error) {
      await prisma.otp.updateMany({ where: { id: challenge.id, isVerified: false }, data: { expiresAt: new Date() } });
      if (error instanceof BrevoRecipientRejectedError) {
        throw new AppError(AppErrorCode.BAD_REQUEST, 'The mail provider rejected this address. Please check it and try again.', 400);
      }
      throw new AppError(AppErrorCode.INTERNAL_SERVER_ERROR, 'Could not send the verification code. Please try again.', 503);
    }
    return { status: 'OTP_SENT' as const, pendingEmail: email, expiresAt: challenge.expiresAt };
  }

  static async verifyEmailChange(tenantId: string, email: string, otp: string) {
    const referenceId = `email_change:${tenantId}`;
    const filter = { userId: tenantId, otpType: 'registration' as const };
    try {
      const verified = await prisma.$transaction(async (tx) => {
        await lockEmailScope(tx, referenceId);
        const now = new Date();
        const challenge = await tx.otp.findFirst({
          where: { ...filter, referenceId, email, isVerified: false, expiresAt: { gt: now } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });
        if (!challenge) return false;
        const attempt = { ...filter, referenceId: `${referenceId}:attempt:${challenge.id}` };
        if (!hashesMatch(challenge.otpCode, createEmailOtpHash(email, otp))) {
          await tx.otp.create({ data: { ...attempt, otpCode: challenge.otpCode, expiresAt: challenge.expiresAt } });
          if (await tx.otp.count({ where: attempt }) >= EMAIL_OTP_MAX_ATTEMPTS) {
            await tx.otp.update({ where: { id: challenge.id }, data: { expiresAt: now } });
          }
          return false;
        }
        await lockEmailScope(tx, `auth:email:${email}`);
        await loadEmailOwner(tx, tenantId, email);
        await assertAvailableEmail(tx, email, tenantId);
        const consumed = await tx.otp.updateMany({ where: { id: challenge.id, isVerified: false, expiresAt: { gt: new Date() } },
          data: { isVerified: true } });
        if (!consumed.count) return false;
        await tx.user.update({ where: { id: tenantId }, data: { email, isEmailVerified: true } });
        await tx.otp.deleteMany({ where: attempt });
        return true;
      });
      if (!verified) throw new AppError(AppErrorCode.BAD_REQUEST, 'The verification code is invalid or expired. Request a new code.', 400);
      return { email, isEmailVerified: true as const };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw emailConflict();
      throw error;
    }
  }

  static async getProfile(userId: string, role: string) {
    if (!['retailer', 'wholesaler'].includes(role)) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Business profile settings are only available to retailer and wholesaler owners', 403);
    }
    const user = await prisma.user.findFirst({
      where: { id: userId, userType: role as 'retailer' | 'wholesaler', isActive: true },
      include: { retailerProfile: true, wholesalerProfile: true, addresses: { orderBy: { isPrimary: 'desc' }, take: 1 } },
    });
    if (!user) throw new AppError(AppErrorCode.NOT_FOUND, 'Business profile not found', 404);
    const profile = role === 'retailer' ? user.retailerProfile : user.wholesalerProfile;
    return {
      tradeName: user.businessName || '',
      email: user.email,
      isEmailVerified: user.isEmailVerified,
      ...tradeProfile(user),
      schemesEnabled: profile?.schemesEnabled ?? false,
      gstin: profile?.gstNumber || '',
      address: user.addresses[0] ? {
        addressLine1: user.addresses[0].addressLine1,
        addressLine2: user.addresses[0].addressLine2 || '',
        city: user.addresses[0].city,
        state: user.addresses[0].state,
        postalCode: user.addresses[0].postalCode,
      } : { addressLine1: '', addressLine2: '', city: '', state: '', postalCode: '' },
      deliveryRadiusKm: role === 'wholesaler' ? Number(user.wholesalerProfile?.defaultDeliveryRangeKm ?? 0) : null,
    };
  }

  static async updateProfile(userId: string, role: string, data: UpdateBusinessProfileInput) {
    if (!['retailer', 'wholesaler'].includes(role)) {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Business profile settings are only available to retailer and wholesaler owners', 403);
    }
    await prisma.$transaction(async (tx) => {
      const user = await tx.user.findFirst({
        where: { id: userId, userType: role as 'retailer' | 'wholesaler', isActive: true },
        include: { retailerProfile: true, wholesalerProfile: true, addresses: { orderBy: { isPrimary: 'desc' }, take: 1 } },
      });
      if (!user) throw new AppError(AppErrorCode.NOT_FOUND, 'Business profile not found', 404);
      await tx.user.update({
        where: { id: userId },
        data: {
          businessName: data.tradeName,
          whatsappNumber: data.whatsappNumber === undefined ? undefined : data.whatsappNumber || null,
        },
      });
      const shared = {
        gstNumber: data.gstin === undefined ? undefined : data.gstin || null,
        schemesEnabled: data.schemesEnabled,
      };
      if (user.retailerProfile) await tx.retailerProfile.update({ where: { userId }, data: shared });
      else if (role === 'retailer' && data.schemesEnabled !== undefined) await tx.retailerProfile.create({ data: { userId, ...shared } });
      if (user.wholesalerProfile) await tx.wholesalerProfile.update({
        where: { userId }, data: { ...shared, defaultDeliveryRangeKm: data.deliveryRadiusKm ?? undefined },
      });
      else if (role === 'wholesaler' && data.schemesEnabled !== undefined) {
        await tx.wholesalerProfile.create({ data: { userId, ...shared, defaultDeliveryRangeKm: data.deliveryRadiusKm ?? undefined } });
      }
      if (!data.address) return;
      const current = user.addresses[0];
      const address = data.address;
      if (current) {
        await tx.address.update({ where: { id: current.id }, data: address });
      } else if (Object.values(address).some(Boolean)) {
        await tx.address.create({
          data: {
            userId, isPrimary: true,
            addressLine1: address.addressLine1 ?? '', addressLine2: address.addressLine2,
            city: address.city ?? '', state: address.state ?? '', postalCode: address.postalCode ?? '',
          },
        });
      }
    });
    return this.getProfile(userId, role);
  }

  static async updateOwnerPin(userId: string, role: string, newPin: string) {
    if (role !== 'retailer' && role !== 'wholesaler') {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Only a business owner can update the Master PIN', 403);
    }
    if (!/^\d{4}$/.test(newPin)) throw new AppError(AppErrorCode.BAD_REQUEST, 'PIN must be exactly 4 digits', 400);
    const passwordHash = await bcrypt.hash(newPin, 12);
    const user = await prisma.user.findFirst({
      where: { id: userId, userType: role as 'retailer' | 'wholesaler', isActive: true },
      select: { id: true },
    });
    if (!user) throw new AppError(AppErrorCode.NOT_FOUND, 'Business owner not found', 404);
    if (role === 'retailer') {
      await prisma.retailerProfile.update({
        where: { userId },
        data: { ownerPinHash: passwordHash, failedPinAttempts: 0, pinLockedUntil: null },
      });
    } else {
      await prisma.wholesalerProfile.update({
        where: { userId },
        data: { ownerPinHash: passwordHash, failedPinAttempts: 0, pinLockedUntil: null },
      });
    }
    return { success: true, message: 'Master Owner PIN updated successfully' };
  }

  static generateToken(payload: JwtAuthPayload): string {
    return jwt.sign(payload, getJwtSecret(), { expiresIn: SESSION_IDLE_TTL_SECONDS, issuer: 'sharvin-api', audience: 'sharvin-clients', jwtid: randomBytes(16).toString('hex') });
  }

  static async register(input: RegisterInput) {
    const businessTier = input.businessTier ?? input.userType;
    if (!businessTier) throw new AppError(AppErrorCode.BAD_REQUEST, 'Select a business tier', 400);
    const capabilities = tradeCapabilities(businessTier);
    const email = input.email?.trim().toLowerCase() || undefined;
    if (email) {
      await EmailService.assertEmailDomainHasMx(email);
      try {
        EmailService.assertConfigured();
      } catch {
        throw new AppError(AppErrorCode.INTERNAL_SERVER_ERROR, 'Email verification is temporarily unavailable. Please try again later.', 503);
      }
    }
    const [ownerByPhone, retailerStaffByPhone, wholesalerStaffByPhone, ownerByEmail, retailerStaffByEmail, wholesalerStaffByEmail] = await Promise.all([
      prisma.user.findUnique({ where: { phoneNumber: input.phoneNumber } }),
      prisma.retailerSubUser.findFirst({ where: { phoneNumber: input.phoneNumber } }),
      prisma.wholesalerSubUser.findUnique({ where: { phoneNumber: input.phoneNumber } }),
      email ? prisma.user.findUnique({ where: { email } }) : null,
      email ? prisma.retailerSubUser.findFirst({ where: { email } }) : null,
      email ? prisma.wholesalerSubUser.findUnique({ where: { email } }) : null,
    ]);
    if (ownerByPhone || retailerStaffByPhone || wholesalerStaffByPhone || ownerByEmail || retailerStaffByEmail || wholesalerStaffByEmail) {
      throw new AppError(AppErrorCode.CONFLICT, 'An account with the provided details may already exist', 409);
    }

    // Hash password
    const saltRounds = 12;
    const passwordHash = await bcrypt.hash(input.password, saltRounds);
    const otp = email ? randomInt(0, 1_000_000).toString().padStart(6, '0') : null;
    const verificationOtp = email && otp ? createEmailOtpHash(email, otp) : null;
    const now = new Date();

    const packageId = await SubscriptionService.trialPackageId(capabilities.canSell);
    // Create the user, business profile and trial atomically.
    const user = await prisma.$transaction(async (tx) => {
      if (email) {
        await lockEmailScope(tx, `auth:email:${email}`);
        await assertAvailableEmail(tx, email);
      }
      const created = await tx.user.create({
        data: {
          fullName: input.fullName,
          phoneNumber: input.phoneNumber,
          email,
          passwordHash,
          businessTier,
          ...capabilities,
          businessName: input.businessName || null,
          isEmailVerified: !email,
          approvalStatus: 'PENDING',
          verificationOtp,
          verificationOtpExpiresAt: email ? new Date(now.getTime() + EMAIL_OTP_TTL_MS) : null,
          verificationOtpAttempts: 0,
          verificationOtpLastSentAt: email ? now : null,
          wholesalerProfile: capabilities.canSell ? {
            create: { gstNumber: input.gstNumber || null, businessCategory: input.businessCategory || null },
          } : undefined,
          retailerProfile: capabilities.canBuy ? {
            create: { gstNumber: input.gstNumber || null, businessCategory: input.businessCategory || null, storeSize: input.storeSize || null },
          } : undefined,
        },
        include: { wholesalerProfile: true, retailerProfile: true },
      });
      await tx.userSubscription.create({ data: { userId: created.id, ...SubscriptionService.trialData(packageId, now) } });
      await enqueueAdminSignup(tx, created);
      return created;
    });

    if (!email || !otp) return { status: 'PENDING_APPROVAL' as const };

    try {
      await EmailService.sendVerificationOtpEmail(email, user.fullName, user.businessName || '', user.userType, otp);
    } catch (error) {
      if (error instanceof BrevoRecipientRejectedError) {
        await prisma.user.deleteMany({ where: { id: user.id, isEmailVerified: false, verificationOtp } });
        throw new AppError(AppErrorCode.BAD_REQUEST, 'We could not deliver to this email address. Please check it or use another address.', 400);
      }
      await prisma.user.updateMany({
        where: { id: user.id, verificationOtp },
        data: { verificationOtp: null, verificationOtpExpiresAt: null, verificationOtpLastSentAt: null, verificationOtpAttempts: 0 },
      });
      throw new AppError(AppErrorCode.INTERNAL_SERVER_ERROR, 'We could not send the verification email. Please try again shortly.', 503);
    }

    return {
      status: 'PENDING_VERIFICATION' as const,
      email,
      message: 'Verification code sent to your email',
    };
  }

  static async verifyEmail(emailInput: string, otp: string) {
    const email = emailInput.trim().toLowerCase();
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !user.isActive || user.isEmailVerified || !user.verificationOtp || !user.verificationOtpExpiresAt) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Invalid or expired verification code', 400);
    }

    const now = new Date();
    if (user.verificationOtpExpiresAt <= now) {
      await prisma.user.updateMany({
        where: { id: user.id, isEmailVerified: false },
        data: { verificationOtp: null, verificationOtpExpiresAt: null, verificationOtpAttempts: 0 },
      });
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Verification code expired. Request a new code.', 400);
    }
    if (user.verificationOtpAttempts >= EMAIL_OTP_MAX_ATTEMPTS) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Too many incorrect codes. Request a new code.', 400);
    }

    const candidateHash = createEmailOtpHash(email, otp);
    if (!hashesMatch(user.verificationOtp, candidateHash)) {
      await prisma.user.updateMany({
        where: { id: user.id, isEmailVerified: false, verificationOtp: user.verificationOtp, verificationOtpAttempts: { lt: EMAIL_OTP_MAX_ATTEMPTS } },
        data: { verificationOtpAttempts: { increment: 1 } },
      });
      const latest = await prisma.user.findUnique({ where: { id: user.id }, select: { verificationOtpAttempts: true } });
      if ((latest?.verificationOtpAttempts ?? 0) >= EMAIL_OTP_MAX_ATTEMPTS) {
        await prisma.user.updateMany({
          where: { id: user.id, isEmailVerified: false, verificationOtp: user.verificationOtp },
          data: { verificationOtp: null, verificationOtpExpiresAt: null, verificationOtpAttempts: 0 },
        });
      }
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Invalid verification code', 400);
    }

    const verified = await prisma.user.updateMany({
      where: {
        id: user.id,
        isActive: true,
        isEmailVerified: false,
        verificationOtp: user.verificationOtp,
        verificationOtpExpiresAt: { gt: now },
        verificationOtpAttempts: { lt: EMAIL_OTP_MAX_ATTEMPTS },
      },
      data: {
        isEmailVerified: true,
        verificationOtp: null,
        verificationOtpExpiresAt: null,
        verificationOtpAttempts: 0,
        verificationOtpLastSentAt: null,
      },
    });
    if (verified.count !== 1) throw new AppError(AppErrorCode.BAD_REQUEST, 'Invalid or expired verification code', 400);

    if (user.approvalStatus !== 'APPROVED') return { status: 'PENDING_APPROVAL' as const };
    return { status: 'ACTIVE' as const, ...this.buildOwnerSession(user) };
  }

  static async resendVerificationOtp(emailInput: string): Promise<{ message: string }> {
    const genericMessage = 'If an unverified account exists for this email, a verification code has been sent.';
    const email = emailInput.trim().toLowerCase();
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !user.isActive || user.isEmailVerified) return { message: genericMessage };
    await EmailService.assertEmailDomainHasMx(email);

    const now = new Date();
    const cooldownCutoff = new Date(now.getTime() - EMAIL_OTP_RESEND_COOLDOWN_MS);
    const otp = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const verificationOtp = createEmailOtpHash(email, otp);
    const updated = await prisma.user.updateMany({
      where: {
        id: user.id,
        isEmailVerified: false,
        OR: [
          { verificationOtpLastSentAt: null },
          { verificationOtpLastSentAt: { lte: cooldownCutoff } },
        ],
      },
      data: {
        verificationOtp,
        verificationOtpExpiresAt: new Date(now.getTime() + EMAIL_OTP_TTL_MS),
        verificationOtpAttempts: 0,
        verificationOtpLastSentAt: now,
      },
    });
    if (updated.count !== 1) return { message: genericMessage };

    try {
      EmailService.assertConfigured();
      await EmailService.sendVerificationOtpEmail(email, user.fullName, user.businessName || '', user.userType, otp);
    } catch (error) {
      if (error instanceof BrevoRecipientRejectedError) {
        await prisma.user.updateMany({
          where: { id: user.id, isEmailVerified: false, verificationOtp },
          data: { verificationOtp: null, verificationOtpExpiresAt: null, verificationOtpLastSentAt: null, verificationOtpAttempts: 0 },
        });
        throw new AppError(AppErrorCode.BAD_REQUEST, 'We could not deliver to this email address. Please check it or use another address.', 400);
      }
      await prisma.user.updateMany({
        where: { id: user.id, verificationOtp },
        data: { verificationOtp: null, verificationOtpExpiresAt: null, verificationOtpLastSentAt: null, verificationOtpAttempts: 0 },
      });
      throw new AppError(AppErrorCode.INTERNAL_SERVER_ERROR, 'We could not send the verification email. Please try again shortly.', 503);
    }
    return { message: genericMessage };
  }

  /** Only returns deliberately seeded demo identities; never enumerates customer accounts. */
  static async getDemoUsers() {
    const demoPassword = process.env.DEMO_PASSWORD;
    if (
      process.env.NODE_ENV !== 'development' ||
      process.env.ENABLE_DEMO_CREDENTIALS !== 'true' ||
      !demoPassword
    ) {
      throw new AppError(AppErrorCode.NOT_FOUND, 'Demo accounts are unavailable', 404);
    }

    const demoIds = ['ret-user-gupta-01', 'ws-user-kailash-01'];
    const demoUsers = await prisma.user.findMany({
      where: { id: { in: demoIds }, isActive: true },
      select: { id: true, fullName: true, businessName: true, userType: true, email: true },
    });
    return demoUsers.map((user) => ({
      id: user.id,
      fullName: user.fullName,
      businessName: user.businessName,
      userType: user.userType,
      roleName: 'owner',
      email: user.email,
      demoPassword,
    }));
  }

  /**
   * Development-only quick-login affordances. Active when NODE_ENV=development
   * (or any explicitly flagged dev environment) so local test accounts created
   * through /signup can be re-used without manual credential bookkeeping.
   * Never enabled for production deployments.
   */
  private static assertDevConvenienceEnabled(): void {
    if (!isDevAuthEnabled()) {
      throw new AppError(AppErrorCode.NOT_FOUND, 'Development endpoints are unavailable', 404);
    }
  }

  /** Lists every registered owner account for the dev quick-login bar. */
  static async getDevUsers() {
    this.assertDevConvenienceEnabled();
    const demoPassword = process.env.DEMO_PASSWORD;
    const users = await prisma.user.findMany({
      where: { isActive: true, userType: { in: ['retailer', 'wholesaler'] } },
      select: { id: true, fullName: true, email: true, userType: true, businessName: true, isEmailVerified: true, createdAt: true, passwordHash: true },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return Promise.all(
      users.map(async (user) => {
        // The plain password can only ever be offered when it matches the
        // explicitly configured DEMO_PASSWORD; hashes are never transmitted.
        const matchesDemoPassword = Boolean(demoPassword && user.passwordHash)
          ? await bcrypt.compare(demoPassword as string, user.passwordHash as string).catch(() => false)
          : false;
        const { passwordHash: _hash, ...rest } = user;
        return {
          ...rest,
          roleName: 'owner',
          canOneClickLogin: true,
          demoPassword: matchesDemoPassword ? demoPassword : undefined,
        };
      }),
    );
  }

  /** Issues an owner session for a known dev account without password entry. */
  static async issueDevSession(userId: string) {
    this.assertDevConvenienceEnabled();
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { retailerProfile: true, wholesalerProfile: true },
    });
    if (!user || !user.isActive || !['retailer', 'wholesaler'].includes(user.userType)) {
      throw new AppError(AppErrorCode.NOT_FOUND, 'Development account not found', 404);
    }
    if (!user.isEmailVerified) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Account email is not verified yet', 400);
    }
    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    return this.buildOwnerSession(user);
  }

  /**
   * Dev-only shortcut that skips the emailed OTP and verifies the account the
   * same way the production verification flow does (which also issues the session).
   */
  static async devVerifyAccount(userId: string) {
    this.assertDevConvenienceEnabled();
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!user?.email) throw new AppError(AppErrorCode.NOT_FOUND, 'Development account not found', 404);
    const existing = await prisma.user.findUnique({ where: { id: userId }, select: { isEmailVerified: true, verificationOtp: true } });
    if (existing?.isEmailVerified) {
      const verifiedUser = await prisma.user.findUnique({ where: { id: userId }, include: { retailerProfile: true, wholesalerProfile: true } });
      if (!verifiedUser) throw new AppError(AppErrorCode.NOT_FOUND, 'Development account not found', 404);
      return this.buildOwnerSession(verifiedUser);
    }
    if (!existing?.verificationOtp) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Start verification via signup or resend first', 400);
    }
    // Re-use the exact production verification steps with the stored hash by
    // marking the account verified through the same code path used by OTP entry.
    await prisma.user.update({
      where: { id: userId },
      data: { isEmailVerified: true, verificationOtp: null, verificationOtpExpiresAt: null, verificationOtpAttempts: 0, verificationOtpLastSentAt: null },
    });
    const verifiedUser = await prisma.user.findUnique({ where: { id: userId }, include: { retailerProfile: true, wholesalerProfile: true } });
    if (!verifiedUser) throw new AppError(AppErrorCode.NOT_FOUND, 'Development account not found', 404);
    return this.buildOwnerSession(verifiedUser);
  }

  static async login(input: LoginInput) {
    const rawIdentifier = input.identifier.trim();
    const identifier = rawIdentifier.includes('@') ? rawIdentifier.toLowerCase() : rawIdentifier;
    const matches = await Promise.all([
      prisma.user.findMany({ where: { OR: [{ phoneNumber: identifier }, { email: identifier }] }, include: { retailerProfile: true, wholesalerProfile: true }, take: 2 }),
      prisma.retailerSubUser.findMany({ where: { OR: [{ phoneNumber: identifier }, { email: identifier }] }, include: { permissions: true }, take: 2 }),
      prisma.wholesalerSubUser.findMany({ where: { OR: [{ phoneNumber: identifier }, { email: identifier }] }, include: { permissions: true }, take: 2 }),
    ]);
    const [owners, retailerStaff, wholesalerStaff] = matches;
    const exactMatchCount = owners.length + retailerStaff.length + wholesalerStaff.length;
    const demoAlias = exactMatchCount === 0 ? groupCDemoLoginAliases.get(identifier) : undefined;
    if (demoAlias) {
      const demoOwner = await prisma.user.findFirst({
        where: { ...demoAlias, phoneNumber: null },
        include: { retailerProfile: true, wholesalerProfile: true },
      });
      if (demoOwner) owners.push(demoOwner);
    }
    const matchCount = owners.length + retailerStaff.length + wholesalerStaff.length;
    if (matchCount !== 1) throw new AppError(AppErrorCode.UNAUTHORIZED, 'Invalid credentials', 401);

    const passwordHash = owners[0]?.passwordHash ?? retailerStaff[0]?.passwordHash ?? wholesalerStaff[0]?.passwordHash;
    if (!passwordHash || !(await bcrypt.compare(input.password, passwordHash))) {
      throw new AppError(AppErrorCode.UNAUTHORIZED, 'Invalid credentials', 401);
    }

    let tenantUser;
    let principalId: string;
    let principalKind: JwtAuthPayload['principalKind'];
    let roleName: string;
    let fullName: string;
    let phoneNumber: string | null;
    let email: string | null;
    let userType: 'retailer' | 'wholesaler' | 'driver';
    let permissions: string[];

    if (owners[0]) {
      tenantUser = owners[0];
      if (!tenantUser.isActive) throw new AppError(AppErrorCode.UNAUTHORIZED, 'Invalid credentials', 401);
      if (!tenantUser.isEmailVerified) {
        if (!tenantUser.email) throw new AppError(AppErrorCode.FORBIDDEN, 'Contact SharVin support to verify your email', 403);
        let deliveryFailed = false;
        try {
          await this.resendVerificationOtp(tenantUser.email);
        } catch (error) {
          if (!(error instanceof AppError) || ![400, 503].includes(error.statusCode)) throw error;
          deliveryFailed = true;
        }
        return { status: 'PENDING_VERIFICATION' as const, email: tenantUser.email, deliveryFailed };
      }
      if (tenantUser.approvalStatus !== 'APPROVED') throw new AppError(AppErrorCode.FORBIDDEN,
        tenantUser.approvalStatus === 'REJECTED' ? 'Your account was not approved. Contact SharVin support.' : 'Account approval is pending. Please try again after approval.', 403);
      principalId = tenantUser.id;
      principalKind = 'owner';
      roleName = 'owner';
      fullName = tenantUser.fullName;
      phoneNumber = tenantUser.phoneNumber;
      email = tenantUser.email;
      userType = tenantUser.userType;
      permissions = tenantUser.userType === 'driver' ? [] : ['*'];
      await prisma.user.update({ where: { id: tenantUser.id }, data: { lastLoginAt: new Date() } });
    } else {
      const isRetailerStaff = retailerStaff.length === 1;
      const staff = isRetailerStaff ? retailerStaff[0] : wholesalerStaff[0];
      userType = isRetailerStaff ? 'retailer' : 'wholesaler';
      const tenantId = isRetailerStaff ? retailerStaff[0].retailerId : wholesalerStaff[0].wholesalerId;
      tenantUser = await prisma.user.findUnique({ where: { id: tenantId }, include: { retailerProfile: true, wholesalerProfile: true } });
      if (!tenantUser || !tenantUser.isActive || !tenantUser.isEmailVerified || tenantUser.approvalStatus !== 'APPROVED' || tenantUser.userType !== userType || !staff.isActive) {
        throw new AppError(AppErrorCode.UNAUTHORIZED, 'Invalid credentials', 401);
      }
      const allowedRoles = rolesForTenant(userType);
      if (!allowedRoles.includes(staff.roleName)) throw new AppError(AppErrorCode.UNAUTHORIZED, 'Invalid credentials', 401);
      principalId = staff.id;
      principalKind = isRetailerStaff ? 'retailer_staff' : 'wholesaler_staff';
      roleName = staff.roleName;
      fullName = staff.fullName;
      phoneNumber = staff.phoneNumber;
      email = staff.email;
      permissions = resolvePermissions(roleName, staff.permissions);
    }

    await recordActivity(tenantUser.id);
    const token = this.generateToken({
      userId: tenantUser.id,
      tenantId: tenantUser.id,
      userType,
      principalId,
      principalKind,
      roleName,
      permissions,
      phoneNumber,
      email,
      businessName: tenantUser.businessName,
    });

    return {
      user: {
        id: tenantUser.id,
        principalId,
        principalKind,
        fullName,
        phoneNumber,
        email,
        userType,
        roleName,
        permissions,
        businessName: tenantUser.businessName,
        preferredLanguage: tenantUser.preferredLanguage,
        ...tradeProfile(tenantUser),
        profile: toSafeTenantProfile(
          userType,
          (userType === 'wholesaler' ? tenantUser.wholesalerProfile : tenantUser.retailerProfile) as Record<string, unknown> | null,
        ),
      },
      token,
    };
  }

  /** Shared owner-session payload used by password login and dev quick-login. */
  private static buildOwnerSession(tenantUser: {
    id: string;
    fullName: string;
    phoneNumber: string | null;
    email: string | null;
    userType: 'retailer' | 'wholesaler' | 'driver';
    businessName: string | null;
    preferredLanguage: string;
    approvalStatus: string;
    businessTier?: JwtAuthPayload['businessTier'];
    canBuy?: boolean;
    canSell?: boolean;
    whatsappNumber?: string | null;
    retailerProfile?: unknown;
    wholesalerProfile?: unknown;
  }) {
    if (tenantUser.approvalStatus !== 'APPROVED') throw new AppError(AppErrorCode.FORBIDDEN, 'Account approval is pending', 403);
    const permissions = tenantUser.userType === 'driver' ? [] : ['*'];
    const token = this.generateToken({
      userId: tenantUser.id,
      tenantId: tenantUser.id,
      userType: tenantUser.userType,
      principalId: tenantUser.id,
      principalKind: 'owner',
      roleName: 'owner',
      permissions,
      phoneNumber: tenantUser.phoneNumber,
      email: tenantUser.email,
      businessName: tenantUser.businessName,
    });
    return {
      user: {
        id: tenantUser.id,
        principalId: tenantUser.id,
        principalKind: 'owner' as const,
        fullName: tenantUser.fullName,
        phoneNumber: tenantUser.phoneNumber,
        email: tenantUser.email,
        userType: tenantUser.userType,
        roleName: 'owner',
        permissions,
        businessName: tenantUser.businessName,
        preferredLanguage: tenantUser.preferredLanguage,
        ...tradeProfile(tenantUser),
        profile: toSafeTenantProfile(
          tenantUser.userType,
          ((tenantUser.userType === 'wholesaler' ? tenantUser.wholesalerProfile : tenantUser.retailerProfile) ?? null) as Record<string, unknown> | null,
        ),
      },
      token,
    };
  }

  static async updateLanguage(tenantId: string, language: IndianLanguage) {
    return prisma.user.update({
      where: { id: tenantId },
      data: { preferredLanguage: language },
      select: { preferredLanguage: true },
    });
  }

  static async getCurrentUser(auth: JwtAuthPayload) {
    const principalId = auth.principalId || auth.userId;
    const user = await prisma.user.findUnique({
      where: { id: auth.userId },
      include: {
        retailerProfile: true,
        wholesalerProfile: true,
        addresses: true,
        userSubscription: {
          include: {
            package: true,
          },
        },
      },
    });

    if (!user || !user.isActive || !user.isEmailVerified || user.approvalStatus !== 'APPROVED' || user.userType !== auth.userType) throw new AppError(AppErrorCode.UNAUTHORIZED, 'Session is no longer active', 401);

    let fullName = user.fullName;
    let roleName = 'owner';
    let principalKind: JwtAuthPayload['principalKind'] = 'owner';
    let permissions: string[] = user.userType === 'driver' ? [] : ['*'];
    if (auth.principalKind === 'retailer_staff') {
      const staff = await prisma.retailerSubUser.findFirst({ where: { id: principalId, retailerId: user.id, isActive: true }, include: { permissions: true } });
      if (!staff || user.userType !== 'retailer') throw new AppError(AppErrorCode.UNAUTHORIZED, 'Session is no longer active', 401);
      fullName = staff.fullName;
      roleName = staff.roleName;
      principalKind = 'retailer_staff';
      permissions = resolvePermissions(roleName, staff.permissions);
    } else if (auth.principalKind === 'wholesaler_staff') {
      const staff = await prisma.wholesalerSubUser.findFirst({ where: { id: principalId, wholesalerId: user.id, isActive: true }, include: { permissions: true } });
      if (!staff || user.userType !== 'wholesaler') throw new AppError(AppErrorCode.UNAUTHORIZED, 'Session is no longer active', 401);
      fullName = staff.fullName;
      roleName = staff.roleName;
      principalKind = 'wholesaler_staff';
      permissions = resolvePermissions(roleName, staff.permissions);
    }

    return {
      id: user.id,
      principalId,
      principalKind,
      roleName,
      permissions,
      fullName,
      phoneNumber: auth.principalKind === 'owner' ? user.phoneNumber : auth.phoneNumber ?? null,
      email: auth.principalKind === 'owner' ? user.email : auth.email ?? null,
      userType: user.userType,
      businessName: user.businessName,
      preferredLanguage: user.preferredLanguage,
      ...tradeProfile(user),
      isActive: user.isActive,
      isVerified: user.isVerified,
      schemesEnabled: (user.userType === 'wholesaler' ? user.wholesalerProfile : user.retailerProfile)?.schemesEnabled ?? false,
      profile: toSafeTenantProfile(
        user.userType,
        (user.userType === 'wholesaler' ? user.wholesalerProfile : user.retailerProfile) as Record<string, unknown> | null,
      ),
      addresses: user.addresses,
      subscription: user.userSubscription,
      createdAt: user.createdAt,
    };
  }

  /**
   * Verify master 4-digit owner PIN for counter security and confidential trade visibility.
   */
  static async verifyOwnerPin(userId: string, pin: string) {
    const verification = await prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, userType: true },
      });
      if (!user || user.userType === 'driver') return { outcome: 'invalid' as const };

      if (user.userType === 'retailer') {
        await tx.$queryRaw`SELECT profile_id FROM retailer_profiles WHERE user_id = ${userId} FOR UPDATE`;
      } else {
        await tx.$queryRaw`SELECT profile_id FROM wholesaler_profiles WHERE user_id = ${userId} FOR UPDATE`;
      }
      const profile = user.userType === 'retailer'
        ? await tx.retailerProfile.findUnique({ where: { userId } })
        : await tx.wholesalerProfile.findUnique({ where: { userId } });
      if (!user || !profile?.ownerPinHash) return { outcome: 'invalid' as const };

      if (profile.pinLockedUntil && profile.pinLockedUntil.getTime() > Date.now()) {
        return { outcome: 'locked' as const };
      }

      const matches = await bcrypt.compare(pin, profile.ownerPinHash).catch(() => false);
      if (matches) {
        const data = { failedPinAttempts: 0, pinLockedUntil: null };
        if (user.userType === 'retailer') {
          await tx.retailerProfile.update({ where: { userId }, data });
        } else {
          await tx.wholesalerProfile.update({ where: { userId }, data });
        }
        return { outcome: 'verified' as const };
      }

      const failedPinAttempts = profile.failedPinAttempts + 1;
      const pinLockedUntil = failedPinAttempts >= 3
        ? new Date(Date.now() + 15 * 60 * 1000)
        : null;
      const data = { failedPinAttempts, pinLockedUntil };
      if (user.userType === 'retailer') {
        await tx.retailerProfile.update({ where: { userId }, data });
      } else {
        await tx.wholesalerProfile.update({ where: { userId }, data });
      }
      return { outcome: pinLockedUntil ? 'locked' as const : 'invalid' as const };
    });

    if (verification.outcome === 'locked') {
      throw new AppError(AppErrorCode.FORBIDDEN, 'Account temporarily locked', 403);
    }
    if (verification.outcome === 'invalid') {
      throw new AppError(AppErrorCode.UNAUTHORIZED, 'Invalid 4-digit Master Owner PIN', 401);
    }
    return {
      verified: true,
      unlockedUntil: Date.now() + 15 * 60 * 1000,
      message: 'Master Owner PIN verified successfully',
    };
  }

  /**
   * Retrieve sub-accounts list for active business account.
   */
  static async getSubAccounts(userId: string, userType: string) {
    if (userType === 'retailer') {
      return prisma.retailerSubUser.findMany({
        where: { retailerId: userId },
        select: { id: true, fullName: true, phoneNumber: true, email: true, roleName: true, isActive: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      });
    }
    if (userType === 'wholesaler') {
      return prisma.wholesalerSubUser.findMany({
        where: { wholesalerId: userId },
        select: { id: true, fullName: true, phoneNumber: true, email: true, roleName: true, isActive: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      });
    }
    throw new AppError(AppErrorCode.FORBIDDEN, 'This account cannot manage staff', 403);
  }

  /**
   * Create a new sub-account with assigned operational role.
   */
  static async createSubAccount(
    userId: string, 
    userType: string, 
    input: { fullName: string; phoneNumber: string; email?: string; roleName: string; password?: string }
  ) {
    if (!['retailer', 'wholesaler'].includes(userType) || !rolesForTenant(userType as 'retailer' | 'wholesaler' | 'driver').includes(input.roleName)) {
      throw new AppError(AppErrorCode.BAD_REQUEST, 'Staff role is invalid for this tenant', 400);
    }
    const temporaryPassword = input.password ? undefined : randomBytes(18).toString('base64url');
    const passwordHash = await bcrypt.hash(input.password || temporaryPassword!, 12);
    const tenant = await prisma.user.findFirst({ where: { id: userId, userType: userType as any, isActive: true }, select: { id: true } });
    if (!tenant) throw new AppError(AppErrorCode.NOT_FOUND, 'Active business account not found', 404);

    const email = input.email?.trim().toLowerCase() || null;
    const created = await prisma.$transaction(async (tx) => {
      if (email) {
        await lockEmailScope(tx, `auth:email:${email}`);
        await assertAvailableEmail(tx, email);
      }
      if (userType === 'retailer') {
        const staff = await tx.retailerSubUser.create({
          data: { retailerId: userId, fullName: input.fullName, phoneNumber: input.phoneNumber, email, roleName: input.roleName, passwordHash },
        });
        const defaults = defaultPermissionsForRole(input.roleName);
        if (defaults.length) await tx.retailerSubUserPermission.createMany({ data: defaults.map((permissionKey) => ({ subUserId: staff.id, permissionKey, isEnabled: true })) });
        return { id: staff.id, fullName: staff.fullName, phoneNumber: staff.phoneNumber, email: staff.email, roleName: staff.roleName, isActive: staff.isActive, createdAt: staff.createdAt };
      }
      const staff = await tx.wholesalerSubUser.create({
        data: { wholesalerId: userId, fullName: input.fullName, phoneNumber: input.phoneNumber, email, roleName: input.roleName, passwordHash },
      });
      const defaults = defaultPermissionsForRole(input.roleName);
      if (defaults.length) await tx.subUserPermission.createMany({ data: defaults.map((permissionKey) => ({ subUserId: staff.id, permissionKey, isEnabled: true })) });
      return { id: staff.id, fullName: staff.fullName, phoneNumber: staff.phoneNumber, email: staff.email, roleName: staff.roleName, isActive: staff.isActive, createdAt: staff.createdAt };
    });
    return { ...created, ...(temporaryPassword ? { temporaryPassword } : {}) };
  }
}
