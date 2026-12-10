import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware';
import { NotificationController } from './notification.controller';

const router = Router();

// Activity feed & badge counters are visible to every authenticated principal
// (including counter staff) because all queries are tenant-scoped and read-only.
router.use(authenticate);

router.get('/activity', NotificationController.getActivity);

router.get('/', NotificationController.feed);
router.get('/pending-reminders', NotificationController.pending);
router.patch('/read-all', NotificationController.readAll);
router.patch('/:id/read', NotificationController.read);
router.patch('/:id/action-taken', NotificationController.action);
router.patch('/:id/reminded', NotificationController.reminded);
router.post('/resolve-by-context', NotificationController.resolve);

export default router;
