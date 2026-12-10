import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware';
import { enforceOfflineTenant } from '../../middleware/offline-tenant.middleware';
import { SyncController } from './sync.controller';

const router = Router();
router.use(authenticate, enforceOfflineTenant, (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
router.post('/batch', SyncController.batch);
router.get('/snapshot', SyncController.snapshot);
router.get('/status', SyncController.status);
export default router;
