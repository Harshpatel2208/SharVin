import { NextFunction, Response } from 'express';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { ReturnBucketService } from './return-bucket.service';
import { bucketQuerySchema, bucketSettleSchema, bucketStatusSchema, returnItemSchema } from './return-bucket.validation';

function action<T>(run: (req: AuthenticatedRequest) => Promise<T>, status = 200) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try { res.status(status).json({ success: true, data: await run(req) }); }
    catch (error) { next(error); }
  };
}

export const ReturnBucketController = {
  add: action((req) => {
    if (!req.user!.canBuy) throw new AppError(AppErrorCode.FORBIDDEN, 'An approved buyer is required', 403);
    return ReturnBucketService.add(req.user!.tenantId, returnItemSchema.parse(req.body));
  }, 201),
  options: action((req) => ReturnBucketService.options(req.user!.tenantId)),
  list: action((req) => ReturnBucketService.list(req.user!.tenantId, bucketQuerySchema.parse(req.query))),
  changeStatus: action((req) => ReturnBucketService.changeStatus(req.user!.tenantId, bucketStatusSchema.parse(req.body))),
  settle: action((req) => ReturnBucketService.settle(req.user!.tenantId, bucketSettleSchema.parse(req.body))),
};
