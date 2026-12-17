import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Packet46-B — 'hr-attendance.daily-overview' (flag OFF,
 * fail-to-Prisma; registry + env companions coordinator-owned,
 * NOT edited here — ClosureKey cast goes away at integration,
 * packet45-B pattern).
 *
 * Whole closure: HrAttendanceService.dailyOverview — the
 * aggregate-tile read pinned since packet8 (see
 * hr-attendance-drizzle.repository.ts header: dailyOverview +
 * report "stay Prisma until their own closure (hr-leave
 * balances/calendar precedent)"). This converts dailyOverview
 * ONLY, whole-op, one read-only withTenant tx folding the four
 * Prisma legs (status groupBy, minute aggregate, open-session
 * list + open-break include, previous-day missing-checkout
 * count; Prisma ran them as 4 pooled autocommit queries — one
 * snapshot can only be more consistent, tiles can no longer
 * split across a concurrent punch). Standalone read, no caller
 * tx, no money/stock/secret/PII surface: only status counts
 * and INTEGER minute sums are selected, copied verbatim, never
 * recomputed (SUM pinned ::text -> Number, exact; NULL sums
 * -> 0 exactly as the Prisma leg's `?? 0`).
 *
 * Semantics preserved: counts keyed by the six
 * AttendanceStatus values, zero-filled, total = their sum;
 * currentlyWorking/onBreak from sessions of that date with
 * checkOutAt NULL, onBreak = those with >= 1 break endedAt
 * NULL (EXISTS replaces the include scan — a session with two
 * open breaks still counts once, as Prisma's breaks.length>0
 * did); missingCheckout = open sessions of date-1 (service
 * computes the same stored-convention dates for both legs,
 * bound as 'YYYY-MM-DD' ::date against the @db.Date column).
 * Session/day/break joins are tenant-predicated on every
 * table: a corrupt cross-tenant FK row (DEC-29 class) is
 * excluded instead of surfacing through Prisma's id-only
 * relation filter; flag OFF keeps today's behaviour.
 *
 * REFUSED / still pinned Prisma: report (payroll-adjacent
 * rollup over days + leave + weekly-offs, own closure),
 * history (unbounded nested), getSettings/effectiveMethod/
 * getDayState (write gates + shift metrics), runDayTx state
 * machine (exactly-once punches).
 *
 * Context rule (hr-leave.balances-calendar pattern): engage
 * only with an ALS tenant context — the Prisma legs predicate
 * date only and rely on RLS. Context-less callers stay
 * Prisma, pinned. Enabled-but-unwired throws.
 *
 * SQL-first: parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 predicate on every table + RLS, one shared
 * pool via withTenant.
 *
 * Golden: src/hr-attendance/__tests__/
 * packet46b-daily-overview.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const KEY = 'hr-attendance.daily-overview';

type Tx = Pick<TenantTx, 'query'>;

export interface DailyOverviewData {
  total: number;
  counts: {
    PRESENT: number;
    ABSENT: number;
    LATE: number;
    HALF_DAY: number;
    ON_LEAVE: number;
    WEEKLY_OFF: number;
  };
  currentlyWorking: number;
  onBreak: number;
  missingCheckout: number;
  workedMinutes: number;
  breakMinutes: number;
  overtimeMinutes: number;
  lateMinutes: number;
}

export function selectHrAttendanceDailyOverview(
  flags: ClosureFlagsService | undefined,
  repository: HrAttendanceDailyOverviewDrizzleRepository | undefined,
): {
  repository: HrAttendanceDailyOverviewDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "hr-attendance.daily-overview" is enabled but ' +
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

export class HrAttendanceDailyOverviewDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async dailyOverview(
    tenantId: string,
    date: Date,
    previousDate: Date,
  ): Promise<DailyOverviewData> {
    return this.database.withTenant(
      tenantId,
      async (tx: Tx) => {
        const day = dayParam(date);
        const statusRows = await tx.query(
          `SELECT d.status::text AS status, count(*)::text AS n ` +
            `FROM "AttendanceDay" d ` +
            `WHERE d.tenant_id = $1 AND d.date = $2::date ` +
            `GROUP BY d.status`,
          [tenantId, day],
        );
        const sumRows = await tx.query(
          `SELECT COALESCE(SUM(d."workedMinutes"), 0)::text AS "workedMinutes", ` +
            `COALESCE(SUM(d."breakMinutes"), 0)::text AS "breakMinutes", ` +
            `COALESCE(SUM(d."overtimeMinutes"), 0)::text AS "overtimeMinutes", ` +
            `COALESCE(SUM(d."lateMinutes"), 0)::text AS "lateMinutes" ` +
            `FROM "AttendanceDay" d ` +
            `WHERE d.tenant_id = $1 AND d.date = $2::date`,
          [tenantId, day],
        );
        const sessionRows = await tx.query(
          `SELECT count(*)::text AS active, ` +
            `count(*) FILTER (WHERE EXISTS (` +
            `SELECT 1 FROM "AttendanceBreak" b ` +
            `WHERE b.tenant_id = $1 AND b."sessionId" = s.id ` +
            `AND b."endedAt" IS NULL))::text AS "onBreak" ` +
            `FROM "AttendanceSession" s ` +
            `JOIN "AttendanceDay" d ` +
            `ON d.id = s."dayId" AND d.tenant_id = $1 ` +
            `WHERE s.tenant_id = $1 AND d.date = $2::date ` +
            `AND s."checkOutAt" IS NULL`,
          [tenantId, day],
        );
        const missingRows = await tx.query(
          `SELECT count(*)::text AS n ` +
            `FROM "AttendanceSession" s ` +
            `JOIN "AttendanceDay" d ` +
            `ON d.id = s."dayId" AND d.tenant_id = $1 ` +
            `WHERE s.tenant_id = $1 AND d.date = $2::date ` +
            `AND s."checkOutAt" IS NULL`,
          [tenantId, dayParam(previousDate)],
        );

        const counts: DailyOverviewData['counts'] = {
          PRESENT: 0,
          ABSENT: 0,
          LATE: 0,
          HALF_DAY: 0,
          ON_LEAVE: 0,
          WEEKLY_OFF: 0,
        };
        let total = 0;
        for (const row of statusRows as Array<{
          status: string;
          n: string;
        }>) {
          const n = Number(row.n);
          if (row.status in counts) {
            counts[row.status as keyof DailyOverviewData['counts']] = n;
          }
          total += n;
        }
        const sums = (sumRows[0] ?? {}) as Record<string, string>;
        const active = Number(
          (sessionRows[0] as { active?: string } | undefined)?.active ?? 0,
        );
        const onBreak = Number(
          (sessionRows[0] as { onBreak?: string } | undefined)?.onBreak ?? 0,
        );
        return {
          total,
          counts,
          currentlyWorking: active - onBreak,
          onBreak,
          missingCheckout: Number(
            (missingRows[0] as { n?: string } | undefined)?.n ?? 0,
          ),
          workedMinutes: Number(sums.workedMinutes ?? 0),
          breakMinutes: Number(sums.breakMinutes ?? 0),
          overtimeMinutes: Number(sums.overtimeMinutes ?? 0),
          lateMinutes: Number(sums.lateMinutes ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }
}
