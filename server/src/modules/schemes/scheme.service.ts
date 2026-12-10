import { Prisma, ProductScheme } from '@prisma/client';
import { prisma } from '../../db';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { createSchemeSchema, SchemeInput, SchemePatch } from './scheme.validation';

type SchemeLine = { id: string; productId: string; quantity: number; baseUnitQuantity?: number | null; unitPrice: number };
type AppliedScheme = { schemeId: string; title: string; schemeType: 'quantity_free' | 'percentage_discount';
  orderItemId: string; productId: string; discountAmount: number; freeBonusBaseUnits: number };
type CashBenefit = { percent: number; earlyPayDays: number; potentialSavings: number; title: string };
export type SchemeSummary = {
  schemesEnabled: boolean; appliedSchemes: AppliedScheme[];
  lineBenefitsByItemId: Record<string, { discountAmount: number; freeBonusBaseUnits: number }>;
  totalSchemeDiscount: number; totalFreeBonusBaseUnits: number; eligibleCashDiscount: CashBenefit | null;
  netPayableBeforeGst: number;
};

const decimal = (value: number | Prisma.Decimal) => new Prisma.Decimal(value);
const round = (value: Prisma.Decimal) => value.toDecimalPlaces(2).toNumber();
const validSchemes = (now: Date): Prisma.ProductSchemeWhereInput => ({
  isActive: true, AND: [
    { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
    { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
  ],
});
const orderBy = [{ createdAt: 'asc' }, { id: 'asc' }] satisfies Prisma.ProductSchemeOrderByWithRelationInput[];

function summary(gross: number, schemesEnabled = false): SchemeSummary {
  return { schemesEnabled, appliedSchemes: [], lineBenefitsByItemId: {}, totalSchemeDiscount: 0,
    totalFreeBonusBaseUnits: 0, eligibleCashDiscount: null, netPayableBeforeGst: gross };
}

async function schemeData(tx: Prisma.TransactionClient, sellerId: string, input: SchemeInput) {
  const productId = input.schemeType === 'cash_discount' ? null : input.productId ?? null;
  if (productId && !await tx.wholesalerProduct.findFirst({ where: { productId, wholesalerId: sellerId, isActive: true }, select: { id: true } })) {
    throw new AppError(AppErrorCode.NOT_FOUND, 'Choose a product from your active catalog', 404);
  }
  return {
    title: input.title, schemeType: input.schemeType, productId, isActive: input.isActive,
    minQuantity: input.schemeType !== 'cash_discount' ? input.minQuantity ?? null : null,
    freeQuantity: input.schemeType === 'quantity_free' ? input.freeQuantity ?? null : null,
    discountPercent: input.schemeType !== 'quantity_free' ? input.discountPercent ?? null : null,
    earlyPayDays: input.schemeType === 'cash_discount' ? input.earlyPayDays ?? null : null,
    validFrom: input.validFrom ? new Date(input.validFrom) : null,
    validUntil: input.validUntil ? new Date(input.validUntil) : null,
  };
}

export class SchemeService {
  static async list(sellerId: string, buyerId?: string) {
    if (buyerId && !await prisma.retailerWholesalerConnection.findFirst({
      where: { retailerId: buyerId, wholesalerId: sellerId, connectionStatus: 'active', wholesaler: { isActive: true } },
      select: { id: true },
    })) throw new AppError(AppErrorCode.FORBIDDEN, 'Connect with this supplier before viewing their schemes', 403);
    const profile = await prisma.wholesalerProfile.findUnique({ where: { userId: sellerId }, select: { schemesEnabled: true } });
    const schemesEnabled = profile?.schemesEnabled ?? false;
    const schemes = buyerId && !schemesEnabled ? [] : await prisma.productScheme.findMany({
      where: { sellerId, ...(buyerId ? validSchemes(new Date()) : {}) }, orderBy,
      include: { product: { select: { productName: true } } },
    });
    return { schemesEnabled, schemes };
  }

  static async toggle(tenantId: string, canSell: boolean, enabled: boolean) {
    await prisma.$transaction(async (tx) => {
      if (canSell) {
        await tx.wholesalerProfile.upsert({ where: { userId: tenantId }, create: { userId: tenantId, schemesEnabled: enabled },
          update: { schemesEnabled: enabled } });
        await tx.retailerProfile.updateMany({ where: { userId: tenantId }, data: { schemesEnabled: enabled } });
      } else {
        await tx.retailerProfile.upsert({ where: { userId: tenantId }, create: { userId: tenantId, schemesEnabled: enabled },
          update: { schemesEnabled: enabled } });
      }
    });
    return { schemesEnabled: enabled };
  }

  static async configureCashDiscount(sellerId: string, id: string, cashDiscountPercent: number, cashDiscountDays: number) {
    const changed = await prisma.retailerWholesalerConnection.updateMany({
      where: { id, wholesalerId: sellerId }, data: { cashDiscountPercent, cashDiscountDays },
    });
    if (!changed.count) throw new AppError(AppErrorCode.NOT_FOUND, 'Connection not found', 404);
    return { connectionId: id, cashDiscountPercent, cashDiscountDays };
  }

  static create(sellerId: string, input: SchemeInput) {
    return prisma.$transaction(async (tx) => tx.productScheme.create({ data: { sellerId, ...await schemeData(tx, sellerId, input) } }));
  }

  static patch(sellerId: string, id: string, input: SchemePatch) {
    return prisma.$transaction(async (tx) => {
      const locks = await tx.$queryRaw<{ scheme_id: string }[]>`SELECT scheme_id FROM product_schemes WHERE scheme_id = ${id} AND seller_id = ${sellerId} FOR UPDATE`;
      if (!locks.length) throw new AppError(AppErrorCode.NOT_FOUND, 'Scheme not found', 404);
      if (Object.keys(input).length === 1 && input.isActive !== undefined) {
        return tx.productScheme.update({ where: { id, sellerId }, data: { isActive: input.isActive } });
      }
      const row = await tx.productScheme.findUniqueOrThrow({ where: { id, sellerId } });
      const parsed = createSchemeSchema.safeParse({
        schemeType: row.schemeType, title: row.title, productId: row.productId, minQuantity: row.minQuantity,
        freeQuantity: row.freeQuantity, discountPercent: row.discountPercent?.toNumber() ?? null, earlyPayDays: row.earlyPayDays,
        isActive: row.isActive, validFrom: row.validFrom?.toISOString() ?? null, validUntil: row.validUntil?.toISOString() ?? null, ...input,
      });
      if (!parsed.success) throw new AppError(AppErrorCode.BAD_REQUEST, parsed.error.issues[0].message, 400);
      return tx.productScheme.update({ where: { id, sellerId }, data: await schemeData(tx, sellerId, parsed.data) });
    });
  }

  static async remove(sellerId: string, id: string) {
    const removed = await prisma.productScheme.deleteMany({ where: { id, sellerId } });
    if (!removed.count) throw new AppError(AppErrorCode.NOT_FOUND, 'Scheme not found', 404);
  }

  static async evaluateOrderSchemes(tx: Prisma.TransactionClient, wholesalerId: string, connectionId: string, items: SchemeLine[]): Promise<SchemeSummary> {
    const lines = [...items].sort((a, b) => a.id.localeCompare(b.id));
    const gross = lines.reduce((acc, item) => acc.plus(decimal(item.unitPrice).mul(item.quantity)), decimal(0));
    const profile = await tx.wholesalerProfile.findUnique({ where: { userId: wholesalerId }, select: { schemesEnabled: true } });
    const result = summary(round(gross), profile?.schemesEnabled ?? false);
    if (!result.schemesEnabled) return result;
    const productIds = [...new Set(lines.map((item) => item.productId))];
    const [schemes, connection] = await Promise.all([
      tx.productScheme.findMany({ where: { sellerId: wholesalerId, ...validSchemes(new Date()),
        OR: [{ productId: null }, { productId: { in: productIds } }] },
        orderBy }),
      tx.retailerWholesalerConnection.findFirst({
        where: { id: connectionId, wholesalerId, connectionStatus: 'active' },
        select: { cashDiscountPercent: true, cashDiscountDays: true },
      }),
    ]);
    const record = (scheme: ProductScheme, line: SchemeLine, discountAmount: number, freeBonusBaseUnits: number) => {
      const benefit = result.lineBenefitsByItemId[line.id] ?? { discountAmount: 0, freeBonusBaseUnits: 0 };
      benefit.discountAmount = round(decimal(benefit.discountAmount).plus(discountAmount));
      benefit.freeBonusBaseUnits += freeBonusBaseUnits;
      result.lineBenefitsByItemId[line.id] = benefit;
      result.appliedSchemes.push({ schemeId: scheme.id, title: scheme.title,
        schemeType: scheme.schemeType as AppliedScheme['schemeType'], orderItemId: line.id, productId: line.productId, discountAmount, freeBonusBaseUnits });
    };
    for (const productId of productIds) {
      const productLines = lines.filter((line) => line.productId === productId);
      const freeUnits = (line: SchemeLine, scheme: ProductScheme) =>
        Math.floor((line.baseUnitQuantity ?? line.quantity) / scheme.minQuantity!) * scheme.freeQuantity!;
      let best: ProductScheme | undefined;
      let bonus = 0;
      for (const scheme of schemes) {
        if (scheme.schemeType !== 'quantity_free' || scheme.productId !== productId || !scheme.minQuantity || !scheme.freeQuantity) continue;
        const quantity = productLines.reduce((sum, line) => sum + freeUnits(line, scheme), 0);
        if (quantity > bonus) { best = scheme; bonus = quantity; }
      }
      if (best) for (const line of productLines) {
        const units = freeUnits(line, best);
        if (units) record(best, line, 0, units);
      }
    }
    let totalDiscount = decimal(0);
    for (const line of lines) {
      const quantity = line.baseUnitQuantity ?? line.quantity;
      const lineTotal = decimal(line.unitPrice).mul(line.quantity).toDecimalPlaces(2);
      let remaining = lineTotal;
      for (const scheme of schemes) {
        if (scheme.schemeType !== 'percentage_discount' || (scheme.productId && scheme.productId !== line.productId) ||
            quantity < (scheme.minQuantity ?? 1) || !scheme.discountPercent) continue;
        const discount = Prisma.Decimal.min(remaining, lineTotal.mul(scheme.discountPercent).div(100).toDecimalPlaces(2));
        if (discount.lte(0)) continue;
        record(scheme, line, discount.toNumber(), 0);
        totalDiscount = totalDiscount.plus(discount);
        remaining = remaining.minus(discount);
      }
    }
    result.totalSchemeDiscount = round(totalDiscount);
    result.totalFreeBonusBaseUnits = result.appliedSchemes.reduce((sum, item) => sum + item.freeBonusBaseUnits, 0);
    result.netPayableBeforeGst = round(Prisma.Decimal.max(0, gross.minus(totalDiscount)));
    const configured = connection?.cashDiscountPercent != null && connection.cashDiscountDays != null;
    const defaultCash = schemes.filter((row) => row.schemeType === 'cash_discount' && row.discountPercent && row.earlyPayDays)
      .sort((a, b) => Number(b.discountPercent) - Number(a.discountPercent) || b.earlyPayDays! - a.earlyPayDays!)[0];
    const percent = configured ? Number(connection.cashDiscountPercent) : Number(defaultCash?.discountPercent ?? 0);
    const earlyPayDays = configured ? connection.cashDiscountDays! : defaultCash?.earlyPayDays ?? 0;
    if (percent > 0 && earlyPayDays > 0) result.eligibleCashDiscount = {
      percent, earlyPayDays, potentialSavings: round(decimal(result.netPayableBeforeGst).mul(percent).div(100)),
      title: configured ? 'Connection cash discount' : defaultCash!.title,
    };
    return result;
  }

  static historicalSummary(finalPrice: number): SchemeSummary {
    return summary(finalPrice);
  }

  static async getLockedSummary(orderId: string, lockedAt: Date | null, db: Pick<Prisma.TransactionClient, 'chatMessage'> = prisma): Promise<SchemeSummary | null> {
    if (!lockedAt) return null;
    const message = await db.chatMessage.findFirst({
      where: { orderId, messageType: 'system', fileAttachments: { path: ['type'], equals: 'deal_locked' },
        createdAt: { gte: lockedAt } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { fileAttachments: true },
    });
    const snapshot = message?.fileAttachments as { schemeSummary?: SchemeSummary } | null;
    return snapshot?.schemeSummary ?? null;
  }
}
