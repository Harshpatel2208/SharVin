// Run from the repository root with: node server/scripts/run-isolated-tests.cjs
// Each pass uses a new local PostgreSQL schema and drops only that generated schema.
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..', '..');
require('dotenv').config({ path: path.join(root, 'server', '.env'), quiet: true });
const { PrismaClient } = require('@prisma/client');
const source = new URL(process.env.DATABASE_URL || '');
if (!['localhost', '127.0.0.1', '[::1]'].includes(source.hostname)) throw new Error('Only local PostgreSQL is allowed.');
const repetitions = Number(process.argv[2] || 1);
if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 2) throw new Error('Pass count must be 1 or 2.');
const cache = path.join(root, 'node_modules', '.cache', 'sharvin-verification');
fs.mkdirSync(cache, { recursive: true });
const db = new PrismaClient({ log: [] });

function run(file, args, env, log) {
  const fd = log ? fs.openSync(log, 'w') : null;
  let result;
  try {
    result = spawnSync(process.execPath, [path.join(root, file), ...args], {
      cwd: root, env, stdio: fd === null ? 'inherit' : ['ignore', fd, fd], timeout: 900000,
    });
  } finally { if (fd !== null) fs.closeSync(fd); }
  if (log) {
    const output = fs.readFileSync(log, 'utf8');
    console.log(output.split(/\r?\n/).filter((line) => /^not ok |^# (tests|pass|fail|skipped|duration_ms)|^  location:|^  error:/.test(line)).join('\n'));
    console.log('Log:', log);
  }
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Command failed with exit code ' + result.status);
}

async function pass(number) {
  const schema = 'sharvin_test_' + randomBytes(8).toString('hex');
  if (!/^sharvin_test_[a-f0-9]+$/.test(schema)) throw new Error('Invalid schema name.');
  const target = new URL(source);
  target.searchParams.set('schema', schema);
  const env = { ...process.env, DATABASE_URL: target.toString(), NODE_ENV: 'test',
    TEMP: cache, TMP: cache, LOCALAPPDATA: cache, APPDATA: cache,
    RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', ADMIN_NOTIFICATION_EMAIL: '', ADMIN_NOTIFICATION_EMAILS: '', BREVO_API_KEY: '',
    SENTRY_DSN: '', OPENAI_API_KEY: '', GEMINI_API_KEY: '' };
  const isolated = new PrismaClient({ datasources: { db: { url: target.toString() } }, log: [] });
  let created = false;
  try {
    await db.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"');
    created = true;
    console.log('Created isolated local schema for pass', number);
    run('node_modules/prisma/build/index.js', ['db', 'push', '--skip-generate', '--schema=server/prisma/schema.prisma'], env);
    // Prisma schema push does not create SQL triggers. Install the repository's trigger definitions.
    const migrations = path.join(root, 'server', 'prisma', 'migrations');
    const statements = fs.readdirSync(migrations, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
      .flatMap((name) => {
        const file = path.join(migrations, name, 'migration.sql');
        if (!fs.existsSync(file)) return [];
        const sql = fs.readFileSync(file, 'utf8');
        return [...(sql.match(/CREATE (?:OR REPLACE )?FUNCTION[\s\S]*?\$\$;/g) || []),
          ...(sql.match(/CREATE TRIGGER[\s\S]*?;/g) || [])];
      });
    await isolated.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL search_path TO "' + schema + '", public');
      for (const statement of statements) await tx.$executeRawUnsafe(statement);
    });
    const files = fs.readdirSync(path.join(root, 'server', 'src', 'tests')).filter((file) => /^test_.*\.ts$/.test(file))
      .sort().map((file) => 'server/src/tests/' + file);
    console.log('Running', files.length, 'test files.');
    run('node_modules/tsx/dist/cli.mjs', ['--test', '--test-concurrency=1', ...files], env, path.join(cache, 'test-run-' + number + '.log'));
  } finally {
    await isolated.$disconnect();
    if (created) {
      await db.$executeRawUnsafe('DROP SCHEMA "' + schema + '" CASCADE');
      console.log('Removed generated local test schema.');
    }
  }
}

(async () => {
  try { for (let number = 1; number <= repetitions; number++) await pass(number); }
  catch (error) { console.error('Verification failed:', error.message); process.exitCode = 1; }
  finally { await db.$disconnect(); }
})();
