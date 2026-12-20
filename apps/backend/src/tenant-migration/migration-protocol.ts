import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

/**
 * EcoMate Migration protocol v1 — shared contract between multi-tenant
 * (this repo) and single-tenant EcoMate-Web. Full spec:
 * ~/workspace/ecomate-migration-protocol/SPEC.md (Boss, 2026-12-21).
 *
 * Direction is symmetric: single -> multi and multi -> single use the
 * same package, the same link token and the same chunk protocol. The
 * source is never mutated; the target snapshots first and can roll back.
 */

export const MIGRATION_PROTOCOL_VERSION = 1;
export const MIGRATION_FEATURE_KEY = 'store_migration';
export const MIGRATION_FILE_EXTENSION = '.ecomate';
/** Default chunk size for online transfer + file upload (resumable). */
export const MIGRATION_CHUNK_BYTES = 8 * 1024 * 1024;
/** Selectable link validity (hours). Boss: 1/6/12h+, extendable. */
export const MIGRATION_LINK_VALIDITY_HOURS = [1, 6, 12, 24, 72] as const;
export type MigrationLinkValidityHours =
  (typeof MIGRATION_LINK_VALIDITY_HOURS)[number];

export type MigrationDirection = 'export' | 'import';
export type MigrationMode = 'replace' | 'merge';
export type MigrationTransport = 'online' | 'file';
export type MigrationPhase =
  | 'created'
  | 'link_issued'
  | 'claimed'
  | 'full_copy'
  | 'delta'
  | 'cutover'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'rolled_back'
  | 'revoked'
  | 'expired';

export interface MigrationManifest {
  protocolVersion: number;
  packageId: string;
  createdAt: string;
  source: {
    kind: 'multi' | 'single';
    /** Opaque source store identity; never a credential. */
    storeRef: string;
    slug?: string;
    name?: string;
    schemaFingerprint: string;
    appVersion?: string;
  };
  mode: MigrationMode;
  /** Snapshot watermark: rows changed after this go in the delta. */
  watermark: string;
  tables: Array<{
    name: string;
    rows: number;
    bytes: number;
    sha256: string;
    /** True when the segment carries secrets (encrypted package only). */
    containsSecrets: boolean;
  }>;
  files: Array<{ path: string; bytes: number; sha256: string }>;
  redirects: RedirectEntry[];
  reconnectChecklist: ReconnectItem[];
  /** sha256 of canonical JSON of every field above except this one. */
  manifestSha256: string;
}

export interface RedirectEntry {
  from: string;
  to: string;
  status: 301 | 302;
}

export interface ReconnectItem {
  key: string;
  label: string;
  /** Why it cannot migrate automatically (OAuth/webhook/provider state). */
  reason: string;
  required: boolean;
  done: boolean;
}

export function isValidValidityHours(
  value: unknown,
): value is MigrationLinkValidityHours {
  return (
    typeof value === 'number' &&
    (MIGRATION_LINK_VALIDITY_HOURS as readonly number[]).includes(value)
  );
}

export function linkExpiresAt(now: Date, hours: number): Date {
  if (!isValidValidityHours(hours)) {
    throw new Error(
      `validityHours must be one of ${MIGRATION_LINK_VALIDITY_HOURS.join(', ')}`,
    );
  }
  return new Date(now.getTime() + hours * 60 * 60 * 1000);
}

/** Extending mid-transfer only ever moves expiry forward. */
export function extendExpiry(current: Date, now: Date, hours: number): Date {
  const candidate = linkExpiresAt(now, hours);
  return candidate > current ? candidate : current;
}

/**
 * Migration link code (SPEC §8): `ecomig_` + base64url(32 random
 * bytes). Only sha256(code) is stored server-side; lookup is by hash.
 * The code rides in the URL fragment (#code=...) so it never reaches
 * server logs. Single-use (one claim binds one target), revocable,
 * expiring, extendable mid-transfer.
 */
export function issueLinkToken(): { token: string; secretHash: string } {
  const token = `ecomig_${randomBytes(32).toString('base64url')}`;
  return { token, secretHash: hashLinkSecret(token) };
}

export function hashLinkSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function parseLinkToken(token: string): { secret: string } | null {
  if (!/^ecomig_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return { secret: token };
}

export function linkSecretMatches(secret: string, storedHash: string): boolean {
  const a = Buffer.from(hashLinkSecret(secret), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface ChunkPlanEntry {
  index: number;
  offset: number;
  bytes: number;
}

/** Deterministic chunk plan so either side can resume by index. */
export function planChunks(
  totalBytes: number,
  chunkBytes: number = MIGRATION_CHUNK_BYTES,
): ChunkPlanEntry[] {
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    throw new Error('totalBytes must be a non-negative integer');
  }
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) {
    throw new Error('chunkBytes must be a positive integer');
  }
  const plan: ChunkPlanEntry[] = [];
  for (let offset = 0, index = 0; offset < totalBytes; offset += chunkBytes) {
    plan.push({
      index: index++,
      offset,
      bytes: Math.min(chunkBytes, totalBytes - offset),
    });
  }
  return plan;
}

/** Indexes still missing given the set already received (resume). */
export function missingChunks(
  totalBytes: number,
  received: ReadonlySet<number>,
  chunkBytes: number = MIGRATION_CHUNK_BYTES,
): ChunkPlanEntry[] {
  return planChunks(totalBytes, chunkBytes).filter(
    (c) => !received.has(c.index),
  );
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Canonical JSON (sorted keys) so both sides hash identically. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(',')}}`;
}

export function manifestDigest(
  manifest: Omit<MigrationManifest, 'manifestSha256'>,
): string {
  return sha256Hex(canonicalJson(manifest));
}

/**
 * SEO redirect map: product/category/page slugs that change host or path
 * keep a 301 from the old path. Same-path entries are dropped; loops and
 * duplicates are rejected instead of silently shipped.
 */
export function buildRedirectMap(
  entries: Array<{ from: string; to: string }>,
): RedirectEntry[] {
  const seen = new Map<string, string>();
  const out: RedirectEntry[] = [];
  for (const e of entries) {
    const from = normalizePath(e.from);
    const to = normalizePath(e.to);
    if (from === to) continue;
    const prev = seen.get(from);
    if (prev && prev !== to) {
      throw new Error(`Conflicting redirects for ${from}: ${prev} vs ${to}`);
    }
    if (prev) continue;
    seen.set(from, to);
    out.push({ from, to, status: 301 });
  }
  for (const r of out) {
    if (seen.get(r.to) === r.from) {
      throw new Error(`Redirect loop: ${r.from} <-> ${r.to}`);
    }
  }
  return out.sort((a, b) => a.from.localeCompare(b.from));
}

function normalizePath(p: string): string {
  const withSlash = p.startsWith('/') ? p : `/${p}`;
  return withSlash.length > 1 && withSlash.endsWith('/')
    ? withSlash.slice(0, -1)
    : withSlash;
}

/**
 * External connections that can never migrate as data: OAuth grants,
 * webhook registrations and provider-side state must be reconnected on
 * the target. Secrets that DO migrate (gateway/courier/SMTP credentials,
 * password hashes) travel only inside the encrypted package.
 */
export function defaultReconnectChecklist(): ReconnectItem[] {
  const item = (
    key: string,
    label: string,
    reason: string,
    required = true,
  ): ReconnectItem => ({ key, label, reason, required, done: false });
  return [
    item('custom_domain_dns', 'Custom domain DNS', 'DNS records point at the old host until re-pointed.'),
    item('meta_pages', 'Facebook Page / Instagram (Meta)', 'OAuth grant is bound to the old app/host; reconnect via Embedded Signup.'),
    item('whatsapp', 'WhatsApp number', 'Number registration/webhook must be re-registered on the target.'),
    item('payment_webhooks', 'Payment gateway webhooks', 'Provider callback URLs still point at the source host.'),
    item('courier_webhooks', 'Courier webhooks', 'Courier status callbacks still point at the source host.'),
    item('smtp_dns', 'SMTP SPF/DKIM', 'Sending domain records must authorise the target sender.'),
    item('external_stores', 'External stores (Woo/Shopify/custom)', 'Store API tokens/webhooks are host-bound; reconnect each store.'),
    item('analytics_pixels', 'Analytics / ad pixels', 'Verify pixel + CAPI destination on the target domain.', false),
  ];
}

/** HMAC for server-to-server chunk calls after a link is claimed. */
export function signChunkRequest(
  sessionSecret: string,
  payload: string,
): string {
  return createHmac('sha256', sessionSecret).update(payload).digest('hex');
}

export function verifyChunkRequest(
  sessionSecret: string,
  payload: string,
  signature: string,
): boolean {
  const expected = Buffer.from(signChunkRequest(sessionSecret, payload), 'hex');
  const given = Buffer.from(signature, 'hex');
  return expected.length === given.length && timingSafeEqual(expected, given);
}
