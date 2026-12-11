import { BadRequestException } from '@nestjs/common';
import { storageKeyFromUrl } from '../storage/storage-keys';

/**
 * Tenant Media Library — folder architecture.
 *
 * Storage layout (logical path shown to the tenant):
 *   tenants/<tenantId>/<category>/<custom-folders…>/<file>
 *
 * The physical key scheme is Slice 2's (`storage-keys.ts` — the source
 * of truth for categories, key building and URL parsing):
 *   tenants/<tenantId>/<category>/[subfolder/]<filename>
 * `Media.folder` is the path below `tenants/<tenantId>/` and is
 * authoritative for browsing — the physical key is only the write-time
 * placement. Moving a file between folders is a logical move (folder
 * column only): attached files keep their URL, because products /
 * storefront settings reference that URL and a physical move would
 * break them. Legacy keys (`t/<tenantId>/…`, flat files) stay
 * readable; their rows browse under the folder column, not the key.
 *
 * Built-in category roots (first folder segment):
 *   products — product / combo / category / variant images
 *   branding — system / store / branding images (logo, favicon,
 *              hero slides, OG image, store systems)
 *   inbox    — inbox / live-chat attachments (image, video, voice/audio)
 *              with `images/` and `voice/` subfolders
 * Anything else is a tenant-created custom folder, nested under the
 * tenant root, and falls under the `general` category unless it lives
 * under a built-in root (e.g. `products/summer-sale`). Slice 2's
 * further categories (`orders`, `customers`, `media`, …) also browse
 * as `general` here — the library shows the folder, not the category.
 *
 * Deliberately NOT media (never listed here):
 *   courier-settlement invoices, backups, private files, derivatives —
 *   sensitive or internal prefixes, blocked from public /uploads access.
 */

export const MEDIA_CATEGORIES = [
  { id: 'products', label: 'Product images' },
  { id: 'branding', label: 'Branding' },
  { id: 'inbox', label: 'Inbox attachments' },
  { id: 'general', label: 'General' },
] as const;

export type MediaCategoryId = (typeof MEDIA_CATEGORIES)[number]['id'];

/** First-segment values that open a built-in category root. */
export const BUILTIN_CATEGORY_IDS = new Set<string>([
  'products',
  'branding',
  'inbox',
]);

/**
 * First segments a tenant folder may never use: the tenant-prefix
 * marker, the display-root word, the public-uploads root, and the
 * sensitive / internal prefixes. A folder starting with one of these
 * could escape the tenant root or collide with another subsystem.
 */
export const RESERVED_FOLDER_SEGMENTS = new Set<string>([
  't',
  'tenants',
  'uploads',
  'api',
  'derivatives',
  'backups',
  'courier-settlement',
  'private-local',
  'private-r2',
]);

export const MAX_FOLDER_DEPTH = 5;
export const MAX_FOLDER_SEGMENT_LENGTH = 64;

/** Entity types whose attachments are product images. */
const PRODUCT_ATTACHMENT_TYPES = new Set([
  'product',
  'combo',
  'category',
  'variant',
]);

function validateSegment(segment: string): void {
  if (
    segment.length < 1 ||
    segment.length > MAX_FOLDER_SEGMENT_LENGTH ||
    segment === '.' ||
    segment === '..' ||
    segment !== segment.trim() ||
    !/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(segment) ||
    /[.-]$/.test(segment)
  ) {
    throw new BadRequestException(
      `Invalid folder name "${segment}": use letters, numbers, spaces, "-" and "_", 1-${MAX_FOLDER_SEGMENT_LENGTH} characters`,
    );
  }
}

/**
 * Normalise a client-supplied folder path to its canonical form:
 * '' (library root) or `a/b/c`. Throws on `..`, empty segments and
 * reserved first segments — a folder can never escape the tenant root.
 */
export function normalizeFolder(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new BadRequestException('Folder must be a string');
  }
  const raw = value.trim().replace(/\\/g, '/');
  if (raw === '' || raw === '/') return '';
  const segments = raw.split('/').filter((s) => s !== '');
  if (segments.length === 0) return '';
  if (segments.length > MAX_FOLDER_DEPTH) {
    throw new BadRequestException(
      `Folder is too deep (max ${MAX_FOLDER_DEPTH} levels)`,
    );
  }
  for (const segment of segments) validateSegment(segment);
  if (RESERVED_FOLDER_SEGMENTS.has(segments[0].toLowerCase())) {
    throw new BadRequestException(
      `Folder "${segments[0]}" is reserved — choose another name`,
    );
  }
  return segments.join('/');
}

/** True when `folder` is a valid folder path (normalises without throwing). */
export function isValidFolder(value: unknown): boolean {
  try {
    normalizeFolder(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Category of a media row: the built-in root its folder lives under,
 * else the attachment types (legacy rows predate folders), else
 * `general`. Custom top-level folders are `general`.
 */
export function categoryOfMedia(
  folder: string | null | undefined,
  attachments?: { entityType: string }[] | null,
): MediaCategoryId {
  const first = (folder ?? '').split('/')[0];
  if (BUILTIN_CATEGORY_IDS.has(first)) return first as MediaCategoryId;
  for (const att of attachments ?? []) {
    if (PRODUCT_ATTACHMENT_TYPES.has(att.entityType)) return 'products';
    if (att.entityType === 'storefront') return 'branding';
  }
  return 'general';
}

/** Category of a folder path ('' root ⇒ `general`). */
export function categoryOfFolder(folder: string | null | undefined): MediaCategoryId {
  return categoryOfMedia(folder, null);
}

/**
 * Display path for a stored media URL in the requested architecture:
 *   /api/files?key=tenants%2F<uuid>%2Fproducts%2Fx.png
 *     → tenants/<uuid>/products/x.png
 *   /uploads/t/<uuid>/products/x.png (legacy)
 *     → tenants/<uuid>/products/x.png
 *   /uploads/<legacy-flat-file> (tenant known)
 *     → tenants/<tenantId>/general/<file>
 * R2 public / presigned URLs map the same way on their key. Foreign
 * URLs (never stored) are returned unchanged.
 */
export function storageDisplayPath(
  url: string | null | undefined,
  tenantId?: string | null,
): string {
  if (!url) return '';
  // storageKeyFromUrl resolves /api/files?key=… and legacy /uploads/…
  // without options; R2-origin URLs need no options either when the key
  // is visible in the pathname — the fallback below catches those.
  let key = storageKeyFromUrl(url)?.key ?? null;
  if (!key) {
    try {
      const parsed = new URL(url, 'http://localhost');
      const parts = parsed.pathname.split('/').filter(Boolean);
      const at = parts.findIndex(
        (p, i) =>
          (p === 'tenants' || p === 't') &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            parts[i + 1] ?? '',
          ),
      );
      if (at >= 0) {
        key = decodeURIComponent(parts.slice(at).join('/'));
      } else if (url.startsWith('/uploads/')) {
        key = url.slice('/uploads/'.length);
      }
    } catch {
      return url;
    }
  }
  if (!key) return url;
  const tenantMatch = key.match(
    /^tenants\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(.+)$/i,
  );
  if (tenantMatch) return `tenants/${tenantMatch[1]}/${tenantMatch[2]}`;
  const legacyMatch = key.match(
    /^t\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(.+)$/i,
  );
  if (legacyMatch) return `tenants/${legacyMatch[1]}/${legacyMatch[2]}`;
  if (tenantId) return `tenants/${tenantId}/general/${key}`;
  return key;
}
