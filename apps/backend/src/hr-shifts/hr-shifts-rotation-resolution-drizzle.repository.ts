import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import type { DerivableShift } from '../hr-attendance/attendance-derivation';

/**
 * Packet44-B — 'hr-shifts.rotation-resolution' (flag OFF,
 * fail-to-Prisma).
 *
 * Whole closures: ShiftService.getRotation + ShiftService.
 * resolveFor — the two legs pinned since packet7 (see
 * hr-shifts-drizzle.repository.ts header: getRotation was "not a
 * clean read closure" because its ensureEmployee check stayed
 * Prisma; resolveFor was left as an internal derivation read).
 * Both now convert whole-op, one read-only withTenant tx each:
 * getRotation folds the employee-existence check into the same
 * tx as the assignment list (employee deleted between check and
 * list can no longer split pools — the exact packet7 objection),
 * resolveFor folds assignment + preset into one join.
 * Standalone reads, no caller tx (resolveFor's Prisma leg already
 * ran on the bare client, never the caller's attendance tx), no
 * money/stock/secret/PII surface: Employee is probed by id only,
 * preset columns selected are exactly the DerivableShift /
 * rotation-summary fields the service already returns.
 *
 * Semantics preserved: getRotation returns only open rows
 * (effectiveTo IS NULL), one entry per weekday, sorted by
 * dayOfWeek; missing employee reported via null so the service
 * throws the identical 404. Duplicate open rows for one weekday
 * were unspecified on the Prisma path (findMany, no orderBy,
 * last-in-result wins in the byDay fold); SQL pins
 * (dayOfWeek, effectiveFrom, id) ASC so the latest-effective
 * open row wins deterministically — only orders rows Prisma
 * left unspecified. resolveFor keeps the effective-dated window
 * verbatim: effectiveFrom < day+1, effectiveTo null or > day
 * start, newest effectiveFrom wins ((employeeId, dayOfWeek,
 * effectiveFrom) is unique, so no tie exists; id DESC is a
 * belt-and-braces tiebreaker only). Bounds bind as
 * ($n::timestamptz AT TIME ZONE 'UTC') against the naive
 * TIMESTAMP(3) wall-time-as-UTC columns, exact on any host TZ.
 * One corrupt-row delta: an assignment whose preset belongs to
 * another tenant (DEC-29 class) is dropped by the tenant-
 * predicated join instead of surfacing through Prisma's
 * id-only include; flag OFF keeps today's behaviour.
 *
 * Context rule (tracking.settings-read pattern): engage only
 * with an ALS tenant context — the Prisma legs predicate ids
 * only and rely on RLS. Context-less callers stay Prisma,
 * pinned. Enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate on every table + RLS, one shared
 * pool via withTenant.
 *
 * Golden: src/hr-shifts/__tests__/
 * packet44b-rotation-resolution.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'hr-shifts.rotation-resolution' as ClosureKey;

type Tx = Pick<TenantTx, 'query'>;

export interface RotationRow {
  dayOfWeek: number;
  shift: { id: string; name: string; code: string };
}

export function selectHrShiftsRotationResolution(
  flags: ClosureFlagsService | undefined,
  repository: HrShiftsRotationResolutionDrizzleRepository | undefined,
): {
  repository: HrShiftsRotationResolutionDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "hr-shifts.rotation-resolution" is enabled but ' +
        'DatabaseService is not wired into HrShiftsModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export class HrShiftsRotationResolutionDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Null = employee not found (service throws the identical 404). */
  async getRotation(
    tenantId: string,
    employeeId: string,
  ): Promise<RotationRow[] | null> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const employees = await tx.query(
          `SELECT e.id FROM "Employee" e ` +
            `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
          [tenantId, employeeId],
        );
        if (employees.length === 0) return null;
        const rows = await tx.query(
          `SELECT a."dayOfWeek" AS "dayOfWeek", p.id AS "presetId", ` +
            `p.name AS "presetName", p.code AS "presetCode" ` +
            `FROM "ShiftAssignment" a ` +
            `JOIN "ShiftPreset" p ` +
            `ON p.id = a."shiftPresetId" AND p.tenant_id = $1 ` +
            `WHERE a.tenant_id = $1 AND a."employeeId" = $2 ` +
            `AND a."effectiveTo" IS NULL ` +
            `ORDER BY a."dayOfWeek" ASC, a."effectiveFrom" ASC, a.id ASC`,
          [tenantId, employeeId],
        );
        return (
          rows as Array<{
            dayOfWeek: number;
            presetId: string;
            presetName: string;
            presetCode: string;
          }>
        ).map((r) => ({
          dayOfWeek: r.dayOfWeek,
          shift: { id: r.presetId, name: r.presetName, code: r.presetCode },
        }));
      },
      READ_OPTIONS,
    );
  }

  async resolveFor(
    tenantId: string,
    employeeId: string,
    dayOfWeek: number,
    dayStart: Date,
    dayEndExclusive: Date,
  ): Promise<DerivableShift | null> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const rows = await tx.query(
          `SELECT p."startTime" AS "startTime", ` +
            `p."endTime" AS "endTime", ` +
            `p."graceMinutes" AS "graceMinutes", ` +
            `p."breakMinutes" AS "breakMinutes", ` +
            `p."standardMinutes" AS "standardMinutes", ` +
            `p.overnight AS overnight ` +
            `FROM "ShiftAssignment" a ` +
            `JOIN "ShiftPreset" p ` +
            `ON p.id = a."shiftPresetId" AND p.tenant_id = $1 ` +
            `WHERE a.tenant_id = $1 AND a."employeeId" = $2 ` +
            `AND a."dayOfWeek" = $3 ` +
            `AND a."effectiveFrom" < ($4::timestamptz AT TIME ZONE 'UTC') ` +
            `AND (a."effectiveTo" IS NULL ` +
            `OR a."effectiveTo" > ($5::timestamptz AT TIME ZONE 'UTC')) ` +
            `ORDER BY a."effectiveFrom" DESC, a.id DESC LIMIT 1`,
          [
            tenantId,
            employeeId,
            dayOfWeek,
            dayEndExclusive.toISOString(),
            dayStart.toISOString(),
          ],
        );
        if (rows.length === 0) return null;
        const r = rows[0];
        return {
          startTime: r.startTime as string,
          endTime: r.endTime as string,
          graceMinutes: r.graceMinutes as number,
          breakMinutes: r.breakMinutes as number,
          standardMinutes: r.standardMinutes as number,
          overnight: r.overnight as boolean,
        };
      },
      READ_OPTIONS,
    );
  }
}
