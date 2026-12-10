import { Router } from 'express';
import { authenticate, authorizePermissions } from '../../middleware/auth.middleware';
import { ReportsController } from './reports.controller';
import { requireEntitlement } from '../../middleware/subscription.middleware';

const router = Router();
router.use(authenticate, authorizePermissions('ledger.read'), (_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});
router.get('/overview', ReportsController.overview);
router.get('/profit-sales', requireEntitlement('reports_ca_pack'), ReportsController.profitSales);
router.get('/stock-health', ReportsController.stockHealth);
router.get('/khata-and-team', ReportsController.khataAndTeam);
router.get('/ca-pack/export', requireEntitlement('reports_ca_pack'), ReportsController.export);
export default router;
