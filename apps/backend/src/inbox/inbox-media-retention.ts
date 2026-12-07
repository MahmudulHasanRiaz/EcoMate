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
 * Why the attachment reference is the deletion: inbox attachments are
 * provider-CDN or relative URLs carried in metadata (see
 * inbox-message-content.ts) — there is no per-message Media row to
 * delete. Nulling the reference removes the file from our system; the
 * bytes live on the provider's CDN, outside our control. Product/store
 * `Media` rows are live catalogue content and are NEVER touched by
 * this job — only InboxMessage attachments expire.
 */

/** Default retention for inbox media/file content, in days. */
export const DEFAULT_INBOX_MEDIA_RETENTION_DAYS = 30;
/** A resolved retention may only extend, never shorten below the default. */
export const MIN_INBOX_MEDIA_RETENTION_DAYS = 30;
export const MAX_INBOX_MEDIA_RETENTION_DAYS = 3650;
/** Rows read per cursor page (matches the billing-job batch size). */
export const INBOX_MEDIA_RETENTION_BATCH_SIZE = 500;

export type MediaStatus = 'ACTIVE' | 'EXPIRED';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** True when the metadata still carries an attachment to expire. */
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
