import { describe, expect, it } from 'vitest'
import {
  CHAT_FILE_ACCEPT,
  CHAT_DOCUMENT_MAX_BYTES,
  CHAT_IMAGE_MAX_BYTES,
  CHAT_VIDEO_MAX_BYTES,
  CHAT_VOICE_MAX_BYTES,
  chatFileError,
  chatFileKind,
  pickVoiceRecorderMimeType,
  serverChatErrorMessage,
  voiceFileExtension,
} from './chat-media'

function file(type: string, size: number): File {
  return new File([new Uint8Array(size)], 'f.bin', { type })
}

describe('chat media client guardrails', () => {
  it('classifies only allow-listed types', () => {
    expect(chatFileKind('image/png')).toBe('image')
    expect(chatFileKind('image/avif')).toBe('image')
    expect(chatFileKind('audio/webm')).toBe('voice')
    expect(chatFileKind('audio/mpeg')).toBe('voice')
    expect(chatFileKind('video/mp4')).toBe('video')
    expect(chatFileKind('image/svg+xml')).toBeNull()
    expect(chatFileKind('application/pdf')).toBe('file')
    expect(chatFileKind('image/heic')).toBeNull()
  })

  it('accepts photos and voice within limits', () => {
    expect(chatFileError(file('image/jpeg', 1024))).toBeNull()
    expect(chatFileError(file('audio/webm', 1024), 90)).toBeNull()
    expect(chatFileError(file('video/mp4', 1024), 30)).toBeNull()
    expect(chatFileError(file('application/pdf', 1024))).toBeNull()
  })

  it('rejects oversized photos and voice', () => {
    expect(chatFileError(file('image/png', CHAT_IMAGE_MAX_BYTES + 1))).toMatch(/max 5 MB/)
    expect(chatFileError(file('audio/webm', CHAT_VOICE_MAX_BYTES + 1))).toMatch(/max 5 MB/)
    expect(chatFileError(file('audio/webm', 100), 121)).toMatch(/2 minutes or shorter/)
  })

  it('rejects large or long video with the Messenger/WhatsApp fallback', () => {
    expect(chatFileError(file('video/mp4', CHAT_VIDEO_MAX_BYTES + 1))).toMatch(
      /max 10 MB and 60 seconds/,
    )
    expect(chatFileError(file('video/mp4', CHAT_VIDEO_MAX_BYTES + 1))).toMatch(
      /Messenger or WhatsApp/,
    )
    expect(chatFileError(file('video/mp4', 100), 61)).toMatch(/60 seconds/)
  })

  it('rejects oversized PDFs and unsupported types outright', () => {
    expect(
      chatFileError(file('application/pdf', CHAT_DOCUMENT_MAX_BYTES + 1)),
    ).toMatch(/max 10 MB/)
    expect(chatFileError(file('image/svg+xml', 10))).toMatch(/Only photos/)
    expect(chatFileError(file('application/zip', 10))).toMatch(/PDF documents/)
  })

  it('exposes a picker accept list without video/* wildcards', () => {
    expect(CHAT_FILE_ACCEPT).toContain('image/jpeg')
    expect(CHAT_FILE_ACCEPT).toContain('audio/webm')
    expect(CHAT_FILE_ACCEPT).toContain('application/pdf')
    expect(CHAT_FILE_ACCEPT).toContain('.pdf')
    expect(CHAT_FILE_ACCEPT).not.toContain('image/*')
    expect(CHAT_FILE_ACCEPT).not.toContain('video/*')
  })

  it('surfaces the server guardrail message from API errors', () => {
    const err = { response: { data: { message: 'That video is too large for live chat (max 10 MB and 60 seconds).' } } }
    expect(serverChatErrorMessage(err, 'Could not upload that file.')).toMatch(/too large for live chat/)
    expect(serverChatErrorMessage(new Error('boom'), 'Could not upload that file.')).toBe(
      'Could not upload that file.',
    )
  })
})

describe('voice recorder container preference', () => {
  it('prefers explicit MP4/AAC, then OGG/Opus, then WebM/Opus — never bare audio/mp4', () => {
    // Bare 'audio/mp4' on Android Chrome records Opus-in-MP4, which
    // Instagram rejects (#100, Boss 2026-12-17); mp4a.40.2 by name
    // makes it fall through to an honest Opus container instead.
    expect(pickVoiceRecorderMimeType(() => true)).toBe(
      'audio/mp4;codecs=mp4a.40.2',
    )
    expect(
      pickVoiceRecorderMimeType((m) => !m.includes('mp4a')),
    ).toBe('audio/ogg;codecs=opus')
    expect(pickVoiceRecorderMimeType((m) => m.startsWith('audio/webm'))).toBe(
      'audio/webm;codecs=opus',
    )
    expect(pickVoiceRecorderMimeType(() => false)).toBeUndefined()
  })

  it('extension matches the real container', () => {
    expect(voiceFileExtension('audio/mp4')).toBe('m4a')
    expect(voiceFileExtension('audio/ogg;codecs=opus')).toBe('ogg')
    expect(voiceFileExtension('audio/webm;codecs=opus')).toBe('webm')
    expect(voiceFileExtension('audio/mpeg')).toBe('mp3')
  })
})
