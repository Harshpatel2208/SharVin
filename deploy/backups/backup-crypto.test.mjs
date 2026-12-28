import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { decryptBackup, encryptBackup, readBackupKey } from './backup-crypto.mjs';

function collect() {
  const chunks = [];
  const output = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk); callback(); } });
  return { output, bytes: () => Buffer.concat(chunks) };
}

test('encrypted backups round trip and reject tampering and wrong keys', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'sharvin-backup-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'test.svbak');
  const key = randomBytes(32);
  const plaintext = randomBytes(8192);
  assert.deepEqual(readBackupKey(key.toString('base64')), key);
  assert.throws(() => readBackupKey('invalid'));
  await encryptBackup(Readable.from([plaintext]), path, key);
  const encrypted = await readFile(path);
  assert.equal(encrypted.includes(plaintext), false);
  const result = collect();
  await decryptBackup(path, key, result.output);
  assert.deepEqual(result.bytes(), plaintext);
  await assert.rejects(decryptBackup(path, randomBytes(32), collect().output));
  encrypted[25] ^= 1;
  await writeFile(path, encrypted);
  await assert.rejects(decryptBackup(path, key, collect().output));
});
