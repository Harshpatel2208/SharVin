import { json, Router } from 'express';
import { authenticate, authorizeOwner } from '../../middleware/auth.middleware';
import { SubscriptionController } from './subscription.controller';

export const subscriptionWebhookRouter = Router();
subscriptionWebhookRouter.post('/webhook', json({
  limit: '16kb',
  inflate: false,
  verify: (req, _res, body) => { Object.assign(req, { rawBody: body }); },
}), SubscriptionController.webhook);

const router = Router();
router.use(authenticate, (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
router.get('/plans', SubscriptionController.plans);
router.get('/me', SubscriptionController.me);
router.post('/select-free-basic', authorizeOwner, SubscriptionController.selectFreeBasic);
router.post('/checkout', authorizeOwner, SubscriptionController.checkout);
export default router;
