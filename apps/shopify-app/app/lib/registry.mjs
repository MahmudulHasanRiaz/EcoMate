// Durable per-shop registry — encrypted at rest, Node built-ins only.
//
// Replaces the old in-memory Map (lost on every restart, which for a public
// app means every merchant's access token + EcoMate bridge secret vanish).
// One JSON document, AES-256-GCM encrypted with a key from the environment
// (SHOP_REGISTRY_KEY: 32 bytes, base64/base64url/hex). Writes are atomic
// (tmp file 0600 + fsync + rename) so a crash mid-write cannot corrupt the
// registry. A wrong key or corrupt file THROWS — it never silently wipes
// merchant credentials. Generate a key: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
//
// Scale note: whole-file rewrite per mutation is fine for one app-server
// instance with hundreds/thousands of shops (mutations are install/link/
// settings/uninstall, not per-request). Multi-instance deploys need a real
// DB (Postgres/SQLite on shared volume) — see README limits.
import {
  createCipheriv, createDecipheriv, randomBytes,
} from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, openSync, fsyncSync, closeSync,
} from 'node:fs';
import { dirname } from 'node:path';

const AAD = Buffer.from('ecomate-shop-registry-v1');

export function parseRegistryKey(raw) {
  const s = String(raw ?? '').trim();
  if (!s) throw new Error('SHOP_REGISTRY_KEY is required (32-byte key, base64 or hex) — refusing to store shop credentials unencrypted');
  let key = null;
  if (/^[0-9a-fA-F]{64}$/.test(s)) key = Buffer.from(s, 'hex');
  else {
    try { key = Buffer.from(s, 'base64url'); } catch { key = null; }
    if (!key || key.length !== 32) {
      try { key = Buffer.from(s, 'base64'); } catch { key = null; }
    }
  }
  if (!key || key.length !== 32) {
    throw new Error('SHOP_REGISTRY_KEY must decode to exactly 32 bytes (base64/base64url/hex) for AES-256-GCM');
  }
  return key;
}

export function generateRegistryKey() {
  return randomBytes(32).toString('base64');
}

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

/** Strip transient fields that must never be persisted. */
function persistable(entry) {
  const { configCache, ...rest } = entry ?? {};
  return clone(rest);
}

export class ShopRegistry {
  /**
   * @param {{file:string, key:string|Buffer}} opts
   * Loads + decrypts the file if present; starts empty if absent.
   */
  constructor({ file, key }) {
    if (!file) throw new Error('ShopRegistry: file path required');
    this.file = file;
    this.key = Buffer.isBuffer(key) ? key : parseRegistryKey(key);
    if (this.key.length !== 32) throw new Error('ShopRegistry: key must be 32 bytes');
    this.shops = new Map();
    if (existsSync(file)) this.#load();
    else this.#persist(); // create now: unwritable path fails at boot, not at first install
  }

  #load() {
    let envelope;
    try {
      envelope = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (err) {
      throw new Error(`Shop registry at ${this.file} is unreadable/corrupt (${err.message}); refusing to start empty and lose merchant credentials`);
    }
    if (envelope?.v !== 1 || envelope?.alg !== 'aes-256-gcm') {
      throw new Error(`Shop registry at ${this.file} has unknown format; refusing to overwrite it`);
    }
    let plain;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(envelope.iv, 'base64'));
      decipher.setAAD(AAD);
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      plain = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new Error('Shop registry decryption failed (wrong SHOP_REGISTRY_KEY or tampered file); refusing to start empty');
    }
    const data = JSON.parse(plain);
    for (const [shop, entry] of Object.entries(data.shops ?? {})) {
      this.shops.set(shop, persistable(entry));
    }
  }

  #persist() {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(AAD);
    const plain = JSON.stringify({
      shops: Object.fromEntries([...this.shops.entries()].map(([k, v]) => [k, persistable(v)])),
    });
    const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const envelope = JSON.stringify({
      v: 1,
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    });
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    writeFileSync(tmp, envelope, { mode: 0o600 });
    const fd = openSync(tmp, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, this.file);
  }

  get size() { return this.shops.size; }

  has(shop) { return this.shops.has(shop); }

  /** Deep clone — callers can never mutate stored state without set/update. */
  get(shop) {
    const entry = this.shops.get(shop);
    return entry ? clone(entry) : undefined;
  }

  list() { return [...this.shops.keys()]; }

  set(shop, entry) {
    if (!shop) throw new Error('ShopRegistry.set: shop required');
    const now = new Date().toISOString();
    const prev = this.shops.get(shop);
    const next = {
      ...persistable(entry),
      shop,
      installedAt: entry?.installedAt ?? prev?.installedAt ?? now,
      updatedAt: now,
    };
    this.shops.set(shop, next);
    this.#persist();
    return clone(next);
  }

  /** Merge-patch an existing (or new) entry and persist atomically. */
  update(shop, patch) {
    const prev = this.shops.get(shop) ?? { shop };
    const partial = typeof patch === 'function' ? patch(clone(prev)) : patch;
    return this.set(shop, { ...prev, ...partial, shop });
  }

  /** Uninstall / shop-redact: credentials are gone from disk, not just RAM. */
  delete(shop) {
    const existed = this.shops.delete(shop);
    if (existed) this.#persist();
    return existed;
  }
}
