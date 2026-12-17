import 'dotenv/config';
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import express from 'express';
import cookieParser from 'cookie-parser';
import { prisma } from '../db';
import { errorHandler } from '../middleware/error.middleware';
import authRoutes from '../modules/auth/auth.routes';
import { createI18nRouter } from '../modules/i18n/i18n.routes';
import { I18nPackService } from '../modules/i18n/i18n.service';
import { createTranslator, type Translator } from '../modules/i18n/translation-providers';
import { approveFixtureSignup } from './approval-fixture';

test('the Indian language API whitelists, batches, protects, and persists packs and account preferences', async () => {
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.DATABASE_URL ?? '').hostname),
    'Use local PostgreSQL for this fixture.');
  const cache = await mkdtemp(join(tmpdir(), 'sharvin-i18n-'));
  const calls: string[][] = [];
  const translator: Translator = { batchSize: 60, parallelism: 2, async translate(code, labels) {
    if (code === 'ks') return labels.map(() => 'corrupted');
    calls.push([...labels]);
    await pause(5);
    return labels.map((label) => 'भाषांतर ' + label);
  } };
  let router = createI18nRouter(new I18nPackService(translator, cache));
  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/api/v1/i18n', (req, res, next) => router(req, res, next));
  app.use('/api/v1/auth', authRoutes);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  let tenantId: string | undefined;
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const { port } = address;
    async function call(path: string, expected = 200, options?: { method: string; body: object; cookie?: string }) {
      const response = await fetch('http://127.0.0.1:' + port + '/api/v1' + path, {
        method: options?.method ?? 'GET',
        headers: options && { 'Content-Type': 'application/json', ...(options.cookie && { Cookie: options.cookie }) },
        body: options && JSON.stringify(options.body),
      });
      const data = await response.json();
      assert.equal(response.status, expected, JSON.stringify(data).slice(0, 300));
      return { data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    }

    const { data: manifest } = await call('/i18n/packs');
    const exact = 'en as bn brx doi gu hi kn ks gom mai ml mni mr ne or pa sa sat sd ta te ur'.split(' ');
    assert.equal(manifest.languages.length, 23);
    assert.deepEqual(manifest.languages.map(({ code }: { code: string }) => code).sort(), exact.sort());
    assert.deepEqual(manifest.languages.filter(({ dir }: { dir: string }) => dir === 'rtl').map(({ code }: { code: string }) => code), ['ks', 'sd', 'ur']);
    const { indianLanguages } = require('../../../client/src/i18n/indianLanguages.ts') as typeof import('../modules/i18n/indian-languages');
    assert.deepEqual(manifest.languages.map(({ code, cachedOnServer: _cached, ...metadata }: { code: string; cachedOnServer: boolean }) =>
      [code, metadata]), Object.entries(indianLanguages));
    for (const code of ['sw', 'fr', 'es', 'EN', 'constructor']) await call('/i18n/packs/' + code, 400);
    const { data: english } = await call('/i18n/packs/en');
    for (const code of ['gu', 'hi']) {
      const { data: builtIn } = await call('/i18n/packs/' + code);
      assert.equal(builtIn.source, 'builtin');
      assert.deepEqual(Object.keys(builtIn.dictionary).sort(), Object.keys(english.dictionary).sort());
    }
    assert.equal(calls.length, 0);
    const [{ data: marathi }, { data: concurrent }] = await Promise.all([call('/i18n/packs/mr'), call('/i18n/packs/mr')]);
    assert.equal(marathi.source, 'translated');
    assert.deepEqual(marathi.dictionary, concurrent.dictionary);
    assert.equal(calls.length, Math.ceil(new Set(Object.values(english.dictionary)).size / 60));
    assert.ok(calls.every((batch) => batch.length <= 60));
    assert.ok(calls.flat().some((label) => label.includes('__SVP0__')));
    assert.ok(calls.flat().every((label) => !label.includes('{{language}}') && !label.includes('SharVin')));
    const template = 'Downloading {{language}} for offline use…';
    assert.ok(marathi.dictionary[template].includes('{{language}}'));
    assert.ok(Object.values(marathi.dictionary).some((label) => typeof label === 'string' && label.includes('SharVin')));
    const path = join(cache, manifest.packVersion, 'mr.json');
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), marathi.dictionary);
    const count = calls.length;
    assert.equal((await call('/i18n/packs/mr')).data.source, 'cache');
    assert.equal(calls.length, count);
    assert.ok((await call('/i18n/packs')).data.languages.find(({ code }: { code: string }) => code === 'mr').cachedOnServer);
    await call('/i18n/packs/ks', 503);
    await assert.rejects(stat(join(cache, manifest.packVersion, 'ks.json')), { code: 'ENOENT' });

    router = createI18nRouter(new I18nPackService(createTranslator({ NODE_ENV: 'production' }), cache));
    assert.equal((await call('/i18n/packs/mr')).data.source, 'cache');
    await call('/i18n/packs/ta', 503);

    const phoneNumber = String(randomInt(7_000_000_000, 10_000_000_000));
    const signup = await call('/auth/signup', 202, {
      method: 'POST', body: { fullName: 'Indian Language Fixture', businessName: 'Fixture ' + randomUUID(),
        businessTier: 'retailer', phoneNumber, password: 'fixturePassword123' },
    });
    assert.equal(signup.data.data.status, 'PENDING_APPROVAL');
    tenantId = await approveFixtureSignup(phoneNumber);
    const login = await call('/auth/login', 200, { method: 'POST', body: { identifier: phoneNumber, password: 'fixturePassword123' } });
    assert.ok(login.cookie);
    for (const language of ['mr', 'ta', 'fr', 'sw']) {
      const expected = language === 'mr' || language === 'ta' ? 200 : 400;
      const result = await call('/auth/language', expected, { method: 'PATCH', cookie: login.cookie, body: { language } });
      if (expected === 200) assert.equal(result.data.data.preferredLanguage, language);
    }
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: tenantId } })).preferredLanguage, 'ta');
    console.log('Verified 23 codes, ' + Object.keys(english.dictionary).length + ' keys, ' + count + ' mocked translation batches, and a reusable disk cache.');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (tenantId) await prisma.user.delete({ where: { id: tenantId } });
    await prisma.$disconnect();
    await rm(cache, { recursive: true, force: true });
  }
});
