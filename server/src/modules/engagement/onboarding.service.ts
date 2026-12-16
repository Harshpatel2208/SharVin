import { prisma } from '../../db';

export async function getOnboardingProgress(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { businessTier: true, businessName: true, email: true } });
  const retailer = user.businessTier === 'retailer';
  const [catalog, connections, orders] = await Promise.all([
    retailer ? prisma.retailerInventory.count({ where: { retailerId: userId } }) : prisma.wholesalerProduct.count({ where: { wholesalerId: userId } }),
    prisma.retailerWholesalerConnection.count({ where: { connectionStatus: 'active', ...(retailer ? { retailerId: userId } : { wholesalerId: userId }) } }),
    prisma.order.count({ where: retailer ? { retailerId: userId } : { wholesalerId: userId } }),
  ]);
  return { retailer, steps: [
    { key: 'profile', complete: !!user.businessName, path: '/settings/business' },
    { key: 'email', complete: !!user.email, path: '/settings/business' },
    { key: 'catalog', complete: catalog > 0, path: retailer ? '/inventory' : '/wholesaler/catalog' },
    { key: 'connections', complete: connections > 0, path: retailer ? '/network' : '/connections' },
    { key: 'orders', complete: orders > 0, path: retailer ? '/orders' : '/wholesaler/orders' },
  ] };
}
