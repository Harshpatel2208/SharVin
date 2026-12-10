import { Router } from 'express';
import { authenticate, authorizeTradeBuyer, authorizePermissions } from '../../middleware/auth.middleware';
import { CartController } from './cart.controller';
import { requireEntitlement } from '../../middleware/subscription.middleware';

const router = Router();

// Each cart remains scoped to the authenticated buying tenant.
router.use(authenticate);
router.use(authorizeTradeBuyer);
router.use(authorizePermissions('orders.manage'));

router.get('/', CartController.getCarts);
router.post('/items', CartController.addItem);
router.patch('/items/:orderItemId', CartController.updateItemQuantity);
router.delete('/items/:orderItemId', CartController.removeItem);
router.delete('/wholesaler/:wholesalerId', CartController.clearCart);
router.post('/wholesaler/:wholesalerId/submit', CartController.submitCart);
router.post('/wholesaler/:wholesalerId/repeat-last', CartController.repeatLast);
router.post('/auto-draft-low-stock', requireEntitlement('auto_draft'), CartController.autoDraft);

export default router;
