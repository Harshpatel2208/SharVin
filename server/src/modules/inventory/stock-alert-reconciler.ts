import { Prisma } from '@prisma/client';

export async function reconcileStockSignal(tx: Prisma.TransactionClient, input: {
  retailerId: string;
  productId: string;
  currentStock: number;
  lowStockThreshold: number;
  at: Date;
  orderId?: string;
}) {
  const openAlert = {
    retailerId: input.retailerId,
    productId: input.productId,
    OR: [{ actionTaken: 'pending' }, { actionTaken: null }],
  };
  if (input.currentStock > input.lowStockThreshold) {
    const resolved = await tx.stockAlert.updateMany({
      where: openAlert,
      data: {
        actionTaken: input.orderId ? 'reordered' : 'restocked',
        actionTakenAt: input.at,
        ...(input.orderId ? { orderId: input.orderId } : {}),
      },
    });
    await tx.notification.updateMany({
      where: {
        userId: input.retailerId,
        category: 'STOCK',
        entityId: input.productId,
        actionTakenAt: null,
      },
      data: { actionTakenAt: input.at, isRead: true, readAt: input.at },
    });
    return resolved.count;
  }
  await tx.stockAlert.updateMany({
    where: openAlert,
    data: { currentStock: input.currentStock, lowStockThreshold: input.lowStockThreshold },
  });
  return 0;
}
