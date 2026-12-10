import { Router } from 'express';
import { authenticate, authorizeOrderTransition, enforceOrderScoping, authorizePermissions, authorizeAnyPermission } from '../../middleware/auth.middleware';
import { OrderLifecycleController } from './order-lifecycle.controller';

const router = Router();

router.get('/', authenticate, authorizePermissions('orders.read'), OrderLifecycleController.list);
router.post('/:orderId/tempo-loaded', authenticate, authorizePermissions('orders.fulfill'), OrderLifecycleController.tempoLoaded);
router.post('/:orderId/cancel', authenticate, authorizePermissions('orders.manage'), OrderLifecycleController.cancel);
router.post('/:orderId/cancel-request', authenticate, authorizePermissions('orders.manage'), OrderLifecycleController.cancelRequest);
router.post('/:orderId/cancel-decision', authenticate, authorizeAnyPermission('orders.accept', 'orders.fulfill'), OrderLifecycleController.cancelDecision);
router.post('/:orderId/backorder-decision', authenticate, authorizePermissions('orders.manage'), OrderLifecycleController.backorderDecision);
router.post('/:orderId/dispatch-backorder', authenticate, authorizePermissions('orders.fulfill'), OrderLifecycleController.dispatchBackorder);
router.patch('/:orderId/lifecycle', authenticate, authorizeOrderTransition, enforceOrderScoping('orderId'), OrderLifecycleController.transition);

export default router;
