import type { BusinessTier, UserType } from '@prisma/client';

export function tradeCapabilities(tier: BusinessTier) {
  return {
    userType: tier === 'retailer' ? 'retailer' as const : 'wholesaler' as const,
    canBuy: tier !== 'factory',
    canSell: tier !== 'retailer',
  };
}

export function tradeProfile(user: {
  userType: UserType;
  businessTier?: BusinessTier | null;
  canBuy?: boolean;
  canSell?: boolean;
  whatsappNumber?: string | null;
}) {
  const businessTier = user.businessTier ?? (user.userType === 'driver' ? null : user.userType);
  const tierCapabilities = businessTier ? tradeCapabilities(businessTier) : null;
  return {
    businessTier,
    canBuy: Boolean(tierCapabilities?.canBuy && (!user.businessTier || user.canBuy)),
    canSell: Boolean(tierCapabilities?.canSell && (!user.businessTier || user.canSell)),
    whatsappNumber: user.whatsappNumber ?? null,
  };
}

const WHOLESALER_PROFILE_FIELDS = [
  'schemesEnabled',
  'gstNumber',
  'businessCategory',
  'description',
  'hasInventoryTracking',
  'defaultDeliveryRangeKm',
] as const;

const RETAILER_PROFILE_FIELDS = [
  'schemesEnabled',
  'gstNumber',
  'businessCategory',
  'storeSize',
  'reorderPrefPrice',
  'reorderPrefRelationship',
  'reorderPrefDistance',
  'reorderPrefSpeed',
  'reorderBufferDays',
  'stockAlertTime1',
  'stockAlertTime2',
] as const;

/** Auth endpoints expose operational profile metadata, never credential or banking fields. */
export function toSafeTenantProfile(
  userType: string,
  profile: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!profile) return null;
  const fields = userType === 'wholesaler'
    ? WHOLESALER_PROFILE_FIELDS
    : userType === 'retailer'
      ? RETAILER_PROFILE_FIELDS
      : [];
  return Object.fromEntries(fields.flatMap((field) => field in profile ? [[field, profile[field]]] : []));
}
