import type { DatabaseService } from '../database/database.service';
import type { DepartmentRow } from '../database/schema/department';

/**
 * Drizzle read path for departments (T1 pilot read flip, dual-path).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the two shape traps
 * in this table: the tenant_id -> tenantId alias and TIMESTAMP(3)
 * without time zone, which pg would otherwise parse in the process
 * time zone. `AT TIME ZONE 'UTC'` reproduces Prisma's reading (wall
 * time as UTC) as a timestamptz instant on any host TZ. The pgTable in
 * database/schema/department.ts remains the typed schema description;
 * DepartmentRow is its $inferSelect, so this file cannot drift from it
 * without a type error.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "Department") AND every query carries an explicit tenant_id = $1
 * predicate. The tenantId argument must come from requireTenantId()
 * (validated request context), never from request input.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'departments.reads' closure flag off is the rollback. Selection
 * lives in DepartmentsService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 */
const DEPARTMENT_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  'name',
  'slug',
  'description',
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

/** Map one raw tx.query row to the exact Prisma Department row shape. */
export function mapDepartmentRow(
  row: Record<string, unknown>,
): DepartmentRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    description: row.description as string | null,
    isActive: row.isActive as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export class DepartmentsDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /**
   * List + count in one read-only tenant transaction. Mirrors the
   * Prisma findAll: optional isActive filter, createdAt desc, page
   * offset. One deliberate deviation: `id DESC` tiebreaker (skill:
   * every list ordering gets a unique tiebreaker) — it only orders
   * rows whose createdAt ties, where Prisma's order is unspecified.
   * page/perPage arrive already clamped by the service, exactly as on
   * the Prisma path (perPage clamped 1..100, page unclamped).
   */
  async findAll(
    tenantId: string,
    page: number,
    perPage: number,
    isActive?: boolean,
  ): Promise<{ data: DepartmentRow[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['tenant_id = $1'];
        if (isActive !== undefined) {
          params.push(isActive);
          where.push(`"isActive" = $${params.length}`);
        }
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          `SELECT ${DEPARTMENT_COLUMNS} FROM "Department" ` +
            `WHERE ${whereSql} ` +
            `ORDER BY "createdAt" DESC, id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );
        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to 2^53,
        // far beyond any department count).
        const countRows = await tx.query<{ total: string }>(
          `SELECT count(*)::text AS total FROM "Department" WHERE ${whereSql}`,
          params,
        );

        return {
          data: rows.map(mapDepartmentRow),
          total: Number(countRows[0]?.total ?? 0),
        };
      },
      { accessMode: 'read-only', operationClass: 'read' },
    );
  }

  /** Single row by id within the tenant, or null (service throws 404). */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<DepartmentRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${DEPARTMENT_COLUMNS} FROM "Department" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapDepartmentRow(rows[0]) : null;
      },
      { accessMode: 'read-only', operationClass: 'read' },
    );
  }
}
