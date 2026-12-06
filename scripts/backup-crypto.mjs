#!/usr/bin/env node
/**
 * Optional AES-256-GCM archive encryption for scripts/backup.sh +
 * scripts/restore.sh (batch2). Offline, no dependencies (node:crypto).
 *
 * Usage:
 *   BACKUP_ENCRYPTION_KEY=<64 hex | base64 32 bytes> \
 *     node scripts/backup-crypto.mjs encrypt <in> <out>
 *   BACKUP_ENCRYPTION_KEY=... \
 *     node scripts/backup-crypto.mjs decrypt <in> <out>
 *
 * Format: magic "ECOMATE-BACKUP-ENC1\n" + 12-byte IV + ciphertext +
 * 16-byte GCM auth tag. Decrypt verifies the tag before the plaintext
 * is usable; a wrong key or tampered archive fails loudly and the
 * partial output is removed. The key is read from the environment
 * only — never pass it on the command line (visible in `ps`).
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

const MAGIC = Buffer.from('ECOMATE-BACKUP-ENC1\n', 'utf8');
const IV_BYTES = 12;
const TAG_BYTES = 16;

function loadKey() {
  const raw = (process.env.BACKUP_ENCRYPTION_KEY ?? '').trim();
  if (!raw) {
    throw new Error('BACKUP_ENCRYPTION_KEY is not set');
  }
  const key = /^[0-9a-fA-F]{64}$/.test(raw)
    ? Buffer.from(raw, 'hex')
    : Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error(
      'BACKUP_ENCRYPTION_KEY must be 32 bytes (64 hex chars or base64)',
    );
  }
  return key;
}

async function encrypt(input, output) {
  const key = loadKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const out = createWriteStream(output, { flags: 'wx', mode: 0o600 });
  out.write(MAGIC);
  out.write(iv);
  await pipeline(createReadStream(input), cipher, out, { end: false });
  out.end(cipher.getAuthTag());
  await new Promise((resolve, reject) => {
    out.on('finish', resolve);
    out.on('error', reject);
  });
}

async function decrypt(input, output) {
  const key = loadKey();
  const { size } = await stat(input);
  const headerBytes = MAGIC.length + IV_BYTES;
  if (size <= headerBytes + TAG_BYTES) {
    throw new Error('Encrypted archive is too small / truncated');
  }
  const handle = await open(input, 'r');
  try {
    const header = Buffer.alloc(headerBytes);
    await handle.read(header, 0, headerBytes, 0);
    if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new Error('Not an EcoMate encrypted backup (bad magic)');
    }
    const iv = header.subarray(MAGIC.length);
    const tag = Buffer.alloc(TAG_BYTES);
    await handle.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const cipherStream = createReadStream(input, {
      start: headerBytes,
      end: size - TAG_BYTES - 1,
    });
    try {
      await pipeline(
        cipherStream,
        decipher,
        createWriteStream(output, { flags: 'wx', mode: 0o600 }),
      );
    } catch (error) {
      // Wrong key / tampering: never leave partial plaintext behind.
      await rm(output, { force: true });
      throw new Error(
        `Decryption failed (wrong BACKUP_ENCRYPTION_KEY or corrupted archive): ${error.message}`,
      );
    }
  } finally {
    await handle.close();
  }
}

const [mode, input, output] = process.argv.slice(2);
if ((mode !== 'encrypt' && mode !== 'decrypt') || !input || !output) {
  console.error(
    'usage: backup-crypto.mjs <encrypt|decrypt> <input> <output>',
  );
  process.exit(2);
}
try {
  if (mode === 'encrypt') await encrypt(input, output);
  else await decrypt(input, output);
} catch (error) {
  console.error(`backup-crypto: ${error.message}`);
  process.exit(1);
}
