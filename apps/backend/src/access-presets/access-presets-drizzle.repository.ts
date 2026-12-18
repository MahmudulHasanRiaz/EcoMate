import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for access presets (packet5, dual-path flag-off,
 * coupons/tags pattern). Covers ONLY the pure reads: findAll, findOne.
 *
 * Writes (packet17-E, 'access-presets.writes'): create/update/remove,
 * one read-write withTenant tx each, folding name-conflict, isSystem
 * and employee-count checks in the Prisma check order. The pure
 * assertKnownKeys validation stays in the service, invoked via
 * callback at the exact Prisma-order point inside the tx (sync, no
 * IO). Unique race (tenant_id,name) -> P2002; missing/other-tenant
 * -> P2025 (service -> 404). The permissions array is authorization
 * data: stored/returned verbatim, no sanitising decision moves here.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps
 * here: the tenant_id -> tenantId alias, TIMESTAMP(3) without time
 * zone (pg would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading
 * on any host TZ), and the String[] permissions column (node-pg
 * returns a JS string[] for text[], same as Prisma).
 * There is no database/schema/access-preset.ts yet, so the row type
 * below is declared here in Prisma model order; it must be checked
 * against that schema file when the integration packet adds it
 * (golden proof, DEC-22).
 *
 * Search mirrors Prisma exactly: optional contains-insensitive over
 * name OR description (empty/undefined search = no filter, same
 * falsy check). ILIKE with escaped % _ \ so search text matches
 * literally (tags precedent). description is nullable: `NULL ILIKE …`
 * is NULL, so the OR only matches via name — same rows Prisma's
 * contains on a nullable column returns.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "AccessPreset") AND every query carries an explicit
 * tenant_id = $1 predicate. The tenantId argument must come from
 * requireTenantId() (validated request context), never from request
 * input. Note the Prisma path has NO tenant filter in the query
 * itself — it relies on RLS alone; the explicit predicate here only
 * narrows to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'access-presets.reads' closure flag off is the rollback. Selection
 * lives in AccessPresetsService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/** AccessPreset scalars in Prisma model order. */
export interface AccessPresetRow {
  tenantId: string;
  id: string;
  name: string;
  description: string | null;
  permissions: string[];
  isSystem: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 */
const ACCESS_PRESET_COLUMNS = [
  'ap.tenant_id AS "tenantId"',
  'ap.id',
  'ap.name',
  'ap.description',
  'ap.permissions',
  'ap."isSystem"',
  `(ap."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(ap."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/**
 * permissions is String[] (text[]): node-pg already returns a JS
 * string[]. Copy it so callers cannot mutate the driver row, and
 * refuse anything else rather than silently coercing authorization
 * data (a string here would be a contract breach, e.g. a future
 * driver returning the raw '{a,b}' literal).
 */
export function toPermissions(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error(
      `Expected permissions wire value as string[], got ${typeof value}; ` +
        'refusing to coerce authorization data',
    );
  }
  return [...(value as string[])];
}

/** Map one raw tx.query row to the exact Prisma AccessPreset shape. */
export function mapAccessPresetRow(
  row: Record<string, unknown>,
): AccessPresetRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    description: row.description as string | null,
    permissions: toPermissions(row.permissions),
    isSystem: row.isSystem as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/**
 * Escape LIKE/ILIKE metacharacters so search text matches literally
 * (skill: mode 'insensitive' = ILIKE + escaped % _ \). Backslash is
 * the escape character (declared via ESCAPE '\' in the query); it is
 * escaped first by the single-pass replace.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_FIELDS: readonly WriteField[] = [
  ['name', 'name'],
  ['description', 'description'],
  ['permissions', 'permissions'],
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

export class AccessPresetsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Paginated list in one read-only tenant transaction. Mirrors the
   * Prisma findAll exactly: optional name/description
   * contains-insensitive search, same { data, meta } shape
   * (page/perPage already normalised by the service, identically on
   * both paths), createdAt desc. Data + count run in one transaction
   * (Prisma runs them as two pooled queries; one snapshot can only be
   * more consistent). One deliberate deviation: `id DESC` tiebreaker
   * (skill: every list ordering gets a unique tiebreaker; coupons
   * list shape) — it only orders rows whose createdAt ties, where
   * Prisma's order is unspecified, keeping pagination stable.
   */
  async findAll(
    tenantId: string,
    page: number,
    perPage: number,
    search?: string,
  ): Promise<{
    data: AccessPresetRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['ap.tenant_id = $1'];
        if (search) {
          params.push(`%${escapeLikePattern(search)}%`);
          where.push(
            `(ap.name ILIKE $${params.length} ESCAPE '\\' ` +
              `OR ap.description ILIKE $${params.length} ESCAPE '\\')`,
          );
        }
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          `SELECT ${ACCESS_PRESET_COLUMNS} ` +
            `FROM "AccessPreset" ap WHERE ${whereSql} ` +
            `ORDER BY ap."createdAt" DESC, ap.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any preset count). Same WHERE/params as
        // the data query, minus LIMIT/OFFSET.
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "AccessPreset" ap ` +
            `WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data: rows.map(mapAccessPresetRow),
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single preset by id within the tenant — or null (service throws
   * the identical 404). Wrong-tenant id = null, never an existence
   * leak.
   */
  async findOne(tenantId: string, id: string): Promise<AccessPresetRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${ACCESS_PRESET_COLUMNS} ` +
            `FROM "AccessPreset" ap ` +
            `WHERE ap.tenant_id = $1 AND ap.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapAccessPresetRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  // ---- Writes (packet17-E, 'access-presets.writes') ----

  async create(
    tenantId: string,
    data: Record<string, unknown>,
    validate: () => void,
  ): Promise<AccessPresetRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT ap.id FROM "AccessPreset" ap ` +
            `WHERE ap.tenant_id = $1 AND ap.name = $2 LIMIT 1`,
          [tenantId, data.name],
        );
        if (existing.length > 0) {
          throw new ConflictException('Access preset name already exists');
        }
        validate();
        const { sql, params } = buildInsert(
          'AccessPreset',
          'ap',
          ACCESS_PRESET_COLUMNS,
          tenantId,
          data,
          WRITE_FIELDS,
        );
        try {
          const rows = await tx.query(sql, params);
          return mapAccessPresetRow(rows[0]);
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
    validate: () => void,
  ): Promise<AccessPresetRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT ${ACCESS_PRESET_COLUMNS} FROM "AccessPreset" ap ` +
            `WHERE ap.tenant_id = $1 AND ap.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError(
            'P2025',
            'Record to update not found (AccessPreset)',
          );
        }
        const preset = mapAccessPresetRow(current[0]);
        if (data.name) {
          const existing = await tx.query(
            `SELECT ap.id FROM "AccessPreset" ap ` +
              `WHERE ap.tenant_id = $1 AND ap.name = $2 LIMIT 1`,
            [tenantId, data.name],
          );
          if (existing.length > 0 && existing[0].id !== id) {
            throw new ConflictException('Access preset name already exists');
          }
        }
        if (preset.isSystem && (data.name || data.permissions)) {
          throw new ForbiddenException(
            `"${preset.name}" is a built-in preset and cannot be edited. Duplicate it to make changes.`,
          );
        }
        validate();
        const { sql, params } = buildUpdate(
          'AccessPreset',
          'ap',
          ACCESS_PRESET_COLUMNS,
          tenantId,
          id,
          data,
          WRITE_FIELDS,
        );
        try {
          const rows = await tx.query(sql, params);
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to update not found (AccessPreset)',
            );
          }
          return mapAccessPresetRow(rows[0]);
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
        const current = await tx.query(
          `SELECT ${ACCESS_PRESET_COLUMNS} FROM "AccessPreset" ap ` +
            `WHERE ap.tenant_id = $1 AND ap.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError(
            'P2025',
            'Record to delete not found (AccessPreset)',
          );
        }
        const preset = mapAccessPresetRow(current[0]);
        if (preset.isSystem) {
          throw new ForbiddenException(
            `"${preset.name}" is a built-in preset and cannot be deleted.`,
          );
        }
        const counts = await tx.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM "Employee" e ` +
            `WHERE e.tenant_id = $1 AND e."accessPresetId" = $2`,
          [tenantId, id],
        );
        if (counts[0].count > 0) {
          throw new ConflictException(
            'Cannot delete preset assigned to employees',
          );
        }
        const rows = await tx.query(
          `DELETE FROM "AccessPreset" AS ap ` +
            `WHERE ap.tenant_id = $1 AND ap.id = $2 RETURNING ap.id`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to delete not found (AccessPreset)',
          );
        }
      },
      WRITE_OPTIONS,
    );
  }
}
