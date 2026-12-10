import { NextFunction, Response } from 'express';
import { prisma } from '../db';
import { AuthenticatedRequest } from '../types/auth.types';
import { AppError, AppErrorCode } from '../utils/app-error';
import { Entitlement, SubscriptionService } from '../modules/subscriptions/subscription.service';

export function requireEntitlement(feature: Entitlement) {
  return async (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
    try {
      const user = req.user;
      if (!user) throw new AppError(AppErrorCode.UNAUTHORIZED, 'Authentication is required', 401);
      const summary = await SubscriptionService.getSubscriptionSummary(user.tenantId);
      try {
        SubscriptionService.assertEntitlement(feature, summary, user.canSell === true);
      } catch (error) {
        // Re-delivering an already posted receipt after a network failure costs no quota.
        const eventId = req.body?.clientEventId;
        if (feature !== 'pos_sale' || !(error instanceof AppError) || error.statusCode !== 402 ||
          typeof eventId !== 'string' || eventId.trim().length < 8 || eventId.trim().length > 120 ||
          !await prisma.retailerSales.findUnique({
            where: { retailerId_clientEventId: { retailerId: user.tenantId, clientEventId: eventId.trim() } }, select: { id: true },
          })) throw error;
      }
      next();
    } catch (error) { next(error); }
  };
}
