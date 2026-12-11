import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'crypto';
import { Readable, Transform } from 'stream';
import { createGunzip, createGzip } from 'zlib';

/**
 * .ecobak archive format (streaming, bounded memory):
 *
 *   [header JSON line, plaintext]\n
 *   AES-256-GCM( gzip( framed segments ) )
 *   [16-byte GCM auth tag trailer]
 *
 * The header line is the GCM AAD, so tenant/scope/iv cannot be swapped
 * without failing authentication. Framed segments inside the gzip:
 *   segment := u32be headerLen | header JSON | chunk* | u32be 0
 *   chunk   := u32be len | bytes
 * Segment kinds: `meta` first, then `table` (COPY text) and `file`
 * payloads, then `manifest` last (per-table row counts + sha256,
 * per-file sha256, schema fingerprint). The manifest is last because
 * hashes are only known after the payloads have streamed past.
 */

export const ARCHIVE_MAGIC = 'ECOBAK';
export const ARCHIVE_VERSION = 1;
const MAX_HEADER_BYTES = 8192;
const MAX_SEGMENT_HEADER_BYTES = 65536;
const AUTH_TAG_BYTES = 16;

export interface ArchiveHeader {
  magic: typeof ARCHIVE_MAGIC;
  version: number;
  tenantId: string;
  scope: 'db_only' | 'db_files';
  backupId: string;
  createdAt: string;
  iv: string; // base64
}

export interface SegmentHeader {
  kind: 'meta' | 'table' | 'file' | 'manifest';
  /** Table name for kind=table. */
  name?: string;
  /** Storage key for kind=file. */
  key?: string;
}

export interface ArchiveManifest {
  tenantId: string;
  scope: 'db_only' | 'db_files';
  backupId: string;
  createdAt: string;
  schemaFingerprint: string;
  tables: Record<string, { rows: number; bytes: number; sha256: string }>;
  files: Array<{ key: string; bytes: number; sha256: string }>;
}

/**
 * Encryption key: sha256 of the configured secret. Fail closed — a
 * backup must never be written plaintext because env was forgotten.
 */
export function archiveEncryptionKey(
  env: NodeJS.ProcessEnv = process.env,
): Buffer {
  const secret =
    env.TENANT_BACKUP_ENCRYPTION_KEY || env.INTERNAL_SERVICE_SECRET || '';
  if (!secret) {
    throw new Error(
      'Tenant backup encryption key is not configured (TENANT_BACKUP_ENCRYPTION_KEY or INTERNAL_SERVICE_SECRET)',
    );
  }
  return createHash('sha256').update(secret).digest();
}

function frameHeader(header: SegmentHeader): Buffer {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(json.length, 0);
  return Buffer.concat([len, json]);
}

function frameChunk(chunk: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(chunk.length, 0);
  return Buffer.concat([len, chunk]);
}

const FRAME_END = Buffer.alloc(4); // u32be 0

export interface ArchiveSegmentSource {
  header: SegmentHeader;
  body: AsyncIterable<Buffer> | Readable;
}

/**
 * Build the encrypted archive stream. Segments are pulled lazily and
 * sequentially, so the producer can compute manifest hashes while table
 * and file payloads stream through, then yield the manifest last.
 */
export function createArchiveStream(opts: {
  header: Omit<ArchiveHeader, 'magic' | 'version' | 'iv'>;
  key: Buffer;
  segments: AsyncIterable<ArchiveSegmentSource>;
}): Readable {
  const iv = randomBytes(12);
  const header: ArchiveHeader = {
    magic: ARCHIVE_MAGIC,
    version: ARCHIVE_VERSION,
    ...opts.header,
    iv: iv.toString('base64'),
  };
  const headerLine = Buffer.from(`${JSON.stringify(header)}\n`, 'utf8');

  async function* framed(): AsyncGenerator<Buffer> {
    for await (const segment of opts.segments) {
      yield frameHeader(segment.header);
      for await (const chunk of segment.body as AsyncIterable<Buffer>) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length > 0) yield frameChunk(buf);
      }
      yield FRAME_END;
    }
  }

  const gzip = createGzip({ level: 6 });
  const cipher = createCipheriv('aes-256-gcm', opts.key, iv);
  cipher.setAAD(headerLine);
  const framedStream = Readable.from(framed());
  framedStream.on('error', (err) => gzip.destroy(err));
  gzip.on('error', (err) => cipher.destroy(err));
  framedStream.pipe(gzip).pipe(cipher);

  async function* out(): AsyncGenerator<Buffer> {
    yield headerLine;
    for await (const chunk of cipher) {
      yield chunk as Buffer;
    }
    yield cipher.getAuthTag();
  }
  return Readable.from(out());
}

/** Hold back the trailing auth-tag bytes from a ciphertext stream. */
class TagHoldback extends Transform {
  private held = Buffer.alloc(0);
  tag: Buffer | null = null;

  _transform(
    chunk: Buffer,
    _enc: BufferEncoding,
    cb: (err?: Error | null, data?: Buffer) => void,
  ): void {
    const all = Buffer.concat([this.held, chunk]);
    if (all.length <= AUTH_TAG_BYTES) {
      this.held = all;
      cb();
      return;
    }
    this.held = all.subarray(all.length - AUTH_TAG_BYTES);
    cb(null, all.subarray(0, all.length - AUTH_TAG_BYTES));
  }

  _flush(cb: (err?: Error | null) => void): void {
    if (this.held.length !== AUTH_TAG_BYTES) {
      cb(new Error('Archive is truncated (missing auth tag)'));
      return;
    }
    this.tag = this.held;
    cb();
  }
}

export interface DecryptedArchive {
  header: ArchiveHeader;
  /** Framed-segment plaintext stream (already gunzipped). */
  framed: Readable;
}

/**
 * Decrypt + gunzip an archive stream. Authentication is verified when
 * the stream is fully consumed: the GCM tag check happens at end of
 * stream, so callers MUST consume `framed` to completion (restore
 * decrypts to a temp file and verifies before touching the database).
 */
export async function decryptArchiveStream(
  input: Readable,
  key: Buffer,
): Promise<DecryptedArchive> {
  const iterator = input[Symbol.asyncIterator]();
  let buffered = Buffer.alloc(0);
  let headerLine: Buffer | null = null;
  let rest: Buffer = Buffer.alloc(0);
  while (!headerLine) {
    const next = await iterator.next();
    if (next.done) throw new Error('Archive is empty or truncated');
    buffered = Buffer.concat([buffered, next.value as Buffer]);
    const nl = buffered.indexOf(0x0a);
    if (nl >= 0) {
      headerLine = buffered.subarray(0, nl + 1);
      rest = buffered.subarray(nl + 1);
    } else if (buffered.length > MAX_HEADER_BYTES) {
      throw new Error('Archive header is too large');
    }
  }
  let header: ArchiveHeader;
  try {
    header = JSON.parse(headerLine.toString('utf8')) as ArchiveHeader;
  } catch {
    throw new Error('Archive header is not valid JSON');
  }
  if (header.magic !== ARCHIVE_MAGIC) {
    throw new Error('Not an EcoMate tenant backup archive');
  }
  if (header.version !== ARCHIVE_VERSION) {
    throw new Error(`Unsupported archive version: ${header.version}`);
  }
  const iv = Buffer.from(header.iv ?? '', 'base64');
  if (iv.length !== 12) throw new Error('Archive header has an invalid IV');

  const holdback = new TagHoldback();
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(headerLine);
  const gunzip = createGunzip();

  async function* ciphertext(): AsyncGenerator<Buffer> {
    if (rest.length > 0) yield rest;
    for (;;) {
      const next = await iterator.next();
      if (next.done) return;
      yield next.value as Buffer;
    }
  }
  const source = Readable.from(ciphertext());
  source.on('error', (err) => holdback.destroy(err));
  holdback.on('error', (err) => decipher.destroy(err));
  // The tag is only known once the holdback has seen end-of-stream;
  // set it before decipher finalises. `finish` on holdback fires after
  // its readable side is drained into decipher, and decipher's own
  // final() runs after that — setAuthTag must land in between.
  holdback.on('end', () => {
    if (holdback.tag) {
      try {
        decipher.setAuthTag(holdback.tag);
      } catch (err) {
        decipher.destroy(err as Error);
      }
    }
  });
  decipher.on('error', (err) => gunzip.destroy(err));
  source.pipe(holdback).pipe(decipher).pipe(gunzip);
  return { header, framed: gunzip };
}

/** Buffered reader over an async byte source for segment parsing. */
class SegmentReader {
  private buffer = Buffer.alloc(0);
  private done = false;
  private readonly iterator: AsyncIterator<Buffer>;

  constructor(source: AsyncIterable<Buffer>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async fill(min: number): Promise<boolean> {
    while (this.buffer.length < min && !this.done) {
      const next = await this.iterator.next();
      if (next.done) {
        this.done = true;
        break;
      }
      this.buffer = Buffer.concat([this.buffer, next.value]);
    }
    return this.buffer.length >= min;
  }

  /** Read exactly n bytes, or null at clean EOF before any byte. */
  async readExact(n: number): Promise<Buffer | null> {
    if (!(await this.fill(n))) {
      if (this.buffer.length === 0) return null;
      throw new Error('Archive segment stream is truncated');
    }
    const out = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return out;
  }

  async readUpTo(n: number): Promise<Buffer> {
    await this.fill(1);
    const out = this.buffer.subarray(0, Math.min(n, this.buffer.length));
    this.buffer = this.buffer.subarray(out.length);
    return out;
  }
}

export interface ParsedSegment {
  header: SegmentHeader;
  /** Must be fully consumed before advancing to the next segment. */
  body: AsyncIterable<Buffer>;
}

/**
 * Parse framed segments sequentially. Each segment body is a lazy async
 * iterable over the same underlying stream — consume it fully (or the
 * parser drains it) before requesting the next segment.
 */
export async function* parseSegments(
  framed: AsyncIterable<Buffer>,
): AsyncGenerator<ParsedSegment> {
  const reader = new SegmentReader(framed);
  for (;;) {
    const lenBuf = await reader.readExact(4);
    if (lenBuf === null) return;
    const headerLen = lenBuf.readUInt32BE(0);
    if (headerLen === 0 || headerLen > MAX_SEGMENT_HEADER_BYTES) {
      throw new Error('Archive segment header length is invalid');
    }
    const headerBuf = await reader.readExact(headerLen);
    if (!headerBuf) throw new Error('Archive segment stream is truncated');
    let header: SegmentHeader;
    try {
      header = JSON.parse(headerBuf.toString('utf8')) as SegmentHeader;
    } catch {
      throw new Error('Archive segment header is not valid JSON');
    }

    let consumed = false;
    const body: AsyncIterable<Buffer> = {
      [Symbol.asyncIterator]: async function* () {
        if (consumed) return;
        consumed = true;
        for (;;) {
          const chunkLenBuf = await reader.readExact(4);
          if (!chunkLenBuf) {
            throw new Error('Archive segment stream is truncated');
          }
          const chunkLen = chunkLenBuf.readUInt32BE(0);
          if (chunkLen === 0) return;
          let remaining = chunkLen;
          while (remaining > 0) {
            const piece = await reader.readUpTo(
              Math.min(remaining, 1024 * 1024),
            );
            if (piece.length === 0) {
              throw new Error('Archive segment stream is truncated');
            }
            remaining -= piece.length;
            yield piece;
          }
        }
      },
    };
    yield { header, body };
    if (!consumed) {
      // Drain an unconsumed body so the next header aligns.
      for await (const _ of body) {
        // discard
      }
    }
  }
}

/** Hash + count a byte stream while passing it through. */
export class HashCounter extends Transform {
  readonly hash = createHash('sha256');
  bytes = 0;
  newlines = 0;

  _transform(
    chunk: Buffer,
    _enc: BufferEncoding,
    cb: (err?: Error | null, data?: Buffer) => void,
  ): void {
    this.hash.update(chunk);
    this.bytes += chunk.length;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 0x0a) this.newlines++;
    }
    cb(null, chunk);
  }

  digestHex(): string {
    return this.hash.digest('hex');
  }
}

export async function collectBody(
  body: AsyncIterable<Buffer>,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export function hashesEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
