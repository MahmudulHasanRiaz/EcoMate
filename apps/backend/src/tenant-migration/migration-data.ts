import { createHash } from 'crypto';

/**
 * Migration data-plane pure logic (Boss, 2026-12-21): segment bundle
 * framing inside the encrypted .ecomate package, COPY-line tenant
 * rewriting, chunk resume bitmap, delta change collapsing and merge
 * slug suffixing. No I/O here — unit-tested directly; the service
 * (migration-data-plane.service.ts) owns DB/storage.
 *
 * Bundle layout (plaintext inside package encryption, never at rest):
 * repeated [u32be header_len][header JSON][u64be body_len][body].
 * Header: {kind:'table'|'file', name}. Table bodies are PostgreSQL
 * COPY text exactly as exported; file bodies are raw bytes.
 */

export interface BundleSegment {
  kind: 'table' | 'file';
  name: string;
  body: Buffer;
}

export function encodeBundle(segments: BundleSegment[]): Buffer {
  const parts: Buffer[] = [];
  for (const seg of segments) {
    const header = Buffer.from(
      JSON.stringify({ kind: seg.kind, name: seg.name }),
      'utf8',
    );
    const len = Buffer.alloc(12);
    len.writeUInt32BE(header.length, 0);
    len.writeBigUInt64BE(BigInt(seg.body.length), 4);
    parts.push(len, header, seg.body);
  }
  return Buffer.concat(parts);
}

export function decodeBundle(payload: Buffer): BundleSegment[] {
  const out: BundleSegment[] = [];
  let off = 0;
  while (off < payload.length) {
    if (off + 12 > payload.length) throw new Error('Migration bundle truncated');
    const headerLen = payload.readUInt32BE(off);
    const bodyLen = Number(payload.readBigUInt64BE(off + 4));
    off += 12;
    if (headerLen <= 0 || headerLen > 65536) {
      throw new Error('Migration bundle: bad segment header length');
    }
    if (off + headerLen + bodyLen > payload.length) {
      throw new Error('Migration bundle truncated segment');
    }
    const header = JSON.parse(
      payload.subarray(off, off + headerLen).toString('utf8'),
    );
    off += headerLen;
    if (
      (header.kind !== 'table' && header.kind !== 'file') ||
      typeof header.name !== 'string' ||
      !header.name
    ) {
      throw new Error('Migration bundle: bad segment header');
    }
    out.push({
      kind: header.kind,
      name: header.name,
      body: payload.subarray(off, off + bodyLen),
    });
    off += bodyLen;
  }
  return out;
}

/** Split COPY text into raw fields (raw tab is always a separator). */
export function splitCopyLine(line: string): string[] {
  return line.split('\t');
}

/**
 * Rewrite one COPY line for the target tenant: tenant_id field becomes
 * the target's (package never dictates target tenant, SPEC §11.3).
 * Column count is validated; anything else is byte-preserved, including
 * secret columns — migration carries secrets encrypted-only, unlike
 * tenant backup which redacts them.
 */
export function rewriteCopyLineTenant(
  line: string,
  columns: readonly string[],
  targetTenantId: string,
): string {
  const fields = splitCopyLine(line);
  if (fields.length !== columns.length) {
    throw new Error(
      `Migration import: row has ${fields.length} fields, expected ${columns.length}`,
    );
  }
  const idx = columns.indexOf('tenant_id');
  if (idx >= 0) fields[idx] = targetTenantId;
  return fields.join('\t');
}

export function rewriteCopyBodyTenant(
  body: Buffer,
  columns: readonly string[],
  targetTenantId: string,
): { body: Buffer; rows: number } {
  const text = body.toString('utf8');
  if (!text) return { body: Buffer.alloc(0), rows: 0 };
  const lines = text.split('\n');
  const out: string[] = [];
  let rows = 0;
  for (const line of lines) {
    if (line === '') continue;
    out.push(rewriteCopyLineTenant(line, columns, targetTenantId));
    rows++;
  }
  return { body: Buffer.from(out.join('\n') + '\n', 'utf8'), rows };
}

/** Received-chunk bitmap helpers for resumable file upload (SPEC §8.4). */
export function chunkCount(totalBytes: number, chunkBytes: number): number {
  if (totalBytes <= 0) return 0;
  return Math.ceil(totalBytes / chunkBytes);
}

export function missingChunkIndexes(
  totalBytes: number,
  chunkBytes: number,
  received: ReadonlySet<number>,
): number[] {
  const out: number[] = [];
  for (let i = 0; i < chunkCount(totalBytes, chunkBytes); i++) {
    if (!received.has(i)) out.push(i);
  }
  return out;
}

export function chunkSha256(chunk: Buffer): string {
  return createHash('sha256').update(chunk).digest('hex');
}

export interface DeltaChange {
  table: string;
  op: 'I' | 'U' | 'D';
  /** Primary-key values as COPY-text fields, in PK column order. */
  pk: string[];
  /** Current row as one COPY line; null = tombstone (deleted). */
  row: string | null;
}

/**
 * Collapse raw change-log entries: repeated updates to one row become
 * one change; insert-then-delete becomes a tombstone. Latest op wins.
 */
export function collapseDelta(
  entries: Array<{ table: string; op: 'I' | 'U' | 'D'; pk: string[] }>,
  currentRows: Map<string, string>,
): DeltaChange[] {
  const latest = new Map<string, { table: string; op: 'I' | 'U' | 'D'; pk: string[] }>();
  for (const e of entries) {
    latest.set(`${e.table}\u0000${e.pk.join('\u0000')}`, e);
  }
  return [...latest.entries()].map(([key, e]) => ({
    table: e.table,
    op: e.op,
    pk: e.pk,
    row: e.op === 'D' ? null : (currentRows.get(key) ?? null),
  }));
}

export function deltaKey(table: string, pk: readonly string[]): string {
  return `${table}\u0000${pk.join('\u0000')}`;
}

/** Merge slug conflict: source slug gets -2, -3, … (SPEC §11.2). */
export function mergeSlug(slug: string, taken: ReadonlySet<string>): string {
  if (!taken.has(slug)) return slug;
  for (let n = 2; ; n++) {
    const candidate = `${slug}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Tables never carried by migration even though tenant-scoped. */
export const MIGRATION_EXCLUDE_TABLES: ReadonlySet<string> = new Set([
  'TenantMigrationJob',
  'TenantMigrationLink',
  'TenantMigrationChunk',
  'TenantMigrationChangeLog',
  'BackupJob',
]);
