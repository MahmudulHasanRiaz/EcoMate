import {
  BadRequestException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { validateMagicBytes } from '../common/utils/file-validation';

/**
 * Website Live Chat media guardrails (Slice 1).
 *
 * Images + voice are allowed; video is allowed only when small and
 * short — live chat is not a video host. Every rule here is enforced
 * server-side (the widget/composer pre-checks mirror the same limits
 * for instant feedback, but the server is the authority).
 *
 * Limits (decided for this slice):
 *   image: 5 MB  — jpeg, png, webp, gif, avif (never svg: scriptable)
 *   video: 10 MB and at most 60 s — mp4, webm, quicktime
 *   voice: 5 MB and at most 120 s — webm, ogg, mp4, mpeg, wav, x-m4a
 *   file: 16 MB — pdf + office docs + txt/csv (never executables,
 *         never zip archives: opaque payloads have no place in chat)
 *   sticker: 1 MB — webp/png only (provider sticker shape)
 * Location/contact attachments carry no bytes; they are structured
 * payloads validated in inbox-message-content, not here.
 * Upload rate: 10 / 10 min per conversation, 200 / 1 h per tenant
 * (on top of the strict_public IP/session policy on the controller).
 *
 * Images are re-encoded with sharp before storage: metadata (EXIF /
 * GPS) is stripped and the long edge is capped at 2048 px. When sharp
 * is unavailable or re-encoding fails, the already-validated original
 * bytes are stored instead — validation, never the re-encode, is the
 * security boundary.
 */

export type ChatMediaKind = 'image' | 'video' | 'voice' | 'file' | 'sticker';

export const CHAT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const CHAT_VIDEO_MAX_BYTES = 10 * 1024 * 1024;
export const CHAT_VOICE_MAX_BYTES = 5 * 1024 * 1024;
export const CHAT_VIDEO_MAX_SECONDS = 60;
export const CHAT_VOICE_MAX_SECONDS = 120;
export const CHAT_IMAGE_MAX_EDGE_PX = 2048;
export const CHAT_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const CHAT_STICKER_MAX_BYTES = 1 * 1024 * 1024;

export const CHAT_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
] as const;
export const CHAT_VIDEO_MIME_TYPES = [
  'video/mp4',
  'video/webm',
  'video/quicktime',
] as const;
export const CHAT_FILE_MIME_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'text/csv',
] as const;
export const CHAT_STICKER_MIME_TYPES = ['image/webp', 'image/png'] as const;
export const CHAT_VOICE_MIME_TYPES = [
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/mpeg',
  'audio/wav',
  'audio/x-m4a',
] as const;

export const CHAT_VIDEO_TOO_LARGE_MESSAGE =
  'That video is too large for live chat (max 10 MB and 60 seconds). ' +
  'Please send a shorter clip, or message us on Messenger or WhatsApp instead.';
export const CHAT_VIDEO_TOO_LONG_MESSAGE =
  'Videos in live chat must be 60 seconds or shorter. ' +
  'Please send a shorter clip, or message us on Messenger or WhatsApp instead.';
export const CHAT_VOICE_TOO_LARGE_MESSAGE =
  'That voice message is too large for live chat (max 5 MB). Please record a shorter message (up to 2 minutes).';
export const CHAT_VOICE_TOO_LONG_MESSAGE =
  'Voice messages in live chat must be 2 minutes or shorter. Please record a shorter message.';
export const CHAT_IMAGE_TOO_LARGE_MESSAGE =
  'That photo is too large for live chat (max 5 MB). Please send a smaller photo.';
export const CHAT_FILE_TOO_LARGE_MESSAGE =
  'That file is too large for live chat (max 16 MB). Please send a smaller file.';
export const CHAT_STICKER_TOO_LARGE_MESSAGE =
  'That sticker is too large for live chat (max 1 MB).';
export const CHAT_UNSUPPORTED_TYPE_MESSAGE =
  'Only photos (JPG, PNG, WebP, GIF, AVIF), short videos (MP4, WebM, up to 10 MB / 60 seconds), voice messages, documents (PDF, Word, Excel, PowerPoint, TXT, CSV, up to 16 MB) and stickers (WebP/PNG, up to 1 MB) are allowed in live chat.';
export const CHAT_UPLOAD_RATE_LIMIT_MESSAGE =
  'Too many media uploads right now. Please wait a few minutes and try again.';

const MAX_BYTES: Record<ChatMediaKind, number> = {
  image: CHAT_IMAGE_MAX_BYTES,
  video: CHAT_VIDEO_MAX_BYTES,
  voice: CHAT_VOICE_MAX_BYTES,
  file: CHAT_FILE_MAX_BYTES,
  sticker: CHAT_STICKER_MAX_BYTES,
};

const ALLOWED_MIME: Record<ChatMediaKind, readonly string[]> = {
  image: CHAT_IMAGE_MIME_TYPES,
  video: CHAT_VIDEO_MIME_TYPES,
  voice: CHAT_VOICE_MIME_TYPES,
  file: CHAT_FILE_MIME_TYPES,
  sticker: CHAT_STICKER_MIME_TYPES,
};

const MAX_SECONDS: Record<ChatMediaKind, number | null> = {
  image: null,
  video: CHAT_VIDEO_MAX_SECONDS,
  voice: CHAT_VOICE_MAX_SECONDS,
  file: null,
  sticker: null,
};

export function classifyChatMedia(mimetype: string): ChatMediaKind | null {
  const mime = (mimetype ?? '').split(';')[0].trim().toLowerCase();
  if ((CHAT_IMAGE_MIME_TYPES as readonly string[]).includes(mime)) return 'image';
  if ((CHAT_VIDEO_MIME_TYPES as readonly string[]).includes(mime)) return 'video';
  if ((CHAT_VOICE_MIME_TYPES as readonly string[]).includes(mime)) return 'voice';
  if ((CHAT_FILE_MIME_TYPES as readonly string[]).includes(mime)) return 'file';
  // Sticker mimes (webp/png) are a subset of image: a bare upload is a
  // photo unless the caller explicitly declares kind 'sticker'.
  return null;
}

/**
 * Strict allow-list + MIME + magic-bytes + size + duration validation.
 * Never trusts the file extension or the client-sent Content-Type
 * alone: the MIME must be on the allow-list AND the bytes must match
 * that MIME's signature (validateMagicBytes throws otherwise).
 */
export function validateChatMediaFile(input: {
  buffer: Buffer;
  mimetype: string;
  size: number;
  durationSeconds?: number | null;
  /** Explicit kind for sticker uploads (webp/png would classify as image). */
  kind?: ChatMediaKind;
}): ChatMediaKind {
  const mimetype = (input.mimetype ?? '').split(';')[0].trim().toLowerCase();
  const kind = input.kind ?? classifyChatMedia(mimetype);
  if (!kind || !isAllowedChatMime(kind, mimetype)) {
    throw new BadRequestException(CHAT_UNSUPPORTED_TYPE_MESSAGE);
  }
  if (input.size > MAX_BYTES[kind]) {
    throw new BadRequestException(chatMediaTooLargeMessage(kind));
  }
  if (input.buffer.length > MAX_BYTES[kind]) {
    throw new BadRequestException(chatMediaTooLargeMessage(kind));
  }
  // Magic bytes: the declared MIME must match the actual file content.
  validateMagicBytes(input.buffer, mimetype);
  validateDocumentMagicBytes(input.buffer, mimetype);
  const maxSeconds = MAX_SECONDS[kind];
  const duration = input.durationSeconds;
  if (duration != null) {
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new BadRequestException('Invalid media duration');
    }
    if (maxSeconds !== null && duration > maxSeconds) {
      throw new BadRequestException(
        kind === 'video' ? CHAT_VIDEO_TOO_LONG_MESSAGE : CHAT_VOICE_TOO_LONG_MESSAGE,
      );
    }
  }
  return kind;
}

export function chatMediaTooLargeMessage(kind: ChatMediaKind): string {
  return kind === 'video'
    ? CHAT_VIDEO_TOO_LARGE_MESSAGE
    : kind === 'voice'
      ? CHAT_VOICE_TOO_LARGE_MESSAGE
      : kind === 'file'
        ? CHAT_FILE_TOO_LARGE_MESSAGE
        : kind === 'sticker'
          ? CHAT_STICKER_TOO_LARGE_MESSAGE
          : CHAT_IMAGE_TOO_LARGE_MESSAGE;
}

/**
 * Document magic bytes (validateMagicBytes only covers image/video/
 * audio): PDF must start %PDF-, OOXML (docx/xlsx/pptx) is a ZIP
 * container (PK\x03\x04), legacy Office is OLE2. txt/csv have no
 * signature — the MIME allow-list + size cap are their boundary, and
 * they are served as downloads, never rendered as HTML.
 */
export function validateDocumentMagicBytes(buffer: Buffer, mimetype: string): void {
  const mime = mimetype.split(';')[0].trim().toLowerCase();
  const starts = (bytes: number[] | string) => {
    const raw = Array.isArray(bytes) ? Buffer.from(bytes) : Buffer.from(bytes, 'ascii');
    return buffer.length >= raw.length && buffer.subarray(0, raw.length).equals(raw);
  };
  const bad = () => {
    throw new BadRequestException(`Invalid file signature for ${mimetype}`);
  };
  if (mime === 'application/pdf' && !starts('%PDF-')) bad();
  if (mime.includes('openxmlformats') && !starts([0x50, 0x4b, 0x03, 0x04])) bad();
  if (
    (mime === 'application/msword' ||
      mime === 'application/vnd.ms-excel' ||
      mime === 'application/vnd.ms-powerpoint') &&
    !starts([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
  ) {
    bad();
  }
}

/** Per-kind MIME allow-list for attachment payloads (staff + visitor sends). */
export function isAllowedChatMime(kind: ChatMediaKind, mimetype: string | null | undefined): boolean {
  if (!mimetype) return true; // legacy attachments without a MIME stay readable
  const mime = mimetype.split(';')[0].trim().toLowerCase();
  return (ALLOWED_MIME[kind] as readonly string[]).includes(mime);
}

export function chatMediaMaxBytes(kind: ChatMediaKind): number {
  return MAX_BYTES[kind];
}

export function chatMediaMaxSeconds(kind: ChatMediaKind): number | null {
  return MAX_SECONDS[kind];
}

/**
 * Re-encode a chat image with sharp: strips EXIF/GPS metadata, applies
 * orientation, caps the long edge. Animated GIFs are left untouched
 * (re-encoding would flatten the animation) — GIFs carry no EXIF.
 * Returns the original buffer when sharp is unavailable or fails.
 */
export async function sanitizeChatImage(
  buffer: Buffer,
  mimetype: string,
): Promise<{ buffer: Buffer; sanitized: boolean; mimetype: string }> {
  const mime = mimetype.split(';')[0].trim().toLowerCase();
  // Instagram/Messenger image attachments accept JPEG/PNG; WebP,
  // AVIF and GIF uploads were stored as-is and IG rejected them
  // (Boss 2026-12-16). Convert those to JPEG at upload (GIF keeps
  // its first frame — an honest still photo beats a failed send).
  const convertToJpeg = ['image/webp', 'image/avif', 'image/gif'].includes(mime);
  let sharp: any;
  try {
    sharp = (await import('sharp')).default ?? (await import('sharp'));
  } catch {
    return { buffer, sanitized: false, mimetype: mime };
  }
  try {
    const pipeline = sharp(buffer).rotate().resize(CHAT_IMAGE_MAX_EDGE_PX, CHAT_IMAGE_MAX_EDGE_PX, {
      fit: 'inside',
      withoutEnlargement: true,
    });
    // No withMetadata(): sharp strips all metadata by default.
    if (convertToJpeg || mime === 'image/jpeg') pipeline.jpeg({ quality: 85 });
    else if (mime === 'image/png') pipeline.png();
    else return { buffer, sanitized: false, mimetype: mime };
    const out = await pipeline.toBuffer();
    return {
      buffer: out,
      sanitized: true,
      mimetype: convertToJpeg ? 'image/jpeg' : mime,
    };
  } catch {
    return { buffer, sanitized: false, mimetype: mime };
  }
}

// ── Upload rate limiting ─────────────────────────────────────────────
// Redis-backed when a RateLimitCounterService is injected (production);
// in-memory fallback otherwise (single instance / tests). The public
// controller's strict_public policy already limits per IP/session;
// these counters add the per-conversation and per-tenant dimensions.

export const CHAT_MEDIA_CONVERSATION_LIMIT = 10;
export const CHAT_MEDIA_CONVERSATION_WINDOW_MS = 10 * 60 * 1000;
export const CHAT_MEDIA_TENANT_LIMIT = 200;
export const CHAT_MEDIA_TENANT_WINDOW_MS = 60 * 60 * 1000;

export interface ChatMediaCounter {
  increment(
    key: string,
    maxCount: number,
    windowMs: number,
  ): Promise<{ count: number; remaining: number; resetMs: number }>;
}

const memoryBuckets = new Map<string, { count: number; resetAt: number }>();

/** Test-only reset for the in-memory fallback buckets. */
export function __resetChatMediaRateLimitsForTests(): void {
  memoryBuckets.clear();
}

async function memoryIncrement(
  key: string,
  maxCount: number,
  windowMs: number,
): Promise<{ count: number; remaining: number; resetMs: number }> {
  const now = Date.now();
  const entry = memoryBuckets.get(key);
  if (!entry || entry.resetAt <= now) {
    memoryBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { count: 1, remaining: maxCount - 1, resetMs: windowMs };
  }
  entry.count += 1;
  return {
    count: entry.count,
    remaining: Math.max(0, maxCount - entry.count),
    resetMs: entry.resetAt - now,
  };
}

export async function checkChatMediaUploadRate(input: {
  counter?: ChatMediaCounter | null;
  tenantId: string;
  conversationId: string;
}): Promise<void> {
  const conversationKey = `chat-media:${input.tenantId}:${input.conversationId}`;
  const tenantKey = `chat-media-tenant:${input.tenantId}`;
  const increment = input.counter
    ? (key: string, max: number, windowMs: number) =>
        input.counter!.increment(key, max, windowMs)
    : memoryIncrement;
  const [perConversation, perTenant] = await Promise.all([
    increment(conversationKey, CHAT_MEDIA_CONVERSATION_LIMIT, CHAT_MEDIA_CONVERSATION_WINDOW_MS),
    increment(tenantKey, CHAT_MEDIA_TENANT_LIMIT, CHAT_MEDIA_TENANT_WINDOW_MS),
  ]);
  if (
    perConversation.count > CHAT_MEDIA_CONVERSATION_LIMIT ||
    perTenant.count > CHAT_MEDIA_TENANT_LIMIT
  ) {
    throw new HttpException(
      CHAT_UPLOAD_RATE_LIMIT_MESSAGE,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
