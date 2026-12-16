/**
 * Client mirror of the server chat-media guardrails
 * (backend `apps/backend/src/inbox/chat-media.ts`). Instant feedback
 * only — the server re-validates everything on upload and on send.
 *
 * Photos ≤ 5 MB, voice ≤ 5 MB / 2 min, video ≤ 10 MB / 60 s,
 * PDF documents ≤ 10 MB.
 * Oversized video is rejected with the Messenger/WhatsApp fallback.
 */

export const CHAT_IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const CHAT_VIDEO_MAX_BYTES = 10 * 1024 * 1024
export const CHAT_VOICE_MAX_BYTES = 5 * 1024 * 1024
export const CHAT_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024
export const CHAT_VIDEO_MAX_SECONDS = 60
export const CHAT_VOICE_MAX_SECONDS = 120

export const CHAT_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
])
export const CHAT_VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime'])
export const CHAT_VOICE_TYPES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/mpeg',
  'audio/wav',
  'audio/x-m4a',
])

export const CHAT_DOCUMENT_TYPES = new Set(['application/pdf'])

/** File-picker accept list: photos, voice and PDF documents. Video is picked through
 * the same input (small clips allowed) — the picker cannot express
 * size, so oversized video is rejected with a clear message instead. */
export const CHAT_FILE_ACCEPT =
  'image/jpeg,image/png,image/webp,image/gif,image/avif,video/mp4,video/webm,audio/webm,audio/ogg,audio/mp4,audio/mpeg,audio/wav,audio/x-m4a,application/pdf,.pdf'

export function chatFileKind(
  type: string,
): 'image' | 'video' | 'voice' | 'file' | null {
  const mime = type.split(';')[0].trim().toLowerCase()
  if (CHAT_IMAGE_TYPES.has(mime)) return 'image'
  if (CHAT_VIDEO_TYPES.has(mime)) return 'video'
  if (CHAT_VOICE_TYPES.has(mime)) return 'voice'
  if (CHAT_DOCUMENT_TYPES.has(mime)) return 'file'
  return null
}

/** Returns the user-facing rejection message, or null when allowed. */
export function chatFileError(file: File, durationSeconds?: number | null): string | null {
  const kind = chatFileKind(file.type)
  if (!kind) {
    return 'Only photos (JPG, PNG, WebP, GIF, AVIF), short videos (MP4, WebM, up to 10 MB / 60 seconds), voice messages and PDF documents (up to 10 MB) are allowed in live chat.'
  }
  if (kind === 'file') {
    return file.size > CHAT_DOCUMENT_MAX_BYTES
      ? 'That PDF is too large for live chat (max 10 MB). Please send a smaller file.'
      : null
  }
  if (kind === 'image' && file.size > CHAT_IMAGE_MAX_BYTES) {
    return 'That photo is too large for live chat (max 5 MB). Please send a smaller photo.'
  }
  if (kind === 'video') {
    if (
      file.size > CHAT_VIDEO_MAX_BYTES ||
      (durationSeconds != null && durationSeconds > CHAT_VIDEO_MAX_SECONDS)
    ) {
      return 'That video is too large for live chat (max 10 MB and 60 seconds). Please send a shorter clip, or ask the customer to use Messenger or WhatsApp instead.'
    }
    return null
  }
  if (file.size > CHAT_VOICE_MAX_BYTES) {
    return 'That voice message is too large for live chat (max 5 MB). Please record a shorter message (up to 2 minutes).'
  }
  if (durationSeconds != null && durationSeconds > CHAT_VOICE_MAX_SECONDS) {
    return 'Voice messages in live chat must be 2 minutes or shorter. Please record a shorter message.'
  }
  return null
}

/** Pull the server's guardrail message out of an axios-style error. */
export function serverChatErrorMessage(error: unknown, fallback: string): string {
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data
  const raw = (data as Record<string, unknown> | null)?.message
  if (typeof raw === 'string' && raw.trim()) return raw
  if (Array.isArray(raw) && typeof raw[0] === 'string' && raw[0].trim()) return raw[0]
  return fallback
}

/**
 * Recorder container preference (Boss 2026-12-16, fixed 2026-12-17):
 * explicit MP4/AAC first (Safari; accepted by Messenger, Instagram
 * and WhatsApp), then OGG/Opus (Firefox), then WebM/Opus (Chrome).
 * NEVER a bare 'audio/mp4': Android Chrome reports it supported but
 * encodes Opus inside the MP4 container (it has no AAC encoder),
 * which Instagram rejects — "(#100) This attachment format is not
 * supported" (Boss live 2026-12-17). Asking for mp4a.40.2 by name
 * makes Android Chrome fall through to OGG/WebM Opus instead. Where
 * nothing matches, the caller uses the browser default (Safari's
 * default is MP4/AAC). Either way the server probes the actual
 * codec at upload and transcodes anything not proven AAC to M4A
 * (backend voice-transcode.ts), so every browser's voice reply is
 * sendable on Messenger, Instagram, WhatsApp and website chat.
 */
export const VOICE_RECORDER_MIME_TYPES = [
  'audio/mp4;codecs=mp4a.40.2',
  'audio/ogg;codecs=opus',
  'audio/webm;codecs=opus',
] as const

export function pickVoiceRecorderMimeType(
  isTypeSupported: (mimeType: string) => boolean,
): string | undefined {
  return VOICE_RECORDER_MIME_TYPES.find((mime) => {
    try {
      return isTypeSupported(mime)
    } catch {
      return false
    }
  })
}

/** Honest file extension for a recorded blob's real container. */
export function voiceFileExtension(mimeType: string): string {
  const base = mimeType.split(';')[0].trim().toLowerCase()
  switch (base) {
    case 'audio/mp4':
    case 'audio/x-m4a':
    case 'audio/m4a':
      return 'm4a'
    case 'audio/ogg':
      return 'ogg'
    case 'audio/mpeg':
      return 'mp3'
    case 'audio/wav':
    case 'audio/x-wav':
      return 'wav'
    case 'audio/aac':
      return 'aac'
    case 'audio/webm':
    default:
      return 'webm'
  }
}
