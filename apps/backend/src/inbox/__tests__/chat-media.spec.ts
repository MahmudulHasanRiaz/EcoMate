import {
  CHAT_IMAGE_MAX_BYTES,
  CHAT_VIDEO_MAX_BYTES,
  CHAT_VIDEO_MAX_SECONDS,
  CHAT_VOICE_MAX_BYTES,
  CHAT_VOICE_MAX_SECONDS,
  __resetChatMediaRateLimitsForTests,
  checkChatMediaUploadRate,
  classifyChatMedia,
  sanitizeChatImage,
  validateChatMediaFile,
} from '../chat-media';
import { parseAttachment } from '../inbox-message-content';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00]);
const MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
]);
const OGG = Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00');
const MP3_ID3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00]);
const WAV = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
]);

describe('chat media guardrails', () => {
  it('allows images and voice, classifies by allow-list MIME only', () => {
    expect(classifyChatMedia('image/png')).toBe('image');
    expect(classifyChatMedia('image/jpeg')).toBe('image');
    expect(classifyChatMedia('image/avif')).toBe('image');
    expect(classifyChatMedia('audio/webm')).toBe('voice');
    expect(classifyChatMedia('audio/mpeg')).toBe('voice');
    expect(classifyChatMedia('video/mp4')).toBe('video');
    // Never trust the extension/header alone: svg, heic and
    // generic octet-stream are outside the allow-list.
    expect(classifyChatMedia('image/svg+xml')).toBeNull();
    expect(classifyChatMedia('application/pdf')).toBe('file');
    expect(classifyChatMedia('image/heic')).toBeNull();
    expect(classifyChatMedia('application/octet-stream')).toBeNull();
    expect(classifyChatMedia('image/png; charset=binary')).toBe('image');
  });

  it('validates magic bytes: a renamed file is rejected', () => {
    expect(() =>
      validateChatMediaFile({ buffer: Buffer.from('not a png'), mimetype: 'image/png', size: 9 }),
    ).toThrow(/Invalid file signature/);
    expect(() =>
      validateChatMediaFile({ buffer: Buffer.from('GIF89aXXXX'), mimetype: 'image/png', size: 9 }),
    ).toThrow(/Invalid file signature/);
    expect(
      validateChatMediaFile({ buffer: PNG, mimetype: 'image/png', size: PNG.length }),
    ).toBe('image');
    expect(
      validateChatMediaFile({ buffer: JPEG, mimetype: 'image/jpeg', size: JPEG.length }),
    ).toBe('image');
  });

  it('validates voice magic bytes per container', () => {
    for (const [buffer, mime] of [
      [WEBM, 'audio/webm'],
      [OGG, 'audio/ogg'],
      [MP3_ID3, 'audio/mpeg'],
      [WAV, 'audio/wav'],
      [MP4, 'audio/mp4'],
    ] as const) {
      expect(validateChatMediaFile({ buffer, mimetype: mime, size: buffer.length })).toBe('voice');
    }
    expect(() =>
      validateChatMediaFile({ buffer: Buffer.from('not audio'), mimetype: 'audio/webm', size: 9 }),
    ).toThrow(/Invalid file signature/);
  });

  it('rejects video over the 10 MB cap with the Messenger/WhatsApp fallback', () => {
    expect(() =>
      validateChatMediaFile({
        buffer: MP4,
        mimetype: 'video/mp4',
        size: CHAT_VIDEO_MAX_BYTES + 1,
      }),
    ).toThrow(/too large for live chat \(max 10 MB and 60 seconds\)/);
    expect(() =>
      validateChatMediaFile({
        buffer: MP4,
        mimetype: 'video/mp4',
        size: CHAT_VIDEO_MAX_BYTES + 1,
      }),
    ).toThrow(/Messenger or WhatsApp/);
  });

  it('rejects long video and long voice by reported duration', () => {
    expect(() =>
      validateChatMediaFile({
        buffer: MP4,
        mimetype: 'video/mp4',
        size: 100,
        durationSeconds: CHAT_VIDEO_MAX_SECONDS + 1,
      }),
    ).toThrow(/60 seconds or shorter/);
    expect(() =>
      validateChatMediaFile({
        buffer: WEBM,
        mimetype: 'audio/webm',
        size: 100,
        durationSeconds: CHAT_VOICE_MAX_SECONDS + 1,
      }),
    ).toThrow(/2 minutes or shorter/);
    expect(
      validateChatMediaFile({
        buffer: MP4,
        mimetype: 'video/mp4',
        size: 100,
        durationSeconds: CHAT_VIDEO_MAX_SECONDS,
      }),
    ).toBe('video');
  });

  it('rejects oversized images and voice', () => {
    expect(() =>
      validateChatMediaFile({ buffer: PNG, mimetype: 'image/png', size: CHAT_IMAGE_MAX_BYTES + 1 }),
    ).toThrow(/max 5 MB/);
    expect(() =>
      validateChatMediaFile({ buffer: WEBM, mimetype: 'audio/webm', size: CHAT_VOICE_MAX_BYTES + 1 }),
    ).toThrow(/max 5 MB/);
  });

  it('parseAttachment enforces the same per-kind caps on send', () => {
    expect(() =>
      parseAttachment({
        kind: 'video',
        url: '/uploads/v.mp4',
        mimeType: 'video/mp4',
        sizeBytes: CHAT_VIDEO_MAX_BYTES + 1,
      }),
    ).toThrow(/too large for live chat/);
    expect(() =>
      parseAttachment({
        kind: 'image',
        url: '/uploads/x.svg',
        mimeType: 'image/svg+xml',
        sizeBytes: 10,
      }),
    ).toThrow(/Only photos/);
    expect(() =>
      parseAttachment({
        kind: 'voice',
        url: '/uploads/v.webm',
        mimeType: 'audio/webm',
        sizeBytes: 10,
        durationSeconds: 999,
      }),
    ).toThrow(/2 minutes or shorter/);
    const ok = parseAttachment({
      kind: 'image',
      url: '/uploads/p.png',
      mimeType: 'image/png',
      sizeBytes: 100,
      mediaId: 'media-1',
    });
    expect(ok).toEqual(
      expect.objectContaining({ kind: 'image', mediaId: 'media-1' }),
    );
  });

  it('sanitizeChatImage re-encodes with sharp when available, else returns the original bytes', async () => {
    let sharpAvailable = true;
    try {
      await import('sharp');
    } catch {
      sharpAvailable = false;
    }
    // A real 1x1 PNG produced by sharp itself, so the input is valid.
    let input: Buffer = PNG;
    if (sharpAvailable) {
      const sharp = (await import('sharp')).default;
      input = await sharp({
        create: { width: 1, height: 1, channels: 3, background: { r: 255, g: 0, b: 0 } },
      })
        .png()
        .toBuffer();
    }
    const { buffer, sanitized } = await sanitizeChatImage(input, 'image/png');
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.length).toBeGreaterThan(0);
    if (sharpAvailable) {
      expect(sanitized).toBe(true);
      const meta = await (await import('sharp')).default(buffer).metadata();
      expect(meta.format).toBe('png');
    } else {
      expect(sanitized).toBe(false);
      expect(buffer).toBe(input);
    }
    // WebP/AVIF/GIF convert to JPEG for Instagram/Messenger
    // acceptance (Boss 2026-12-16); invalid bytes fall back untouched.
    const gif = await sanitizeChatImage(Buffer.from('GIF89a'), 'image/gif');
    expect(gif.sanitized).toBe(false);
    expect(gif.mimetype).toBe('image/gif');
    if (sharpAvailable) {
      const sharp = (await import('sharp')).default;
      const webp = await sharp({
        create: { width: 2, height: 2, channels: 3, background: { r: 0, g: 255, b: 0 } },
      }).webp().toBuffer();
      const converted = await sanitizeChatImage(webp, 'image/webp');
      expect(converted.sanitized).toBe(true);
      expect(converted.mimetype).toBe('image/jpeg');
      expect((await sharp(converted.buffer).metadata()).format).toBe('jpeg');
    }
  });

  it('rate-limits uploads per conversation (10 / 10 min) and per tenant', async () => {
    __resetChatMediaRateLimitsForTests();
    for (let i = 0; i < 10; i++) {
      await checkChatMediaUploadRate({
        tenantId: 'tenant-1',
        conversationId: 'conv-1',
      });
    }
    await expect(
      checkChatMediaUploadRate({ tenantId: 'tenant-1', conversationId: 'conv-1' }),
    ).rejects.toThrow(/Too many media uploads/);
    // A different conversation in the same tenant is unaffected by the
    // per-conversation bucket (tenant bucket is far from its cap).
    await checkChatMediaUploadRate({ tenantId: 'tenant-1', conversationId: 'conv-2' });
    __resetChatMediaRateLimitsForTests();
  });
});
