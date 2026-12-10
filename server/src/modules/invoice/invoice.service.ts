import crypto from 'crypto';
import prisma from '../../db';
import { AppError, AppErrorCode } from '../../utils/app-error';
import { Prisma } from '@prisma/client';
import {
  InvoiceRecord,
  InvoiceItemSnapshot,
  GenerateInvoicePayload,
  VerifyInvoiceResult,
  PublicInvoiceVerificationResult,
  Gstr1ExportRow,
  Gstr1FilterQuery
} from './invoice.types';
import { isPublicInvoiceId, toPublicInvoiceVerification } from './invoice-public';
import { SchemeService } from '../schemes/scheme.service';

const normalizePem = (key?: string) => key?.trim().replace(/\\n/g, '\n');
const activeInvoiceKeyVersion = 'ecdsa-p256-v2';
let invoiceKeys: { privateKey: crypto.KeyObject; publicKey: crypto.KeyObject } | undefined;

function getInvoiceKeys() {
  if (invoiceKeys) return invoiceKeys;
  const privatePem = normalizePem(process.env.INVOICE_PRIVATE_KEY);
  const publicPem = normalizePem(process.env.INVOICE_PUBLIC_KEY);
  if (!privatePem && !publicPem && process.env.NODE_ENV !== 'production') {
    invoiceKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    return invoiceKeys;
  }
  if (!privatePem || !publicPem) {
    throw new Error('Invoice signing requires INVOICE_PRIVATE_KEY and INVOICE_PUBLIC_KEY (ECDSA P-256 PEM).');
  }
  const privateKey = crypto.createPrivateKey(privatePem);
  const publicKey = crypto.createPublicKey(publicPem);
  if ([privateKey, publicKey].some((key) => key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')) {
    throw new Error('Invoice signing requires a P-256 key pair.');
  }
  if (!crypto.createPublicKey(privateKey).equals(publicKey)) {
    throw new Error('Invoice public key does not match the private key.');
  }
  invoiceKeys = { privateKey, publicKey };
  return invoiceKeys;
}

type CoreInvoiceSignature = Pick<InvoiceRecord,
  'invoiceNumber' | 'orderId' | 'taxableAmount' | 'totalInvoiceAmount' | 'wholesalerGstin' | 'retailerGstin' | 'issuedAt'>;
type InvoiceSignature = CoreInvoiceSignature & Pick<InvoiceRecord,
  'cgstAmount' | 'sgstAmount' | 'igstAmount' | 'totalTaxAmount'>;

function invoiceSignatureFields(payload: CoreInvoiceSignature) {
  return [
    payload.invoiceNumber, payload.orderId, payload.taxableAmount.toFixed(2),
    payload.totalInvoiceAmount.toFixed(2), payload.wholesalerGstin, payload.retailerGstin, payload.issuedAt,
  ];
}

function canonicalInvoice(payload: InvoiceSignature): Buffer {
  return Buffer.from(JSON.stringify([
    activeInvoiceKeyVersion, ...invoiceSignatureFields(payload),
    payload.cgstAmount.toFixed(2), payload.sgstAmount.toFixed(2),
    payload.igstAmount.toFixed(2), payload.totalTaxAmount.toFixed(2),
  ]), 'utf8');
}

// Default HSN lookup mapping for staples & FMCG
const HSN_CODE_MAP: Record<string, { hsn: string; gstRate: number }> = {
  'atta': { hsn: '1901', gstRate: 5 },
  'aashirvaad': { hsn: '1901', gstRate: 5 },
  'flour': { hsn: '1901', gstRate: 5 },
  'rice': { hsn: '1006', gstRate: 5 },
  'basmati': { hsn: '1006', gstRate: 5 },
  'oil': { hsn: '1512', gstRate: 5 },
  'sunflower': { hsn: '1512', gstRate: 5 },
  'fortune': { hsn: '1512', gstRate: 5 },
  'salt': { hsn: '2501', gstRate: 0 },
  'tata salt': { hsn: '2501', gstRate: 0 },
  'sugar': { hsn: '1701', gstRate: 5 },
  'dal': { hsn: '0713', gstRate: 5 },
  'pulses': { hsn: '0713', gstRate: 5 },
  'default': { hsn: '2106', gstRate: 5 },
};

export class InvoiceService {
  static async verifyPublicInvoice(invoiceId: string): Promise<PublicInvoiceVerificationResult | null> {
    if (!isPublicInvoiceId(invoiceId)) return null;
    const exists = await prisma.invoice.findUnique({ where: { id: invoiceId }, select: { id: true } });
    if (!exists) return null;
    return toPublicInvoiceVerification(await this.verifyInvoiceIntegrity(invoiceId));
  }

  /**
   * Helper to derive HSN code and GST rate from product name.
   */
  static getHsnAndGstRate(productName: string): { hsn: string; gstRate: number } {
    const lower = productName.toLowerCase();
    for (const [keyword, data] of Object.entries(HSN_CODE_MAP)) {
      if (lower.includes(keyword)) {
        return data;
      }
    }
    return HSN_CODE_MAP.default;
  }

  /**
   * Helper to convert numbers to Indian Rupees in words.
   */
  static numberToWords(num: number): string {
    const a = [
      '', 'One ', 'Two ', 'Three ', 'Four ', 'Five ', 'Six ', 'Seven ', 'Eight ', 'Nine ',
      'Ten ', 'Eleven ', 'Twelve ', 'Thirteen ', 'Fourteen ', 'Fifteen ', 'Sixteen ',
      'Seventeen ', 'Eighteen ', 'Nineteen '
    ];
    const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

    const formatUnderThousand = (n: number): string => {
      let str = '';
      if (n > 99) {
        str += a[Math.floor(n / 100)] + 'Hundred ';
        n %= 100;
      }
      if (n > 19) {
        str += b[Math.floor(n / 10)] + ' ' + a[n % 10];
      } else if (n > 0) {
        str += a[n];
      }
      return str;
    };

    const whole = Math.floor(num);
    const paise = Math.round((num - whole) * 100);

    if (whole === 0) return 'Zero Rupees Only';

    const crore = Math.floor(whole / 10000000);
    const lakh = Math.floor((whole % 10000000) / 100000);
    const thousand = Math.floor((whole % 100000) / 1000);
    const remainder = whole % 1000;

    let res = '';
    if (crore > 0) res += formatUnderThousand(crore) + 'Crore ';
    if (lakh > 0) res += formatUnderThousand(lakh) + 'Lakh ';
    if (thousand > 0) res += formatUnderThousand(thousand) + 'Thousand ';
    if (remainder > 0) res += formatUnderThousand(remainder);

    res = res.trim() + ' Rupees';
    if (paise > 0) {
      res += ' and ' + formatUnderThousand(paise).trim() + ' Paise';
    }
    return res + ' Only';
  }

  static computeSignatureHash(payload: InvoiceSignature): string {
    return crypto.sign('sha256', canonicalInvoice(payload), getInvoiceKeys().privateKey).toString('base64');
  }

  /**
   * Build dynamic signed QR code data string and verification URL.
   */
  static buildQrCodeData(invoice: {
    id: string;
    invoiceNumber: string;
    orderNumber: string;
    wholesalerGstin: string;
    retailerGstin: string;
    totalInvoiceAmount: number;
    issuedAt: string;
    signatureHash: string;
  }): { qrCodeData: string; verificationUrl: string } {
    const verificationUrl = `/verify/invoice/${invoice.id}`;
    const qrPayload = JSON.stringify({
      v: '1.0',
      inv: invoice.invoiceNumber,
      po: invoice.orderNumber,
      sellerGst: invoice.wholesalerGstin,
      buyerGst: invoice.retailerGstin,
      total: invoice.totalInvoiceAmount,
      date: invoice.issuedAt,
      sig: invoice.signatureHash.slice(0, 16),
      url: verificationUrl,
    });

    return {
      qrCodeData: qrPayload,
      verificationUrl,
    };
  }

  /**
   * Map a persisted `invoices` row to the API-facing InvoiceRecord shape.
   */
  static mapRowToRecord(dbInv: Prisma.InvoiceGetPayload<object>): InvoiceRecord {
    return {
      id: dbInv.id,
      invoiceNumber: dbInv.invoiceNumber,
      orderId: dbInv.orderId,
      orderNumber: dbInv.orderNumber,
      wholesalerId: dbInv.wholesalerId,
      wholesalerName: dbInv.wholesalerName,
      wholesalerGstin: dbInv.wholesalerGstin ?? '',
      wholesalerState: dbInv.wholesalerState,
      wholesalerAddress: dbInv.wholesalerAddress,
      retailerId: dbInv.retailerId,
      retailerName: dbInv.retailerName,
      retailerGstin: dbInv.retailerGstin ?? '',
      retailerState: dbInv.retailerState,
      retailerAddress: dbInv.retailerAddress,
      placeOfSupply: dbInv.retailerState,
      isInterState: dbInv.isInterState,
      taxableAmount: Number(dbInv.taxableAmount),
      cgstAmount: Number(dbInv.cgstAmount),
      sgstAmount: Number(dbInv.sgstAmount),
      igstAmount: Number(dbInv.igstAmount),
      totalTaxAmount: Number(dbInv.totalTaxAmount),
      totalInvoiceAmount: Number(dbInv.totalInvoiceAmount),
      totalAmountInWords: InvoiceService.numberToWords(Number(dbInv.totalInvoiceAmount)),
      itemsSnapshot: dbInv.itemsSnapshot as unknown as InvoiceItemSnapshot[],
      signatureHash: dbInv.signatureHash,
      qrCodeData: dbInv.qrCodeData,
      verificationUrl: `/verify/invoice/${dbInv.id}`,
      status: dbInv.status as 'issued' | 'cancelled',
      issuedAt: dbInv.issuedAt.toISOString(),
      createdAt: dbInv.createdAt.toISOString(),
    };
  }

  /**
   * Auto-generate an immutable B2B GST Tax Invoice for an order.
   */
  private static async pricedLines(
    db: Pick<Prisma.TransactionClient, 'chatMessage'>,
    order: { id: string; discountAmount: Prisma.Decimal; finalPriceAcceptedAt: Date | null; orderItems: Array<{
      id: string; productId: string; quantity: number; dispatchedQuantity: number; backorderQuantity: number;
      unitName: string | null; finalUnitPrice: Prisma.Decimal | null; quotedUnitPrice: Prisma.Decimal | null;
      product: { productName: string; manufacturerBarcode: string | null; systemGeneratedBarcode: string | null; unitOfMeasure: string };
    }> },
    useDispatched: boolean,
  ) {
    const lockedSchemes = order.discountAmount?.gt(0)
      ? await SchemeService.getLockedSummary(order.id, order.finalPriceAcceptedAt, db) : null;
    const partial = useDispatched && order.orderItems.some((item) => item.backorderQuantity > 0);
    const grossOrder = order.orderItems.reduce((sum, item) =>
      sum.plus(new Prisma.Decimal(item.finalUnitPrice ?? item.quotedUnitPrice ?? 0).mul(item.quantity)), new Prisma.Decimal(0));
    return order.orderItems.filter((item) => !partial || item.dispatchedQuantity > 0 || !item.backorderQuantity).map((item) => {
      const unitPrice = item.finalUnitPrice ?? item.quotedUnitPrice;
      if (unitPrice == null) {
        throw new AppError(AppErrorCode.CONFLICT, 'Cannot invoice an order line without a persisted price', 409);
      }
      const quantity = useDispatched ? item.dispatchedQuantity || item.quantity : item.quantity;
      const schemeDiscount = partial && grossOrder.gt(0)
        ? order.discountAmount.mul(unitPrice).mul(quantity).div(grossOrder).toDecimalPlaces(2).toNumber()
        : lockedSchemes?.lineBenefitsByItemId?.[item.id]?.discountAmount ?? 0;
      return {
        productId: item.productId,
        productName: item.product.productName,
        sku: item.product.manufacturerBarcode || item.product.systemGeneratedBarcode || '',
        quantity,
        unit: item.unitName ?? item.product.unitOfMeasure,
        unitPrice: Number(unitPrice),
        schemeDiscount,
      };
    });
  }

  static async estimateLandedTotal(db: Prisma.TransactionClient, orderId: string, useDispatched = false): Promise<Prisma.Decimal | undefined> {
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { orderItems: { include: { product: true } } } });
    if (!order.orderItems.length) return undefined;
    const lines = await this.pricedLines(db, order, useDispatched);
    return lines.reduce((total, line) => {
      const taxable = this.lineTaxableAmount(line);
      return total.plus(taxable.plus(taxable.mul(this.getHsnAndGstRate(line.productName).gstRate).div(100)));
    }, new Prisma.Decimal(0)).toDecimalPlaces(2);
  }

  private static lineTaxableAmount(item: { quantity: number; unitPrice: number; schemeDiscount: number }) {
    return Prisma.Decimal.max(0, new Prisma.Decimal(item.quantity).mul(item.unitPrice).minus(item.schemeDiscount));
  }

  static async autoGenerateInvoiceForOrder(
    payload: GenerateInvoicePayload,
    transaction?: Prisma.TransactionClient,
  ): Promise<InvoiceRecord> {
    const db = transaction ?? prisma;
    const dbOrder = await db.order.findFirst({
      where: { OR: [{ id: payload.orderId }, { orderNumber: payload.orderId }] },
      include: {
        retailer: { include: {
          retailerProfile: true,
          addresses: { take: 1, orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] },
        } },
        wholesaler: { include: {
          wholesalerProfile: true,
          addresses: { take: 1, orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }] },
        } },
        orderItems: { include: { product: true } },
      },
    });
    if (!dbOrder) throw new AppError(AppErrorCode.NOT_FOUND, 'Order not found', 404);

    const { id: orderId, orderNumber, wholesalerId, retailerId, wholesaler, retailer } = dbOrder;
    const existing = await db.invoice.findUnique({ where: { orderId } });
    if (existing) return InvoiceService.mapRowToRecord(existing);
    if (!dbOrder.orderItems.length) {
      throw new AppError(AppErrorCode.CONFLICT, 'Cannot issue an invoice for an order with no line items', 409);
    }

    const formatAddress = (address: typeof wholesaler.addresses[number] | undefined) =>
      address ? [address.addressLine1, address.addressLine2, address.city, address.state, address.postalCode].filter(Boolean).join(', ') : '';
    const wholesalerName = wholesaler.businessName || wholesaler.fullName;
    const wholesalerGstin = wholesaler.wholesalerProfile?.gstNumber ?? '';
    const wholesalerState = wholesaler.addresses[0]?.state?.trim() ?? '';
    const wholesalerAddress = formatAddress(wholesaler.addresses[0]);
    const retailerName = retailer.businessName || retailer.fullName;
    const retailerGstin = retailer.retailerProfile?.gstNumber ?? '';
    const retailerState = retailer.addresses[0]?.state?.trim() ?? '';
    const retailerAddress = formatAddress(retailer.addresses[0]);
    const supplierStateCode = wholesalerGstin.match(/^\d{2}/)?.[0];
    const buyerStateCode = retailerGstin.match(/^\d{2}/)?.[0];
    const isInterState = supplierStateCode && buyerStateCode
      ? supplierStateCode !== buyerStateCode
      : Boolean(wholesalerState && retailerState && wholesalerState.toLowerCase() !== retailerState.toLowerCase());

    const rawItems = await this.pricedLines(db, dbOrder, true);

    let totalTaxable = new Prisma.Decimal(0);
    let totalCgst = new Prisma.Decimal(0);
    let totalSgst = new Prisma.Decimal(0);
    let totalIgst = new Prisma.Decimal(0);
  
    const itemsSnapshot: InvoiceItemSnapshot[] = rawItems.map((item, index) => {
      const hsnData = InvoiceService.getHsnAndGstRate(item.productName);
      const { hsn: hsnCode, gstRate } = hsnData;
  
      const taxableAmount = this.lineTaxableAmount(item);
      totalTaxable = totalTaxable.plus(taxableAmount);
  
      let cgstRate = 0;
      let cgstAmount = new Prisma.Decimal(0);
      let sgstRate = 0;
      let sgstAmount = new Prisma.Decimal(0);
      let igstRate = 0;
      let igstAmount = new Prisma.Decimal(0);
  
      if (isInterState) {
        igstRate = gstRate;
        igstAmount = taxableAmount.mul(igstRate).div(100);
        totalIgst = totalIgst.plus(igstAmount);
      } else {
        cgstRate = gstRate / 2;
        cgstAmount = taxableAmount.mul(cgstRate).div(100);
        sgstRate = gstRate / 2;
        sgstAmount = taxableAmount.mul(sgstRate).div(100);
        totalCgst = totalCgst.plus(cgstAmount);
        totalSgst = totalSgst.plus(sgstAmount);
      }
  
      const totalLineAmount = taxableAmount.plus(cgstAmount).plus(sgstAmount).plus(igstAmount);
  
      return {
        itemId: `item-inv-${index + 1}`,
        productId: item.productId,
        productName: item.productName,
        sku: item.sku,
        hsnCode,
        quantity: item.quantity,
        unit: item.unit,
        unitPrice: item.unitPrice,
        taxableAmount: taxableAmount.toNumber(),
        gstRate,
        cgstRate,
        cgstAmount: cgstAmount.toNumber(),
        sgstRate,
        sgstAmount: sgstAmount.toNumber(),
        igstRate,
        igstAmount: igstAmount.toNumber(),
        totalLineAmount: totalLineAmount.toNumber(),
      };
    });

    const totalTaxAmount = totalCgst.plus(totalSgst).plus(totalIgst);
    const totalInvoiceAmount = totalTaxable.plus(totalTaxAmount);
  
    // 4. Generate Standardized Tax Invoice Number (uniqueness is DB-enforced)
    const invoiceNumber = await InvoiceService.nextInvoiceNumber(db);
    const invoiceId = crypto.randomUUID();
    const issuedAt = new Date().toISOString();
  
    // Persist the same two-decimal values that are covered by the signature.
    const amounts = {
      taxableAmount: totalTaxable.toDecimalPlaces(2),
      cgstAmount: totalCgst.toDecimalPlaces(2),
      sgstAmount: totalSgst.toDecimalPlaces(2),
      igstAmount: totalIgst.toDecimalPlaces(2),
      totalTaxAmount: totalTaxAmount.toDecimalPlaces(2),
      totalInvoiceAmount: totalInvoiceAmount.toDecimalPlaces(2),
    };
    const signatureHash = InvoiceService.computeSignatureHash({
      invoiceNumber,
      orderId,
      taxableAmount: amounts.taxableAmount.toNumber(),
      totalInvoiceAmount: amounts.totalInvoiceAmount.toNumber(),
      cgstAmount: amounts.cgstAmount.toNumber(),
      sgstAmount: amounts.sgstAmount.toNumber(),
      igstAmount: amounts.igstAmount.toNumber(),
      totalTaxAmount: amounts.totalTaxAmount.toNumber(),
      wholesalerGstin,
      retailerGstin,
      issuedAt,
    });
  
    // 6. Generate QR Code Payload & Link
    const { qrCodeData } = InvoiceService.buildQrCodeData({
      id: invoiceId,
      invoiceNumber,
      orderNumber,
      wholesalerGstin,
      retailerGstin,
      totalInvoiceAmount: amounts.totalInvoiceAmount.toNumber(),
      issuedAt,
      signatureHash,
    });
  
    // 7. Persist to PostgreSQL (single source of truth; errors surface to the caller)
    let created;
    try {
      created = await db.invoice.create({
        data: {
          id: invoiceId,
          invoiceNumber,
          orderId,
          orderNumber,
          wholesalerId,
          wholesalerName,
          wholesalerGstin: wholesalerGstin || null,
          wholesalerState,
          wholesalerAddress,
          retailerId,
          retailerName,
          retailerGstin: retailerGstin || null,
          retailerState,
          retailerAddress,
          ...amounts,
          itemsSnapshot: itemsSnapshot as unknown as Prisma.InputJsonValue,
          signatureHash,
          keyVersion: activeInvoiceKeyVersion,
          qrCodeData,
          isInterState,
          status: 'issued',
          issuedAt: new Date(issuedAt),
        },
      });
    } catch (e: any) {
      // Concurrent generation for the same order: the unique orderId constraint returns
      // the already-persisted invoice instead of failing the request.
      if (!transaction && e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const concurrent = await prisma.invoice.findUnique({ where: { orderId } });
        if (concurrent) return InvoiceService.mapRowToRecord(concurrent);
      }
      throw e;
    }

    return InvoiceService.mapRowToRecord(created);
  }

  /**
   * Produce the next sequential invoice number: INV-<FY><serial>.
   * Reads the current max and lets the unique index reject any race.
   */
  static async nextInvoiceNumber(db: Pick<Prisma.TransactionClient, 'invoice'> = prisma): Promise<string> {
    const year = new Date().getFullYear();
    const prefix = `INV-${year}-`;
    const latest = await db.invoice.findFirst({
      where: { invoiceNumber: { startsWith: prefix } },
      orderBy: { invoiceNumber: 'desc' },
      select: { invoiceNumber: true },
    });
    const nextSerial = latest ? parseInt(latest.invoiceNumber.slice(prefix.length), 10) + 1 : 1;
    return `${prefix}${String(nextSerial).padStart(4, '0')}`;
  }

  /**
   * Retrieve invoice by ID, Invoice Number, Order ID, or Order Number.
   * Backed strictly by the PostgreSQL `invoices` table.
   */
  static async getInvoiceById(identifier: string): Promise<InvoiceRecord | null> {
    // Unique-backed lookups first (index hits on id / invoice_number / order_id)
    const dbInv =
      (await prisma.invoice.findUnique({ where: { id: identifier } })) ??
      (await prisma.invoice.findUnique({ where: { invoiceNumber: identifier } })) ??
      (await prisma.invoice.findUnique({ where: { orderId: identifier } })) ??
      (await prisma.invoice.findFirst({ where: { orderNumber: identifier } }));

    return dbInv ? InvoiceService.mapRowToRecord(dbInv) : null;
  }

  /**
   * Retrieve invoice by Order ID (unique-backed index hit).
   */
  static async getInvoiceByOrderId(orderId: string): Promise<InvoiceRecord | null> {
    const dbInv = await prisma.invoice.findUnique({ where: { orderId } });
    return dbInv ? InvoiceService.mapRowToRecord(dbInv) : null;
  }

  /**
   * Cryptographic verification to detect if invoice payload has been altered.
   */
  static async verifyInvoiceIntegrity(
    invoiceId: string,
    simulatedTamperedPayload?: {
      taxableAmount?: number;
      totalInvoiceAmount?: number;
      wholesalerGstin?: string;
      retailerGstin?: string;
    }
  ): Promise<VerifyInvoiceResult> {
    const invoice = await this.getInvoiceById(invoiceId);
    if (!invoice) {
      return {
        authentic: false,
        invoiceId,
        invoiceNumber: 'UNKNOWN',
        orderNumber: 'UNKNOWN',
        verifiedAt: new Date().toISOString(),
        signatureHash: '',
        storedSignatureHash: '',
        isTampered: true,
        message: 'Invoice not found in authentic government-compliant records.',
      };
    }
    const keyMetadata = await prisma.invoice.findUnique({
      where: { id: invoice.id },
      select: { keyVersion: true },
    });
    const keyVersion = keyMetadata?.keyVersion || 'v1';

    // Determine payload to re-hash
    const taxableAmount = simulatedTamperedPayload?.taxableAmount !== undefined
      ? simulatedTamperedPayload.taxableAmount
      : invoice.taxableAmount;

    const totalInvoiceAmount = simulatedTamperedPayload?.totalInvoiceAmount !== undefined
      ? simulatedTamperedPayload.totalInvoiceAmount
      : invoice.totalInvoiceAmount;

    const wholesalerGstin = simulatedTamperedPayload?.wholesalerGstin ?? invoice.wholesalerGstin;
    const retailerGstin = simulatedTamperedPayload?.retailerGstin ?? invoice.retailerGstin;

    const signaturePayload: InvoiceSignature = {
      ...invoice,
      taxableAmount,
      totalInvoiceAmount,
      wholesalerGstin,
      retailerGstin,
    };
    let isMatch = false;
    if (keyVersion === activeInvoiceKeyVersion) {
      const publicKey = getInvoiceKeys().publicKey;
      isMatch = crypto.verify('sha256', canonicalInvoice(signaturePayload), publicKey, Buffer.from(invoice.signatureHash, 'base64'));
    } else if (keyVersion === 'v1' || keyVersion === 'v2') {
      const legacyCanonical = invoiceSignatureFields(signaturePayload).join('|');
      if (keyVersion === 'v1' && /^[a-f0-9]{64}$/i.test(invoice.signatureHash)) {
        const salt = process.env.INVOICE_SALT || 'sharvin_gst_secure_salt_2026';
        const expected = crypto.createHash('sha256').update(legacyCanonical + '|' + salt).digest();
        isMatch = crypto.timingSafeEqual(Buffer.from(invoice.signatureHash, 'hex'), expected);
      } else {
        const publicKey = normalizePem(process.env['INVOICE_PUBLIC_KEY_' + keyVersion.toUpperCase()])
          || (keyVersion === 'v1' ? normalizePem(process.env.INVOICE_SIGNING_PUBLIC_KEY) : undefined);
        if (publicKey) {
          try {
            isMatch = crypto.verify('RSA-SHA256', Buffer.from(legacyCanonical), publicKey, Buffer.from(invoice.signatureHash, 'base64'));
          } catch {
            isMatch = false;
          }
        }
      }
    }

    if (!isMatch) {
      return {
        authentic: false,
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        orderNumber: invoice.orderNumber,
        verifiedAt: new Date().toISOString(),
        signatureHash: invoice.signatureHash,
        storedSignatureHash: invoice.signatureHash,
        isTampered: true,
        invoice,
        tamperDetails: 'Digital signature mismatch: Core tax, GSTIN, or total valuation fields have been altered.',
        message: 'Invalid/Tampered Invoice! Cryptographic verification failed.',
      };
    }

    return {
      authentic: true,
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      orderNumber: invoice.orderNumber,
      verifiedAt: new Date().toISOString(),
      signatureHash: invoice.signatureHash,
      storedSignatureHash: invoice.signatureHash,
      isTampered: false,
      invoice,
      message: 'Authentic Official GST Tax Invoice. Digital signature verified and sealed.',
    };
  }

  /**
   * List invoices for Wholesaler or Retailer with date range filtering.
   */
  static async listInvoices(
    userId: string,
    userRole: string,
    filters?: Gstr1FilterQuery
  ): Promise<InvoiceRecord[]> {
    const tenantFilter = userRole === 'wholesaler' ? { wholesalerId: userId } : { retailerId: userId };
    const issuedAt: Prisma.DateTimeFilter = {};
    if (filters?.period) {
      const now = new Date();
      if (filters.period === 'current_month') {
        issuedAt.gte = new Date(now.getFullYear(), now.getMonth(), 1);
      } else if (filters.period === 'last_quarter') {
        issuedAt.gte = new Date(now.getFullYear(), now.getMonth() - 3, 1);
      } else if (filters.period === 'custom' && filters.startDate) {
        const start = new Date(filters.startDate);
        const end = filters.endDate ? new Date(filters.endDate) : now;
        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) return [];
        issuedAt.gte = start;
        issuedAt.lte = end;
      }
    }
    const rows = await prisma.invoice.findMany({
      where: { ...tenantFilter, ...(Object.keys(issuedAt).length ? { issuedAt } : {}) },
      orderBy: { issuedAt: 'desc' },
    });
    return rows.map((row) => InvoiceService.mapRowToRecord(row));
  }

  /**
   * Generate CA GSTR-1 B2B Export rows.
   */
  static async generateGstr1Rows(
    wholesalerId: string,
    query: Gstr1FilterQuery
  ): Promise<Gstr1ExportRow[]> {
    const invoices = await this.listInvoices(wholesalerId, 'wholesaler', query);
    const rows: Gstr1ExportRow[] = [];

    for (const inv of invoices) {
      const stateCode = inv.retailerGstin.match(/^\d{2}/)?.[0];
      const placeOfSupply = stateCode && inv.placeOfSupply ? `${inv.placeOfSupply} (${stateCode})` : inv.placeOfSupply || stateCode || '';
      // Each invoice item rate represents a separate row in GSTR-1 Table 4
      for (const item of inv.itemsSnapshot) {
        rows.push({
          gstinRecipient: inv.retailerGstin,
          receiverName: inv.retailerName,
          invoiceNumber: inv.invoiceNumber,
          invoiceDate: new Date(inv.issuedAt).toLocaleDateString('en-GB'),
          invoiceValue: inv.totalInvoiceAmount,
          placeOfSupply,
          reverseCharge: 'N',
          applicablePercentageTax: 'Regular',
          invoiceType: 'Regular B2B',
          ratePercent: item.gstRate,
          taxableValue: item.taxableAmount,
          cessAmount: 0.00,
          cgstAmount: item.cgstAmount,
          sgstAmount: item.sgstAmount,
          igstAmount: item.igstAmount,
        });
      }
    }

    return rows;
  }

  /**
   * Format GSTR-1 rows into an RFC-4180 compliant CSV string.
   */
  static formatGstr1Csv(rows: Gstr1ExportRow[]): string {
    const headers = [
      'GSTIN/UIN of Recipient',
      'Receiver Name',
      'Invoice Number',
      'Invoice Date',
      'Invoice Value',
      'Place Of Supply',
      'Reverse Charge',
      'Applicable % of Tax Rate',
      'Invoice Type',
      'Rate (%)',
      'Taxable Value (₹)',
      'Cess Amount (₹)',
      'CGST Amount (₹)',
      'SGST Amount (₹)',
      'IGST Amount (₹)',
    ];

    const escapeCsv = (str: any) => {
      const val = str === null || str === undefined ? '' : String(str);
      if (val.includes(',') || val.includes('"') || val.includes('\n')) {
        return `"${val.replace(/"/g, '""')}"`;
      }
      return val;
    };

    const lines = [
      '# SharVin B2B Commerce - Official GSTR-1 B2B Outward Supplies Tax Export',
      headers.map(escapeCsv).join(','),
      ...rows.map((r) => [
        escapeCsv(r.gstinRecipient),
        escapeCsv(r.receiverName),
        escapeCsv(r.invoiceNumber),
        escapeCsv(r.invoiceDate),
        escapeCsv(r.invoiceValue.toFixed(2)),
        escapeCsv(r.placeOfSupply),
        escapeCsv(r.reverseCharge),
        escapeCsv(r.applicablePercentageTax),
        escapeCsv(r.invoiceType),
        escapeCsv(r.ratePercent),
        escapeCsv(r.taxableValue.toFixed(2)),
        escapeCsv(r.cessAmount.toFixed(2)),
        escapeCsv(r.cgstAmount.toFixed(2)),
        escapeCsv(r.sgstAmount.toFixed(2)),
        escapeCsv(r.igstAmount.toFixed(2)),
      ].join(',')),
    ];

    return lines.join('\r\n');
  }

  /**
   * Format GSTR-1 rows into a clean XML Spreadsheet (compatible with all Microsoft Excel versions).
   */
  static formatGstr1ExcelXml(rows: Gstr1ExportRow[]): string {
    const escapeXml = (str: any) => {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
    };

    const headerCols = [
      'GSTIN/UIN of Recipient', 'Receiver Name', 'Invoice Number', 'Invoice Date',
      'Invoice Value', 'Place Of Supply', 'Reverse Charge', 'Tax Rate %',
      'Invoice Type', 'Rate (%)', 'Taxable Value', 'Cess Amount',
      'CGST Amount', 'SGST Amount', 'IGST Amount'
    ];

    let tableRows = `
    <Row ss:StyleID="Header">
      ${headerCols.map((h) => `<Cell><Data ss:Type="String">${escapeXml(h)}</Data></Cell>`).join('\n      ')}
    </Row>`;

    for (const r of rows) {
      tableRows += `
    <Row>
      <Cell><Data ss:Type="String">${escapeXml(r.gstinRecipient)}</Data></Cell>
      <Cell><Data ss:Type="String">${escapeXml(r.receiverName)}</Data></Cell>
      <Cell><Data ss:Type="String">${escapeXml(r.invoiceNumber)}</Data></Cell>
      <Cell><Data ss:Type="String">${escapeXml(r.invoiceDate)}</Data></Cell>
      <Cell><Data ss:Type="Number">${r.invoiceValue}</Data></Cell>
      <Cell><Data ss:Type="String">${escapeXml(r.placeOfSupply)}</Data></Cell>
      <Cell><Data ss:Type="String">${escapeXml(r.reverseCharge)}</Data></Cell>
      <Cell><Data ss:Type="String">${escapeXml(r.applicablePercentageTax)}</Data></Cell>
      <Cell><Data ss:Type="String">${escapeXml(r.invoiceType)}</Data></Cell>
      <Cell><Data ss:Type="Number">${r.ratePercent}</Data></Cell>
      <Cell><Data ss:Type="Number">${r.taxableValue}</Data></Cell>
      <Cell><Data ss:Type="Number">${r.cessAmount}</Data></Cell>
      <Cell><Data ss:Type="Number">${r.cgstAmount}</Data></Cell>
      <Cell><Data ss:Type="Number">${r.sgstAmount}</Data></Cell>
      <Cell><Data ss:Type="Number">${r.igstAmount}</Data></Cell>
    </Row>`;
    }

    return `<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
 <Styles>
  <Style ss:ID="Default" ss:Name="Normal">
   <Alignment ss:Vertical="Center"/>
   <Font ss:FontName="Calibri" ss:Size="11"/>
  </Style>
  <Style ss:ID="Header">
   <Font ss:FontName="Calibri" ss:Size="11" ss:Bold="1" ss:Color="#FFFFFF"/>
   <Interior ss:Color="#1A365D" ss:Pattern="Solid"/>
   <Alignment ss:Horizontal="Center" ss:Vertical="Center"/>
  </Style>
 </Styles>
 <Worksheet ss:Name="GSTR-1 B2B Invoices">
  <Table>
   ${tableRows}
  </Table>
 </Worksheet>
</Workbook>`;
  }
}
