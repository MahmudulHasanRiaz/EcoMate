import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet53-B backend residue — 'employees.attendance-method-gate'
 * (flag OFF, fail-to-Prisma): EmployeesService.
 * validateAttendanceMethod, the sibling AttendanceSettings
 * mode lookup packet51-B named as a separate closure
 * ("the sibling AttendanceSettings sites outside this
 * service (attendance-devices settings read/update,
 * employees mode lookup) — separate closures if ever",
 * hr-attendance-settings-mode header). One delegate site:
 * attendanceSettings.findFirst({ where: { id: 'global' } }),
 * called standalone pre-write from create() and update()
 * (outside any caller tx on the Prisma path, so no
 * transaction is split across pools). The gate derivation
 * (mode ?? 'APP', APP/MACHINE incompatibility ->
 * BadRequestException with the identical messages) stays
 * single-sourced in the service and runs unchanged on both
 * paths; the write paths it gates (employee create/update,
 * central-auth legs, counter tx) stay pinned Prisma /
 * 'employees.writes' exactly as before.
 *
 * Narrowing (flag-ON only, stricter than Prisma): selects
 * only `mode` — Prisma loads the full row incl.
 * updatedById/timestamps, which validateAttendanceMethod
 * never reads. (tenant_id, id) is the composite PK and
 * id='global' is per-tenant, so the lookup is
 * deterministic; a missing row maps to null and the
 * service applies the identical 'APP' default on both
 * paths. No secret/money/stock surface: mode is the
 * AttendanceModeSetting enum label (APP/MACHINE/BOTH),
 * returned verbatim, never recomputed. Method absent
 * (undefined) short-circuits in the service before either
 * path reads — unchanged.
 *
 * REFUSED / still pinned Prisma: create/update bodies and
 * every other write-internal read (existing-employee,
 * department/designation/preset/manager existence,
 * resolveDefaultPresetId, bank-account legs); the
 * attendance-devices AttendanceSettings sites stay their
 * own closure if ever.
 *
 * Context rule (settings-mode pattern): engage only with
 * an ALS tenant context — the Prisma leg predicates id
 * only and relies on RLS. Context-less callers stay
 * Prisma, pinned. Enabled-but-unwired throws before any
 * gate decision is made from a fallback read.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate + withTenant RLS, one shared
 * pool, read-only tx. Registry entry here (packet53);
 * DRIZZLE_CLOSURE_EMPLOYEES_ATTENDANCE_METHOD_GATE
 * (+_TENANTS) companions OFF on all four surfaces are
 * coordinator-owned, NOT edited here.
 *
 * Golden: src/employees/__tests__/
 * packet53b-attendance-method-gate.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'employees.attendance-method-gate';

export type AttendanceSettingsMode = 'APP' | 'MACHINE' | 'BOTH';

export function selectEmployeesAttendanceMethodGate(
  flags: ClosureFlagsService | undefined,
  repository: EmployeesAttendanceMethodGateDrizzleRepository | undefined,
): {
  repository: EmployeesAttendanceMethodGateDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "employees.attendance-method-gate" is enabled but ' +
        'DatabaseService is not wired into EmployeesModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class EmployeesAttendanceMethodGateDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Mode only; updatedById/timestamps never selected. */
  async findMode(
    tenantId: string,
  ): Promise<{ mode: AttendanceSettingsMode } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT mode FROM "AttendanceSettings" ` +
            `WHERE tenant_id = $1 AND id = $2 ` +
            `LIMIT 1`,
          [tenantId, 'global'],
        );
        return rows.length === 0
          ? null
          : { mode: rows[0].mode as AttendanceSettingsMode };
      },
      READ_OPTIONS,
    );
  }
}
