import { Router } from 'express';
import { PosController } from './pos.controller';
import { authenticate, authorizePermissions, authorizeRoles, authorizeOwner } from '../../middleware/auth.middleware';
import { requireEntitlement } from '../../middleware/subscription.middleware';
import { enforceOfflineTenant } from '../../middleware/offline-tenant.middleware';

const router = Router();

// Public customer bill endpoint (unauthenticated)
router.get('/public-bill/:billToken', PosController.getPublicBill);

// All other POS routes are restricted to authenticated retailers
router.use(authenticate);
router.use(enforceOfflineTenant);
router.use(authorizeRoles('retailer'));

router.get('/products', authorizePermissions('pos.read'), PosController.getProducts);
router.post('/products', authorizePermissions('inventory.manage'), PosController.upsertProduct);
router.patch('/products/:productId', authorizePermissions('inventory.manage'), PosController.updateStock);
router.post('/sales', authorizePermissions('pos.sell'), requireEntitlement('pos_sale'), PosController.recordSale);

export default router;
