import { BadRequestException } from '@nestjs/common';

type MagicRule = {
  offset: number;
  /** Exact bytes that must match. Omit when `any` carries the check. */
  bytes?: number[] | string;
  /** One of these must match (OR semantics). */
  any?: (number[] | string)[];
};

const HEIC_BRANDS = ['heic', 'heix', 'hevc', 'heim', 'heis', 'hevs', 'hevm'] as const;

const MAGIC_RULES: Record<string, MagicRule[]> = {
  'image/jpeg': [{ offset: 0, bytes: [0xff, 0xd8, 0xff] }],
  'image/png': [
    { offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  ],
  'image/gif': [{ offset: 0, bytes: 'GIF8' }],
  'image/webp': [
    { offset: 0, bytes: [0x52, 0x49, 0x46, 0x46] },
    { offset: 8, bytes: [0x57, 0x45, 0x42, 0x50] },
  ],
  'image/avif': [
    { offset: 4, bytes: 'ftyp' },
    { offset: 8, bytes: 'avif' },
  ],
  'image/heic': [
    { offset: 4, bytes: 'ftyp' },
    { offset: 8, bytes: 'heic', any: [...HEIC_BRANDS] },
  ],
  'image/heif': [
    { offset: 4, bytes: 'ftyp' },
    { offset: 8, bytes: 'heic', any: [...HEIC_BRANDS] },
  ],
  'image/bmp': [{ offset: 0, bytes: [0x42, 0x4d] }],
  'image/tiff': [
    {
      offset: 0,
      any: [
        [0x49, 0x49, 0x2a, 0x00],
        [0x4d, 0x4d, 0x00, 0x2a],
      ],
    },
  ],
  'video/mp4': [{ offset: 4, bytes: 'ftyp' }],
  'video/webm': [{ offset: 0, bytes: [0x1a, 0x45, 0xdf, 0xa3] }],
  'video/x-msvideo': [{ offset: 0, bytes: [0x52, 0x49, 0x46, 0x46] }],
  'video/quicktime': [{ offset: 4, bytes: 'ftyp' }],
  'video/x-matroska': [{ offset: 0, bytes: [0x1a, 0x45, 0xdf, 0xa3] }],
  // Voice notes (chat): MP3 is ID3-tagged or a bare frame sync.
  'audio/mpeg': [
    {
      offset: 0,
      any: [
        [0x49, 0x44, 0x33], // ID3
        [0xff, 0xfb],
        [0xff, 0xf3],
        [0xff, 0xf2],
      ],
    },
  ],
  'audio/webm': [{ offset: 0, bytes: [0x1a, 0x45, 0xdf, 0xa3] }],
  'audio/ogg': [{ offset: 0, bytes: 'OggS' }],
  'audio/wav': [
    { offset: 0, bytes: [0x52, 0x49, 0x46, 0x46] },
    { offset: 8, bytes: [0x57, 0x41, 0x56, 0x45] },
  ],
  'audio/x-wav': [
    { offset: 0, bytes: [0x52, 0x49, 0x46, 0x46] },
    { offset: 8, bytes: [0x57, 0x41, 0x56, 0x45] },
  ],
  'audio/mp4': [{ offset: 4, bytes: 'ftyp' }],
  'audio/x-m4a': [{ offset: 4, bytes: 'ftyp' }],
};

function checkBytes(buffer: Buffer, offset: number, bytes: number[] | string): boolean {
  const raw =
    bytes instanceof Array
      ? Buffer.from(bytes)
      : Buffer.from(bytes, 'ascii');
  if (buffer.length < offset + raw.length) return false;
  for (let i = 0; i < raw.length; i++) {
    if (buffer[offset + i] !== raw[i]) return false;
  }
  return true;
}

function matchesMagic(buffer: Buffer, rule: MagicRule): boolean {
  if (rule.any) {
    return rule.any.some((b) => checkBytes(buffer, rule.offset, b));
  }
  if (rule.bytes === undefined) return false;
  return checkBytes(buffer, rule.offset, rule.bytes);
}

export function validateMagicBytes(buffer: Buffer, mimetype: string): void {
  const mime = mimetype.split(';')[0].trim().toLowerCase();
  if (
    !mime.startsWith('image/') &&
    !mime.startsWith('video/') &&
    !mime.startsWith('audio/')
  )
    return;

  if (mime === 'image/svg+xml') {
    // SVG is XML, not magic-byte verifiable: require an <svg root and
    // reject script/event-handler payloads (stored-XSS vector).
    const text = buffer.toString('utf8', 0, Math.min(buffer.length, 65536));
    if (
      !/<svg[\s>]/i.test(text) ||
      /<script|\son\w+\s*=|javascript:/i.test(text)
    ) {
      throw new BadRequestException(`Invalid file signature for ${mimetype}`);
    }
    return;
  }

  const rules = MAGIC_RULES[mime];
  if (!rules) {
    // Unknown image/video/audio type: fail closed instead of passing
    // unverified bytes through as media.
    throw new BadRequestException(`Unsupported media type ${mimetype}`);
  }

  for (const rule of rules) {
    if (!matchesMagic(buffer, rule)) {
      throw new BadRequestException(`Invalid file signature for ${mimetype}`);
    }
  }
}
