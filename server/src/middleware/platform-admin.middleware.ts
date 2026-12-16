import { NextFunction, Request, Response } from 'express';
import { AuthenticatedRequest, JwtAuthPayload } from '../types/auth.types';
import { AppError, AppErrorCode } from '../utils/app-error';

export function isPlatformAdmin(user: JwtAuthPayload | undefined): boolean {
  return hasAdminId(user, process.env.SHARVIN_ADMIN_USER_IDS);
}

function hasAdminId(user: JwtAuthPayload | undefined, configured?: string): boolean {
  const ids = new Set((configured || '').split(',').map((id) => id.trim()).filter(Boolean));
  return Boolean(user && user.principalKind === 'owner' && user.userType !== 'driver' && ids.has(user.userId));
}

export function isSupportAdmin(user: JwtAuthPayload | undefined): boolean {
  return isPlatformAdmin(user) || hasAdminId(user, process.env.SUPPORT_ADMIN_USER_IDS);
}

export function configuredSupportAdminIds(): string[] {
  return [...new Set([process.env.SHARVIN_ADMIN_USER_IDS, process.env.SUPPORT_ADMIN_USER_IDS]
    .flatMap((value) => (value || '').split(',').map((id) => id.trim()).filter(Boolean)))];
}

export function authorizeSupportAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!isSupportAdmin((req as AuthenticatedRequest).user)) {
    next(new AppError(AppErrorCode.FORBIDDEN, 'Support administrator access required', 403));
    return;
  }
  next();
}

export function authorizePlatformAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!isPlatformAdmin((req as AuthenticatedRequest).user)) {
    next(new AppError(AppErrorCode.FORBIDDEN, 'SharVin administrator access required', 403));
    return;
  }
  next();
}
