import { Router } from 'express';
import { authenticate, authorizeAnyPermission } from '../../middleware/auth.middleware';
import { ReturnBucketController } from './return-bucket.controller';

const router = Router();
const read = authorizeAnyPermission('delivery.read', 'inventory.read');
router.use(authenticate);
router.post('/items', authorizeAnyPermission('inventory.manage', 'delivery.manage'), ReturnBucketController.add);
router.get('/options', read, ReturnBucketController.options);
router.get('/bucket', read, ReturnBucketController.list);
router.patch('/bucket/status', authorizeAnyPermission('delivery.manage'), ReturnBucketController.changeStatus);
router.post('/bucket/settle', authorizeAnyPermission('ledger.manage', 'credit.manage'), ReturnBucketController.settle);
export default router;
