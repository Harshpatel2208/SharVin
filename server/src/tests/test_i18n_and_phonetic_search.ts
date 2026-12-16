import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { prisma } from '../db';
import { errorHandler } from '../middleware/error.middleware';
import authRoutes from '../modules/auth/auth.routes';
import { inventoryRouter } from '../modules/inventory/inventory.routes';
import { AuthService } from '../modules/auth/auth.service';
import { approveFixtureSignup } from './approval-fixture';
import posRoutes from '../modules/pos/pos.routes';
import networkRoutes from '../modules/wholesaler/network.routes';
import wholesalerRoutes from '../modules/wholesaler/wholesaler.routes';
import { buildAutoSearchAliases, expandSearchTerms, matchesProductQuery } from '../utils/phonetic-search';

test('language round-trips and scoped POS and supplier search match online and offline terms', async () => {
  // Load TS dictionaries through the test runtime without coupling the server build to the client tsconfig.
  const { en } = require('../../../client/src/i18n/en.ts') as { en: Record<string, string> };
  const { gu } = require('../../../client/src/i18n/gu.ts') as { gu: Record<string, string> };
  const { hi } = require('../../../client/src/i18n/hi.ts') as { hi: Record<string, string> };
  assert.ok(Object.keys(en).length > 0);
  const placeholders = (value: string) => (value.match(/\{[a-zA-Z]+\}/g) ?? []).sort();
  for (const dictionary of [en, gu, hi]) {
    assert.deepEqual(Object.keys(dictionary).sort(), Object.keys(en).sort());
    for (const [key, value] of Object.entries(dictionary)) {
      assert.ok(value.trim(), `Empty translation: ${key}`);
      assert.deepEqual(placeholders(value), placeholders(en[key]), key);
    }
  }

  for (const [query, productName] of [
    ['khnd', 'Madhur Sugar'], ['chkh', 'India Gate Rice'], ['bsn', 'Gram Flour'],
    ['mthu', 'Tata Salt'], ['bskt', 'Butter Biscuit'], ['aashirvaad lot', 'Aashirvaad Chakki Atta'],
    ['sona masoori', 'Basmati Rice'],
  ]) assert.ok(matchesProductQuery({ productName }, query), query);
  assert.ok(!matchesProductQuery({ productName: 'Madhur Salt' }, 'tata namak'));
  assert.ok(expandSearchTerms('chkh').includes('rice'));
  assert.match(buildAutoSearchAliases('Aashirvaad Shudh Chakki Atta 10kg', null, 'घर का आटा'), /घर का आटा.*lot/u);

  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL ?? '').hostname),
    'Use local PostgreSQL for this fixture.');
  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/inventory', inventoryRouter);
  app.use('/api/v1/pos', posRoutes);
  app.use('/api/v1/network', networkRoutes);
  app.use('/api/v1/wholesalers', wholesalerRoutes);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  const tenants: string[] = [];
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const call = async (path: string, options: {
      method?: string; body?: object; cookie?: string; expected?: number; intendedTenant?: string;
    } = {}) => {
      const result = await fetch(`http://127.0.0.1:${address.port}/api/v1${path}`, {
        method: options.method ?? 'GET',
        headers: {
          ...(options.body && { 'Content-Type': 'application/json' }),
          ...(options.cookie && { Cookie: options.cookie }),
          ...(options.intendedTenant && { 'X-Sharvin-Sync-Tenant': options.intendedTenant }),
        },
        body: options.body && JSON.stringify(options.body),
      });
      const body = await result.json();
      assert.equal(result.status, options.expected ?? 200, JSON.stringify(body));
      return { data: body.data, cookie: result.headers.get('set-cookie')?.split(';')[0] };
    };
    const signup = async (tier: 'retailer' | 'wholesaler') => {
      const phone = String(randomInt(7_000_000_000, 10_000_000_000));
      const password = 'fixturePassword123';
      const { data } = await call('/auth/signup', {
        method: 'POST', expected: 202, body: { fullName: 'Language Fixture Owner', businessName: `Fixture ${randomUUID()}`,
          businessTier: tier, phoneNumber: phone, password },
      });
      assert.equal(data.status, 'PENDING_APPROVAL');
      const id = await approveFixtureSignup(phone); tenants.push(id);
      const login = await call('/auth/login', { method: 'POST', body: { identifier: phone, password } });
      const cookie = login.cookie;
      assert.equal(login.data.user.preferredLanguage, 'en');
      assert.ok(cookie);
      return { id, cookie, phone, password };
    };
    const buyer = await signup('retailer');
    const supplier = await signup('wholesaler');
    const unpaired = await signup('retailer');
    const setLanguage = (language: string, expected = 200, intendedTenant?: string) =>
      call('/auth/language', { method: 'PATCH', body: { language }, cookie: buyer.cookie, expected, intendedTenant });
    assert.equal((await setLanguage('gu')).data.preferredLanguage, 'gu');
    await setLanguage('fr', 400);
    await setLanguage('hi', 403, supplier.id);
    assert.equal((await call('/auth/me', { cookie: buyer.cookie })).data.preferredLanguage, 'gu');
    assert.equal((await call('/auth/me', { cookie: supplier.cookie })).data.preferredLanguage, 'en');
    const login = await call('/auth/login', { method: 'POST', body: { identifier: buyer.phone, password: buyer.password } });
    assert.equal(login.data.user.preferredLanguage, 'gu');
    const staff = await prisma.retailerSubUser.create({
      data: { retailerId: buyer.id, fullName: 'Language Fixture Cashier', roleName: 'cashier' },
    });
    const staffCookie = `token=${AuthService.generateToken({
      userId: buyer.id, tenantId: buyer.id, userType: 'retailer', principalKind: 'retailer_staff', principalId: staff.id,
    })}`;
    assert.equal((await call('/auth/language', { method: 'PATCH', body: { language: 'hi' }, cookie: staffCookie })).data.preferredLanguage, 'hi');
    assert.equal((await call('/auth/me', { cookie: buyer.cookie })).data.preferredLanguage, 'hi');

    const names = ['Fortune Sunlite Refined Sunflower Oil 1L', 'Madhur Pure Sugar 5kg', 'India Gate Basmati Rice 5kg',
      'Tata Salt Iodised 1kg', 'Other Brand Salt 1kg'];
    const ids: string[] = [];
    for (const productName of names) {
      const { data } = await call('/pos/products', { method: 'POST', expected: 201, cookie: buyer.cookie, body: {
        productName, sellingPrice: 100, initialStock: 5, barcode: randomUUID(),
      } });
      ids.push(data.productId);
      assert.ok(data.searchAliases);
    }
    for (const [query, index] of [
      ['singtel', 0], ['khnd', 1], ['chokha', 2], ['tata mithu', 3], ['chkh', 2], ['madhur khnd', 1],
    ] as const) {
      const { data } = await call(`/pos/products?search=${encodeURIComponent(query)}`, { cookie: buyer.cookie });
      assert.deepEqual(data.map((item: { productId: string }) => item.productId), [ids[index]], query);
    }
    assert.deepEqual((await call('/pos/products?search=khnd', { cookie: unpaired.cookie })).data, []);
    const unitBarcode = randomUUID();
    await prisma.productUnitTier.create({ data: {
      ownerId: buyer.id, productId: ids[0], tierName: 'Fixture Box', barcode: unitBarcode, conversionFactor: 12,
    } });
    const { data: barcodeMatches } = await call(`/pos/products?q=${encodeURIComponent(unitBarcode)}`, { cookie: buyer.cookie });
    assert.deepEqual(barcodeMatches.map((item: { productId: string }) => item.productId), [ids[0]]);

    const { data: offer } = await call('/wholesalers/catalog', { method: 'POST', expected: 201, cookie: supplier.cookie,
      body: { productName: 'Bhavnagari Spicy Sev', stockQuantity: 10, basePrice: 50, searchAliases: 'crispy sev' } });
    const path = `/inventory/products/${offer.productId}/aliases`;
    await call(path, { method: 'PATCH', body: { searchAliases: 'invalid editor' }, cookie: buyer.cookie, expected: 404 });
    await call(path, { method: 'PATCH', body: { searchAliases: 'a'.repeat(501) }, cookie: supplier.cookie, expected: 400 });
    assert.match((await call(path, { method: 'PATCH', body: { searchAliases: 'farsan sev' }, cookie: supplier.cookie }))
      .data.searchAliases, /farsan sev/);
    const { data: warehouse } = await call('/wholesalers/catalog?search=farsan', { cookie: supplier.cookie });
    assert.deepEqual(warehouse.items.map((item: { productId: string }) => item.productId), [offer.productId]);
    await prisma.retailerWholesalerConnection.create({
      data: { retailerId: buyer.id, wholesalerId: supplier.id, connectionStatus: 'active' },
    });
    const supplierPath = `/network/suppliers/${supplier.id}/catalog?search=farsan`;
    const { data: catalog } = await call(supplierPath, { cookie: buyer.cookie });
    assert.equal(catalog.total, 1);
    assert.equal(catalog.items[0]?.productId, offer.productId);
    assert.ok(matchesProductQuery(catalog.items[0], 'farsan'));
    const { data: synonymOffer } = await call('/wholesalers/catalog', { method: 'POST', expected: 201, cookie: supplier.cookie,
      body: { productName: 'A Namkeen Mix', stockQuantity: 10, basePrice: 40 } });
    const firstPage = await call(supplierPath + '&page=1&limit=1', { cookie: buyer.cookie });
    const secondPage = await call(supplierPath + '&page=2&limit=1', { cookie: buyer.cookie });
    assert.equal(firstPage.data.total, 2);
    assert.equal(firstPage.data.items[0]?.productId, offer.productId);
    assert.equal(secondPage.data.items[0]?.productId, synonymOffer.productId);
    await call(supplierPath, { cookie: unpaired.cookie, expected: 403 });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$transaction(async (tx) => {
      await tx.retailerWholesalerConnection.deleteMany({ where: { OR: [
        { retailerId: { in: tenants } }, { wholesalerId: { in: tenants } },
      ] } });
      await tx.retailerInventory.deleteMany({ where: { retailerId: { in: tenants } } });
      await tx.retailerSubUser.deleteMany({ where: { retailerId: { in: tenants } } });
      await tx.wholesalerProduct.deleteMany({ where: { wholesalerId: { in: tenants } } });
      await tx.product.deleteMany({ where: { createdByUserId: { in: tenants } } });
      await tx.user.deleteMany({ where: { id: { in: tenants } } });
    });
    await prisma.$disconnect();
  }
});
