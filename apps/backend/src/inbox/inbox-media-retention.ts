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
 * Why the attachment reference is the deletion — and its limit
 * (verified Chunk 4 item 5, 2026-12-08): provider-supplied
 * attachments (Meta/WhatsApp/TikTok CDN URLs, legacy rows) carry no
 * Media row, so nulling the reference is the whole deletion. But
 * staff/visitor uploads DO create a real Media row
 * (InboxChannelsService.storeChatMedia -> MediaService.
 * ingestFromMulter, folder 'inbox', `mediaId` in the attachment),
 * and this job does NOT delete that row or its storage object —
 * expired uploads leak in the Media library/storage until manually
 * deleted there (the only Media-row deletion in the backend is the
 * manual library remove; platform retention only resolves the day
 * count, it deletes nothing). Deleting here is NOT a safe one-liner:
 * ingestFromMulter hash-dedups tenant-wide, so an attachment's
 * mediaId can be a shared row also referenced by other messages or
 * catalogue content. A safe cleanup must prove no other
 * InboxMessage/MediaAttachment references the row before deleting
 * row + derivatives + storage object. Product/store `Media` rows
 * are live catalogue content and are NEVER touched by this job —
 * only InboxMessage attachments expire.
 */

/** Default retention for inbox media/file content, in days. */
export const DEFAULT_INBOX_MEDIA_RETENTION_DAYS = 30;
/** A resolved retention may only extend, never shorten below the default. */
export const MIN_INBOX_MEDIA_RETENTION_DAYS = 30;
export const MAX_INBOX_MEDIA_RETENTION_DAYS = 3650;
/** Rows expired per UPDATE batch (matches the billing-job batch size). */
export const INBOX_MEDIA_RETENTION_BATCH_SIZE = 500;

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
