import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet47-B — 'hr-attendance.report' (flag OFF, fail-to-Prisma;
 * registry + env/shadow companions coordinator-owned, NOT edited
 * here — the ClosureKey cast goes away at integration, packet45-B
 * pattern).
 *
 * Whole closure: HrAttendanceService.report — the per-employee
 * range rollup pinned since packet8 ("report (overtime/late
 * rollup over days + leave + weekly-offs, payroll-adjacent) stays
 * Prisma until its own closure", hr-attendance-drizzle.repository
 * header; packet46-B converted dailyOverview the same way). This
 * converts report ONLY, whole-op, one read-only withTenant tx
 * folding the four Prisma legs (loadEmployee existence, days +
 * sessions include, approved leaves, weekly-offs; Prisma ran them
 * as pooled autocommit queries — one snapshot can only be more
 * consistent, the rollup can no longer split across a concurrent
 * punch/leave approval). The JS rollup itself is single-sourced
 * in the service and runs unchanged on both paths; only the raw
 * legs move. Standalone read, no caller tx, no money/stock/
 * secret/PII surface: only status labels, INTEGER minute columns
 * and dates are selected, copied verbatim, never recomputed.
 * Sessions collapse to hasSessions/hasOpenSession booleans — the
 * only two facts the rollup reads (sessions.length > 0,
 * missingCheckoutOf); breaks were included by Prisma but never
 * read by report, so they are not selected here.
 *
 * Semantics preserved: missing/other-tenant employee -> null ->
 * the service throws the identical NotFoundException, and the
 * existence leg runs BEFORE the range resolves (resolveRange
 * callback inside the tx, discounts-writes callback precedent),
 * so missing-employee + invalid-date still 404s before the
 * BadRequest, exactly as the Prisma order (loadEmployee first).
 * Day bounds bind 'YYYY-MM-DD' ::date against the @db.Date
 * column; leave/weekly-off bounds are TIMESTAMP(3) naive-UTC, so
 * they bind ($n::timestamptz AT TIME ZONE 'UTC') and return
 * AT TIME ZONE 'UTC' (hr-leave.balances-calendar precedent) —
 * sub-day stored times compare/expand exactly as Prisma's Date
 * filters and the service's cursor loop do. Day order date ASC
 * + id tiebreaker (unique [employeeId, date] makes ties
 * impossible in practice; Prisma left them unspecified).
 * Leave/weekly-off order was unspecified under Prisma and the
 * rollup folds them into sets; startDate/effectiveFrom + id
 * tiebreakers only order what Prisma left unspecified.
 * Every table/join is tenant-predicated: a corrupt cross-tenant
 * FK row (DEC-29 class — e.g. a session of another tenant on
 * this day) is excluded instead of surfacing through Prisma's
 * id-only relation filter; flag OFF keeps today's behaviour.
 *
 * REFUSED / still pinned Prisma: getSettings/effectiveMethod/
 * getDayState (write gates + shift metrics), runDayTx state
 * machine (exactly-once punches). history (unbounded nested)
 * converted packet48-B as 'hr-attendance.history'.
 *
 * Context rule (hr-attendance.daily-overview pattern): engage
 * only with an ALS tenant context — the Prisma legs predicate
 * employeeId/date only and rely on RLS. Context-less callers
 * stay Prisma, pinned. Enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate on every table + RLS, one shared
 * pool via withTenant.
 *
 * Golden: src/hr-attendance/__tests__/
 * packet47b-report.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'hr-attendance.report';

type Tx = Pick<TenantTx, 'query'>;

export interface ReportDayData {
  date: Date;
  status: string;
  workedMinutes: number | null;
  breakMinutes: number | null;
  scheduledMinutes: number | null;
  overtimeMinutes: number | null;
  lateMinutes: number | null;
  earlyLeaveMinutes: number | null;
  outsideShift: boolean;
  hasSessions: boolean;
  hasOpenSession: boolean;
}

export interface ReportData {
  days: ReportDayData[];
  leaves: { startDate: Date; endDate: Date }[];
  weeklyOffs: {
    dayOfWeek: number;
    effectiveFrom: Date;
    effectiveTo: Date | null;
  }[];
}

export function selectHrAttendanceReport(
  flags: ClosureFlagsService | undefined,
  repository: HrAttendanceReportDrizzleRepository | undefined,
): {
  repository: HrAttendanceReportDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "hr-attendance.report" is enabled but ' +
        'DatabaseService is not wired into HrAttendanceModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

/** Bind a stored-convention Date as its 'YYYY-MM-DD' day for ::date. */
function dayParam(value: Date): string {
  return value.toISOString().slice(0, 10);
}

const toDate = (v: unknown): Date =>
  v instanceof Date ? v : new Date(v as string);
const toNullableDate = (v: unknown): Date | null =>
  v === null || v === undefined ? null : toDate(v);

export class HrAttendanceReportDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Raw report legs in one read-only tx, or null when the
   * employee does not exist in this tenant. resolveRange runs
   * after the existence leg (see header: 404-before-BadRequest
   * order parity); a throw from it rolls the read tx back.
   */
  async reportData(
    tenantId: string,
    employeeId: string,
    resolveRange: () => { fromDate: Date; toDate: Date },
  ): Promise<ReportData | null> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const employeeRows = await tx.query(
          `SELECT 1 AS ok FROM "Employee" e ` +
            `WHERE e.tenant_id = $1 AND e.id = $2`,
          [tenantId, employeeId],
        );
        if (employeeRows.length === 0) return null;

        const { fromDate, toDate: rangeTo } = resolveRange();
        const fromDay = dayParam(fromDate);
        const toDay = dayParam(rangeTo);
        const fromIso = fromDate.toISOString();
        const toIso = rangeTo.toISOString();

        const dayRows = await tx.query(
          `SELECT d.date::text AS date, d.status::text AS status, ` +
            `d."workedMinutes", d."breakMinutes", ` +
            `d."scheduledMinutes", d."overtimeMinutes", ` +
            `d."lateMinutes", d."earlyLeaveMinutes", ` +
            `d."outsideShift", ` +
            `(count(s.id) > 0) AS "hasSessions", ` +
            `COALESCE(bool_or(s.id IS NOT NULL ` +
            `AND s."checkOutAt" IS NULL), false) AS "hasOpenSession" ` +
            `FROM "AttendanceDay" d ` +
            `LEFT JOIN "AttendanceSession" s ` +
            `ON s."dayId" = d.id AND s.tenant_id = $1 ` +
            `WHERE d.tenant_id = $1 AND d."employeeId" = $2 ` +
            `AND d.date >= $3::date AND d.date <= $4::date ` +
            `GROUP BY d.id ` +
            `ORDER BY d.date ASC, d.id ASC`,
          [tenantId, employeeId, fromDay, toDay],
        );
        const leaveRows = await tx.query(
          `SELECT (l."startDate" AT TIME ZONE 'UTC') AS "startDate", ` +
            `(l."endDate" AT TIME ZONE 'UTC') AS "endDate" ` +
            `FROM "LeaveRequest" l ` +
            `WHERE l.tenant_id = $1 AND l."employeeId" = $2 ` +
            `AND l.status = $5::"LeaveStatus" ` +
            `AND l."startDate" <= ($4::timestamptz AT TIME ZONE 'UTC') ` +
            `AND l."endDate" >= ($3::timestamptz AT TIME ZONE 'UTC') ` +
            `ORDER BY l."startDate" ASC, l.id ASC`,
          [tenantId, employeeId, fromIso, toIso, 'approved'],
        );
        const weeklyOffRows = await tx.query(
          `SELECT w."dayOfWeek", ` +
            `(w."effectiveFrom" AT TIME ZONE 'UTC') AS "effectiveFrom", ` +
            `(w."effectiveTo" AT TIME ZONE 'UTC') AS "effectiveTo" ` +
            `FROM "WeeklyOff" w ` +
            `WHERE w.tenant_id = $1 AND w."employeeId" = $2 ` +
            `AND w."effectiveFrom" <= ($4::timestamptz AT TIME ZONE 'UTC') ` +
            `AND (w."effectiveTo" IS NULL ` +
            `OR w."effectiveTo" >= ($3::timestamptz AT TIME ZONE 'UTC')) ` +
            `ORDER BY w."effectiveFrom" ASC, w.id ASC`,
          [tenantId, employeeId, fromIso, toIso],
        );

        return {
          days: (dayRows as Array<Record<string, unknown>>).map((row) => ({
            // @db.Date ::text -> the UTC-midnight Date Prisma returns.
            date: new Date(`${row.date as string}T00:00:00.000Z`),
            status: row.status as string,
            workedMinutes: row.workedMinutes as number | null,
            breakMinutes: row.breakMinutes as number | null,
            scheduledMinutes: row.scheduledMinutes as number | null,
            overtimeMinutes: row.overtimeMinutes as number | null,
            lateMinutes: row.lateMinutes as number | null,
            earlyLeaveMinutes: row.earlyLeaveMinutes as number | null,
            outsideShift: row.outsideShift as boolean,
            hasSessions: row.hasSessions as boolean,
            hasOpenSession: row.hasOpenSession as boolean,
          })),
          leaves: (leaveRows as Array<Record<string, unknown>>).map(
            (row) => ({
              startDate: toDate(row.startDate),
              endDate: toDate(row.endDate),
            }),
          ),
          weeklyOffs: (weeklyOffRows as Array<Record<string, unknown>>).map(
            (row) => ({
              dayOfWeek: row.dayOfWeek as number,
              effectiveFrom: toDate(row.effectiveFrom),
              effectiveTo: toNullableDate(row.effectiveTo),
            }),
          ),
        };
      },
      READ_OPTIONS,
    );
  }
}
