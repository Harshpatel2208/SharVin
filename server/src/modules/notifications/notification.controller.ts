import { z } from 'zod';
import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../../types/auth.types';
import { notificationCategories, NotificationService } from './notification.service';

const contextSchema = z.object({
  route: z.string().trim().min(1).max(1024), category: z.enum(notificationCategories).optional(),
  entityId: z.string().trim().min(1).max(128).optional(),
}).strict();

function run(action: (tenantId: string, req: AuthenticatedRequest) => Promise<unknown>) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try { res.json({ success: true, data: await action(req.user!.tenantId, req) }); }
    catch (error) { next(error); }
  };
}

export class NotificationController {
  static feed = run((tenant) => NotificationService.feed(tenant));
  static read = run((tenant, req) => NotificationService.mark(tenant, String(req.params.id)));
  static readAll = run((tenant) => NotificationService.mark(tenant));
  static action = run((tenant, req) => NotificationService.mark(tenant, String(req.params.id), true));
  static resolve = run((tenant, req) => NotificationService.resolveContext(tenant, contextSchema.parse(req.body)));
  static pending = run((tenant) => NotificationService.pending(tenant));
  static reminded = run((tenant, req) => NotificationService.reminded(tenant, String(req.params.id)));

  /** Returns the tenant's real recent activities plus badge counters (no mocks, no seeded data). */
  static async getActivity(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user?.tenantId) {
        res.status(401).json({ success: false, data: null, error: 'Unauthorized' });
        return;
      }
      const result = await NotificationService.getTenantActivity(req.user);
      res.status(200).json({ success: true, data: result, error: null });
    } catch (error) {
      next(error);
    }
  }
}
