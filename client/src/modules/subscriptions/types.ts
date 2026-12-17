export type PlanCode = 'retailer_basic' | 'retailer_full_pos' | 'wholesaler_pro';
export type PaidPlanCode = Exclude<PlanCode, 'retailer_basic'>;
export type BillingMonths = 1 | 3 | 6 | 12;
type Translation = { en: string; gu: string; hi: string };

export type Entitlements = {
  monthlyPosBillLimit: number | null; posUnlimited: boolean; reportsAndCaPack: boolean;
  autoDraftLowStock: boolean; staffSubAccounts: boolean; b2bOrdering: boolean; khataLedger: boolean;
  returnBucket: boolean; b2bSelling?: boolean; schemesEngine?: boolean; commissionRatePct: 0;
};
export type SubscriptionSummary = {
  packageCode: PlanCode; packageName: string; displayName: Translation | null;
  status: 'trial' | 'active' | 'expired' | 'cancelled';
  effectiveStatus: SubscriptionSummary['status'];
  isTrial: boolean; startedAt: string; expiresAt: string | null; nextBillingDate: string | null; lastPaymentDate: string | null;
  daysRemaining: number; currentMonthPosBills: number; monthlyPosBillLimit: number | null;
  amountPaid: number; commissionRatePct: 0; entitlements: Entitlements;
};
export type Plan = {
  packageCode: PlanCode; displayName: Translation; description: Translation;
  available: boolean; priceMonthly: number; sortOrder: number; features: Entitlements;
};
export type SubscriptionOffer = { kind: 'NEXT_BILL' | 'LIFETIME'; percent: number; expiresAt: string | null };
export type CheckoutIntent = {
  checkoutOrderId: string; packageCode: PaidPlanCode; billingMonths: BillingMonths;
  amountInr: number; currency: 'INR'; paymentStatus: 'pending';
  provider?: 'razorpay'; paymentLinkId?: string; paymentUrl?: string;
};
export type UpgradeDetails = {
  code: 'PLAN_UPGRADE_REQUIRED' | 'SUBSCRIPTION_REQUIRED';
  feature?: string; currentPlan?: PlanCode; requiredPlan?: PlanCode;
  currentMonthPosBills?: number; monthlyPosBillLimit?: number | null; upgradeUrl?: string;
};

export function canViewBilling(roleName?: string) {
  return ['owner', 'retailer_manager', 'wholesaler_manager', 'godown_manager'].includes(roleName ?? '');
}
