import { NextFunction, Response } from 'express';
import { AuthenticatedRequest } from '../types/auth.types';
import { AppError, AppErrorCode } from '../utils/app-error';

export function enforceOfflineTenant(req: AuthenticatedRequest, _res: Response, next: NextFunction) {
  const tenant = req.get('x-sharvin-sync-tenant');
  if (tenant && tenant !== req.user?.tenantId) {
    next(new AppError(AppErrorCode.FORBIDDEN, 'The current sign-in does not match the offline shop', 403));
    return;
  }
  next();
}
