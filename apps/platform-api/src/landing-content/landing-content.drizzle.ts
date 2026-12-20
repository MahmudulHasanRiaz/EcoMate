import { randomUUID } from 'node:crypto';
import type { PlatformTx } from '../database';
import { LANDING_LOCALES, LANDING_SECTIONS } from './landing-content.constants';

/**
 * Drizzle/SQL-first read path for platform landing content
 * (landing-content.reads closure, P2-C; follows the leads.reads
 * pilot pattern). Pure functions on a PlatformTx the caller minted
 * via withPlatform — this file opens no pool, holds no flag logic,
 * and never falls back to Prisma on error (flag-off is the
 * rollback; LandingContentService wires the dual-path selection).
 * Parameterized pure SQL only ($1 placeholders,
 * Rust/SQLx-shareable); no raw-SQL escape hatch, no bare pool.
 *
 * Shape contract: exact Prisma shapes of the reads replaced —
 * publicGrouped (active LandingContent rows + newest revision per
 * draft row), publicLegal (id/key/value/status/updatedAt subset +
 * same revision probe), health (section/key/locale/isActive/
 * status subset), list (findMany + count), revisions (existence
 * probe + revision rows). Grouping/health aggregation stays in the
 * service, byte-identical; only the row fetches move. Writes live
 * at the bottom of this file (P4-B 'landing.writes', flag OFF),
 * including every write-adjacent read (update/publish/restore/
 * delete existence, snapshot checks, conflict snapshot), as whole
 * closures. Seed converted P11-C (pure-SQL form in
 * landing-content-seed.ts, flag-gated in prisma/seed.ts).
 * PINNED: the landing-cache purge (external
 * HTTP + post-hoc audit, no DB write closure) stay as they are;
 * publish's cache purge stays outside/after the write tx.
 *
 * Draft/publish parity: the revision probe runs only when draft
 * rows exist (same short-circuit as the service), one DISTINCT ON
 * query for the newest revision per draft row — version DESC,
 * createdAt DESC, id DESC (Prisma's distinct order plus a unique
 * tiebreaker where Prisma left ties unspecified). Rows + revisions
 * run on the SAME tx handle (one read-only snapshot; Prisma ran
 * them as two sequential queries — the snapshot is strictly more
 * consistent, never less).
 *
 * Dates: DateTime columns are timestamp(3) without time zone, wall
 * time = UTC (Prisma's reading). `(col AT TIME ZONE 'UTC')`
 * reproduces that instant as timestamptz on any host/session TZ
 * (leads convention); the mapper normalises to Date objects even
 * if a driver/fake returns UTC text — publicLegal's latest-update
 * comparison and toISOString depend on real Dates. The Json
 * `value` column arrives parsed from pg; the mapper also accepts
 * JSON text so a fake/driver string can never leak into the wire
 * shape Prisma would have parsed. Note a scalar JSON string value
 * stored in the column comes back from pg already parsed as a JS
 * string; only text that parses as JSON is converted, and a
 * stored JSON string whose content happens to be valid JSON text
 * is indistinguishable from driver text — Prisma/pg parity holds
 * for real pg rows (jsonb always parses), the text path exists
 * for fakes only.
 *
 * Filter semantics replicate LandingContentService.list exactly:
 * section/locale outside the allowlists are IGNORED (not errors).
 * Ordering keeps Prisma's keys verbatim plus an id tiebreaker
 * where Prisma left ties unspecified (publicGrouped, publicLegal,
 * list, revisions); health gains a deterministic order (Prisma
 * had none; aggregation is order-insensitive).
 */

export interface LandingContentRow {
  id: string;
  section: string;
  key: string;
  locale: string;
  value: unknown;
  sortOrder: number;
  isActive: boolean;
  status: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface LandingLegalRow {
  id: string;
  key: string;
  value: unknown;
  status: string;
  updatedAt: Date;
}

export interface LandingHealthRow {
  section: string;
  key: string;
  locale: string;
  isActive: boolean;
  status: string;
}

export interface LandingContentRevisionRow {
  id: string;
  landingContentId: string;
  version: number;
  value: unknown;
  actorId: string | null;
  note: string | null;
  createdAt: Date;
}

/** LandingContent scalar columns in Prisma model order. */
const LANDING_CONTENT_COLUMNS = [
  'id',
  'section',
  'key',
  'locale',
  'value',
  'sortOrder',
  'isActive',
  'status',
  'version',
]
  .map((name) => `"${name}"`)
  .concat([
    `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
    `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  ])
  .join(', ');

const REVISION_COLUMNS = [
  'id',
  'landingContentId',
  'version',
  'value',
  'actorId',
  'note',
]
  .map((name) => `"${name}"`)
  .concat([`("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`])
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

function mapLandingContentRow(
  row: Record<string, unknown>,
): LandingContentRow {
  return {
    id: row.id as string,
    section: row.section as string,
    key: row.key as string,
    locale: row.locale as string,
    value: toJson(row.value),
    sortOrder: row.sortOrder as number,
    isActive: row.isActive as boolean,
    status: row.status as string,
    version: row.version as number,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

function mapRevisionRow(
  row: Record<string, unknown>,
): LandingContentRevisionRow {
  return {
    id: row.id as string,
    landingContentId: row.landingContentId as string,
    version: row.version as number,
    value: toJson(row.value),
    actorId: row.actorId as string | null,
    note: row.note as string | null,
    createdAt: toDate(row.createdAt),
  };
}

/**
 * Newest published revision value per draft row (the live copy a
 * draft still serves). Empty draft set = no query, empty map —
 * the service's short-circuit, preserved.
 */
async function liveValuesForDrafts(
  tx: PlatformTx,
  draftIds: string[],
): Promise<Map<string, unknown>> {
  const liveValueById = new Map<string, unknown>();
  if (draftIds.length === 0) return liveValueById;
  const placeholders = draftIds.map((_, i) => `$${i + 1}`).join(', ');
  const revisions = await tx.query(
    `SELECT DISTINCT ON ("landingContentId") "landingContentId", value ` +
      `FROM "LandingContentRevision" ` +
      `WHERE "landingContentId" IN (${placeholders}) ` +
      `ORDER BY "landingContentId" ASC, version DESC, "createdAt" DESC, id DESC`,
    draftIds,
  );
  for (const revision of revisions) {
    liveValueById.set(
      revision.landingContentId as string,
      toJson(revision.value),
    );
  }
  return liveValueById;
}

/** publicGrouped fetches: active rows + draft live-copy map, one tx. */
export async function publicLandingRows(tx: PlatformTx): Promise<{
  rows: LandingContentRow[];
  liveValueById: Map<string, unknown>;
}> {
  const raw = await tx.query(
    `SELECT ${LANDING_CONTENT_COLUMNS} FROM "LandingContent" ` +
      `WHERE "isActive" = true ` +
      `ORDER BY locale ASC, section ASC, "sortOrder" ASC, key ASC, id ASC`,
  );
  const rows = raw.map(mapLandingContentRow);
  const draftIds = rows
    .filter((row) => row.status !== 'published')
    .map((row) => row.id);
  const liveValueById = await liveValuesForDrafts(tx, draftIds);
  return { rows, liveValueById };
}

/** publicLegal fetches: subset rows + draft live-copy map, one tx. */
export async function publicLegalRows(
  tx: PlatformTx,
  section: string,
  locale: string,
): Promise<{
  rows: LandingLegalRow[];
  liveValueById: Map<string, unknown>;
}> {
  const raw = await tx.query(
    `SELECT id, key, value, status, ` +
      `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
      `FROM "LandingContent" ` +
      `WHERE section = $1 AND locale = $2 AND "isActive" = true ` +
      `ORDER BY "sortOrder" ASC, key ASC, id ASC`,
    [section, locale],
  );
  const rows: LandingLegalRow[] = raw.map((row) => ({
    id: row.id as string,
    key: row.key as string,
    value: toJson(row.value),
    status: row.status as string,
    updatedAt: toDate(row.updatedAt),
  }));
  const draftIds = rows
    .filter((row) => row.status !== 'published')
    .map((row) => row.id);
  const liveValueById = await liveValuesForDrafts(tx, draftIds);
  return { rows, liveValueById };
}

/** health fetch: the aggregation subset, deterministic order. */
export async function landingHealthRows(
  tx: PlatformTx,
): Promise<LandingHealthRow[]> {
  const raw = await tx.query(
    `SELECT section, key, locale, "isActive", status ` +
      `FROM "LandingContent" ` +
      `ORDER BY section ASC, key ASC, locale ASC, id ASC`,
  );
  return raw.map((row) => ({
    section: row.section as string,
    key: row.key as string,
    locale: row.locale as string,
    isActive: row.isActive as boolean,
    status: row.status as string,
  }));
}

/**
 * Admin list page + total, both queries on the caller's one tx.
 * page/limit are clamped exactly as LandingContentService.list
 * clamps them (page >= 1, limit 1..100, defaults 1/50).
 */
export async function listLandingContent(
  tx: PlatformTx,
  query: {
    page?: number;
    limit?: number;
    section?: string;
    locale?: string;
  },
): Promise<{ data: LandingContentRow[]; total: number }> {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
  const params: unknown[] = [];
  const where: string[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (
    query.section &&
    (LANDING_SECTIONS as readonly string[]).includes(query.section)
  ) {
    where.push(`section = ${bind(query.section)}`);
  }
  if (
    query.locale &&
    (LANDING_LOCALES as readonly string[]).includes(query.locale)
  ) {
    where.push(`locale = ${bind(query.locale)}`);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')} ` : '';

  const rows = await tx.query(
    `SELECT ${LANDING_CONTENT_COLUMNS} FROM "LandingContent" ${whereSql}` +
      `ORDER BY section ASC, locale ASC, "sortOrder" ASC, key ASC, id ASC ` +
      `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, (page - 1) * limit],
  );
  // count(*) is bigint; ::text pins the wire type, Number() restores
  // the JS number Prisma's count returns.
  const countRows = await tx.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM "LandingContent" ${whereSql}`.trimEnd(),
    params,
  );

  return {
    data: rows.map(mapLandingContentRow),
    total: Number(countRows[0]?.total ?? 0),
  };
}

/**
 * Revision snapshots for one row, newest first. `exists` mirrors
 * the service's existence probe (caller throws 404 when false);
 * the revision query is skipped for a missing row, same as Prisma.
 */
export async function landingRevisions(
  tx: PlatformTx,
  id: string,
): Promise<{ exists: boolean; revisions: LandingContentRevisionRow[] }> {
  const probe = await tx.query(
    `SELECT id FROM "LandingContent" WHERE id = $1 LIMIT 1`,
    [id],
  );
  if (probe.length === 0) return { exists: false, revisions: [] };
  const rows = await tx.query(
    `SELECT ${REVISION_COLUMNS} FROM "LandingContentRevision" ` +
      `WHERE "landingContentId" = $1 ` +
      `ORDER BY "createdAt" DESC, version DESC, id DESC`,
    [id],
  );
  return { exists: true, revisions: rows.map(mapRevisionRow) };
}

// ---------------------------------------------------------------------------
// Writes (P4-B, 'landing.writes' closure, flag OFF = Prisma byte-identical).
//
// Pure parameterized SQL on the caller's ONE read-write tx (minted by
// the service via withPlatform, purpose 'landing.write', operationClass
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
      throw new Error(`Unknown LandingContent write field "${key}"`);
    }
  }
}

const LANDING_CONTENT_WRITE_FIELDS: readonly WriteField[] = [
  ['section'], ['key'], ['locale'], ['value', 'json'], ['sortOrder'],
  ['isActive'], ['status'], ['version'],
];

/** RETURNING list: table alias + AS-quoted Prisma field names. */
const LANDING_CONTENT_RETURNING = [
  'id', 'section', 'key', 'locale', 'value', 'sortOrder', 'isActive',
  'status', 'version',
]
  .map((name) => `lc."${name}" AS "${name}"`)
  .concat([
    `(lc."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
    `(lc."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  ])
  .join(', ');

const LANDING_REVISION_RETURNING = [
  'id', 'landingContentId', 'version', 'value', 'actorId', 'note',
]
  .map((name) => `lr."${name}" AS "${name}"`)
  .concat([`(lr."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`])
  .join(', ');

/** Pre-write read inside the write tx, row-locked (version check, before/audit, snapshot input). */
export async function landingContentForUpdate(
  tx: PlatformTx,
  id: string,
): Promise<LandingContentRow | null> {
  const rows = await tx.query(
    `SELECT ${LANDING_CONTENT_RETURNING} FROM "LandingContent" AS lc ` +
      `WHERE lc.id = $1 FOR UPDATE`,
    [id],
  );
  return rows.length > 0 ? mapLandingContentRow(rows[0]) : null;
}

export async function insertLandingContent(
  tx: PlatformTx,
  data: Record<string, unknown>,
): Promise<LandingContentRow> {
  assertKnownWriteFields(data, LANDING_CONTENT_WRITE_FIELDS);
  const params: unknown[] = [randomUUID()];
  const cols = ['id'];
  const vals = ['$1'];
  for (const [key, kind] of LANDING_CONTENT_WRITE_FIELDS) {
    if (data[key] !== undefined) {
      cols.push(`"${key}"`);
      vals.push(bindWriteValue(params, data[key], kind));
    }
  }
  cols.push('"createdAt"', '"updatedAt"');
  vals.push(NOW_UTC, NOW_UTC);
  try {
    const rows = await tx.query(
      `INSERT INTO "LandingContent" AS lc (${cols.join(', ')}) ` +
        `VALUES (${vals.join(', ')}) RETURNING ${LANDING_CONTENT_RETURNING}`,
      params,
    );
    return mapLandingContentRow(rows[0]);
  } catch (err) {
    rethrowPgAsPrisma(err);
  }
}

export async function updateLandingContent(
  tx: PlatformTx,
  id: string,
  data: Record<string, unknown>,
): Promise<LandingContentRow | null> {
  assertKnownWriteFields(data, LANDING_CONTENT_WRITE_FIELDS);
  const params: unknown[] = [id];
  const sets: string[] = [];
  for (const [key, kind] of LANDING_CONTENT_WRITE_FIELDS) {
    if (data[key] !== undefined) {
      sets.push(`"${key}" = ${bindWriteValue(params, data[key], kind)}`);
    }
  }
  sets.push(`"updatedAt" = ${NOW_UTC}`);
  try {
    const rows = await tx.query(
      `UPDATE "LandingContent" AS lc SET ${sets.join(', ')} ` +
        `WHERE lc.id = $1 RETURNING ${LANDING_CONTENT_RETURNING}`,
      params,
    );
    return rows.length > 0 ? mapLandingContentRow(rows[0]) : null;
  } catch (err) {
    rethrowPgAsPrisma(err);
  }
}

export async function deleteLandingContent(
  tx: PlatformTx,
  id: string,
): Promise<boolean> {
  const rows = await tx.query(
    `DELETE FROM "LandingContent" AS lc WHERE lc.id = $1 ` +
      `RETURNING lc.id AS "id"`,
    [id],
  );
  return rows.length > 0;
}

/** One revision by id (restore input), or null. Caller owns the row-ownership 404 rule. */
export async function landingRevisionById(
  tx: PlatformTx,
  revisionId: string,
): Promise<LandingContentRevisionRow | null> {
  const rows = await tx.query(
    `SELECT ${LANDING_REVISION_RETURNING} ` +
      `FROM "LandingContentRevision" AS lr WHERE lr.id = $1 LIMIT 1`,
    [revisionId],
  );
  return rows.length > 0 ? mapRevisionRow(rows[0]) : null;
}

/**
 * Snapshot probe at one version: the newest revision value for
 * (row, version), or null when none exists. Serves both the 409
 * changedKeys base and ensurePublishedSnapshot's existence check.
 * Prisma's findFirst had no orderBy (unspecified among duplicates);
 * newest-first is the deterministic reading of "the snapshot".
 */
export async function landingRevisionValueAtVersion(
  tx: PlatformTx,
  landingContentId: string,
  version: number,
): Promise<{ value: unknown } | null> {
  const rows = await tx.query(
    `SELECT lr.value AS "value" FROM "LandingContentRevision" AS lr ` +
      `WHERE lr."landingContentId" = $1 AND lr.version = $2 ` +
      `ORDER BY lr."createdAt" DESC, lr.id DESC LIMIT 1`,
    [landingContentId, version],
  );
  return rows.length > 0 ? { value: toJson(rows[0].value) } : null;
}

export async function insertLandingRevision(
  tx: PlatformTx,
  data: {
    landingContentId: string;
    version: number;
    value: unknown;
    actorId?: string | null;
    note?: string | null;
  },
): Promise<LandingContentRevisionRow> {
  const params: unknown[] = [
    randomUUID(),
    data.landingContentId,
    data.version,
    JSON.stringify(data.value),
    data.actorId ?? null,
    data.note ?? null,
  ];
  try {
    const rows = await tx.query(
      `INSERT INTO "LandingContentRevision" AS lr ` +
        `(id, "landingContentId", version, value, "actorId", note, "createdAt") ` +
        `VALUES ($1, $2, $3, $4::jsonb, $5, $6, ${NOW_UTC}) ` +
        `RETURNING ${LANDING_REVISION_RETURNING}`,
      params,
    );
    return mapRevisionRow(rows[0]);
  } catch (err) {
    rethrowPgAsPrisma(err);
  }
}
