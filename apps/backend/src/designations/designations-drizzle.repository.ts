import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import type { DesignationRow } from '../database/schema/designation';

/**
 * Drizzle path for designations (dual-path flag-off, departments /
 * blocked-entries pattern). Reads: 'designations.reads'. Writes
 * (packet16-J): 'designations.writes' — create/update/remove, each
 * ONE read-write withTenant tx folding the Prisma path's
 * findFirst/count pre-checks into the same transaction as the write
 * (the Prisma legs were separate statements; folding only removes
 * the check/write race window, outcomes/messages unchanged).
 * No money/stock/exactly-once/external-in-tx surface in this module.
 *
 * Write semantics matched to Prisma:
 * - id generated in app code (Prisma @default(uuid()) is client-side,
 *   no DB default); createdAt = updatedAt = (now() AT TIME ZONE
 *   'UTC') on insert (now() is the tx timestamp), updatedAt bumped
 *   explicitly on update (Prisma @updatedAt is client-side, no
 *   trigger installed yet) — including empty-data updates.
 * - undefined update fields are stripped (Prisma ignores them);
 *   explicit null binds as NULL and surfaces the NOT NULL violation,
 *   as Prisma validation rejected it.
 * - Unique races (tenant_id,name)/(tenant_id,slug): pg 23505 is
 *   rethrown carrying Prisma code 'P2002' so the service's existing
 *   catch maps it to the same 409. Missing/other-tenant id on
 *   update/remove throws code 'P2025' (Prisma update/delete shape);
 *   the service maps it to its NotFoundException, matching the
 *   findOne pre-check outcome on the Prisma path.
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
 * fallback to Prisma on a Drizzle error — flipping the closure flag
 * off is the rollback. Selection lives in DesignationsService via
 * ClosureFlagsService; this repository is flag-agnostic.
 */

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 */
const DESIGNATION_COLUMNS = [
  'd.tenant_id AS "tenantId"',
  'd.id',
  'd.name',
  'd.slug',
  'd.level',
  'd."isActive"',
  `(d."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(d."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** Prisma-shaped coded error (P2002/P2025 parity, see header). */
function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & {
    code: string;
    cause?: unknown;
  };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** pg unique-violation -> Prisma P2002; anything else rethrows raw. */
function rethrowUniqueAsP2002(err: unknown): never {
  if ((err as { code?: string })?.code === '23505') {
    throw codedError(
      'P2002',
      'Unique constraint failed (Designation tenant/name or tenant/slug)',
      err,
    );
  }
  throw err;
}

export interface CreateDesignationInput {
  name: string;
  slug: string;
  level: number;
}

export interface UpdateDesignationInput {
  name?: string;
  slug?: string;
  level?: number;
  isActive?: boolean;
}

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
    private readonly database: Pick<
      DatabaseService,
      'withTenant' | 'readTenantPipelined'
    >,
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
    // Pipelined: BEGIN/GUC/SELECT/COMMIT queued in one tick, server
    // executes in order (RLS GUC set before SELECT). See
    // DatabaseService.readTenantPipelined safety argument.
    const rows = await this.database.readTenantPipelined(tenantId, {
      text:
        `SELECT ${DESIGNATION_COLUMNS} FROM "Designation" d ` +
        `WHERE d.tenant_id = $1 ` +
        `ORDER BY d.level ASC, d.id ASC`,
      params: [tenantId],
      preparedName: 'designations_find_all_v1',
    });
    return rows.map(mapDesignationRow);
  }

  /** Single row by id within the tenant, or null (service throws 404). */
  async findOne(tenantId: string, id: string): Promise<DesignationRow | null> {
    const rows = await this.database.readTenantPipelined(tenantId, {
      text:
        `SELECT ${DESIGNATION_COLUMNS} FROM "Designation" d ` +
        `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
      params: [tenantId, id],
      preparedName: 'designations_find_one_v1',
    });
    return rows.length > 0 ? mapDesignationRow(rows[0]) : null;
  }

  /**
   * create leg: name pre-check + INSERT in one tx. Same-name row in
   * this tenant -> the service's ConflictException message; a slug
   * collision (names differing only in case) or a concurrent create
   * surfaces as P2002 from the unique index, exactly the Prisma race
   * the service already converts to the same 409.
   */
  async create(
    tenantId: string,
    input: CreateDesignationInput,
  ): Promise<DesignationRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT d.id FROM "Designation" d ` +
            `WHERE d.tenant_id = $1 AND d.name = $2 LIMIT 1`,
          [tenantId, input.name],
        );
        if (existing.length > 0) {
          throw new ConflictException('Designation name already exists');
        }
        try {
          const rows = await tx.query(
            `INSERT INTO "Designation" AS d ` +
              `(tenant_id, id, name, slug, level, "isActive", ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, true, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${DESIGNATION_COLUMNS}`,
            [tenantId, randomUUID(), input.name, input.slug, input.level],
          );
          return mapDesignationRow(rows[0]);
        } catch (err) {
          rethrowUniqueAsP2002(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * update leg: existence (P2025) -> name-conflict -> UPDATE ...
   * RETURNING (0 rows = concurrent delete -> P2025), one tx, in the
   * Prisma path's check order. Only provided (non-undefined) fields
   * are SET; updatedAt always bumps.
   */
  async update(
    tenantId: string,
    id: string,
    input: UpdateDesignationInput,
  ): Promise<DesignationRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT d.id FROM "Designation" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError('P2025', 'Record to update not found (Designation)');
        }
        if (input.name) {
          const existing = await tx.query(
            `SELECT d.id FROM "Designation" d ` +
              `WHERE d.tenant_id = $1 AND d.name = $2 LIMIT 1`,
            [tenantId, input.name],
          );
          if (existing.length > 0 && existing[0].id !== id) {
            throw new ConflictException('Designation name already exists');
          }
        }
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const fields: Array<[keyof UpdateDesignationInput, string]> = [
          ['name', 'name'],
          ['slug', 'slug'],
          ['level', 'level'],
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
            `UPDATE "Designation" AS d SET ${sets.join(', ')} ` +
              `WHERE d.tenant_id = $1 AND d.id = $2 ` +
              `RETURNING ${DESIGNATION_COLUMNS}`,
            params,
          );
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to update not found (Designation)',
            );
          }
          return mapDesignationRow(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowUniqueAsP2002(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * remove leg: existence (P2025) -> employee count (tenant-scoped,
   * as RLS scoped the Prisma count) -> DELETE ... RETURNING id
   * (0 rows -> P2025), one tx. JobPosting.designationId SET NULLs
   * via FK, as on the Prisma path.
   */
  async remove(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT d.id FROM "Designation" d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError('P2025', 'Record to delete not found (Designation)');
        }
        const counts = await tx.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM "Employee" e ` +
            `WHERE e.tenant_id = $1 AND e."designationId" = $2`,
          [tenantId, id],
        );
        if (counts[0].count > 0) {
          throw new ConflictException(
            'Cannot delete designation assigned to employees',
          );
        }
        const rows = await tx.query(
          `DELETE FROM "Designation" AS d ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 RETURNING d.id`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to delete not found (Designation)');
        }
      },
      WRITE_OPTIONS,
    );
  }
}
