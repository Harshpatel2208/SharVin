import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { encryptBackup, readBackupKey } from './backup-crypto.mjs';

function postgresEnvironment() {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !url.pathname.slice(1)) throw new Error('Invalid DATABASE_URL');
  const allowed = new Set(['sslmode', 'sslrootcert', 'schema', 'pgbouncer', 'connection_limit']);
  for (const name of url.searchParams.keys()) if (!allowed.has(name)) throw new Error('Unsupported DATABASE_URL option');
  if (url.searchParams.has('schema') && url.searchParams.get('schema') !== 'public') throw new Error('Use a direct database URL with the public schema');
  const env = { ...process.env };
  delete env.DATABASE_URL;
  delete env.BACKUP_ENCRYPTION_KEY;
  Object.assign(env, {
    PGHOST: url.hostname.replace(/^\[|\]$/g, ''), PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)), PGSSLMODE: url.searchParams.get('sslmode') || 'require',
    PGCONNECT_TIMEOUT: '15',
  });
  if (url.searchParams.has('sslrootcert')) env.PGSSLROOTCERT = url.searchParams.get('sslrootcert');
  return env;
}

async function main() {
  const key = readBackupKey();
  const env = postgresEnvironment();
  if (!process.env.BACKUP_DIR) throw new Error('BACKUP_DIR is required');
  const directory = resolve(process.env.BACKUP_DIR);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const destination = join(directory, `sharvin-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.svbak`);
  const temporary = `${destination}.partial`;
  const child = spawn(process.env.PG_DUMP_BIN || 'pg_dump', ['--format=custom', '--no-owner', '--no-acl'], { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const finished = new Promise((resolve, reject) => {
    child.once('error', () => reject(new Error('Could not start pg_dump')));
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('pg_dump failed')));
  });
  try {
    await Promise.all([encryptBackup(child.stdout, temporary, key), finished]);
    await rename(temporary, destination);
    console.log(`Encrypted backup created: ${destination}`);
  } catch (error) {
    child.kill();
    await rm(temporary, { force: true });
    throw error;
  }
}

main().catch(() => { console.error('Backup failed. Check configuration, database connectivity and pg_dump availability.'); process.exitCode = 1; });
