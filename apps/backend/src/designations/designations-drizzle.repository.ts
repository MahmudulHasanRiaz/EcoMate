import type { DatabaseService } from '../database/database.service';
import type { DesignationRow } from '../database/schema/designation';

/**
 * Drizzle read path for designations (T2-prep, dual-path flag-off,
 * departments pattern).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the two shape traps
 * in this table: the tenant_id -> tenantId alias and TIMESTAMP(3)
 * without time zone, which pg would otherwise parse in the process
 * time zone. `AT TIME ZONE 'UTC'` reproduces Prisma's reading (wall
 * time as UTC) as a timestamptz instant on any host TZ. The pgTable in
 * database/schema/designation.ts remains the typed schema description;
 * DesignationRow is its $inferSelect, so this file cannot drift from
 * it without a type error.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "Designation") AND every query carries an explicit tenant_id = $1
 * predicate. The tenantId argument must come from requireTenantId()
 * (validated request context), never from request input.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'designations.reads' closure flag off is the rollback. Selection
 * lives in DesignationsService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 */
const DESIGNATION_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  'name',
  'slug',
  'level',
  '"isActive"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma Designation row shape. */
export function mapDesignationRow(
  row: Record<string, unknown>,
): DesignationRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    level: row.level as number,
    isActive: row.isActive as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export class DesignationsDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /**
   * Full list in one read-only tenant transaction. Mirrors the Prisma
   * findAll exactly: no filter, no pagination/meta (the service
   * returns the bare array), level asc. One deliberate deviation:
   * `id ASC` tiebreaker (skill: every list ordering gets a unique
   * tiebreaker) — it only orders rows whose level ties, where
   * Prisma's order is unspecified.
   */
  async findAll(tenantId: string): Promise<DesignationRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${DESIGNATION_COLUMNS} FROM "Designation" ` +
            `WHERE tenant_id = $1 ` +
            `ORDER BY level ASC, id ASC`,
          [tenantId],
        );
        return rows.map(mapDesignationRow);
      },
      { accessMode: 'read-only', operationClass: 'read' },
    );
  }

  /** Single row by id within the tenant, or null (service throws 404). */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<DesignationRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${DESIGNATION_COLUMNS} FROM "Designation" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapDesignationRow(rows[0]) : null;
      },
      { accessMode: 'read-only', operationClass: 'read' },
    );
  }
}
