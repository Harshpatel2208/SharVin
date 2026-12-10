import { Router } from 'express';
import { authenticate, authorizePermissions, authorizeTradeBuyer } from '../../middleware/auth.middleware';
import { AuthenticatedRequest } from '../../types/auth.types';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { SchemeController } from './scheme.controller';
import { requireEntitlement } from '../../middleware/subscription.middleware';

const router = Router();
router.use(authenticate);
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
router.patch('/toggle', SchemeController.toggle);
router.get('/supplier/:supplierId', authorizeTradeBuyer, (req: AuthenticatedRequest, res, next) => {
  if (!req.user?.permissions?.some((permission) => ['*', 'orders.read', 'catalog.read'].includes(permission))) {
    return next(new AppError(AppErrorCode.FORBIDDEN, 'Catalog access is required', 403));
  }
  return SchemeController.listSupplier(req, res, next);
});
router.use((req: AuthenticatedRequest, _res, next) => {
  if (req.user?.canSell !== true) return next(new AppError(AppErrorCode.FORBIDDEN, 'Seller access is required', 403));
  return next();
});
router.get('/', authorizePermissions('catalog.read'), SchemeController.list);
router.post('/', authorizePermissions('catalog.manage'), requireEntitlement('seller_write'), SchemeController.create);
router.patch('/connection/:connectionId/cash-discount', authorizePermissions('catalog.manage'), SchemeController.cashDiscount);
router.patch('/:schemeId', authorizePermissions('catalog.manage'), SchemeController.patch);
router.delete('/:schemeId', authorizePermissions('catalog.manage'), SchemeController.remove);
export default router;
