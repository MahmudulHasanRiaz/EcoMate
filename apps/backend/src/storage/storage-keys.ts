/**
 * Storage key builder + signed-URL helpers (Slice 2 — signed URLs only).
 *
 * Pure functions (no Nest, no Prisma) so they are unit-testable in
 * isolation. StorageService is the only runtime caller that mints URLs;
 * everything else parses keys/URLs through here.
 *
 * ## Key scheme (new uploads)
 *
 *   tenants/{tenantId}/{category}/[subfolder/]{filename}
 *   platform/{category}/[subfolder/]{filename}
 *
 * Categories (first segment under the scope root):
 *   products            product / combo / category / variant images
 *   branding            system / store / branding (logo, favicon, hero, OG)
 *   inbox               live-chat attachments: images/ | voice/
 *   orders              order attachments (returns, proofs, …)
 *   customers           customer attachments
 *   categories          (reserved: category images that arrive without a
 *                        product context — same root as products/ via
 *                        attachment, kept for explicit callers)
 *   combos              combo images (same note as categories)
 *   media               generic media-library uploads with no known
 *                        category (the honest default — never misfiled
 *                        as products/ or branding/)
 *   courier-settlement  courier settlement invoice source files
 *                        (SENSITIVE — signature-or-staff only, never
 *                        served to anonymous visitors)
 *   derivatives         generated image variants
 *                        (`derivatives/<mediaId>/<size>.webp|avif|jpg`)
 *   cvs                 job-application CVs (private namespace)
 *   backups             legacy local backup files (read-only legacy)
 *
 * ## Legacy keys (read forever, never minted again)
 *
 *   t/{tenantId}/…        tenant-prefixed (Phase 8 item 26)
 *   <flat file>           pre-tenant flat uploads
 *   derivatives/…         unprefixed derivatives (same as above, flat)
 *   courier-settlement/…  unprefixed settlement files
 *   private-local/…       private local namespace (backups, CVs)
 *   private-r2/…          private R2 backup namespace
 *   backups/…             legacy local backups
 *
 * `categorizeStorageKey()` rewrites a legacy key into the new scheme
 * (used on WRITE — every new write lands in the new scheme). Legacy
 * keys stay READABLE through StorageService.read/readStream/
 * readMediaOriginal and through the tenant-purge enumeration.
 *
 * ## URL forms (new uploads — no public URL is ever minted)
 *
 *   Stable delivery URL (persisted in Media.url etc.):
 *     /api/files?key=<url-encoded storage key>
 *   Served ONLY by the files delivery endpoint, which enforces the
 *   rules in `canServeMediaFile()` (signature, scope, category,
 *   tenant binding). The key itself is unguessable (UUID filenames),
 *   the same capability model as platform-api `/public/media/:id`.
 *
 *   Signed URL (ephemeral, cross-boundary use — Woo/Shopify push,
 *   emails, API-time minting):
 *     R2/MinIO/S3:  SigV4 presigned GetObject URL (StorageService)
 *     local:        /api/files?key=…&exp=<unix>&sig=<hmac-sha256>
 *   Default TTL 15 min (`SIGNED_URL_TTL_SECONDS`); external push
 *   uses 1 h (`EXTERNAL_SIGNED_URL_TTL_SECONDS`).
 *
 * The R2 public base URL (`storage_r2_public_url`) is LEGACY ONLY:
 * it is still parsed when reading media uploaded before this slice,
 * but it is never required and never used to mint a URL again. The
 * S3-compatible bucket is private.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNED_URL_TTL_SECONDS = 900; // 15 min
export const EXTERNAL_SIGNED_URL_TTL_SECONDS = 3600; // 1 h (Woo/Shopify fetch at push time)
export const FILES_DELIVERY_PATH = '/api/files';

export type StorageScope = 'platform' | 'tenant';

export const STORAGE_CATEGORIES = [
  'products',
  'branding',
  'inbox',
  'orders',
  'customers',
  'categories',
  'combos',
  'media',
  'courier-settlement',
  'derivatives',
  'cvs',
  'backups',
] as const;
export type StorageCategory = (typeof STORAGE_CATEGORIES)[number];

/** Inbox subfolders: images/ holds image+video, voice/ holds audio. */
export const INBOX_SUBCATEGORIES = ['images', 'voice'] as const;
export type InboxSubcategory = (typeof INBOX_SUBCATEGORIES)[number];

/**
 * Categories that may be served to an anonymous visitor of the owning
 * tenant (product/branding/inbox images are public-by-design content;
 * the key is an unguessable capability). Anything NOT listed here is
 * sensitive and needs a valid signature or an authenticated staff
 * member of the owning tenant.
 */
export const PUBLIC_DELIVERY_CATEGORIES: ReadonlySet<string> = new Set([
  'products',
  'branding',
  'inbox',
  'orders',
  'customers',
  'categories',
  'combos',
  'media',
  'derivatives',
]);

/** Sensitive categories — never served without a signature / staff auth. */
export const SENSITIVE_CATEGORIES: ReadonlySet<string> = new Set([
  'courier-settlement',
  'cvs',
  'backups',
]);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT_PREFIX_RE =
  /^t\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i;
const NEW_TENANT_KEY_RE =
  /^tenants\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i;

function assertSafeKeyPart(part: string, what: string): void {
  if (
    !part ||
    part.includes('\0') ||
    part.includes('\\') ||
    part === '.' ||
    part === '..' ||
    part.includes('/')
  ) {
    throw new Error(`Unsafe storage ${what}: ${part}`);
  }
}

function assertSafeKey(key: string): void {
  if (
    !key ||
    key.includes('\0') ||
    key.includes('\\') ||
    key.startsWith('/') ||
    key.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error(`Unsafe storage key: ${key}`);
  }
}

/** Normalise a caller-supplied folder (`products/summer-sale`, `inbox/images`, …). */
export function normalizeStorageFolder(folder: string | undefined | null): string {
  if (!folder) return '';
  const clean = folder
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const part of clean) assertSafeKeyPart(part, 'folder segment');
  return clean.join('/');
}

export function buildStorageKey(input: {
  scope: StorageScope;
  tenantId?: string;
  category: StorageCategory;
  /** e.g. `images` / `voice` under inbox, or a custom subfolder. */
  subfolder?: string;
  filename: string;
}): string {
  const folder = normalizeStorageFolder(input.subfolder);
  assertSafeKeyPart(input.filename, 'filename');
  if (!STORAGE_CATEGORIES.includes(input.category)) {
    throw new Error(`Unknown storage category: ${input.category}`);
  }
  const suffix = folder ? `${folder}/${input.filename}` : input.filename;
  if (input.scope === 'platform') {
    return `platform/${input.category}/${suffix}`;
  }
  if (!input.tenantId || !UUID_RE.test(input.tenantId)) {
    throw new Error('Tenant storage key requires a UUID tenantId');
  }
  return `tenants/${input.tenantId}/${input.category}/${suffix}`;
}

export type ParsedStorageKey =
  | {
      kind: 'new';
      scope: StorageScope;
      tenantId: string | null;
      category: string;
      /** Path below the category (subfolder + filename). */
      rest: string;
    }
  | {
      kind: 'legacy';
      legacyKind:
        | 'tenant-prefixed'
        | 'flat'
        | 'private'
        | 'backup';
      tenantId: string | null;
      /** The remainder below the legacy prefix ('' for bare prefixes). */
      rest: string;
    };

/** Parse a storage key into its scope/category (new) or legacy kind. */
export function parseStorageKey(key: string): ParsedStorageKey | null {
  if (!key || key.includes('\0') || key.includes('\\')) return null;
  const parts = key.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    return null;
  }
  if (parts[0] === 'tenants' && parts.length >= 3) {
    if (!UUID_RE.test(parts[1]!)) return null;
    return {
      kind: 'new',
      scope: 'tenant',
      tenantId: parts[1]!,
      category: parts[2]!,
      rest: parts.slice(3).join('/'),
    };
  }
  if (parts[0] === 'platform' && parts.length >= 2) {
    return {
      kind: 'new',
      scope: 'platform',
      tenantId: null,
      category: parts[1]!,
      rest: parts.slice(2).join('/'),
    };
  }
  if (parts[0] === 't' && parts.length >= 2 && UUID_RE.test(parts[1]!)) {
    return {
      kind: 'legacy',
      legacyKind: 'tenant-prefixed',
      tenantId: parts[1]!,
      rest: parts.slice(2).join('/'),
    };
  }
  if (parts[0] === 'private-local' || parts[0] === 'private-r2') {
    return {
      kind: 'legacy',
      legacyKind: 'private',
      tenantId: null,
      rest: parts.slice(1).join('/'),
    };
  }
  if (parts[0] === 'backups') {
    return {
      kind: 'legacy',
      legacyKind: 'backup',
      tenantId: null,
      rest: parts.slice(1).join('/'),
    };
  }
  return { kind: 'legacy', legacyKind: 'flat', tenantId: null, rest: key };
}

export function isNewStorageKey(key: string): boolean {
  return parseStorageKey(key)?.kind === 'new';
}

export function isLegacyStorageKey(key: string): boolean {
  return parseStorageKey(key)?.kind === 'legacy';
}

/**
 * Rewrite any key into the new scheme (write path only — never renames
 * bytes on disk; callers store under the returned key).
 *
 * - Already-new keys pass through unchanged.
 * - `t/<id>/<category>/…` keeps its category; `t/<id>/<file>` and flat
 *   files land in `category` (default `media`).
 * - `derivatives/<mediaId>/…` → `tenants/<id>/derivatives/<mediaId>/…`.
 * - `courier-settlement/…` → `tenants/<id>/courier-settlement/…`.
 * - Private/backup namespaces (`private-local/`, `private-r2/`,
 *   `backups/…`) pass through — they are not tenant media.
 * - Without a tenant context the key is returned unchanged (system
 *   uploads, seeds) — except an explicit `platform` scope request.
 */
export function categorizeStorageKey(
  key: string,
  opts: {
    tenantId?: string | null;
    category?: StorageCategory;
    scope?: StorageScope;
  } = {},
): string {
  assertSafeKey(key);
  const parsed = parseStorageKey(key);
  if (!parsed) throw new Error(`Unsafe storage key: ${key}`);
  if (parsed.kind === 'new') return key;
  if (parsed.legacyKind === 'private' || parsed.legacyKind === 'backup') {
    return key;
  }
  const category: StorageCategory = opts.category ?? 'media';
  if (!STORAGE_CATEGORIES.includes(category)) {
    throw new Error(`Unknown storage category: ${category}`);
  }
  // Declared before the platform branch: it reads `rest` below, and a
  // use-before-declaration here used to throw a TDZ ReferenceError for
  // every platform-scope categorization.
  const rest = parsed.rest;
  if (opts.scope === 'platform') {
    // A leading segment equal to the requested category is the category
    // itself, not a subfolder — strip it so the key never doubles it
    // (`platform/products/products/…`), mirroring the tenant branch.
    const below =
      rest === category
        ? ''
        : rest.startsWith(`${category}/`)
          ? rest.slice(category.length + 1)
          : rest;
    const slash = below.lastIndexOf('/');
    const subfolder = slash >= 0 ? below.slice(0, slash) : undefined;
    const filename = slash >= 0 ? below.slice(slash + 1) : below;
    return buildStorageKey({
      scope: 'platform',
      category,
      subfolder,
      filename,
    });
  }
  const tenantId = opts.tenantId ?? parsed.tenantId;
  if (!tenantId) return key;
  if (!rest) return key;
  const first = rest.split('/')[0]!;
  // A leading known-category segment is preserved, not doubled.
  if ((STORAGE_CATEGORIES as readonly string[]).includes(first)) {
    return `tenants/${tenantId}/${rest}`;
  }
  return `tenants/${tenantId}/${category}/${rest}`;
}

/** The tenant-owned prefix(es) a purge must delete (new + legacy). */
export function tenantStoragePrefixes(tenantId: string): string[] {
  return [`tenants/${tenantId}/`, `t/${tenantId}/`];
}

/**
 * Resolve a persisted URL to its storage key + which origin it came
 * from. Handles every URL form this codebase has ever minted:
 *   /api/files?key=<key>                     (new stable delivery URL)
 *   /api/files?key=<key>&exp=…&sig=…         (new local signed URL)
 *   /uploads/<key>                           (legacy local public URL)
 *   https://<host>/uploads/<key>             (legacy absolute local URL)
 *   <r2PublicBase>/<key>                     (legacy R2 public URL)
 *   https://<endpoint-host>/<key>?X-Amz-…    (R2/MinIO presigned URL)
 *   https://<endpoint-host>/<key>            (R2/MinIO direct object URL)
 * Returns null for foreign URLs (never stored) and data: URLs.
 * `provider` is 'unknown' for /api/files URLs — the key is
 * driver-agnostic there and the CURRENT config decides where it lives.
 */
export function storageKeyFromUrl(
  url: string,
  opts: {
    r2PublicUrl?: string | null;
    r2Endpoint?: string | null;
    r2Bucket?: string | null;
  } = {},
): { key: string; provider: 'local' | 'r2' | 'unknown' } | null {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith('data:')) return null;

  // Reject traversal in the RAW input: `new URL()` silently collapses
  // `..` segments, so `/uploads/../secret.jpg` would otherwise resolve
  // to `secret.jpg` instead of being rejected. Percent-encoded dots are
  // decoded for the check; the `key` query param is still validated by
  // assertSafeKey after decoding.
  const rawPath = trimmed.split(/[?#]/)[0]!;
  if (
    rawPath.split('/').some((part) => {
      let decoded = part;
      try {
        decoded = decodeURIComponent(part);
      } catch {
        /* keep the raw segment */
      }
      return decoded === '.' || decoded === '..';
    })
  ) {
    return null;
  }

  const fromPath = (pathname: string, search?: URLSearchParams) => {
    // New delivery / signed form: the key is the `key` query param.
    if (pathname === '/api/files' || pathname.endsWith('/api/files')) {
      const key = search?.get('key');
      if (!key) return null;
      try {
        assertSafeKey(key);
      } catch {
        return null;
      }
      return { key, provider: 'unknown' as const };
    }
    if (pathname.startsWith('/uploads/')) {
      const key = decodeURIComponent(pathname.slice('/uploads/'.length));
      try {
        assertSafeKey(key);
      } catch {
        return null;
      }
      return { key, provider: 'local' as const };
    }
    return null;
  };

  if (trimmed.startsWith('/')) {
    try {
      const parsed = new URL(trimmed, 'http://localhost');
      return fromPath(parsed.pathname, parsed.searchParams);
    } catch {
      return null;
    }
  }

  try {
    const parsed = new URL(trimmed);
    const local = fromPath(parsed.pathname, parsed.searchParams);
    if (local) return local;
    const origins: Array<{ origin: string; basePath: string; bucket?: string }> = [];
    if (opts.r2PublicUrl) {
      try {
        const base = new URL(opts.r2PublicUrl);
        origins.push({
          origin: base.origin,
          basePath: base.pathname.replace(/\/+$/, ''),
        });
      } catch {
        /* ignore a malformed legacy base */
      }
    }
    if (opts.r2Endpoint) {
      try {
        origins.push({
          origin: new URL(opts.r2Endpoint).origin,
          basePath: '',
          bucket: opts.r2Bucket ?? undefined,
        });
      } catch {
        /* ignore a malformed endpoint */
      }
    }
    for (const { origin, basePath, bucket } of origins) {
      if (parsed.origin !== origin) continue;
      if (
        basePath &&
        !(
          parsed.pathname === basePath ||
          parsed.pathname.startsWith(`${basePath}/`)
        )
      ) {
        continue;
      }
      let key = decodeURIComponent(
        parsed.pathname
          .slice(basePath.length)
          .replace(/^\/+/, '')
          .split(/[?#]/)[0]!,
      );
      // Path-style S3 URLs carry the bucket as the first segment
      // (/<bucket>/<key>) — strip it so the key is the object key.
      if (bucket && (key === bucket || key.startsWith(`${bucket}/`))) {
        key = key.slice(bucket.length).replace(/^\/+/, '');
      }
      try {
        assertSafeKey(key);
      } catch {
        return null;
      }
      return { key, provider: 'r2' as const };
    }
  } catch {
    return null;
  }
  return null;
}

/** Stable delivery URL persisted for a storage key (both drivers). */
export function buildFileUrl(key: string): string {
  assertSafeKey(key);
  return `${FILES_DELIVERY_PATH}?key=${encodeURIComponent(key)}`;
}

/**
 * HMAC signature for a local signed URL: HMAC-SHA256(secret, `key\n exp`).
 * The same secret chain as backup download tickets
 * (`STORAGE_SIGNING_SECRET || BACKUP_DOWNLOAD_SECRET || JWT_SECRET`).
 */
export function signLocalMediaUrl(
  key: string,
  expiresInSeconds: number,
  secret: string,
  nowMs: number = Date.now(),
): string {
  assertSafeKey(key);
  if (!secret) throw new Error('Storage signing secret is not configured');
  const exp = Math.floor(nowMs / 1000) + expiresInSeconds;
  const sig = createHmac('sha256', secret)
    .update(`${key}\n${exp}`)
    .digest('hex');
  return `${FILES_DELIVERY_PATH}?key=${encodeURIComponent(key)}&exp=${exp}&sig=${sig}`;
}

export function verifyLocalMediaSignature(
  key: string,
  exp: string | number,
  sig: string,
  secret: string,
  nowMs: number = Date.now(),
): boolean {
  if (!secret || !sig || !exp) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum * 1000 <= nowMs) return false;
  try {
    assertSafeKey(key);
  } catch {
    return false;
  }
  const expected = createHmac('sha256', secret)
    .update(`${key}\n${expNum}`)
    .digest();
  let supplied: Buffer;
  try {
    supplied = Buffer.from(sig, 'hex');
  } catch {
    return false;
  }
  if (supplied.length !== expected.length) return false;
  return timingSafeEqual(supplied, expected);
}

/** MIME type for serving a stored key (extension map, same as StorageService). */
const EXT_MIME_MAP: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.bmp': 'image/bmp',
  '.tiff': 'image/tiff',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  // Voice notes (Boss live 2026-12-17): transcoded M4A was served as
  // application/octet-stream because .m4a was missing here, and the
  // /api/files URL path carries no extension for Meta to fall back on
  // — recipient player stopped immediately. Every chat voice
  // container must map to its real audio/* type.
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.amr': 'audio/amr',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
};

export function mimeTypeForKey(key: string): string {
  const idx = key.lastIndexOf('.');
  if (idx < 0) return 'application/octet-stream';
  return EXT_MIME_MAP[key.slice(idx).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Delivery decision for GET /api/files (pure — the controller/service
 * only supply the inputs). Order matters: a valid signature always
 * wins; sensitive categories never fall through to anonymous access.
 */
export function canServeMediaFile(input: {
  key: string;
  /** True when ?exp=&sig= verified for this key. */
  signatureValid: boolean;
  /** Tenant id of the requesting tenant context, if any. */
  requestTenantId?: string | null;
  /** Tenant id the authenticated staff user belongs to, if any. */
  authedTenantId?: string | null;
  /** True when the requester is authenticated tenant staff. */
  isStaff?: boolean;
  /** Legacy window: STORAGE_LEGACY_PUBLIC_UPLOADS=true. */
  legacyPublicUploadsEnabled?: boolean;
}): boolean {
  const parsed = parseStorageKey(input.key);
  if (!parsed) return false;
  if (input.signatureValid) return true;

  if (parsed.kind === 'new' && parsed.scope === 'platform') {
    // Platform branding / landing assets are public by design
    // (same model as platform-api /public/media/:id).
    return true;
  }
  if (parsed.kind === 'new' && parsed.scope === 'tenant') {
    const isSensitive = SENSITIVE_CATEGORIES.has(parsed.category);
    if (isSensitive) {
      return (
        input.isStaff === true &&
        !!input.authedTenantId &&
        input.authedTenantId.toLowerCase() === parsed.tenantId!.toLowerCase()
      );
    }
    // Tenant media (products/branding/inbox/…): the key is an
    // unguessable capability — anyone holding the persisted URL the
    // tenant itself published may fetch it. Cross-tenant enumeration
    // is impossible (no listing endpoint, UUID filenames).
    return true;
  }
  // Legacy keys: only inside the explicit migration window.
  return input.legacyPublicUploadsEnabled === true;
}

/** True when the legacy /uploads compat window is switched on. */
export function legacyPublicUploadsEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env['STORAGE_LEGACY_PUBLIC_UPLOADS'] === 'true';
}
