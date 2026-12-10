import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { BusinessTier, Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { getJwtSecret } from '../../config/security';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { tradeProfile } from '../auth/auth-response';
import { expiryStatus, UnitBatchService } from '../inventory/unit-batch.service';
import { productSearchFilter, rankedOfferPage } from '../../utils/product-search-query';

export function repeatableOrders(retailerId: string, wholesalerId: string): Prisma.OrderWhereInput {
  return {
    retailerId, wholesalerId,
    lifecycleStatus: { notIn: ['cancelled', 'rejected'] },
    orderStatus: { notIn: ['cancelled', 'returned'] },
    OR: [{ lifecycleStatus: { not: 'draft' } }, { orderStatus: { not: 'negotiating' } }],
  };
}

const pairingTtlMs = 10 * 60 * 1000;
const pairingPrefix = 'private-trade:';
const maxCodeAttempts = 5;
const tierRank: Record<BusinessTier, number> = { factory: 0, distributor: 1, wholesaler: 2, retailer: 3 };
const partnerSelect = {
  id: true, userType: true, businessTier: true, canBuy: true, canSell: true,
  businessName: true, fullName: true, phoneNumber: true, isActive: true, isEmailVerified: true,
} satisfies Prisma.UserSelect;
type Partner = Prisma.UserGetPayload<{ select: typeof partnerSelect }>;

const invalidCode = () => new AppError(AppErrorCode.BAD_REQUEST, 'Invalid or expired pairing code', 400);
const sellerUnavailable = () => new AppError(AppErrorCode.NOT_FOUND, 'No eligible supplier found for that number', 404);

function hashCode(sellerId: string, code: string): Buffer {
  return createHmac('sha256', getJwtSecret()).update(`private-trade-pairing:v1:${sellerId}:${code}`).digest();
}

function partnerSummary(person: Partner) {
  return {
    id: person.id, businessTier: tradeProfile(person).businessTier,
    businessName: person.businessName || person.fullName, phoneNumber: person.phoneNumber,
  };
}

function connectionSummary(connection: {
  id: string; creditLimit: Prisma.Decimal; paymentTermDays: number;
  overduePolicy: string; connectionStatus: string;
}, partner: Partner) {
  return {
    id: connection.id, partner: partnerSummary(partner), creditLimit: Number(connection.creditLimit),
    paymentTermDays: connection.paymentTermDays, overduePolicy: connection.overduePolicy,
    connectionStatus: connection.connectionStatus,
  };
}

async function lockSeller(tx: Prisma.TransactionClient, sellerId: string) {
  await tx.$queryRaw`SELECT user_id FROM users WHERE user_id = ${sellerId} FOR UPDATE`;
}

async function getBuyerAndSeller(tx: Prisma.TransactionClient, buyerId: string, sellerPhone: string) {
  const buyer = await tx.user.findUnique({ where: { id: buyerId }, select: partnerSelect });
  const buyerTrade = buyer && tradeProfile(buyer);
  if (!buyer?.isActive || !buyer.isEmailVerified || !buyerTrade?.canBuy || !buyerTrade.businessTier) {
    throw new AppError(AppErrorCode.FORBIDDEN, 'This business cannot buy from suppliers', 403);
  }
  const identity = await tx.user.findUnique({ where: { phoneNumber: sellerPhone }, select: { id: true } });
  if (!identity) return null;
  if (identity.id === buyerId) throw new AppError(AppErrorCode.BAD_REQUEST, 'You cannot pair with your own business', 400);
  await lockSeller(tx, identity.id);
  const seller = await tx.user.findUnique({ where: { id: identity.id }, select: partnerSelect });
  const sellerTrade = seller && tradeProfile(seller);
  if (!seller?.isActive || !seller.isEmailVerified || seller.phoneNumber !== sellerPhone || !sellerTrade?.canSell || !sellerTrade.businessTier ||
      tierRank[sellerTrade.businessTier] >= tierRank[buyerTrade.businessTier]) return null;
  return seller;
}

async function findOrCreateConnection(tx: Prisma.TransactionClient, buyerId: string, sellerId: string, initial: 'pending' | 'active') {
  const pair = { retailerId: buyerId, wholesalerId: sellerId };
  const created = await tx.retailerWholesalerConnection.createMany({
    data: { ...pair, connectionStatus: initial, creditLimit: 0, paymentTermDays: 15, overduePolicy: 'soft_warning_approval' },
    skipDuplicates: true,
  });
  const connection = await tx.retailerWholesalerConnection.findUniqueOrThrow({ where: { retailerId_wholesalerId: pair } });
  return { connection, created: created.count === 1 };
}

export async function ensureTradeLedger(tx: Prisma.TransactionClient, connection: {
  id: string; retailerId: string; wholesalerId: string;
}) {
  await tx.ledgerAccount.createMany({
    data: { retailerId: connection.retailerId, wholesalerId: connection.wholesalerId, connectionId: connection.id },
    skipDuplicates: true,
  });
}

export class NetworkService {
  static async getPairedCatalog(buyerId: string, supplierId: string, search: string, page: number, limit: number) {
    const connection = await prisma.retailerWholesalerConnection.findFirst({
      where: { retailerId: buyerId, wholesalerId: supplierId, connectionStatus: 'active', wholesaler: { isActive: true } },
      include: { wholesaler: { select: partnerSelect } },
    });
    if (!connection) throw new AppError(AppErrorCode.FORBIDDEN, 'Connect with this supplier before viewing its catalog', 403);
    const tierAccess = { ownerId: supplierId };
    const searchFilter = productSearchFilter(search, tierAccess);
    const where: Prisma.WholesalerProductWhereInput = {
      wholesalerId: supplierId, isActive: true, product: searchFilter,
    };
    const skip = (page - 1) * limit;
    const orderBy: Prisma.WholesalerProductOrderByWithRelationInput[] = [{ product: { productName: 'asc' } }, { id: 'asc' }];
    const matches = searchFilter ? await rankedOfferPage(where, tierAccess, orderBy, search, skip, limit) : null;
    const [rows, total, lastOrder] = await Promise.all([
      prisma.wholesalerProduct.findMany({ where: matches ? { ...where, id: { in: matches.ids } } : where,
        include: { product: true }, orderBy, ...(matches ? {} : { skip, take: limit }) }),
      matches?.total ?? prisma.wholesalerProduct.count({ where }),
      prisma.order.findFirst({ where: repeatableOrders(buyerId, supplierId),
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { orderNumber: true, createdAt: true } }),
    ]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const offers = matches ? matches.ids.flatMap((id) => byId.get(id) ?? []) : rows;
    const productIds = offers.map((offer) => offer.productId);
    const [tiers, batches] = await Promise.all([
      UnitBatchService.getOwnedUnitTiers(supplierId, productIds),
      prisma.inventoryBatch.findMany({
        where: { ownerId: supplierId, productId: { in: productIds }, isActive: true, remainingBaseQty: { gt: 0 } },
        orderBy: [{ expiryDate: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
        distinct: ['productId'], select: { productId: true, expiryDate: true },
      }),
    ]);
    const expiryByProduct = new Map(batches.map((batch) => [batch.productId, batch.expiryDate]));
    const tiersByProduct = new Map<string, typeof tiers>();
    for (const tier of tiers) {
      const group = tiersByProduct.get(tier.productId) ?? [];
      group.push(tier);
      tiersByProduct.set(tier.productId, group);
    }
    const items = offers.map((offer) => {
      const nearestExpiryDate = expiryByProduct.has(offer.productId) ? expiryByProduct.get(offer.productId) ?? null : offer.expiryDate;
      return {
        productId: offer.productId, wholesalerProductId: offer.id,
        productName: offer.product.productName, brandName: offer.product.brandName, unitOfMeasure: offer.product.unitOfMeasure,
        searchAliases: offer.product.searchAliases, manufacturerBarcode: offer.product.manufacturerBarcode,
        systemGeneratedBarcode: offer.product.systemGeneratedBarcode,
        basePrice: Number(offer.basePrice), minimumOrderQuantity: offer.minimumOrderQuantity,
        stockQuantity: offer.stockQuantity, isOutOfStock: offer.stockQuantity !== null && offer.stockQuantity <= 0,
        nearestExpiryDate, expiryStatus: expiryStatus(nearestExpiryDate),
        unitTiers: (tiersByProduct.get(offer.productId) ?? []).map((tier) => ({
          id: tier.id, tierName: tier.tierName, tierLevel: tier.tierLevel, conversionFactor: tier.conversionFactor,
          wholesalePrice: tier.wholesalePrice === null ? null : Number(tier.wholesalePrice), barcode: tier.barcode, isBaseUnit: tier.isBaseUnit,
        })),
      };
    });
    return {
      supplier: { ...partnerSummary(connection.wholesaler), creditLimit: Number(connection.creditLimit),
        paymentTermDays: connection.paymentTermDays, overduePolicy: connection.overduePolicy },
      hasLastOrder: Boolean(lastOrder), lastOrderNumber: lastOrder?.orderNumber ?? null, lastOrderDate: lastOrder?.createdAt ?? null,
      items, catalog: items.map((item) => ({ ...item, effectivePrice: item.basePrice, stockAvailable: item.stockQuantity })),
      total, page, limit,
    };
  }

  static async generatePairingCode(sellerId: string) {
    return prisma.$transaction(async (tx) => {
      await lockSeller(tx, sellerId);
      const seller = await tx.user.findUnique({ where: { id: sellerId }, select: partnerSelect });
      if (!seller?.isActive || !seller.isEmailVerified || !tradeProfile(seller).canSell) {
        throw new AppError(AppErrorCode.FORBIDDEN, 'This business cannot sell to partners', 403);
      }
      if (!seller.phoneNumber || !/^\d{10}$/.test(seller.phoneNumber)) {
        throw new AppError(AppErrorCode.BAD_REQUEST, 'A 10-digit shop phone number is required for pairing', 400);
      }
      const now = new Date();
      const expiresAt = new Date(now.getTime() + pairingTtlMs);
      const pairingCode = randomInt(0, 1_000_000).toString().padStart(6, '0');
      await tx.otp.updateMany({
        where: { userId: sellerId, otpType: 'connection_verify', isVerified: false, expiresAt: { gt: now } },
        data: { expiresAt: now },
      });
      await tx.otp.create({
        data: {
          userId: sellerId, phoneNumber: seller.phoneNumber, otpType: 'connection_verify',
          referenceId: pairingPrefix + '0', otpCode: hashCode(sellerId, pairingCode).toString('hex'), expiresAt,
        },
      });
      return { pairingCode, expiresAt, sellerBusinessName: seller.businessName || seller.fullName, sellerPhone: seller.phoneNumber, businessTier: tradeProfile(seller).businessTier };
    });
  }

  static async pairByCode(buyerId: string, sellerPhone: string, code: string) {
    const result = await prisma.$transaction(async (tx) => {
      const seller = await getBuyerAndSeller(tx, buyerId, sellerPhone);
      if (!seller) return null;
      const now = new Date();
      const otp = await tx.otp.findFirst({
        where: { userId: seller.id, phoneNumber: sellerPhone, otpType: 'connection_verify', isVerified: false,
          expiresAt: { gt: now }, referenceId: { startsWith: pairingPrefix } },
        orderBy: { createdAt: 'desc' },
      });
      if (!otp) return null;
      const expected = Buffer.from(otp.otpCode, 'hex');
      const candidate = hashCode(seller.id, code);
      if (expected.length !== candidate.length || !timingSafeEqual(expected, candidate)) {
        // Persist failed guesses even when the overall request is rejected.
        const attempts = Number(otp.referenceId?.slice(pairingPrefix.length) ?? 0) + 1;
        await tx.otp.update({
          where: { id: otp.id },
          data: { referenceId: pairingPrefix + attempts, expiresAt: attempts >= maxCodeAttempts ? now : undefined },
        });
        return null;
      }
      const consumed = await tx.otp.updateMany({
        where: { id: otp.id, isVerified: false, expiresAt: { gt: new Date() } },
        data: { isVerified: true },
      });
      if (consumed.count !== 1) return null;
      const { connection } = await findOrCreateConnection(tx, buyerId, seller.id, 'active');
      if (connection.connectionStatus === 'active') {
        await ensureTradeLedger(tx, connection);
        return connectionSummary(connection, seller);
      }
      if (connection.connectionStatus !== 'pending') {
        throw new AppError(AppErrorCode.CONFLICT, 'This relationship cannot be reactivated with a pairing code', 409);
      }
      const active = await tx.retailerWholesalerConnection.updateMany({
        where: { id: connection.id, connectionStatus: 'pending' },
        data: { connectionStatus: 'active', creditLimit: 0, paymentTermDays: 15, overduePolicy: 'soft_warning_approval' },
      });
      if (active.count !== 1) throw new AppError(AppErrorCode.CONFLICT, 'This relationship changed. Please retry.', 409);
      await ensureTradeLedger(tx, connection);
      return connectionSummary(await tx.retailerWholesalerConnection.findUniqueOrThrow({ where: { id: connection.id } }), seller);
    });
    if (!result) throw invalidCode();
    return result;
  }

  static async requestByPhone(buyerId: string, sellerPhone: string) {
    return prisma.$transaction(async (tx) => {
      const seller = await getBuyerAndSeller(tx, buyerId, sellerPhone);
      if (!seller) throw sellerUnavailable();
      const { connection, created } = await findOrCreateConnection(tx, buyerId, seller.id, 'pending');
      if (connection.connectionStatus !== 'pending') {
        throw new AppError(AppErrorCode.CONFLICT, 'A relationship with this supplier already exists', 409);
      }
      return { created, ...connectionSummary(connection, seller) };
    });
  }

  static async getPartners(tenantId: string) {
    const rows = await prisma.retailerWholesalerConnection.findMany({
      where: { OR: [
        { retailerId: tenantId, connectionStatus: 'active' },
        { wholesalerId: tenantId, connectionStatus: { in: ['active', 'pending'] } },
      ] },
      include: { retailer: { select: partnerSelect }, wholesaler: { select: partnerSelect } },
      orderBy: { createdAt: 'desc' },
    });
    return {
      suppliers: rows.filter((row) => row.retailerId === tenantId).map((row) => connectionSummary(row, row.wholesaler)),
      buyers: rows.filter((row) => row.wholesalerId === tenantId && row.connectionStatus === 'active').map((row) => connectionSummary(row, row.retailer)),
      pendingIncomingRequests: rows.filter((row) => row.wholesalerId === tenantId && row.connectionStatus === 'pending').map((row) => connectionSummary(row, row.retailer)),
    };
  }
}
