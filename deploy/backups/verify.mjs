import { spawn } from 'node:child_process';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { decryptBackup, readBackupKey } from './backup-crypto.mjs';

async function main() {
  const path = process.argv[2];
  if (!path) throw new Error('Backup path required');
  const key = readBackupKey();
  // Authenticate the entire archive before passing any plaintext to another process.
  await decryptBackup(path, key, new Writable({ write(_chunk, _encoding, callback) { callback(); } }));
  const env = { ...process.env };
  delete env.BACKUP_ENCRYPTION_KEY;
  delete env.DATABASE_URL;
  const child = spawn(process.env.PG_RESTORE_BIN || 'pg_restore', ['--list'], { env, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  const finished = new Promise((resolve, reject) => {
    child.once('error', () => reject(new Error('Could not start pg_restore')));
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('Archive listing failed')));
  });
  try {
    const stream = decryptBackup(path, key, child.stdin).catch((error) => {
      // pg_restore --list may close stdin after reading the archive table of contents.
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
    });
    await Promise.all([stream, finished]);
  } catch (error) { child.kill(); throw error; }
  console.log('Backup authentication and PostgreSQL archive listing passed. No database was modified.');
}

main().catch(() => { console.error('Backup verification failed. Check the key, archive and pg_restore availability.'); process.exitCode = 1; });
