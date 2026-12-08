/**
 * Inbox media retention (Slice 3, 2026-12-07) — pure expiry helpers.
 *
 * What expires: ONLY the `attachment` inside a message's `metadata`
 * JSON (image / video / voice file content). What never expires here:
 * - the message row itself (it stays, with its text `body` intact),
 * - the delivery `status` (RECORDED/SENT/DELIVERED/… — send, retry and
 *   webhook state; expiry records in `mediaStatus` instead),
 * - quotes (`quotedBody` is text), catalogs, `clientMessageId`.
 *
 * Storage lifecycle (fix item 3, 2026-12-08): provider-supplied
 * attachments (Meta/WhatsApp/TikTok CDN URLs, legacy rows) carry no
 * Media row, so nulling the reference is the whole deletion. But
 * staff/visitor uploads DO create a real Media row
 * (InboxChannelsService.storeChatMedia -> MediaService.
 * ingestFromMulter, folder 'inbox', `mediaId` in the attachment), and
 * expiring only the reference leaked that row + its storage object
 * forever. The sweep therefore also deletes chat-origin Media rows
 * (see isChatOriginMedia) once they are past retention AND provably
 * unreferenced — reference-count-safe, because ingestFromMulter
 * hash-dedups tenant-wide: one row/object can be shared by other
 * (unexpired) messages, catalogue attachments, or URL-only holders
 * (brand logo, CMS, settings, …). Any doubt retains the row
 * (fail-closed); it is re-examined next sweep. Because candidates are
 * rediscovered from the Media table itself — not from the messages
 * just expired — the same pass also drains rows leaked by past
 * sweeps (whose attachment reference is already gone), retries
 * storage failures, and recovers from a crash between message expiry
 * and media deletion. Product/store/library `Media` rows are live
 * content and are NEVER deleted by this job.
 */

/** Default retention for inbox media/file content, in days. */
export const DEFAULT_INBOX_MEDIA_RETENTION_DAYS = 30;
/** A resolved retention may only extend, never shorten below the default. */
export const MIN_INBOX_MEDIA_RETENTION_DAYS = 30;
export const MAX_INBOX_MEDIA_RETENTION_DAYS = 3650;
/** Rows expired per UPDATE batch (matches the billing-job batch size). */
export const INBOX_MEDIA_RETENTION_BATCH_SIZE = 500;
/** Media candidates examined per page of the deletion sweep. */
export const INBOX_MEDIA_DELETE_PAGE_SIZE = 500;
/**
 * Bounds per tenant per sweep: at most this many Media rows deleted
 * and this many candidates examined (paging past referenced rows so
 * a referenced oldest page cannot starve the rest forever). Any
 * remainder is rediscovered next sweep — the backlog drains at
 * 500 deletions / 6h / tenant worst case.
 */
export const INBOX_MEDIA_DELETE_MAX_PER_SWEEP = 500;
export const INBOX_MEDIA_DELETE_MAX_EXAMINED_PER_SWEEP = 2000;

export type MediaStatus = 'ACTIVE' | 'EXPIRED';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * True when the metadata still carries an attachment to expire.
 * The retention UPDATE's jsonb_typeof predicate mirrors this (and
 * stripAttachment below) exactly — keep them in sync.
 */
export function hasExpirableAttachment(metadata: unknown): boolean {
  if (!isRecord(metadata)) return false;
  const attachment = metadata.attachment;
  return isRecord(attachment) && typeof attachment.url === 'string';
}

/**
 * Metadata with the attachment removed and everything else preserved.
 * Returns null when nothing remains (the column is nullable, and the
 * writer stores null instead of an empty object — same convention as
 * contentMetadata(), which omits empty metadata at create time).
 */
export function stripAttachment(
  metadata: unknown,
): Record<string, unknown> | null {
  if (!isRecord(metadata)) return null;
  const { attachment: _attachment, ...rest } = metadata;
  return Object.keys(rest).length > 0 ? rest : null;
}

/** Cutoff instant: messages created before this are past retention. */
export function inboxMediaCutoff(days: number, now = new Date()): Date {
  return new Date(now.getTime() - days * 86_400_000);
}

/** Validate a resolved retention (defensive: the platform API is authoritative). */
export function parseRetentionDays(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (
    value < MIN_INBOX_MEDIA_RETENTION_DAYS ||
    value > MAX_INBOX_MEDIA_RETENTION_DAYS
  )
    return null;
  return value;
}

/** A Media row as the deletion sweep sees it (candidate page shape). */
export interface ChatMediaCandidate {
  id: string;
  filename: string;
  url: string;
  folder: string;
  uploadedBy: string | null;
  derivativeManifest: unknown;
  blurUrl: string | null;
  /** Naive-UTC timestamp text from SQL (`createdAt`::text). */
  createdAt: string;
}

/**
 * Chat-origin provenance — the ONLY Media rows retention may delete.
 * storeChatMedia is the sole writer of `uploadedBy` values 'staff',
 * 'staff:<userId>' and 'visitor:<conversationId>' (library uploads
 * store the bare user id, URL ingest stores null/the caller id), and
 * it stores under folder 'inbox' ('' for rows predating the folder
 * column, which the folder backfill deliberately left at the root).
 * A chat row staff later moved to another folder is curated library
 * content now and is retained; a dedup hit on a pre-existing
 * library/product row keeps that row's provenance and is likewise
 * retained (the shared-row leak that remains is the manual library
 * delete's job — deleting it here could break live catalogue).
 */
export function isChatOriginMedia(row: {
  folder?: unknown;
  uploadedBy?: unknown;
}): boolean {
  const folder = typeof row.folder === 'string' ? row.folder : null;
  if (folder !== '' && folder !== 'inbox' && !folder?.startsWith('inbox/')) {
    return false;
  }
  const uploadedBy =
    typeof row.uploadedBy === 'string' ? row.uploadedBy : null;
  return (
    uploadedBy === 'staff' ||
    (uploadedBy?.startsWith('staff:') ?? false) ||
    (uploadedBy?.startsWith('visitor:') ?? false)
  );
}

/**
 * True when the storage key (`Media.filename`) is namespaced to this
 * tenant — `tenants/<tenantId>/…` (current) or `t/<tenantId>/…`
 * (legacy). Dedup is tenant-scoped (hash + tenant) and new keys embed
 * the tenant, so an eligible object is never legitimately shared
 * cross-tenant. A flat pre-tenant key could be shared across tenants
 * and is retained (fail-closed), as is a key naming another tenant.
 */
export function mediaKeyBelongsToTenant(
  filename: unknown,
  tenantId: string,
): boolean {
  if (typeof filename !== 'string' || !tenantId) return false;
  const lower = filename.toLowerCase();
  const tenant = tenantId.toLowerCase();
  return (
    lower.startsWith(`tenants/${tenant}/`) ||
    lower.startsWith(`t/${tenant}/`)
  );
}

/**
 * Candidate page for the deletion sweep. Params:
 * $1 tenant uuid, $2 cutoff ISO, $3 cursor createdAt ISO ('' first
 * page — bound as epoch by the caller), $4 cursor id, $5 page size.
 * Mirrors isChatOriginMedia + mediaKeyBelongsToTenant + age in SQL;
 * the service re-checks provenance/key/age in JS before deleting
 * (defense in depth). Reference checks are NOT here — they run as
 * one authoritative query per page (MEDIA_REFERENCED_SQL) so paging
 * can walk past referenced rows.
 */
export const MEDIA_CANDIDATE_SQL = `SELECT id, filename, url, folder, "uploadedBy",
         "derivativeManifest", "blurUrl", "createdAt"::text AS "createdAt"
  FROM "Media"
  WHERE tenant_id = $1::uuid
    AND "createdAt" < ($2::timestamptz AT TIME ZONE 'UTC')
    AND (folder = '' OR folder = 'inbox' OR folder LIKE 'inbox/%')
    AND ("uploadedBy" = 'staff'
         OR "uploadedBy" LIKE 'staff:%'
         OR "uploadedBy" LIKE 'visitor:%')
    AND (filename LIKE 'tenants/' || $1::text || '/%'
         OR filename LIKE 't/' || $1::text || '/%')
    AND ("createdAt", id) > (($3::timestamptz AT TIME ZONE 'UTC'), $4)
  ORDER BY "createdAt" ASC, id ASC
  LIMIT $5`;

/**
 * Authoritative reference check for one candidate page: returns the
 * ids that still have ANY holder and must be retained. Params:
 * $1 tenant uuid, $2 candidate ids text[], $3 candidate urls text[],
 * $4 candidate filenames (storage keys) text[] — parallel arrays.
 *
 * Holders audited 2026-12-08 (schema.prisma + writers):
 * - MediaAttachment (product/combo/category/variant/storefront and
 *   any manual attach) — by mediaId;
 * - another Media row sharing the storage key or URL (ingestFromUrl
 *   hash-clone rows share filename+url; deleting the object would
 *   break the clone);
 * - InboxMessage metadata: attachment mediaId, attachment url, and
 *   catalog snapshot imageUrl (catalogs never expire, so a catalog
 *   reference retains forever — correctly, it still renders);
 * - URL-only holders with no MediaAttachment: Product
 *   images/description/descriptionSections/detailRows/seoMeta/
 *   customizations/videoUrl, ProductVariant image/images, Combo
 *   image/images/description, Category image, Brand logo,
 *   AttributeValue image, SizeChart image/description/tableData,
 *   CmsPage content/config/ogImage, StoreLocation photo, Employee
 *   profilePictureUrl, Warehouse logoUrl, PaymentGateway logoUrl,
 *   Store logoUrl/settings, SalesChannelEntity logoUrl, Expense
 *   receiptUrl, SystemSetting value (branding/hero/favicon/OG/…).
 *   Matched by substring (strpos, no LIKE wildcards) on the stored
 *   URL, the raw storage key, and its URL-encoded form, so absolute
 *   and signed variants of the same file still count. False
 *   positives only retain — the safe direction.
 * Cross-tenant holders are out of scope by construction: RLS scopes
 * every table here to the tenant, dedup is tenant-scoped, and the
 * candidate key is tenant-namespaced (mediaKeyBelongsToTenant), so
 * no other tenant can legitimately hold this object; a copied
 * mediaId in another tenant already renders 'expired' there
 * (stampAttachmentStatus is tenant-scoped).
 */
export const MEDIA_REFERENCED_SQL = `WITH cand AS (
    SELECT id, url, filename,
           replace(filename, '/', '%2F') AS encoded_filename
    FROM unnest($2::text[], $3::text[], $4::text[]) AS c(id, url, filename)
  ),
  inbox_refs AS (
    SELECT DISTINCT metadata -> 'attachment' ->> 'mediaId' AS media_id,
           metadata -> 'attachment' ->> 'url' AS ref_url
    FROM "InboxMessage"
    WHERE tenant_id = $1::uuid AND metadata -> 'attachment' IS NOT NULL
    UNION
    SELECT NULL, item ->> 'imageUrl'
    FROM "InboxMessage",
         jsonb_array_elements(
           CASE WHEN jsonb_typeof(metadata -> 'catalog' -> 'products') = 'array'
                THEN metadata -> 'catalog' -> 'products' ELSE '[]'::jsonb END
         ) AS item
    WHERE tenant_id = $1::uuid
  )
  SELECT c.id FROM cand c
    JOIN "MediaAttachment" a
      ON a.tenant_id = $1::uuid AND a."mediaId" = c.id
  UNION
  SELECT c.id FROM cand c
    JOIN "Media" m
      ON m.tenant_id = $1::uuid AND m.id <> c.id
     AND (m.filename = c.filename OR m.url = c.url)
  UNION
  SELECT c.id FROM cand c JOIN inbox_refs r ON r.media_id = c.id
  UNION
  SELECT c.id FROM cand c JOIN inbox_refs r ON r.ref_url = c.url
  UNION
  SELECT c.id FROM cand c JOIN "Product" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h.images::text, ''), c.url) > 0
    OR strpos(coalesce(h.images::text, ''), c.filename) > 0
    OR strpos(coalesce(h.images::text, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h.description, ''), c.url) > 0
    OR strpos(coalesce(h.description, ''), c.filename) > 0
    OR strpos(coalesce(h.description, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h."descriptionSections"::text, ''), c.url) > 0
    OR strpos(coalesce(h."descriptionSections"::text, ''), c.filename) > 0
    OR strpos(coalesce(h."descriptionSections"::text, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h."detailRows"::text, ''), c.url) > 0
    OR strpos(coalesce(h."detailRows"::text, ''), c.filename) > 0
    OR strpos(coalesce(h."detailRows"::text, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h."seoMeta"::text, ''), c.url) > 0
    OR strpos(coalesce(h."seoMeta"::text, ''), c.filename) > 0
    OR strpos(coalesce(h."seoMeta"::text, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h.customizations::text, ''), c.url) > 0
    OR strpos(coalesce(h.customizations::text, ''), c.filename) > 0
    OR strpos(coalesce(h.customizations::text, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h."videoUrl", ''), c.url) > 0
    OR strpos(coalesce(h."videoUrl", ''), c.filename) > 0
    OR strpos(coalesce(h."videoUrl", ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "ProductVariant" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h.image, ''), c.url) > 0
    OR strpos(coalesce(h.image, ''), c.filename) > 0
    OR strpos(coalesce(h.image, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h.images::text, ''), c.url) > 0
    OR strpos(coalesce(h.images::text, ''), c.filename) > 0
    OR strpos(coalesce(h.images::text, ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "Combo" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h.image, ''), c.url) > 0
    OR strpos(coalesce(h.image, ''), c.filename) > 0
    OR strpos(coalesce(h.image, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h.images::text, ''), c.url) > 0
    OR strpos(coalesce(h.images::text, ''), c.filename) > 0
    OR strpos(coalesce(h.images::text, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h.description, ''), c.url) > 0
    OR strpos(coalesce(h.description, ''), c.filename) > 0
    OR strpos(coalesce(h.description, ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "Category" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h.image, ''), c.url) > 0
    OR strpos(coalesce(h.image, ''), c.filename) > 0
    OR strpos(coalesce(h.image, ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "Brand" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h.logo, ''), c.url) > 0
    OR strpos(coalesce(h.logo, ''), c.filename) > 0
    OR strpos(coalesce(h.logo, ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "AttributeValue" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h.image, ''), c.url) > 0
    OR strpos(coalesce(h.image, ''), c.filename) > 0
    OR strpos(coalesce(h.image, ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "SizeChart" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h.image, ''), c.url) > 0
    OR strpos(coalesce(h.image, ''), c.filename) > 0
    OR strpos(coalesce(h.image, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h.description, ''), c.url) > 0
    OR strpos(coalesce(h.description, ''), c.filename) > 0
    OR strpos(coalesce(h.description, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h."tableData"::text, ''), c.url) > 0
    OR strpos(coalesce(h."tableData"::text, ''), c.filename) > 0
    OR strpos(coalesce(h."tableData"::text, ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "CmsPage" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h.content, ''), c.url) > 0
    OR strpos(coalesce(h.content, ''), c.filename) > 0
    OR strpos(coalesce(h.content, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h.config::text, ''), c.url) > 0
    OR strpos(coalesce(h.config::text, ''), c.filename) > 0
    OR strpos(coalesce(h.config::text, ''), c.encoded_filename) > 0
    OR strpos(coalesce(h."ogImage", ''), c.url) > 0
    OR strpos(coalesce(h."ogImage", ''), c.filename) > 0
    OR strpos(coalesce(h."ogImage", ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "StoreLocation" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h.photo, ''), c.url) > 0
    OR strpos(coalesce(h.photo, ''), c.filename) > 0
    OR strpos(coalesce(h.photo, ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "Employee" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h."profilePictureUrl", ''), c.url) > 0
    OR strpos(coalesce(h."profilePictureUrl", ''), c.filename) > 0
    OR strpos(coalesce(h."profilePictureUrl", ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "Warehouse" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h."logoUrl", ''), c.url) > 0
    OR strpos(coalesce(h."logoUrl", ''), c.filename) > 0
    OR strpos(coalesce(h."logoUrl", ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "PaymentGateway" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h."logoUrl", ''), c.url) > 0
    OR strpos(coalesce(h."logoUrl", ''), c.filename) > 0
    OR strpos(coalesce(h."logoUrl", ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "Store" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h."logoUrl", ''), c.url) > 0
    OR strpos(coalesce(h."logoUrl", ''), c.filename) > 0
    OR strpos(coalesce(h."logoUrl", ''), c.encoded_filename) > 0
    OR strpos(coalesce(h.settings::text, ''), c.url) > 0
    OR strpos(coalesce(h.settings::text, ''), c.filename) > 0
    OR strpos(coalesce(h.settings::text, ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "SalesChannelEntity" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h."logoUrl", ''), c.url) > 0
    OR strpos(coalesce(h."logoUrl", ''), c.filename) > 0
    OR strpos(coalesce(h."logoUrl", ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "Expense" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h."receiptUrl", ''), c.url) > 0
    OR strpos(coalesce(h."receiptUrl", ''), c.filename) > 0
    OR strpos(coalesce(h."receiptUrl", ''), c.encoded_filename) > 0)
  UNION
  SELECT c.id FROM cand c JOIN "SystemSetting" h ON h.tenant_id = $1::uuid AND (
       strpos(coalesce(h.value, ''), c.url) > 0
    OR strpos(coalesce(h.value, ''), c.filename) > 0
    OR strpos(coalesce(h.value, ''), c.encoded_filename) > 0)`;
