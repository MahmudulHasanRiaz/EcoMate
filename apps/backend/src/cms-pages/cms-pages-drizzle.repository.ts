import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for CMS pages (packet3, dual-path flag-off,
 * brands pattern). Writes (packet17-E, 'cms-pages.writes'):
 * create/update/remove, one read-write withTenant tx each, slug
 * pre-checks folded in (same Conflict message); unique races on
 * (tenant_id,slug)/(tenant_id,templateKey) surface P2002 exactly as
 * the unhandled Prisma error did; missing/other-tenant P2025
 * (service -> 404). ensureTemplatePages (onModuleInit, no tenant
 * context) stays pinned to Prisma. config binds ::jsonb,
 * effectiveDate ISO ::timestamptz UTC.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps in
 * this table: the tenant_id -> tenantId alias, TIMESTAMP(3) without
 * time zone (pg would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading on
 * any host TZ), the nullable effectiveDate, and the JSONB `config`.
 *
 * `config` is passed through untouched: pg already parses JSONB into
 * the same JS value Prisma returns (object/array/primitive), and SQL
 * NULL arrives as null. It is never stringified, re-parsed or
 * defaulted, so a stored value survives byte-for-byte at the JS level.
 * (DbNull vs JsonNull both surface as null on the Prisma read too;
 * the golden corpus must pin that on a real DB before any flip.)
 *
 * Tenant isolation is defence-in-depth: "CmsPage" is tenant-scoped
 * (tenant_id NOT NULL, FORCE RLS + tenant_isolation policy), so
 * withTenant sets the tx-local app.tenant_id GUC AND every query
 * carries an explicit tenant_id = $1 predicate. The tenantId argument
 * must come from requireTenantId() (validated request context), never
 * from request input. Note the Prisma path has NO tenant filter in
 * the query itself — it relies on RLS alone; the explicit predicate
 * here only narrows to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'cms-pages.reads' closure flag off is the rollback. Selection lives
 * in CmsPagesService via ClosureFlagsService; this repository is
 * flag-agnostic. The public-path post-processing (content image
 * rewrite, config _mediaMeta) stays in the service and applies to
 * rows from either path identically.
 */

/** Exact Prisma CmsPage row shape, fields in model order. */
export interface CmsPageRow {
  tenantId: string;
  id: string;
  slug: string;
  title: string;
  content: string;
  isActive: boolean;
  showInFooter: boolean;
  sortOrder: number;
  type: string;
  templateKey: string | null;
  config: unknown;
  metaDescription: string | null;
  ogImage: string | null;
  effectiveDate: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/** findActivePublic select shape, keys in Prisma select order. */
export interface CmsPagePublicRow {
  id: string;
  slug: string;
  title: string;
  type: string;
  updatedAt: Date;
}

/** findActiveForFooter select shape, keys in Prisma select order. */
export interface CmsPageFooterRow {
  id: string;
  slug: string;
  title: string;
  type: string;
}

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 */
const CMS_PAGE_COLUMNS = [
  'c.tenant_id AS "tenantId"',
  'c.id',
  'c.slug',
  'c.title',
  'c.content',
  'c."isActive"',
  'c."showInFooter"',
  'c."sortOrder"',
  'c.type',
  'c."templateKey"',
  'c.config',
  'c."metaDescription"',
  'c."ogImage"',
  `(c."effectiveDate" AT TIME ZONE 'UTC') AS "effectiveDate"`,
  'c.version',
  `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

function toNullableDate(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/** Map one raw tx.query row to the exact Prisma CmsPage row shape. */
export function mapCmsPageRow(row: Record<string, unknown>): CmsPageRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    slug: row.slug as string,
    title: row.title as string,
    content: row.content as string,
    isActive: row.isActive as boolean,
    showInFooter: row.showInFooter as boolean,
    sortOrder: row.sortOrder as number,
    type: row.type as string,
    templateKey: row.templateKey as string | null,
    // JSONB: pass through exactly as pg parsed it (null stays null).
    config: row.config === undefined ? null : row.config,
    metaDescription: row.metaDescription as string | null,
    ogImage: row.ogImage as string | null,
    effectiveDate: toNullableDate(row.effectiveDate),
    version: row.version as number,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

function mapCmsPagePublicRow(row: Record<string, unknown>): CmsPagePublicRow {
  return {
    id: row.id as string,
    slug: row.slug as string,
    title: row.title as string,
    type: row.type as string,
    updatedAt: toDate(row.updatedAt),
  };
}

function mapCmsPageFooterRow(row: Record<string, unknown>): CmsPageFooterRow {
  return {
    id: row.id as string,
    slug: row.slug as string,
    title: row.title as string,
    type: row.type as string,
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_FIELDS: readonly WriteField[] = [
  ['slug', 'slug'],
  ['title', 'title'],
  ['content', 'content'],
  ['isActive', '"isActive"'],
  ['showInFooter', '"showInFooter"'],
  ['sortOrder', '"sortOrder"'],
  ['type', 'type'],
  ['templateKey', '"templateKey"'],
  ['config', 'config', 'json'],
  ['metaDescription', '"metaDescription"'],
  ['ogImage', '"ogImage"'],
  ['effectiveDate', '"effectiveDate"', 'date'],
  ['version', 'version'],
];

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** Prisma-shaped coded error (P2002/P2003/P2025 parity, packet16 pattern). */
function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** pg 23505 -> P2002, 23503 -> P2003; anything else rethrows raw. */
function rethrowPgAsPrisma(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError('P2002', 'Unique constraint failed', err);
  if (code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed', err);
  throw err;
}

type WriteKind = 'plain' | 'json' | 'date' | 'decimal';
type WriteField = readonly [key: string, column: string, kind?: WriteKind];

/**
 * Bind one provided (non-undefined) value. Dates bind ISO text cast
 * ::timestamptz AT TIME ZONE 'UTC' (stored TIMESTAMP(3) is Prisma
 * wall-time-as-UTC; a bare Date bind would shift by session TZ).
 * JSON binds text ::jsonb (node-pg would send JS arrays as PG arrays);
 * null binds SQL NULL (DbNull, as Prisma null on a Json? field).
 * Decimal binds exact text ::numeric, never a float.
 */
function bindValue(
  params: unknown[],
  value: unknown,
  kind: WriteKind = 'plain',
): string {
  if (kind === 'date') {
    params.push(
      value === null
        ? null
        : value instanceof Date
          ? value.toISOString()
          : new Date(value as string).toISOString(),
    );
    return `($${params.length}::timestamptz AT TIME ZONE 'UTC')`;
  }
  if (kind === 'json') {
    params.push(value === null ? null : JSON.stringify(value));
    return `$${params.length}::jsonb`;
  }
  if (kind === 'decimal') {
    if (value === null) {
      params.push(null);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('amount must be finite');
      params.push(String(value));
    } else {
      // Prisma.Decimal / exact string: toString is the exact decimal text.
      params.push(String(value));
    }
    return `$${params.length}::numeric`;
  }
  params.push(value);
  return `$${params.length}`;
}

/**
 * INSERT from provided fields only: undefined keys are omitted so DB
 * defaults apply exactly as Prisma @default; explicit null binds NULL.
 * id is app-generated (Prisma @default(uuid()) is client-side);
 * createdAt = updatedAt = tx now (UTC wall time).
 */
function buildInsert(
  table: string,
  alias: string,
  columns: string,
  tenantId: string,
  data: Record<string, unknown>,
  fields: readonly WriteField[],
): { sql: string; params: unknown[] } {
  const params: unknown[] = [tenantId, randomUUID()];
  const cols = ['tenant_id', 'id'];
  const vals = ['$1', '$2'];
  for (const [key, column, kind] of fields) {
    if (data[key] !== undefined) {
      cols.push(column);
      vals.push(bindValue(params, data[key], kind));
    }
  }
  cols.push('"createdAt"', '"updatedAt"');
  vals.push(NOW_UTC, NOW_UTC);
  return {
    sql:
      `INSERT INTO "${table}" AS ${alias} (${cols.join(', ')}) ` +
      `VALUES (${vals.join(', ')}) RETURNING ${columns}`,
    params,
  };
}

/** UPDATE provided fields only; updatedAt always bumps (Prisma @updatedAt). */
function buildUpdate(
  table: string,
  alias: string,
  columns: string,
  tenantId: string,
  id: string,
  data: Record<string, unknown>,
  fields: readonly WriteField[],
): { sql: string; params: unknown[] } {
  const params: unknown[] = [tenantId, id];
  const sets: string[] = [];
  for (const [key, column, kind] of fields) {
    if (data[key] !== undefined) {
      sets.push(`${column} = ${bindValue(params, data[key], kind)}`);
    }
  }
  sets.push(`"updatedAt" = ${NOW_UTC}`);
  return {
    sql:
      `UPDATE "${table}" AS ${alias} SET ${sets.join(', ')} ` +
      `WHERE ${alias}.tenant_id = $1 AND ${alias}.id = $2 ` +
      `RETURNING ${columns}`,
    params,
  };
}

export class CmsPagesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Full list in one read-only tenant transaction. Mirrors the Prisma
   * findAll exactly: no filter, no pagination/meta (the service
   * returns the bare array), sortOrder asc then createdAt desc. One
   * deliberate deviation: `id DESC` tiebreaker (skill: every list
   * ordering gets a unique tiebreaker) — it only orders rows whose
   * sortOrder and createdAt both tie, where Prisma's order is
   * unspecified.
   */
  async findAll(tenantId: string): Promise<CmsPageRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${CMS_PAGE_COLUMNS} FROM "CmsPage" c ` +
            `WHERE c.tenant_id = $1 ` +
            `ORDER BY c."sortOrder" ASC, c."createdAt" DESC, c.id DESC`,
          [tenantId],
        );
        return rows.map(mapCmsPageRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Public sitemap list. Mirrors findActivePublic exactly: isActive
   * filter as a bound parameter, sortOrder asc then title asc (same
   * Postgres collation Prisma delegates to), narrow select shape.
   * `id ASC` tiebreaker only orders full sortOrder+title ties.
   */
  async findActivePublic(tenantId: string): Promise<CmsPagePublicRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT c.id, c.slug, c.title, c.type, ` +
            `(c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
            `FROM "CmsPage" c ` +
            `WHERE c.tenant_id = $1 AND c."isActive" = $2 ` +
            `ORDER BY c."sortOrder" ASC, c.title ASC, c.id ASC`,
          [tenantId, true],
        );
        return rows.map(mapCmsPagePublicRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Footer list. Mirrors findActiveForFooter exactly: isActive +
   * showInFooter bound parameters, sortOrder asc then title asc,
   * narrow select shape. `id ASC` tiebreaker as above.
   */
  async findActiveForFooter(tenantId: string): Promise<CmsPageFooterRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT c.id, c.slug, c.title, c.type FROM "CmsPage" c ` +
            `WHERE c.tenant_id = $1 AND c."isActive" = $2 ` +
            `AND c."showInFooter" = $3 ` +
            `ORDER BY c."sortOrder" ASC, c.title ASC, c.id ASC`,
          [tenantId, true, true],
        );
        return rows.map(mapCmsPageFooterRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single row by id within the tenant — or null (service throws the
   * identical 404). Wrong-tenant id = null, never an existence leak.
   */
  async findOne(tenantId: string, id: string): Promise<CmsPageRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${CMS_PAGE_COLUMNS} FROM "CmsPage" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapCmsPageRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single row by slug within the tenant — or null. The service keeps
   * both 404s ('Page not found' / 'Page is not active') and the
   * public image-rewrite post-processing, so an inactive page is
   * returned here and rejected there, exactly as on the Prisma path.
   * (tenant_id, slug) is unique, so LIMIT 1 loses nothing.
   */
  async findBySlug(tenantId: string, slug: string): Promise<CmsPageRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${CMS_PAGE_COLUMNS} FROM "CmsPage" c ` +
            `WHERE c.tenant_id = $1 AND c.slug = $2 LIMIT 1`,
          [tenantId, slug],
        );
        return rows.length > 0 ? mapCmsPageRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  // ---- Writes (packet17-E, 'cms-pages.writes') ----

  async create(
    tenantId: string,
    data: Record<string, unknown>,
  ): Promise<CmsPageRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT c.id FROM "CmsPage" c ` +
            `WHERE c.tenant_id = $1 AND c.slug = $2 LIMIT 1`,
          [tenantId, data.slug],
        );
        if (existing.length > 0) {
          throw new ConflictException('Slug already exists');
        }
        const { sql, params } = buildInsert(
          'CmsPage',
          'c',
          CMS_PAGE_COLUMNS,
          tenantId,
          data,
          WRITE_FIELDS,
        );
        try {
          const rows = await tx.query(sql, params);
          return mapCmsPageRow(rows[0]);
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async update(
    tenantId: string,
    id: string,
    data: Record<string, unknown>,
  ): Promise<CmsPageRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT c.id, c.slug FROM "CmsPage" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError('P2025', 'Record to update not found (CmsPage)');
        }
        if (data.slug && data.slug !== current[0].slug) {
          const existing = await tx.query(
            `SELECT c.id FROM "CmsPage" c ` +
              `WHERE c.tenant_id = $1 AND c.slug = $2 LIMIT 1`,
            [tenantId, data.slug],
          );
          if (existing.length > 0) {
            throw new ConflictException('Slug already exists');
          }
        }
        const { sql, params } = buildUpdate(
          'CmsPage',
          'c',
          CMS_PAGE_COLUMNS,
          tenantId,
          id,
          data,
          WRITE_FIELDS,
        );
        try {
          const rows = await tx.query(sql, params);
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to update not found (CmsPage)');
          }
          return mapCmsPageRow(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async remove(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "CmsPage" AS c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 RETURNING c.id`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to delete not found (CmsPage)');
        }
      },
      WRITE_OPTIONS,
    );
  }
}
