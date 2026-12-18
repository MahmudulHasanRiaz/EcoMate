import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet55-B backend residue — 'hr-shifts.employee-existence'
 * (flag OFF, fail-to-Prisma): ShiftService.ensureEmployee,
 * the id-only existence gate left pinned Prisma when
 * 'hr-shifts.rotation-resolution' (packet44-B) converted
 * getRotation/resolveFor whole-op. One delegate site:
 * employee.findFirst({ where: { id }, select: { id: true } }),
 * called standalone pre-read/pre-write from the Prisma legs
 * of getRotation, setRotationDay, clearRotationDay and
 * bulkSetRotation — in every case before (never inside) the
 * Prisma $transaction / assignment reads it gates, so no
 * transaction is split across pools. The
 * NotFoundException('Employee not found') throw stays
 * single-sourced in the service and runs unchanged on both
 * paths; every leg it gates (rotation list, preset
 * existence/active checks, assignment close/open, employment
 * history) stays pinned Prisma / 'hr-shifts.writes' /
 * 'hr-shifts.rotation-resolution' exactly as before.
 *
 * Exact narrowing parity: Prisma already selects only `id`,
 * so the SQL selects only `id` — no personal, salary, bank
 * or identity column is ever read on either path. `id` is
 * the Employee PK and the explicit tenant_id = $1 predicate
 * + withTenant RLS scope it to the caller's tenant exactly
 * as the Prisma leg's RLS-only scoping did; a missing or
 * other-tenant row maps to null and the service throws the
 * identical 404 on both paths. The returned { id } shape is
 * byte-identical to the Prisma select shape.
 *
 * REFUSED / still pinned Prisma: preset existence/active
 * reads in setRotationDay/bulkSetRotation and every
 * assignment/history leg inside the Prisma transactions.
 *
 * Context rule (employees.employee-existence pattern):
 * engage only with an ALS tenant context — the Prisma leg
 * predicates id only and relies on RLS. Context-less
 * callers stay Prisma, pinned. Enabled-but-unwired throws
 * before any existence decision is made from a fallback
 * read.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate + withTenant RLS, one shared
 * pool, read-only tx. Registry entry
 * 'hr-shifts.employee-existence' + env companions
 * (DRIZZLE_CLOSURE_HR_SHIFTS_EMPLOYEE_EXISTENCE (+_TENANTS),
 * OFF) are coordinator-owned at packet55 integration; the
 * ClosureKey cast goes away then.
 *
 * Golden: src/hr-shifts/__tests__/
 * packet55b-employee-existence.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY: ClosureKey = 'hr-shifts.employee-existence';

export function selectHrShiftsEmployeeExistence(
  flags: ClosureFlagsService | undefined,
  repository: HrShiftsEmployeeExistenceDrizzleRepository | undefined,
): {
  repository: HrShiftsEmployeeExistenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "hr-shifts.employee-existence" is enabled but ' +
        'DatabaseService is not wired into HrShiftsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class HrShiftsEmployeeExistenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Id only, mirroring the Prisma select { id: true } shape. */
  async findEmployeeId(
    tenantId: string,
    id: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT id FROM "Employee" ` +
            `WHERE tenant_id = $1 AND id = $2 ` +
            `LIMIT 1`,
          [tenantId, id],
        );
        return rows.length === 0 ? null : { id: rows[0].id as string };
      },
      READ_OPTIONS,
    );
  }
}
