import { NextFunction, Response } from 'express';
import { AuthenticatedRequest } from '../../types/auth.types';
import { SyncService } from './sync.service';
import { syncBatchSchema } from './sync.validation';

export const SyncController = {
  async batch(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try { res.json({ success: true, data: await SyncService.batch(req.user!, syncBatchSchema.parse(req.body)) }); }
    catch (error) { next(error); }
  },
  async snapshot(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try { res.json({ success: true, data: await SyncService.snapshot(req.user!) }); }
    catch (error) { next(error); }
  },
  async status(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try { res.json({ success: true, data: await SyncService.status(req.user!) }); }
    catch (error) { next(error); }
  },
};
