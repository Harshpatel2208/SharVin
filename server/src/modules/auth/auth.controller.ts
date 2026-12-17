import { indianLanguageCodes } from '../i18n/indian-languages';
import { SubscriptionService } from '../subscriptions/subscription.service';
import { Response, NextFunction, CookieOptions } from 'express';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { AuthService, SESSION_IDLE_TTL_SECONDS } from './auth.service';
import jwt from 'jsonwebtoken';
import { registerSchema, loginSchema, updateOwnerPinSchema, createSubAccountSchema, verifyEmailSchema, resendEmailOtpSchema, updateBusinessProfileSchema } from './auth.validation';
import { AuthenticatedRequest } from '../../types/auth.types';
import { emailChangeRequestSchema, emailChangeVerifySchema } from './auth.validation';
import { z } from 'zod';
import { endAdminSession, recordActivity, trackAdminSession } from '../admin/admin-operations';

const languageSchema = z.object({ language: z.enum(indianLanguageCodes) });

const sessionCookieOptions = (): CookieOptions => {
  const production = process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure: production,
    sameSite: production ? 'none' : 'lax',
    path: '/',
  };
};

function writeSessionCookie(res: Response, token: string) {
  res.cookie('token', token, { ...sessionCookieOptions(), maxAge: SESSION_IDLE_TTL_SECONDS * 1000 });
  const claims = jwt.decode(token);
  return typeof claims === 'object' && claims?.exp ? claims.exp * 1000 : null;
}

const attachSessionCookie = async <T extends { token: string; user: object }>(res: Response, result: T) => {
  const { token, ...safeResult } = result;
  await trackAdminSession(token);
  const sessionExpiresAt = writeSessionCookie(res, token);
  return { ...safeResult, user: { ...result.user, sessionExpiresAt } };
};

export class AuthController {
  static async requestEmailChange(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { email } = emailChangeRequestSchema.parse(req.body);
      const data = await AuthService.requestEmailChange(req.user!.tenantId, email);
      res.status(202).json({ success: true, data });
    } catch (error) { next(error); }
  }

  static async verifyEmailChange(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { email, otp } = emailChangeVerifySchema.parse(req.body);
      const data = await AuthService.verifyEmailChange(req.user!.tenantId, email, otp);
      res.json({ success: true, data });
    } catch (error) { next(error); }
  }
  static async updateLanguage(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const parsed = languageSchema.safeParse(req.body);
      if (!parsed.success) throw new AppError(AppErrorCode.BAD_REQUEST, 'Choose English or a supported Indian language', 400);
      const data = await AuthService.updateLanguage(req.user!.tenantId, parsed.data.language);
      res.json({ success: true, data, error: null });
    } catch (error) { next(error); }
  }

  static async logout(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    res.clearCookie('token', sessionCookieOptions());
    try {
      if (typeof req.cookies?.token === 'string') await endAdminSession(req.cookies.token);
      res.sendStatus(204);
    } catch (error) { next(error); }
  }

  static async getProfile(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      const data = await AuthService.getProfile(user.tenantId, user.userType);
      res.status(200).json({ success: true, data, error: null });
    } catch (error) { next(error); }
  }

  static async updateProfile(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const parsed = updateBusinessProfileSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(AppErrorCode.BAD_REQUEST, parsed.error.issues[0].message, 400);
      }
      const data = await AuthService.updateProfile(req.user!.tenantId, req.user!.userType, parsed.data);
      res.status(200).json({ success: true, data, error: null });
    } catch (error) { next(error); }
  }

  static async setOwnerPin(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const newPin = req.body?.newPin;
      if (typeof newPin !== 'string' || !/^\d{4}$/.test(newPin)) {
        throw new AppError(AppErrorCode.BAD_REQUEST, 'PIN must be exactly 4 digits', 400);
      }
      const result = await AuthService.updateOwnerPin(req.user!.tenantId, req.user!.userType, newPin);
      res.status(200).json({ success: true, data: result, error: null });
    } catch (error) { next(error); }
  }

  static async signup(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const validation = registerSchema.safeParse(req.body);
      if (!validation.success) {
        res.status(400).json({ success: false, data: null, error: validation.error.issues.map((issue) => issue.message).join(', ') });
        return;
      }
      const result = await AuthService.register(validation.data);
      res.status(202).json({ success: true, data: result, error: null });
    } catch (error: any) {
      if (error instanceof AppError) return next(error);
      if (error?.code === 'P2002') {
        res.status(409).json({ success: false, data: null, error: 'An account with the provided details may already exist' });
        return;
      }
      next(error);
    }
  }

  static async register(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    return AuthController.signup(req, res, next);
  }

  static async verifyEmail(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    const parsed = verifyEmailSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, data: null, error: parsed.error.issues[0]?.message || 'Invalid verification request' });
      return;
    }
    try {
      const result = await AuthService.verifyEmail(parsed.data.email, parsed.data.otp);
      res.status(200).json({ success: true, data: result.status === 'ACTIVE' ? await attachSessionCookie(res, result) : result, error: null });
    } catch (error) {
      next(error);
    }
  }

  static async resendEmailOtp(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    const parsed = resendEmailOtpSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, data: null, error: parsed.error.issues[0]?.message || 'Invalid email address' });
      return;
    }
    try {
      const result = await AuthService.resendVerificationOtp(parsed.data.email);
      res.status(202).json({ success: true, data: result, error: null });
    } catch (error) {
      next(error);
    }
  }

  static async login(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const validation = loginSchema.safeParse(req.body);
      if (!validation.success) {
        res.status(400).json({
          success: false,
          data: null,
          error: validation.error.issues.map((i) => i.message).join(', '),
        });
        return;
      }

      const result = await AuthService.login(validation.data);
      if ('status' in result && result.status === 'PENDING_VERIFICATION') {
        res.status(200).json({ success: true, data: result, error: null });
        return;
      }
      res.status(200).json({
        success: true,
        data: await attachSessionCookie(res, result),
        error: null,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(401).json({ success: false, data: null, error: 'Invalid credentials' });
    }
  }

  static async getDemoUsers(_req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const users = await AuthService.getDemoUsers();
      res.status(200).json({ success: true, data: users, error: null });
    } catch (error) {
      next(error);
    }
  }

  static async getDevUsers(_req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const users = await AuthService.getDevUsers();
      res.status(200).json({ success: true, data: users, error: null });
    } catch (error) {
      next(error);
    }
  }

  static async devLogin(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
      if (!userId) {
        res.status(400).json({ success: false, data: null, error: 'userId is required' });
        return;
      }
      const result = await AuthService.issueDevSession(userId);
      res.status(200).json({ success: true, data: await attachSessionCookie(res, result), error: null });
    } catch (error) {
      next(error);
    }
  }

  static async devVerify(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
      if (!userId) {
        res.status(400).json({ success: false, data: null, error: 'userId is required' });
        return;
      }
      const result = await AuthService.devVerifyAccount(userId);
      res.status(200).json({ success: true, data: await attachSessionCookie(res, result), error: null });
    } catch (error) {
      next(error);
    }
  }

  static async renewSession(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    const session = req.user!;
    if (typeof req.cookies?.token !== 'string' || !req.cookies.token) {
      res.status(401).json({ success: false, error: 'Browser session required' });
      return;
    }
    const token = AuthService.generateToken({
      userId: session.userId,
      tenantId: session.tenantId,
      userType: session.userType,
      principalId: session.principalId,
      principalKind: session.principalKind,
      roleName: session.roleName,
      permissions: session.permissions,
    });
    void recordActivity(session.tenantId);
    try {
      await trackAdminSession(token, req.cookies.token);
      const sessionExpiresAt = writeSessionCookie(res, token);
      res.set('Cache-Control', 'no-store').json({ success: true, data: { sessionExpiresAt } });
    } catch (error) { next(error); }
  }

  static async getMe(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user?.userId) {
        res.status(401).json({
          success: false,
          data: null,
          error: 'Unauthorized',
        });
        return;
      }

      const user = await AuthService.getCurrentUser(req.user);
      const subscriptionSummary = req.user.userType === 'driver' ? undefined :
        await SubscriptionService.getSubscriptionSummary(req.user.tenantId);
      res.status(200).json({
        success: true,
        data: { ...user, subscriptionSummary, sessionExpiresAt: req.user.exp ? req.user.exp * 1000 : null },
        error: null,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(404).json({
        success: false,
        data: null,
        error: error.message || 'User not found',
      });
    }
  }

  static async verifyOwnerPin(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const { pin } = req.body;
      if (!pin || typeof pin !== 'string') {
        res.status(400).json({
          success: false,
          data: null,
          error: 'PIN must be a 4-digit string',
        });
        return;
      }

      const userId = req.user!.userId;
      const result = await AuthService.verifyOwnerPin(userId, pin);
      res.status(200).json({
        success: true,
        data: result,
        error: null,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(401).json({
        success: false,
        data: null,
        error: error.message || 'PIN verification failed',
      });
    }
  }

  static async updateOwnerPin(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const parsed = updateOwnerPinSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          data: null,
          error: parsed.error.issues[0]?.message || 'Current and new 4-digit PINs are required',
        });
        return;
      }

      const userId = req.user!.userId;
      await AuthService.verifyOwnerPin(userId, parsed.data.currentPin);
      const result = await AuthService.updateOwnerPin(userId, req.user!.userType, parsed.data.newPin);
      res.status(200).json({
        success: true,
        data: result,
        error: null,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(400).json({
        success: false,
        data: null,
        error: error.message || 'Failed to update PIN',
      });
    }
  }

  static async getSubAccounts(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;
      const userType = req.user!.userType;
      const accounts = await AuthService.getSubAccounts(userId, userType);
      res.status(200).json({
        success: true,
        data: accounts,
        error: null,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(500).json({
        success: false,
        data: null,
        error: error.message || 'Failed to fetch sub-accounts',
      });
    }
  }

  static async createSubAccount(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;
      const userType = req.user!.userType;
      const parsed = createSubAccountSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          data: null,
          error: parsed.error.issues[0]?.message || 'Invalid staff account details',
        });
        return;
      }

      const created = await AuthService.createSubAccount(userId, userType, parsed.data);

      res.status(201).json({
        success: true,
        data: created,
        error: null,
      });
    } catch (error: any) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      res.status(400).json({
        success: false,
        data: null,
        error: error.message || 'Failed to create sub-account',
      });
    }
  }
}
