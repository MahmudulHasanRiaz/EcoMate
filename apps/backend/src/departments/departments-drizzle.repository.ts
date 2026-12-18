import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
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
 *
 * Writes (packet18a, 'departments.writes', categories pattern):
 * create/update/remove, each ONE read-write withTenant tx folding
 * the Prisma path's name-duplicate / existence / employee-count
 * pre-checks into the same transaction as the write. 23505 -> coded
 * P2002 (service maps to its Conflict, as on the Prisma path),
 * 23503 (e.g. JobPosting FK on delete) -> coded P2003 raw, missing/
 * other-tenant update/remove -> P2025 (service maps to NotFound).
 * id app-generated; createdAt=updatedAt=(now() AT TIME ZONE 'UTC')
 * on insert; updatedAt bumped on update incl. empty-data;
 * undefined fields stripped, explicit null binds NULL.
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

const DEPARTMENT_COLUMNS_D = [
  'd.tenant_id AS "tenantId"',
  'd.id',
  'd.name',
  'd.slug',
  'd.description',
  'd."isActive"',
  `(d."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(d."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025') throw err;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (Department)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (Department)', err);
  }
  throw err;
}

export interface CreateDepartmentInput {
  name: string;
  slug: string;
  description?: string | null;
  isActive: boolean;
}
export interface UpdateDepartmentInput {
  name?: string;
  slug?: string;
  description?: string | null;
  isActive?: boolean;
}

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
    private readonly database: Pick<
      DatabaseService,
      'withTenant' | 'readTenantPipelined'
    >,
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

        // count(*) OVER () rides the rows query (G3: one round trip).
        // Window count is pre-LIMIT, so total is exact on any non-empty
        // page. ::text pins bigint wire type; Number() restores the JS
        // number Prisma's count returns (exact to 2^53).
        const rows = await tx.query(
          `SELECT ${DEPARTMENT_COLUMNS}, count(*) OVER ()::text AS "totalCount" ` +
            `FROM "Department" ` +
            `WHERE ${whereSql} ` +
            `ORDER BY "createdAt" DESC, id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );
        if (rows.length > 0) {
          return {
            data: rows.map(mapDepartmentRow),
            total: Number(rows[0].totalCount ?? 0),
          };
        }
        // Empty page: total is 0 OR the offset ran past the end —
        // indistinguishable from the window alone, so count for real.
        const countRows = await tx.query<{ total: string }>(
          `SELECT count(*)::text AS total FROM "Department" WHERE ${whereSql}`,
          params,
        );
        return { data: [], total: Number(countRows[0]?.total ?? 0) };
      },
      READ_OPTIONS,
    );
  }

  /** Single row by id within the tenant, or null (service throws 404). */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<DepartmentRow | null> {
    // Pipelined single-query read (findAll stays sequential: its
    // empty-page count fallback depends on the first result).
    const rows = await this.database.readTenantPipelined(tenantId, {
      text:
        `SELECT ${DEPARTMENT_COLUMNS} FROM "Department" ` +
        `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
      params: [tenantId, id],
      preparedName: 'departments_find_one_v1',
    });
    return rows.length > 0 ? mapDepartmentRow(rows[0]) : null;
  }

  /** create leg: name pre-check + INSERT, one tx. */
  async create(
    tenantId: string,
    input: CreateDepartmentInput,
  ): Promise<DepartmentRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT d.id FROM "Department" d ` +
            `WHERE d.tenant_id = $1 AND d.name = $2 LIMIT 1`,
          [tenantId, input.name],
        );
        if (existing.length > 0) {
          throw new ConflictException('Department name already exists');
        }
        try {
          const rows = await tx.query(
            `INSERT INTO "Department" AS d ` +
              `(tenant_id, id, name, slug, description, "isActive", ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${DEPARTMENT_COLUMNS_D}`,
            [
              tenantId,
              randomUUID(),
              input.name,
              input.slug,
              input.description ?? null,
              input.isActive,
            ],
          );
          return mapDepartmentRow(rows[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * update leg: existence (P2025) -> name-duplicate check (other
   * row only, Prisma order) -> UPDATE ... RETURNING, one tx.
   */
  async update(
    tenantId: string,
    id: string,
    input: UpdateDepartmentInput,
  ): Promise<DepartmentRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT d.id FROM "Department" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError('P2025', 'Record to update not found (Department)');
        }
        if (input.name) {
          const existing = await tx.query(
            `SELECT d.id FROM "Department" d ` +
              `WHERE d.tenant_id = $1 AND d.name = $2 LIMIT 1`,
            [tenantId, input.name],
          );
          if (existing.length > 0 && existing[0].id !== id) {
            throw new ConflictException('Department name already exists');
          }
        }
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const fields: Array<[keyof UpdateDepartmentInput, string]> = [
          ['name', 'name'],
          ['slug', 'slug'],
          ['description', 'description'],
          ['isActive', '"isActive"'],
        ];
        for (const [key, column] of fields) {
          if (input[key] !== undefined) {
            params.push(input[key]);
            sets.push(`${column} = $${params.length}`);
          }
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "Department" AS d SET ${sets.join(', ')} ` +
              `WHERE d.tenant_id = $1 AND d.id = $2 ` +
              `RETURNING ${DEPARTMENT_COLUMNS_D}`,
            params,
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to update not found (Department)');
          }
          return mapDepartmentRow(rows[0]);
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * remove leg: existence (P2025) -> employee-count guard ->
   * DELETE, one tx. JobPosting FK (restrict) surfaces as P2003
   * raw, exactly as the Prisma delete surfaced it.
   */
  async remove(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT d.id FROM "Department" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError('P2025', 'Record to delete not found (Department)');
        }
        const counts = await tx.query(
          `SELECT count(*)::text AS total FROM "Employee" e ` +
            `WHERE e.tenant_id = $1 AND e."departmentId" = $2`,
          [tenantId, id],
        );
        if (Number(counts[0]?.total ?? 0) > 0) {
          throw new ConflictException('Department is assigned to employees');
        }
        try {
          const rows = await tx.query(
            `DELETE FROM "Department" AS d ` +
              `WHERE d.tenant_id = $1 AND d.id = $2 RETURNING d.id`,
            [tenantId, id],
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to delete not found (Department)');
          }
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}
