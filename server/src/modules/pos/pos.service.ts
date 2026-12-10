import crypto from 'crypto';
import { prisma } from '../../db';
import { Prisma } from '@prisma/client';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { UpsertProductInput, CreateSaleInput, UpdateStockInput } from './pos.validation';
import { InvoiceService } from '../invoice/invoice.service';
import { toBaseQuantity, UnitBatchService } from '../inventory/unit-batch.service';
import { SubscriptionService } from '../subscriptions/subscription.service';
import { buildAutoSearchAliases } from '../../utils/phonetic-search';
import { productSearchFilter, rankProductRows } from '../../utils/product-search-query';

function splitTax(tax: Prisma.Decimal) {
  const cgst = tax.div(2).toDecimalPlaces(2);
  return { cgstAmount: cgst.toNumber(), sgstAmount: tax.minus(cgst).toNumber() };
}

export class PosService {
  private static inventoryConflict(): AppError {
    return new AppError(AppErrorCode.CONFLICT, 'Inventory state changed. Please refresh and try again.', 409);
  }

  static async updateStock(retailerId: string, productId: string, input: UpdateStockInput) {
    const { version, ...stock } = input;
    const result = await prisma.retailerInventory.updateMany({
      where: { retailerId, productId, version },
      data: { ...stock, version: { increment: 1 } },
    });
    if (result.count !== 1) throw this.inventoryConflict();
    return { productId };
  }

  /**
   * Search retailer's inventory by product name or barcode.
   */
  static async searchProducts(retailerId: string, query?: string) {
    const search = query?.trim() ?? '';
    if (search.length > 100) throw new AppError(AppErrorCode.BAD_REQUEST, 'Search must be at most 100 characters', 400);
    const searchFilter = productSearchFilter(search, { OR: [
      { ownerId: retailerId }, { ownerId: null },
      { owner: { isActive: true, wholesalerConnections: { some: { retailerId, connectionStatus: 'active' } } } },
    ] });

    const candidates = await prisma.retailerInventory.findMany({
      where: {
        retailerId,
        product: searchFilter,
      },
      include: {
        product: true,
      },
      orderBy: {
        lastSoldAt: 'desc',
      },
    });

    const allTiers = await UnitBatchService.getProductUnitTiersByProduct(retailerId, candidates.map((inv) => inv.productId));
    const inventoryItems = rankProductRows(candidates, search, (inv) => ({
      ...inv.product, unitTiers: allTiers.get(inv.productId),
    }));
    const productIds = inventoryItems.map((inv) => inv.productId);
    const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');

    const activeBatches = productIds.length
        ? await prisma.inventoryBatch.findMany({
            where: {
              ownerId: retailerId,
              productId: { in: productIds },
              isActive: true,
              remainingBaseQty: { gt: 0 },
              OR: [{ expiryDate: null }, { expiryDate: { gte: today } }],
            },
            orderBy: [{ expiryDate: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }, { id: 'asc' }],
            distinct: ['productId'],
            select: { productId: true, batchNumber: true, expiryDate: true, mrp: true },
          })
        : [];

    const nearestBatchMap = new Map<string, (typeof activeBatches)[0]>();
    for (const b of activeBatches) {
      if (!nearestBatchMap.has(b.productId)) {
        nearestBatchMap.set(b.productId, b);
      }
    }

    return inventoryItems.map((inv) => {
      const nearestBatch = nearestBatchMap.get(inv.productId);
      return {
        inventoryId: inv.id,
        productId: inv.productId,
        productName: inv.product.productName,
        brandName: inv.product.brandName,
        searchAliases: inv.product.searchAliases,
        manufacturerBarcode: inv.product.manufacturerBarcode,
        systemGeneratedBarcode: inv.product.systemGeneratedBarcode,
        barcode: inv.product.manufacturerBarcode || inv.product.systemGeneratedBarcode || '',
        unitOfMeasure: inv.product.unitOfMeasure,
        currentStock: inv.currentStock,
        version: inv.version,
        sellingPrice: Number(inv.sellingPrice ?? 0),
        costPrice: Number(inv.costPrice ?? 0),
        lowStockThreshold: inv.lowStockThreshold,
        isLowStock: inv.currentStock <= inv.lowStockThreshold,
        hasWarranty: inv.product.hasWarranty,
        warrantyDurationMonths: inv.product.warrantyDurationMonths,
        lastSoldAt: inv.lastSoldAt,
        gstRate: InvoiceService.getHsnAndGstRate(inv.product.productName).gstRate,
        unitTiers: (allTiers.get(inv.productId) ?? []).map((t) => ({
          id: t.id,
          tierName: t.tierName,
          tierLevel: t.tierLevel,
          conversionFactor: t.conversionFactor,
          isBaseUnit: t.isBaseUnit,
          canLinkBarcode: t.ownerId === retailerId,
          barcode: t.barcode,
          retailPrice: t.retailPrice ? Number(t.retailPrice) : null,
          wholesalePrice: t.wholesalePrice ? Number(t.wholesalePrice) : null,
        })),
        nearestExpiryDate: nearestBatch?.expiryDate ?? null,
        nearestMrp: nearestBatch?.mrp ? Number(nearestBatch.mrp) : null,
      };
    });
  }

  /**
   * Upsert a product into the retailer's inventory catalog.
   */
  static async upsertProduct(retailerId: string, input: UpsertProductInput) {
    return prisma.$transaction(async (tx) => {
      // Find or create the master product
      let product = null;
      if (input.barcode) {
        product = await tx.product.findFirst({
          where: {
            OR: [
              { manufacturerBarcode: input.barcode },
              { systemGeneratedBarcode: input.barcode },
            ],
          },
        });
      }

      if (!product) {
        // Create new master product
        const sysBarcode = input.barcode ? null : `BC-${Date.now().toString().slice(-8)}`;
        product = await tx.product.create({
          data: {
            productName: input.productName,
            brandName: input.brandName || null,
            searchAliases: buildAutoSearchAliases(input.productName, input.brandName, input.searchAliases),
            manufacturerBarcode: input.barcode || null,
            systemGeneratedBarcode: sysBarcode,
            unitOfMeasure: input.unitOfMeasure,
            hasWarranty: input.hasWarranty,
            warrantyDurationMonths: input.warrantyDurationMonths || null,
            createdByUserId: retailerId,
          },
        });
      } else if (input.searchAliases !== undefined && product.createdByUserId === retailerId) {
        product = await tx.product.update({
          where: { id: product.id, createdByUserId: retailerId },
          data: { searchAliases: buildAutoSearchAliases(product.productName, product.brandName, input.searchAliases) },
        });
      }

      // Upsert into retailer inventory
      const existingInventory = await tx.retailerInventory.findUnique({
        where: { retailerId_productId: { retailerId, productId: product.id } },
      });
      if (existingInventory && input.createOnly) {
        throw new AppError(AppErrorCode.CONFLICT, 'This barcode is already in your inventory. Select Update existing stock.', 409);
      }
      let inventory;
      try {
        inventory = existingInventory
          ? await tx.retailerInventory.update({
              where: { id: existingInventory.id, version: existingInventory.version },
              data: {
                sellingPrice: input.sellingPrice,
                costPrice: input.costPrice !== undefined ? input.costPrice : undefined,
                lowStockThreshold: input.lowStockThreshold,
                version: { increment: 1 },
              },
              include: { product: true },
            })
          : await tx.retailerInventory.create({
        data: {
          retailerId,
          productId: product.id,
          currentStock: input.initialStock,
          sellingPrice: input.sellingPrice,
          costPrice: input.costPrice || 0,
          lowStockThreshold: input.lowStockThreshold,
        },
        include: { product: true },
      });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2025' || error.code === 'P2002')) {
          throw this.inventoryConflict();
        }
        throw error;
      }

      return {
        inventoryId: inventory.id,
        productId: product.id,
        productName: product.productName,
        searchAliases: product.searchAliases,
        barcode: product.manufacturerBarcode || product.systemGeneratedBarcode,
        currentStock: inventory.currentStock,
        version: inventory.version,
        sellingPrice: Number(inventory.sellingPrice),
        costPrice: Number(inventory.costPrice),
        lowStockThreshold: inventory.lowStockThreshold,
        brandName: product.brandName,
        unitOfMeasure: product.unitOfMeasure,
        hasWarranty: product.hasWarranty,
        warrantyDurationMonths: product.warrantyDurationMonths,
      };
    });
  }

  /**
   * Record POS counter sale bill, decrement stock, and raise stock alerts if necessary.
   */
  static async recordSale(retailerId: string, input: CreateSaleInput, transaction?: Prisma.TransactionClient) {
    if (!transaction) await SubscriptionService.getOrProvisionSubscription(retailerId);
    const record = async (tx: Prisma.TransactionClient) => {
      if (input.clientEventId) {
        const eventLock = `pos-sale:${retailerId}:${input.clientEventId}`;
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${eventLock}, 0))`;
        const existing = await tx.retailerSales.findUnique({
          where: { retailerId_clientEventId: { retailerId, clientEventId: input.clientEventId } },
          include: {
            saleItems: { include: { product: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
            retailer: { select: { phoneNumber: true, whatsappNumber: true } },
          },
        });
        if (existing) {
          return {
            saleId: existing.id,
            billNumber: existing.billNumber,
            saleDate: existing.saleDate,
            isGstBill: existing.isGstBill,
            publicBillToken: existing.publicBillToken,
            retailerWhatsappNumber: existing.retailer.whatsappNumber || existing.retailer.phoneNumber || null,
            totalAmount: existing.totalAmount.toNumber(),
            discountAmount: existing.discountAmount.toNumber(),
            taxAmount: existing.taxAmount.toNumber(),
            netAmount: existing.netAmount.toNumber(),
            paymentMethod: existing.paymentMethod,
            customerName: existing.customerName,
            customerPhone: existing.customerPhone,
            ...splitTax(existing.taxAmount),
            items: existing.saleItems.map((item) => ({
              id: item.id,
              productName: item.product.productName,
              quantity: item.quantity,
              unitName: item.unitName || item.product.unitOfMeasure || 'piece',
              unitPrice: item.unitPrice.toNumber(),
              discount: item.discount.toNumber(),
              subtotal: item.subtotal.toNumber(),
              baseUnitQuantity: item.baseUnitQuantity ?? item.quantity,
              gstRate: existing.isGstBill ? InvoiceService.getHsnAndGstRate(item.product.productName).gstRate : 0,
              remainingStock: null,
            })),
            lowStockAlerts: [],
          };
        }
      }

      const saleDate = await SubscriptionService.assertPosSaleInTransaction(tx, retailerId);
      const productIds = [...new Set(input.items.map((item) => item.productId))].sort();
      const retailerUser = await tx.user.findUniqueOrThrow({
        where: { id: retailerId },
        select: { phoneNumber: true, whatsappNumber: true, retailerProfile: { select: { gstNumber: true } } },
      });
      if (input.isGstBill && !retailerUser.retailerProfile?.gstNumber?.trim()) {
        throw new AppError(AppErrorCode.BAD_REQUEST, 'Add a shop GSTIN in Business Settings to issue GST bills', 400);
      }
      if (input.items.some((item) => item.unitTierId)) await UnitBatchService.lockUnitTiers(tx, retailerId);
      // Match stock-in and handover lock order: batches before retailer inventory.
      for (const productId of productIds) await UnitBatchService.lockInventoryBatches(tx, retailerId, productId);
      await tx.$queryRaw`
        SELECT inventory_id FROM retailer_inventory
        WHERE retailer_id = ${retailerId} AND product_id IN (${Prisma.join(productIds)})
        ORDER BY product_id FOR UPDATE
      `;
      const inventoryList = await tx.retailerInventory.findMany({
        where: { retailerId, productId: { in: productIds } },
        include: { product: true },
      });
      const invMap = new Map(inventoryList.map((inv) => [inv.productId, inv]));
      const tiers = await UnitBatchService.getProductUnitTiersByProduct(retailerId,
        input.items.filter((item) => item.unitTierId && invMap.has(item.productId)).map((item) => item.productId), tx);
      const unmatchedIds = input.items.flatMap((item) =>
        item.unitTierId && !tiers.get(item.productId)?.some((tier) => tier.id === item.unitTierId) ? [item.unitTierId] : []);
      const globalTiers = unmatchedIds.length ? await tx.productUnitTier.findMany({
        where: { id: { in: unmatchedIds }, productId: { in: [...invMap.keys()] }, ownerId: null },
      }) : [];
      const remainingByProduct = new Map(inventoryList.map((inv) => [inv.productId, inv.currentStock]));

      let totalGross = new Prisma.Decimal(0);
      let hasAnyWarranty = false;

      // Item calculations
      interface ResolvedItem {
        item: (typeof input.items)[0];
        inv: (typeof inventoryList)[0];
        unitName: string;
        baseUnitQuantity: number;
        lineSubtotal: Prisma.Decimal;
        lineGstRate: number;
      }
      const resolvedItems: ResolvedItem[] = [];

      for (const item of input.items) {
        const inv = invMap.get(item.productId);
        if (!inv) {
          throw new AppError(AppErrorCode.NOT_FOUND, `Product ID ${item.productId} is not in your store inventory`, 404);
        }

        let conversionFactor = 1;
        let unitName = inv.product.unitOfMeasure || 'piece';

        if (item.unitTierId) {
          const availableTiers = tiers.get(item.productId) ?? [];
          const matchedTier = availableTiers.find((t) => t.id === item.unitTierId)
            ?? globalTiers.find((tier) => tier.id === item.unitTierId && tier.productId === item.productId);
          if (!matchedTier) {
            throw new AppError(AppErrorCode.BAD_REQUEST, `Invalid packing unit tier for product "${inv.product.productName}"`, 400);
          }
          conversionFactor = matchedTier.conversionFactor;
          unitName = matchedTier.tierName;
        }

        const baseUnitQuantity = toBaseQuantity(item.quantity, conversionFactor);
        const availableStock = remainingByProduct.get(item.productId)!;
        if (availableStock < baseUnitQuantity) {
          throw new AppError(
            AppErrorCode.STOCK_EXHAUSTED,
            `Insufficient stock for "${inv.product.productName}". Available: ${availableStock} base units, requested: ${baseUnitQuantity} (${item.quantity} ${unitName})`,
            409
          );
        }

        remainingByProduct.set(item.productId, availableStock - baseUnitQuantity);
        const unitPrice = new Prisma.Decimal(item.unitPrice).toDecimalPlaces(2);
        const lineSubtotal = unitPrice.mul(item.quantity).minus(new Prisma.Decimal(item.discount).toDecimalPlaces(2));
        if (lineSubtotal.lt(0)) throw new AppError(AppErrorCode.BAD_REQUEST, 'Line discount exceeds the line amount', 400);
        totalGross = totalGross.plus(lineSubtotal);

        const { gstRate } = InvoiceService.getHsnAndGstRate(inv.product.productName);

        if (inv.product.hasWarranty) {
          hasAnyWarranty = true;
        }

        resolvedItems.push({
          item,
          inv,
          unitName,
          baseUnitQuantity,
          lineSubtotal,
          lineGstRate: input.isGstBill ? gstRate : 0,
        });
      }

      const totalAmount = totalGross;
      const discountAmount = new Prisma.Decimal(input.discountAmount).toDecimalPlaces(2);
      if (discountAmount.gt(totalAmount)) throw new AppError(AppErrorCode.BAD_REQUEST, 'Bill discount exceeds the subtotal', 400);
      const taxableFraction = totalAmount.isZero() ? new Prisma.Decimal(0) : totalAmount.minus(discountAmount).div(totalAmount);
      const finalTaxAmount = resolvedItems.reduce((sum, item) =>
        sum.plus(item.lineSubtotal.mul(taxableFraction).mul(item.lineGstRate).div(100).toDecimalPlaces(2)), new Prisma.Decimal(0));
      const netAmount = totalAmount.minus(discountAmount).plus(finalTaxAmount);

      // 2. Generate unique human-readable bill number & secure public bill token
      const billNumber = `POS-${saleDate.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
      const publicBillToken = crypto.randomBytes(12).toString('base64url');

      // 3. Create the sale record
      const sale = await tx.retailerSales.create({
        data: {
          retailerId,
          saleDate,
          billNumber,
          customerName: input.customerName || null,
          customerPhone: input.customerPhone || null,
          customerEmail: input.customerEmail || null,
          customerAddress: input.customerAddress || null,
          totalAmount,
          discountAmount,
          taxAmount: finalTaxAmount,
          netAmount,
          paymentMethod: input.paymentMethod,
          hasWarrantyItems: hasAnyWarranty,
          isGstBill: input.isGstBill === true,
          publicBillToken,
          clientEventId: input.clientEventId || null,
        },
      });

      // 4. Create sale items, deduct FEFO batches & decrement inventory stock
      const createdItems = [];
      const lowStockAlerts = [];

      for (const resolved of resolvedItems) {
        const { item, inv, unitName, baseUnitQuantity, lineSubtotal, lineGstRate } = resolved;

        let warrantyValidUntil: Date | null = null;
        if (inv.product.hasWarranty && inv.product.warrantyDurationMonths) {
          const validDate = new Date();
          validDate.setMonth(validDate.getMonth() + inv.product.warrantyDurationMonths);
          warrantyValidUntil = validDate;
        }

        // FEFO batch deduction
        const fefoResult = await UnitBatchService.deductInventoryFefo(tx, retailerId, item.productId, baseUnitQuantity);
        const primaryBatchId = fefoResult.consumedBatches[0]?.batchId ?? null;

        const saleItem = await tx.retailerSaleItem.create({
          data: {
            saleId: sale.id,
            productId: item.productId,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            discount: item.discount,
            subtotal: lineSubtotal,
            hasWarranty: inv.product.hasWarranty,
            warrantyValidUntil,
            unitTierId: item.unitTierId || null,
            unitName,
            baseUnitQuantity,
            batchId: primaryBatchId,
          },
        });

        // Decrement stock atomically by baseUnitQuantity
        const [updated] = await tx.$queryRaw<Array<{
          current_stock: number;
          low_stock_threshold: number;
          reorder_quantity: number | null;
        }>>`
          UPDATE retailer_inventory
          SET current_stock = current_stock - ${baseUnitQuantity},
              version = version + 1,
              last_sold_at = NOW(),
              sales_last_7_days = sales_last_7_days + ${baseUnitQuantity},
              sales_last_30_days = sales_last_30_days + ${baseUnitQuantity},
              updated_at = NOW()
          WHERE inventory_id = ${inv.id}
            AND current_stock >= ${baseUnitQuantity}
          RETURNING current_stock, low_stock_threshold, reorder_quantity
        `;

        if (!updated) {
          throw new AppError(
            AppErrorCode.CONFLICT,
            'Inventory state changed. Please refresh and try again.',
            409
          );
        }

        const newStock = updated.current_stock;
        const lowStockThreshold = updated.low_stock_threshold;
        const reorderQuantity = updated.reorder_quantity;

        // Check if low stock threshold breached
        if (newStock <= lowStockThreshold) {
          lowStockAlerts.push({
            productId: item.productId,
            productName: inv.product.productName,
            remainingStock: newStock,
            threshold: lowStockThreshold,
          });

          const existingAlert = await tx.stockAlert.findFirst({
            where: {
              retailerId,
              productId: item.productId,
              OR: [{ actionTaken: 'pending' }, { actionTaken: null }],
            },
            select: { id: true },
          });

          if (existingAlert) {
            await tx.stockAlert.update({
              where: { id: existingAlert.id },
              data: { currentStock: newStock, lowStockThreshold },
            });
          } else {
            await tx.stockAlert.create({
              data: {
                retailerId,
                inventoryId: inv.id,
                productId: item.productId,
                alertType: 'real_time_sale',
                currentStock: newStock,
                lowStockThreshold: lowStockThreshold,
                recommendedQuantity: reorderQuantity || lowStockThreshold * 2,
                actionTaken: 'pending',
              },
            });
          }
        }

        createdItems.push({
          id: saleItem.id,
          productName: inv.product.productName,
          quantity: item.quantity,
          unitName,
          unitPrice: saleItem.unitPrice.toNumber(),
          discount: saleItem.discount.toNumber(),
          subtotal: saleItem.subtotal.toNumber(),
          baseUnitQuantity,
          gstRate: lineGstRate,
          remainingStock: newStock,
        });
      }

      return {
        saleId: sale.id,
        billNumber: sale.billNumber,
        saleDate: sale.saleDate,
        isGstBill: sale.isGstBill,
        publicBillToken: sale.publicBillToken,
        retailerWhatsappNumber: retailerUser?.whatsappNumber || retailerUser?.phoneNumber || null,
        totalAmount: sale.totalAmount.toNumber(),
        discountAmount: sale.discountAmount.toNumber(),
        taxAmount: sale.taxAmount.toNumber(),
        netAmount: sale.netAmount.toNumber(),
        paymentMethod: sale.paymentMethod,
        customerName: sale.customerName,
        customerPhone: sale.customerPhone,
        ...splitTax(sale.taxAmount),
        items: createdItems,
        lowStockAlerts,
      };
    };
    return transaction ? record(transaction) : prisma.$transaction(record);
  }

  /**
   * Safe customer-facing public bill retrieval by token.
   * Strips all internal costs, margins, inventories, and credentials.
   */
  static async getPublicRetailBill(billToken: string) {
    if (!/^[A-Za-z0-9_-]{16}$/.test(billToken)) {
      throw new AppError(AppErrorCode.NOT_FOUND, 'Bill not found or invalid token', 404);
    }

    const sale = await prisma.retailerSales.findUnique({
      where: { publicBillToken: billToken },
      include: {
        retailer: {
          select: {
            businessName: true,
            fullName: true,
            phoneNumber: true,
            whatsappNumber: true,
            retailerProfile: { select: { gstNumber: true } },
            addresses: { take: 1, orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }], select: { addressLine1: true, addressLine2: true, city: true, state: true, postalCode: true } },
          },
        },
        saleItems: {
          include: {
            product: { select: { productName: true } },
          },
        },
      },
    });

    if (!sale) {
      throw new AppError(AppErrorCode.NOT_FOUND, 'Bill not found or invalid token', 404);
    }

    const primaryAddress = sale.retailer.addresses[0];
    const formattedAddress = primaryAddress
      ? [primaryAddress.addressLine1, primaryAddress.addressLine2, primaryAddress.city, primaryAddress.state, primaryAddress.postalCode]
          .filter(Boolean)
          .join(', ')
      : null;

    const items = sale.saleItems.map((item) => {
      const { gstRate } = InvoiceService.getHsnAndGstRate(item.product.productName);
      return {
        productName: item.product.productName,
        unitName: item.unitName || 'piece',
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        discount: Number(item.discount),
        subtotal: Number(item.subtotal),
        gstRate: sale.isGstBill ? gstRate : 0,
      };
    });

    const taxNum = Number(sale.taxAmount);

    return {
      shop: {
        businessName: sale.retailer.businessName || sale.retailer.fullName,
        address: formattedAddress,
        phoneNumber: sale.retailer.phoneNumber,
        whatsappNumber: sale.retailer.whatsappNumber || sale.retailer.phoneNumber,
        ...(sale.isGstBill ? { gstNumber: sale.retailer.retailerProfile?.gstNumber || null } : {}),
      },
      bill: {
        billNumber: sale.billNumber,
        saleDate: sale.saleDate,
        isGstBill: sale.isGstBill,
        customerName: sale.customerName,
        paymentMethod: sale.paymentMethod,
        totalAmount: Number(sale.totalAmount),
        discountAmount: Number(sale.discountAmount),
        taxAmount: taxNum,
        netAmount: Number(sale.netAmount),
        ...splitTax(sale.taxAmount),
        items,
      },
    };
  }
}
