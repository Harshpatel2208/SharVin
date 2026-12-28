import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

const magic = Buffer.from('SVBK0001');
const headerSize = magic.length + 12;
const tagSize = 16;

export function readBackupKey(value = process.env.BACKUP_ENCRYPTION_KEY) {
  if (!value || !/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error('BACKUP_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32 || key.toString('base64') !== value) throw new Error('Invalid backup key');
  return key;
}

export async function encryptBackup(input, path, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const header = Buffer.concat([magic, iv]);
  cipher.setAAD(header);
  const file = await open(path, 'wx', 0o600);
  try { await file.write(header); } finally { await file.close(); }
  await pipeline(input, cipher, createWriteStream(path, { flags: 'a' }));
  await appendFile(path, cipher.getAuthTag());
}

export async function decryptBackup(path, key, output) {
  const file = await open(path, 'r');
  let header, tag, size;
  try {
    size = (await file.stat()).size;
    if (size < headerSize + tagSize) throw new Error('Truncated backup');
    header = Buffer.alloc(headerSize);
    tag = Buffer.alloc(tagSize);
    if ((await file.read(header, 0, header.length, 0)).bytesRead !== header.length || !header.subarray(0, magic.length).equals(magic)) throw new Error('Invalid backup format');
    if ((await file.read(tag, 0, tag.length, size - tagSize)).bytesRead !== tag.length) throw new Error('Truncated backup');
  } finally { await file.close(); }
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(magic.length));
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  if (size === headerSize + tagSize) throw new Error('Empty backup');
  await pipeline(createReadStream(path, { start: headerSize, end: size - tagSize - 1 }), decipher, output);
}
