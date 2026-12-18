import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet51-B backend residue — 'hr-attendance.settings-mode'
 * (flag OFF, fail-to-Prisma; registry + env/shadow companions
 * coordinator-owned, NOT edited here — the ClosureKey cast
 * goes away at integration, packet48-B pattern; unknown key
 * fails to Prisma until registered).
 *
 * Whole closure: HrAttendanceService.getSettings, the single
 * AttendanceSettings mode lookup pinned since packet8
 * ("getSettings/effectiveMethod/getDayState: reads, but they
 * gate the write paths", hr-attendance-drizzle.repository
 * header; packet46-B/47-B/48-B converted dailyOverview/
 * report/history and left this leg pinned). This converts
 * getSettings ONLY: effectiveMethod/enforceMachinePath
 * derivation stays single-sourced in the service and runs
 * unchanged on both paths, and the write paths it gates
 * (runDayTx state machine, exactly-once punches) stay
 * pinned Prisma — the mode read was always a standalone
 * pre-write query outside any caller tx on the Prisma path,
 * so no transaction is split across pools.
 *
 * Narrowing (flag-ON only, stricter than Prisma): selects
 * only `mode` — Prisma loads the full row incl.
 * updatedById/timestamps, which getSettings never reads
 * (it returns { mode: settings?.mode ?? 'APP' }).
 * (tenant_id, id) is the composite PK and id='global' is
 * per-tenant, so the lookup is deterministic; a missing
 * row maps to null and the service applies the identical
 * 'APP' default on both paths. No secret/money/stock
 * surface: mode is the AttendanceModeSetting enum label
 * (APP/MACHINE/BOTH), returned verbatim, never recomputed.
 *
 * REFUSED / still pinned Prisma: runDayTx state machine
 * (getDayState converted packet52-B as
 * 'hr-attendance.day-state'),
 * and the sibling AttendanceSettings sites outside this
 * service (attendance-devices settings read/update,
 * employees mode lookup) — separate closures if ever.
 *
 * Context rule (hr-attendance.history pattern): engage
 * only with an ALS tenant context — the Prisma leg
 * predicates id only and relies on RLS. Context-less
 * callers stay Prisma, pinned. Enabled-but-unwired throws
 * before any gate decision is made from a fallback read.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate + withTenant RLS, one shared
 * pool, read-only tx.
 *
 * Golden: src/hr-attendance/__tests__/
 * packet51b-settings-mode.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'hr-attendance.settings-mode';

export type AttendanceSettingsMode = 'APP' | 'MACHINE' | 'BOTH';

export function selectHrAttendanceSettingsMode(
  flags: ClosureFlagsService | undefined,
  repository: HrAttendanceSettingsModeDrizzleRepository | undefined,
): {
  repository: HrAttendanceSettingsModeDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "hr-attendance.settings-mode" is enabled but ' +
        'DatabaseService is not wired into HrAttendanceModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class HrAttendanceSettingsModeDrizzleRepository {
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
