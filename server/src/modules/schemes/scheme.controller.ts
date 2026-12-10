import { NextFunction, Response } from 'express';
import { z } from 'zod';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { SchemeService } from './scheme.service';
import { cashDiscountSchema, createSchemeSchema, patchSchemeSchema, toggleSchema } from './scheme.validation';

function parse<T>(schema: z.ZodType<T>, payload: unknown) {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new AppError(AppErrorCode.BAD_REQUEST, parsed.error.issues[0].message, 400);
  return parsed.data;
}

export class SchemeController {
  static async list(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try { res.json({ success: true, data: await SchemeService.list(req.user!.tenantId) }); }
    catch (error) { next(error); }
  }

  static async listSupplier(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try { res.json({ success: true, data: await SchemeService.list(String(req.params.supplierId), req.user!.tenantId) }); }
    catch (error) { next(error); }
  }

  static async toggle(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { enabled } = parse(toggleSchema, req.body);
      if (!['owner', 'wholesaler_manager', 'retailer_manager'].includes(req.user?.roleName ?? '')) {
        throw new AppError(AppErrorCode.FORBIDDEN, 'Only a business owner or manager can change this setting', 403);
      }
      res.json({ success: true, data: await SchemeService.toggle(req.user!.tenantId, req.user!.canSell === true, enabled) });
    } catch (error) { next(error); }
  }

  static async cashDiscount(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { cashDiscountPercent, cashDiscountDays } = parse(cashDiscountSchema, req.body);
      const data = await SchemeService.configureCashDiscount(req.user!.tenantId, String(req.params.connectionId), cashDiscountPercent, cashDiscountDays);
      res.json({ success: true, data });
    } catch (error) { next(error); }
  }

  static async create(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try { res.status(201).json({ success: true, data: await SchemeService.create(req.user!.tenantId, parse(createSchemeSchema, req.body)) }); }
    catch (error) { next(error); }
  }

  static async patch(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const data = await SchemeService.patch(req.user!.tenantId, String(req.params.schemeId), parse(patchSchemeSchema, req.body));
      res.json({ success: true, data });
    } catch (error) { next(error); }
  }

  static async remove(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      await SchemeService.remove(req.user!.tenantId, String(req.params.schemeId));
      res.json({ success: true, data: null });
    } catch (error) { next(error); }
  }
}
