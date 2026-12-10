import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { Prisma } from '@prisma/client';
import prisma from '../db';
import { ChatService } from '../modules/chat/chat.service';
import { DeliveryService } from '../modules/delivery/delivery.service';
import { InvoiceService } from '../modules/invoice/invoice.service';
import { AppError } from '../utils/app-error';

const order = {
  id: 'order-id',
  orderNumber: 'ORDER-01',
  retailerId: 'owner-retailer',
  wholesalerId: 'owner-wholesaler',
  connectionId: 'connection-id',
  orderStatus: 'negotiating',
  retailer: { businessName: 'Fixture retailer', addresses: [], retailerProfile: null },
  wholesaler: { businessName: 'Fixture wholesaler', addresses: [], wholesalerProfile: null },
  orderItems: [{
    productId: 'product-id', quantity: 1, finalUnitPrice: new Prisma.Decimal('40.10'),
    product: { productName: 'Atta', unitOfMeasure: 'piece' },
  }],
};

const hasStatus = (status: number) => (error: unknown) =>
  error instanceof AppError && error.statusCode === status;

// Prisma delegates use dynamic proxy properties that node:test mock.method cannot replace.
function stub(context: TestContext, delegate: object, name: string, implementation: (...args: any[]) => unknown) {
  const original = Reflect.get(delegate, name);
  Reflect.set(delegate, name, implementation);
  context.after(() => { Reflect.set(delegate, name, original); });
}

test('chat rejects unknown orders and does not swallow database failures', async (context) => {
  let dbFailure: Error | undefined;
  stub(context, prisma.order, 'findFirst', async () => {
    if (dbFailure) throw dbFailure;
    return null;
  });
  await assert.rejects(ChatService.verifyOrderParticipant('unknown-order', 'owner-retailer'), hasStatus(404));
  dbFailure = new Error('Database unavailable');
  await assert.rejects(ChatService.verifyOrderParticipant('order-id', 'owner-retailer'), (error) => error === dbFailure);
});

test('chat permits an order party and denies a non-participant', async (context) => {
  stub(context, prisma.order, 'findFirst', async () => order);
  assert.equal((await ChatService.verifyOrderParticipant('ORDER-01', 'owner-retailer')).isAuthorized, true);
  assert.equal((await ChatService.verifyOrderParticipant('ORDER-01', 'other-retailer')).isAuthorized, false);
  await assert.rejects(ChatService.getNegotiationStatus('ORDER-01', 'other-retailer'), hasStatus(403));
});

test('dispatch requires the owning wholesaler and the wholesaler role', async (context) => {
  stub(context, prisma.order, 'findFirst', async () => order);
  await assert.rejects(DeliveryService.dispatchOrder({ orderId: order.id }, 'other-wholesaler', 'wholesaler'), hasStatus(403));
  await assert.rejects(DeliveryService.dispatchOrder({ orderId: order.id }, order.wholesalerId, 'retailer'), hasStatus(403));
});

test('invoice generation stores ECDSA v2, verifies untouched rows, and rejects amount changes', async (context) => {
  let row: Prisma.InvoiceUncheckedCreateInput | null = null;
  stub(context, prisma.order, 'findFirst', async () => order);
  stub(context, prisma.invoice, 'findFirst', async () => null);
  stub(context, prisma.invoice, 'findUnique', async () => row);
  stub(context, prisma.invoice, 'create', async ({ data }: { data: Prisma.InvoiceUncheckedCreateInput }) => {
    row = { ...data, createdAt: new Date() };
    return row;
  });

  const invoice = await InvoiceService.autoGenerateInvoiceForOrder({ orderId: order.orderNumber });
  assert.ok(row);
  const stored = row as Prisma.InvoiceUncheckedCreateInput;
  assert.equal(stored.keyVersion, 'ecdsa-p256-v2');
  assert.equal(stored.orderId, order.id);
  assert.equal(invoice.wholesalerGstin, '');
  assert.equal(invoice.retailerState, '');
  assert.equal((await InvoiceService.verifyInvoiceIntegrity(invoice.id)).authentic, true);
  assert.equal((await InvoiceService.verifyPublicInvoice(invoice.id))?.authentic, true);
  assert.equal((await InvoiceService.verifyInvoiceIntegrity(invoice.id, { totalInvoiceAmount: 30 })).isTampered, true);
  stored.cgstAmount = new Prisma.Decimal(0);
  assert.equal((await InvoiceService.verifyInvoiceIntegrity(invoice.id)).isTampered, true);
});

test('v1 legacy hash invoices still verify', async (context) => {
  const issuedAt = new Date('2026-01-01T00:00:00.000Z');
  const invoice = {
    id: 'inv-550e8400-e29b-41d4-a716-446655440000', orderId: order.id, invoiceNumber: 'INV-2026-1',
    keyVersion: 'v1', taxableAmount: 100, totalInvoiceAmount: 105, retailerGstin: '', wholesalerGstin: '',
    issuedAt, createdAt: issuedAt, cgstAmount: 2.5, sgstAmount: 2.5, igstAmount: 0, totalTaxAmount: 5,
  };
  const salt = process.env.INVOICE_SALT || 'sharvin_gst_secure_salt_2026';
  const payload = [invoice.invoiceNumber, invoice.orderId, '100.00', '105.00', '', '', issuedAt.toISOString(), salt].join('|');
  const signatureHash = createHash('sha256').update(payload).digest('hex');
  stub(context, prisma.invoice, 'findUnique', async () => ({ ...invoice, signatureHash }));
  assert.equal((await InvoiceService.verifyInvoiceIntegrity(invoice.id)).authentic, true);
  assert.equal((await InvoiceService.verifyPublicInvoice(invoice.id))?.authentic, true);
});
