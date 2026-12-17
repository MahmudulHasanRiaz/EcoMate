import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for access presets (packet5, dual-path flag-off,
 * coupons/tags pattern). Covers ONLY the pure reads: findAll, findOne.
 *
 * Writes stay on Prisma: create/update/remove (update/remove only
 * inherit the flipped findOne existence/isSystem read — never atomic
 * with it on the Prisma path either; the conflict-check and employee
 * count lookups inside them also stay Prisma). The permissions array
 * is authorization data: this path only returns it verbatim, exactly
 * as Prisma does — no sanitising/granting decision moves here.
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
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<AccessPresetRow | null> {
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
}
