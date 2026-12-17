import { randomUUID } from 'node:crypto';
import type { PlatformTx } from '../database';
import { CLIENT_REVIEW_STATUSES } from './client-reviews.constants';

/**
 * Drizzle/SQL-first read path for platform client reviews
 * (client-reviews.reads closure, P2-C; follows the leads.reads
 * pilot pattern). Pure functions on a PlatformTx the caller minted
 * via withPlatform — this file opens no pool, holds no flag logic,
 * and never falls back to Prisma on error (flag-off is the
 * rollback; ClientReviewsService wires the dual-path selection).
 * Parameterized pure SQL only ($1 placeholders,
 * Rust/SQLx-shareable); no raw-SQL escape hatch, no bare pool.
 *
 * Shape contract: exact Prisma ClientReview scalar shape (all
 * columns, camelCase quoted — the platform schema has no
 * @map/@@map, so table/column names are the Prisma names verbatim:
 * "ClientReview"). The caseStudy relation is never included by the
 * reads replaced (publicList, list findMany + count, getById), so
 * no join is needed. Writes live at the bottom of this file (P4-B
 * 'client-reviews.writes', flag OFF), including the write-adjacent
 * existence reads and the case-study existence check, as whole
 * closures. PINNED: testimonial-migration.ts (seed-side one-time
 * migration, no operator/audit context) stays Prisma.
 *
 * Dates: DateTime columns are timestamp(3) without time zone, wall
 * time = UTC (Prisma's reading). `(col AT TIME ZONE 'UTC')`
 * reproduces that instant as timestamptz on any host/session TZ
 * (leads convention); the mapper normalises to Date objects even
 * if a driver/fake returns UTC text. Json columns (metrics,
 * videos, galleryImages) arrive parsed from pg; the mapper also
 * accepts JSON text so a fake/driver string can never leak into
 * the wire shape Prisma would have parsed.
 *
 * Filter semantics replicate ClientReviewsService.list exactly:
 * status outside the allowlist is IGNORED (not an error); q is
 * trimmed, empty = absent, case-insensitive contains over
 * reviewerName/companyName/role with LIKE wildcards (% _ \)
 * escaped and ESCAPE '\' so a term can never widen the match.
 * The status allowlist is imported from client-reviews.constants
 * (no circularity — it does not import the service).
 *
 * Deliberate divergences from the Prisma path (ordering only where
 * Prisma left it unspecified): publicList orders by isFeatured
 * DESC, sortOrder ASC, createdAt DESC, id DESC and list by
 * createdAt DESC, id DESC (Prisma left ties unspecified —
 * pagination and the landing slider need a total order). list runs
 * data + count on the SAME tx handle (one read-only tx, consistent
 * snapshot — mirrors the Prisma $transaction array form); the
 * caller owns tx minting/commit.
 */

/** Exact Prisma ClientReview scalar shape, keys in model order. */
export interface ClientReviewRow {
  id: string;
  reviewerName: string;
  role: string;
  companyName: string;
  category: string;
  location: string;
  quoteEn: string;
  quoteBn: string;
  websiteUrl: string | null;
  logoUrl: string | null;
  rating: number | null;
  metrics: unknown;
  format: string;
  videoProvider: string;
  videoDuration: string;
  caseStudyId: string | null;
  sortOrder: number;
  isFeatured: boolean;
  status: string;
  sourceKey: string | null;
  createdAt: Date;
  updatedAt: Date;
  thumbnailType: string;
  thumbnailUrl: string | null;
  thumbnailVideoUrl: string | null;
  thumbnailAutoplay: boolean;
  videos: unknown;
  galleryImages: unknown;
}

/** ClientReview scalar columns in Prisma model order. */
const CLIENT_REVIEW_COLUMNS = [
  'id',
  'reviewerName',
  'role',
  'companyName',
  'category',
  'location',
  'quoteEn',
  'quoteBn',
  'websiteUrl',
  'logoUrl',
  'rating',
  'metrics',
  'format',
  'videoProvider',
  'videoDuration',
  'caseStudyId',
  'sortOrder',
  'isFeatured',
  'status',
  'sourceKey',
  'thumbnailType',
  'thumbnailUrl',
  'thumbnailVideoUrl',
  'thumbnailAutoplay',
  'videos',
  'galleryImages',
]
  .map((name) => `"${name}"`)
  .concat([
    `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
    `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  ])
  .join(', ');

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  // Naive UTC text (no offset) must be read as UTC, not host-local;
  // offset-bearing timestamptz text parses correctly as-is.
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function toJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function mapClientReviewRow(
  row: Record<string, unknown>,
): ClientReviewRow {
  return {
    id: row.id as string,
    reviewerName: row.reviewerName as string,
    role: row.role as string,
    companyName: row.companyName as string,
    category: row.category as string,
    location: row.location as string,
    quoteEn: row.quoteEn as string,
    quoteBn: row.quoteBn as string,
    websiteUrl: row.websiteUrl as string | null,
    logoUrl: row.logoUrl as string | null,
    rating: row.rating as number | null,
    metrics: toJson(row.metrics),
    format: row.format as string,
    videoProvider: row.videoProvider as string,
    videoDuration: row.videoDuration as string,
    caseStudyId: row.caseStudyId as string | null,
    sortOrder: row.sortOrder as number,
    isFeatured: row.isFeatured as boolean,
    status: row.status as string,
    sourceKey: row.sourceKey as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    thumbnailType: row.thumbnailType as string,
    thumbnailUrl: row.thumbnailUrl as string | null,
    thumbnailVideoUrl: row.thumbnailVideoUrl as string | null,
    thumbnailAutoplay: row.thumbnailAutoplay as boolean,
    videos: toJson(row.videos),
    galleryImages: toJson(row.galleryImages),
  };
}

/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

/** Public list: published only, featured first (id tiebreak added). */
export async function listPublishedClientReviews(
  tx: PlatformTx,
): Promise<ClientReviewRow[]> {
  const rows = await tx.query(
    `SELECT ${CLIENT_REVIEW_COLUMNS} FROM "ClientReview" ` +
      `WHERE status = 'published' ` +
      `ORDER BY "isFeatured" DESC, "sortOrder" ASC, "createdAt" DESC, id DESC`,
  );
  return rows.map(mapClientReviewRow);
}

/**
 * Admin list page + total, both queries on the caller's one tx.
 * page/limit are clamped exactly as ClientReviewsService.list
 * clamps them (page >= 1, limit 1..100, defaults 1/50), so the
 * caller may pass either raw or pre-clamped values.
 */
export async function listClientReviews(
  tx: PlatformTx,
  query: { page?: number; limit?: number; q?: string; status?: string },
): Promise<{ data: ClientReviewRow[]; total: number }> {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
  const params: unknown[] = [];
  const where: string[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (
    query.status &&
    (CLIENT_REVIEW_STATUSES as readonly string[]).includes(query.status)
  ) {
    where.push(`status = ${bind(query.status)}`);
  }
  const q = (query.q ?? '').trim();
  if (q) {
    const pattern = bind(likePattern(q));
    where.push(
      `("reviewerName" ILIKE ${pattern} ESCAPE '\\' OR ` +
        `"companyName" ILIKE ${pattern} ESCAPE '\\' OR ` +
        `role ILIKE ${pattern} ESCAPE '\\')`,
    );
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')} ` : '';

  const rows = await tx.query(
    `SELECT ${CLIENT_REVIEW_COLUMNS} FROM "ClientReview" ${whereSql}` +
      `ORDER BY "createdAt" DESC, id DESC ` +
      `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, (page - 1) * limit],
  );
  // count(*) is bigint; ::text pins the wire type, Number() restores
  // the JS number Prisma's count returns.
  const countRows = await tx.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM "ClientReview" ${whereSql}`.trimEnd(),
    params,
  );

  return {
    data: rows.map(mapClientReviewRow),
    total: Number(countRows[0]?.total ?? 0),
  };
}

/** Single review by id, or null (caller throws 404). */
export async function clientReviewById(
  tx: PlatformTx,
  id: string,
): Promise<ClientReviewRow | null> {
  const rows = await tx.query(
    `SELECT ${CLIENT_REVIEW_COLUMNS} FROM "ClientReview" ` +
      `WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows.length > 0 ? mapClientReviewRow(rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Writes (P4-B, 'client-reviews.writes' closure, flag OFF = Prisma byte-identical).
//
// Pure parameterized SQL on the caller's ONE read-write tx (minted by
// the service via withPlatform, purpose 'client-reviews.write', operationClass
// 'write'); the facade inserts the AuditLog row in the SAME tx from
// the service's audit descriptor (D1 fail-closed) — these functions
// never write audit rows themselves and the service must not call
// AuditService.record on this path (no double audit).
//
// Shape/error contract mirrors the Prisma path exactly: RETURNING
// with table-alias AS-quoted columns in Prisma model order, dates
// `(alias."col" AT TIME ZONE 'UTC') AS "col"`, id app-generated
// (Prisma @default(uuid()) is client-side, no DB default),
// createdAt = updatedAt = tx now() UTC wall time on insert,
// "updatedAt" bumps to now() UTC on every update (Prisma @updatedAt;
// now() is tx-start time, so a long tx stamps its start — Prisma
// stamps app-clock at query time; both are ms-truncated instants and
// no ordering contract depends on the difference). JSON binds text
// ::jsonb (node-pg would send JS arrays as PG arrays). Provided
// fields only: undefined keys are omitted (DB defaults / untouched
// columns, exactly as Prisma), explicit null binds NULL. Unknown
// data keys throw — identifier drift must fail loud, never silently
// drop a field. pg 23505/23503 map to Prisma-shaped coded errors
// (P2002/P2003) so the service's existing conflict mapping applies
// unchanged on both paths.
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowPgAsPrisma(err: unknown): never {
  const code =
    (err as { code?: string })?.code ??
    (err as { cause?: { code?: string } })?.cause?.code;
  if (code === '23505')
    throw codedError('P2002', 'Unique constraint failed', err);
  if (code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed', err);
  throw err;
}

type WriteField = readonly [key: string, kind?: 'json'];

function bindWriteValue(
  params: unknown[],
  value: unknown,
  kind?: 'json',
): string {
  if (kind === 'json') {
    params.push(JSON.stringify(value));
    return `$${params.length}::jsonb`;
  }
  params.push(value);
  return `$${params.length}`;
}

function assertKnownWriteFields(
  data: Record<string, unknown>,
  fields: readonly WriteField[],
): void {
  const known = new Set(fields.map(([key]) => key));
  for (const key of Object.keys(data)) {
    if (!known.has(key)) {
      throw new Error(`Unknown ClientReview write field "${key}"`);
    }
  }
}

// sourceKey is deliberately NOT a write field: it is the one-time
// testimonial-migration idempotency key, written only by that pinned
// seed-side migration (testimonial-migration.ts), never by the API.
const CLIENT_REVIEW_WRITE_FIELDS: readonly WriteField[] = [
  ['reviewerName'], ['role'], ['companyName'], ['category'], ['location'],
  ['quoteEn'], ['quoteBn'], ['websiteUrl'], ['logoUrl'], ['rating'],
  ['metrics', 'json'], ['format'], ['videoProvider'], ['videoDuration'],
  ['caseStudyId'], ['sortOrder'], ['isFeatured'], ['status'],
  ['thumbnailType'], ['thumbnailUrl'], ['thumbnailVideoUrl'],
  ['thumbnailAutoplay'], ['videos', 'json'], ['galleryImages', 'json'],
];

/** RETURNING list: table alias + AS-quoted Prisma field names. */
const CLIENT_REVIEW_RETURNING = [
  'id', 'reviewerName', 'role', 'companyName', 'category', 'location',
  'quoteEn', 'quoteBn', 'websiteUrl', 'logoUrl', 'rating', 'metrics',
  'format', 'videoProvider', 'videoDuration', 'caseStudyId', 'sortOrder',
  'isFeatured', 'status', 'sourceKey', 'thumbnailType', 'thumbnailUrl',
  'thumbnailVideoUrl', 'thumbnailAutoplay', 'videos', 'galleryImages',
]
  .map((name) => `cr."${name}" AS "${name}"`)
  .concat([
    `(cr."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
    `(cr."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  ])
  .join(', ');

/** Pre-write read inside the write tx, row-locked (before/audit + media normalization input). */
export async function clientReviewForUpdate(
  tx: PlatformTx,
  id: string,
): Promise<ClientReviewRow | null> {
  const rows = await tx.query(
    `SELECT ${CLIENT_REVIEW_RETURNING} FROM "ClientReview" AS cr ` +
      `WHERE cr.id = $1 FOR UPDATE`,
    [id],
  );
  return rows.length > 0 ? mapClientReviewRow(rows[0]) : null;
}

/**
 * Case-study existence probe inside the write tx (the Prisma path's
 * assertCaseStudyExists). No lock: the FK is the race guard, and a
 * concurrent delete surfaces as P2003, which the service maps to the
 * same 400 the pre-check throws.
 */
export async function caseStudyExists(
  tx: PlatformTx,
  id: string,
): Promise<boolean> {
  const rows = await tx.query(
    `SELECT cs.id AS "id" FROM "CaseStudy" AS cs WHERE cs.id = $1 LIMIT 1`,
    [id],
  );
  return rows.length > 0;
}

export async function insertClientReview(
  tx: PlatformTx,
  data: Record<string, unknown>,
): Promise<ClientReviewRow> {
  assertKnownWriteFields(data, CLIENT_REVIEW_WRITE_FIELDS);
  const params: unknown[] = [randomUUID()];
  const cols = ['id'];
  const vals = ['$1'];
  for (const [key, kind] of CLIENT_REVIEW_WRITE_FIELDS) {
    if (data[key] !== undefined) {
      cols.push(`"${key}"`);
      vals.push(bindWriteValue(params, data[key], kind));
    }
  }
  cols.push('"createdAt"', '"updatedAt"');
  vals.push(NOW_UTC, NOW_UTC);
  try {
    const rows = await tx.query(
      `INSERT INTO "ClientReview" AS cr (${cols.join(', ')}) ` +
        `VALUES (${vals.join(', ')}) RETURNING ${CLIENT_REVIEW_RETURNING}`,
      params,
    );
    return mapClientReviewRow(rows[0]);
  } catch (err) {
    rethrowPgAsPrisma(err);
  }
}

export async function updateClientReview(
  tx: PlatformTx,
  id: string,
  data: Record<string, unknown>,
): Promise<ClientReviewRow | null> {
  assertKnownWriteFields(data, CLIENT_REVIEW_WRITE_FIELDS);
  const params: unknown[] = [id];
  const sets: string[] = [];
  for (const [key, kind] of CLIENT_REVIEW_WRITE_FIELDS) {
    if (data[key] !== undefined) {
      sets.push(`"${key}" = ${bindWriteValue(params, data[key], kind)}`);
    }
  }
  sets.push(`"updatedAt" = ${NOW_UTC}`);
  try {
    const rows = await tx.query(
      `UPDATE "ClientReview" AS cr SET ${sets.join(', ')} ` +
        `WHERE cr.id = $1 RETURNING ${CLIENT_REVIEW_RETURNING}`,
      params,
    );
    return rows.length > 0 ? mapClientReviewRow(rows[0]) : null;
  } catch (err) {
    rethrowPgAsPrisma(err);
  }
}

export async function deleteClientReview(
  tx: PlatformTx,
  id: string,
): Promise<boolean> {
  const rows = await tx.query(
    `DELETE FROM "ClientReview" AS cr WHERE cr.id = $1 ` +
      `RETURNING cr.id AS "id"`,
    [id],
  );
  return rows.length > 0;
}
