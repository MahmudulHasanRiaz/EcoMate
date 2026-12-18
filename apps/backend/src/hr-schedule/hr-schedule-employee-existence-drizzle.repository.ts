import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet57-B backend residue — 'hr-schedule.employee-existence'
 * (flag OFF, fail-to-Prisma): HrScheduleService.ensureEmployee,
 * the existence gate left pinned Prisma when
 * 'hr-schedule.reads' (packet15-D) and 'hr-schedule.writes'
 * (packet17-F) converted getSchedule/getHistory/setSchedule
 * whole-op. One delegate site:
 * employee.findFirst({ where: { id: employeeId } }), called
 * standalone from the Prisma legs of getSchedule, setSchedule
 * and getHistory — in every case before (never inside) the
 * weeklyOff/employmentHistory reads or the Prisma
 * $transaction it gates, so no transaction is split across
 * pools. The NotFoundException('Employee not found') throw
 * stays single-sourced in the service and runs unchanged on
 * both paths; every leg it gates (schedule/history reads,
 * weeklyOff close/open, employment history) stays pinned
 * Prisma / 'hr-schedule.reads' / 'hr-schedule.writes' exactly
 * as before.
 *
 * Narrowing parity: the Prisma leg loads the full Employee
 * row, but all three callers discard the return value — only
 * existence is consumed. The SQL therefore selects only
 * `id`; no personal, salary, bank or identity column
 * (salary, bankAccountNo, nidNumber, dateOfBirth, addresses,
 * emergency-contact fields) is ever read on the Drizzle
 * path. `id` is the Employee PK and the explicit
 * tenant_id = $1 predicate + withTenant RLS scope it to the
 * caller's tenant exactly as the Prisma leg's RLS-only
 * scoping did; a missing or other-tenant row maps to null
 * and the service throws the identical 404 on both paths.
 * Pinned divergence: the SQL leg returns the narrowed { id }
 * shape instead of the full Prisma row — internal only,
 * discarded by every caller, never returned to a client;
 * the consumed existence outcome is byte-identical.
 *
 * REFUSED / still pinned Prisma: the employee existence
 * check folded into the 'hr-schedule.reads'/'hr-schedule.writes'
 * repository ops (those flags keep precedence — when either
 * is ON, ensureEmployee is not reached at all), and every
 * weeklyOff/employmentHistory leg.
 *
 * Context rule (hr-shifts.employee-existence pattern):
 * engage only with an ALS tenant context — the Prisma leg
 * predicates id only and relies on RLS. Context-less
 * callers stay Prisma, pinned. Enabled-but-unwired throws
 * before any existence decision is made from a fallback
 * read.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate + withTenant RLS, one shared
 * pool, read-only tx. Registry entry
 * 'hr-schedule.employee-existence' + env companions
 * (DRIZZLE_CLOSURE_HR_SCHEDULE_EMPLOYEE_EXISTENCE
 * (+_TENANTS), OFF) are coordinator-owned at packet57
 * integration; the ClosureKey cast goes away then.
 *
 * Golden: src/hr-schedule/__tests__/
 * packet57b-employee-existence.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'hr-schedule.employee-existence';

export function selectHrScheduleEmployeeExistence(
  flags: ClosureFlagsService | undefined,
  repository: HrScheduleEmployeeExistenceDrizzleRepository | undefined,
): {
  repository: HrScheduleEmployeeExistenceDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "hr-schedule.employee-existence" is enabled but ' +
        'DatabaseService is not wired into HrScheduleModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class HrScheduleEmployeeExistenceDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Id only — existence is the only consumed outcome. */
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
