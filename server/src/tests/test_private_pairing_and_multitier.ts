import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { prisma } from '../db';
import { approveFixtureSignup } from './approval-fixture';
import authRoutes from '../modules/auth/auth.routes';
import cartRoutes from '../modules/cart/cart.routes';
import networkRoutes from '../modules/wholesaler/network.routes';
import wholesalerRoutes from '../modules/wholesaler/wholesaler.routes';
import { errorHandler } from '../middleware/error.middleware';

test('phone-only sessions, private OTP pairing and tenant-scoped upstream/downstream partners', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Run this test only against local PostgreSQL.');
  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/network', networkRoutes);
  app.use('/api/v1/wholesalers', wholesalerRoutes);
  app.use('/api/v1/cart', cartRoutes);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}/api/v1`;
  const ids: string[] = [];
  const productIds: string[] = [];
  const request = async (path: string, method = 'GET', data?: object, cookie?: string) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: data ? JSON.stringify(data) : undefined,
    });
    return { response, body: await response.json() };
  };
  const signup = async (tier: 'retailer' | 'wholesaler' | 'distributor' | 'factory') => {
    const phone = String(randomInt(7_000_000_000, 10_000_000_000));
    const { response, body } = await request('/auth/signup', 'POST', {
      fullName: 'Trade fixture owner', businessName: `Fixture ${tier} ${randomUUID()}`,
      businessTier: tier, password: 'shopkeeper123', phoneNumber: phone, ...(tier === 'retailer' ? { email: '' } : {}),
    });
    assert.equal(response.status, 202, JSON.stringify(body.error));
    assert.equal(body.data.status, 'PENDING_APPROVAL');
    const id = await approveFixtureSignup(phone); ids.push(id);
    const login = await request('/auth/login', 'POST', { identifier: phone, password: 'shopkeeper123' });
    assert.equal(login.response.status, 200, JSON.stringify(login.body.error));
    assert.equal(login.body.data.user.businessTier, tier);
    assert.equal(login.body.data.user.canBuy, tier !== 'factory');
    assert.equal(login.body.data.user.canSell, tier !== 'retailer');
    assert.equal(login.body.data.token, undefined);
    const cookie = login.response.headers.get('set-cookie');
    assert.ok(cookie?.includes('HttpOnly'));
    return { id, phone, cookie: cookie!.split(';')[0] };
  };
  const generate = async (seller: { id: string; cookie: string }) => {
    const { response, body } = await request('/network/pairing-code', 'POST', undefined, seller.cookie);
    assert.equal(response.status, 201, JSON.stringify(body.error));
    const code: string = body.data.pairingCode;
    assert.match(code, /^\d{6}$/);
    const otp = await prisma.otp.findFirstOrThrow({ where: { userId: seller.id, otpType: 'connection_verify', isVerified: false } });
    assert.match(otp.otpCode, /^[a-f0-9]{64}$/);
    assert.notEqual(otp.otpCode, code);
    assert.ok(new Date(body.data.expiresAt).getTime() > Date.now());
    return code;
  };

  try {
    const retailer = await signup('retailer');
    const wholesaler = await signup('wholesaler');
    const distributor = await signup('distributor');
    const factory = await signup('factory');
    for (const account of [wholesaler, distributor]) {
      const row = await prisma.user.findUniqueOrThrow({ where: { id: account.id }, include: { retailerProfile: true, wholesalerProfile: true } });
      assert.ok(row.retailerProfile && row.wholesalerProfile);
      assert.equal(row.email, null);
      assert.equal(row.isEmailVerified, true);
      assert.equal(row.verificationOtp, null);
    }
    assert.equal((await request('/auth/me', 'GET', undefined, retailer.cookie)).response.status, 200);
    assert.equal((await request('/cart', 'GET', undefined, distributor.cookie)).response.status, 200);
    assert.equal((await request('/cart', 'GET', undefined, factory.cookie)).response.status, 403);
    const settings = await request('/auth/profile', 'PATCH', { gstin: null, address: null, whatsappNumber: wholesaler.phone, schemesEnabled: true }, wholesaler.cookie);
    assert.equal(settings.response.status, 200);
    assert.equal(settings.body.data.whatsappNumber, wholesaler.phone);
    assert.equal(settings.body.data.schemesEnabled, true);
    assert.equal(settings.body.data.gstin, '');

    const wholesaleCode = await generate(wholesaler);
    const wrongCode = wholesaleCode === '000000' ? '000001' : '000000';
    assert.equal((await request('/network/pair-by-code', 'POST', { sellerPhone: wholesaler.phone, pairingCode: wrongCode }, retailer.cookie)).response.status, 400);
    assert.equal((await request('/network/pair-by-code', 'POST', { sellerPhone: wholesaler.phone, pairingCode: wholesaleCode }, wholesaler.cookie)).response.status, 400);
    const paired = await request('/network/pair-by-code', 'POST', { sellerPhone: wholesaler.phone, pairingCode: wholesaleCode }, retailer.cookie);
    assert.equal(paired.response.status, 200);
    assert.equal(paired.body.data.connectionStatus, 'active');
    assert.equal(paired.body.data.creditLimit, 0);
    assert.equal((await request('/network/pair-by-code', 'POST', { sellerPhone: wholesaler.phone, pairingCode: wholesaleCode }, retailer.cookie)).response.status, 400);

    const distributorCode = await generate(distributor);
    const upstream = await request('/network/pair-by-code', 'POST', { sellerPhone: distributor.phone, pairingCode: distributorCode }, wholesaler.cookie);
    assert.equal(upstream.response.status, 200);
    const creditProfile = await request(`/network/suppliers/${distributor.id}/credit-profile?cartTotal=1`, 'GET', undefined, wholesaler.cookie);
    assert.equal(creditProfile.response.status, 200, JSON.stringify(creditProfile.body.error));
    assert.equal((await request(`/network/suppliers/${distributor.id}/credit-profile`, 'GET', undefined, retailer.cookie)).response.status, 404);
    const partners = await request('/network/partners', 'GET', undefined, wholesaler.cookie);
    assert.equal(partners.response.status, 200);
    assert.deepEqual(partners.body.data.suppliers.map((item: { partner: { id: string } }) => item.partner.id), [distributor.id]);
    assert.deepEqual(partners.body.data.buyers.map((item: { partner: { id: string } }) => item.partner.id), [retailer.id]);

    const pendingBody = { sellerPhone: factory.phone };
    const pending = await request('/network/request-by-phone', 'POST', pendingBody, distributor.cookie);
    assert.equal(pending.response.status, 201);
    assert.equal((await request('/network/request-by-phone', 'POST', pendingBody, distributor.cookie)).response.status, 200);
    assert.equal((await request('/network/request-by-phone', 'POST', { sellerPhone: wholesaler.phone }, distributor.cookie)).response.status, 404);
    const approval = await request(`/network/requests/${pending.body.data.id}`, 'PATCH', { creditLimit: 1000, paymentTermDays: 15 }, factory.cookie);
    assert.equal(approval.response.status, 200);
    assert.equal(approval.body.data.connectionStatus, 'active');

    const product = await prisma.product.create({ data: { productName: 'Trade fixture item', createdByUserId: factory.id } });
    productIds.push(product.id);
    await prisma.wholesalerProduct.create({
      data: { productId: product.id, wholesalerId: factory.id, basePrice: 50, stockQuantity: 20, minimumOrderQuantity: 2 },
    });
    const catalog = await request(`/network/suppliers/${factory.id}/catalog`, 'GET', undefined, distributor.cookie);
    assert.equal(catalog.response.status, 200);
    assert.ok(catalog.body.data.catalog.some((entry: { productId: string }) => entry.productId === product.id));
    const added = await request('/cart/items', 'POST', { wholesalerId: factory.id, productId: product.id, quantity: 2 }, distributor.cookie);
    assert.ok(added.response.ok, JSON.stringify(added.body.error));
    const submitted = await request(`/cart/wholesaler/${factory.id}/submit`, 'POST', {}, distributor.cookie);
    assert.ok(submitted.response.ok, JSON.stringify(submitted.body.error));
    assert.equal(submitted.body.data.lifecycleStatus, 'submitted');

    const legacyDirectory = await request('/wholesalers/discover', 'GET', undefined, retailer.cookie);
    assert.equal(legacyDirectory.response.status, 200);
    assert.ok(legacyDirectory.body.data.some((entry: { id: string }) => entry.id === factory.id));
    const legacyRequest = await request(`/wholesalers/connect/${factory.id}`, 'POST', undefined, retailer.cookie);
    assert.ok(legacyRequest.response.ok, JSON.stringify(legacyRequest.body.error));
    assert.equal(legacyRequest.body.data.connectionStatus, 'pending');
  } finally {
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    if (ids.length) {
      await prisma.$transaction(async (tx) => {
        const pair = { retailerId: { in: ids }, wholesalerId: { in: ids } };
        const orders = await tx.order.findMany({ where: pair, select: { id: true } });
        await tx.orderEvent.deleteMany({ where: { orderId: { in: orders.map((item) => item.id) } } });
        await tx.order.deleteMany({ where: pair });
        await tx.ledgerAccount.deleteMany({ where: pair });
        await tx.product.deleteMany({ where: { id: { in: productIds }, createdByUserId: { in: ids } } });
        await tx.user.deleteMany({ where: { id: { in: ids }, fullName: 'Trade fixture owner' } });
      });
    }
    await prisma.$disconnect();
  }
});
