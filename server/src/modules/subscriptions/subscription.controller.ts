import { NextFunction, Request, Response } from 'express';
import { AuthenticatedRequest } from '../../types/auth.types';
import { SubscriptionService } from './subscription.service';
import { checkoutSchema } from './subscription.validation';

function action<T>(run: (req: AuthenticatedRequest) => Promise<T>) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      res.json({ success: true, data: await run(req) });
    } catch (error) { next(error); }
  };
}

export const SubscriptionController = {
  plans: action((req) => SubscriptionService.plans(req.user!.tenantId)),
  me: action((req) => SubscriptionService.getSubscriptionSummary(req.user!.tenantId)),
  selectFreeBasic: action((req) => SubscriptionService.selectFreeBasic(req.user!.tenantId)),
  checkout: action((req) => SubscriptionService.checkout(req.user!.tenantId, checkoutSchema.parse(req.body))),
  async webhook(req: Request & { rawBody?: Buffer }, res: Response, next: NextFunction) {
    try {
      const signature = req.get('x-razorpay-signature');
      const data = signature !== undefined
        ? await SubscriptionService.verifyRazorpayWebhook(req.body, req.rawBody, signature, req.get('x-razorpay-event-id'))
        : await SubscriptionService.verifyPaymentWebhook(req.body, req.get('x-sharvin-signature'));
      res.json({ success: true, data });
    } catch (error) { next(error); }
  },
};
