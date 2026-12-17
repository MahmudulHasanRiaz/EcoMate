import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';

/**
 * Drizzle read path for HR overview (packet27-A, dual-path
 * flag-off, new closure 'hr.reads' — registry/env companions are
 * the coordinator's). Converts ALL 16 Prisma delegate sites in
 * HrService.getOverview in ONE read-only withTenant tx: employee
 * status groupBy, payslip pending/paid/payable/last-period/
 * recent-payments legs, attendance-day groupBy + minute sums,
 * live sessions with open breaks, pending leaves, task KPIs,
 * missing-checkout and overdue-task counts. Read-only closure:
 * no write splits across pools. Order-staff performance and
 * profile-display lookups stay with their owning services
 * (orders.reads / common identity), exactly as today — they were
 * never atomic with these reads on Prisma.
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1): $1 is
 * the tenant id in every statement (explicit tenant_id = $1
 * defence in depth on top of withTenant RLS). Money: netPay is
 * Decimal(10,2); sums/values pinned ::text (exact decimal
 * string, never float in SQL) and returned as strings — the
 * service's existing toNumber() shaping (Number(Decimal)) is
 * byte-identical on the string. TIMESTAMP(3) columns read
 * AT TIME ZONE 'UTC' (Prisma wall-time-as-UTC); date binds are
 * ISO strings with Z stripped (activity-logs precedent) so the
 * comparison is in the same wall-time frame Prisma binds.
 * AttendanceDay.date is @db.Date: bound as YYYY-MM-DD.
 *
 * Shape parity: returns the same leg shapes the Prisma calls
 * returned (groupBy _count._all, aggregate _sum, recentPayments
 * with nested employee{employeeId,betterAuthUserId}, sessions
 * with breaks[{id}]) so service shaping is shared, not forked.
 * Deliberate hardenings: recentPayments ORDER BY paidAt DESC,
 * id DESC tiebreaker (Prisma order unspecified on ties);
 * lastPeriodPayslip ORDER BY periodStart DESC, id DESC.
 * includePayroll=false still runs the payroll legs, exactly as
 * the Prisma path does today (pinned behaviour, not "fixed").
 *
 * Failure contract: errors surface; no silent Prisma fallback.
 * Selection lives in HrService via selectHrReads below.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export function selectHrReads(
  flags: ClosureFlagsService | undefined,
  repository: HrDrizzleRepository | undefined,
  tenantId: string | undefined,
): { repository: HrDrizzleRepository; tenantId: string } | null {
  if (!flags || !tenantId) return null;
  if (!flags.isClosureEnabled('hr.reads' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "hr.reads" is enabled but DatabaseService is not ' +
        'wired into HrModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

export interface HrOverviewLegs {
  employeeCounts: Array<{ status: string; _count: { _all: number } }>;
  pendingApprovals: number;
  paidThisMonth: { _sum: { netPay: string | null } };
  lastPeriodPayslip: { periodKey: string | null } | null;
  payable: { _sum: { netPay: string | null } };
  recentPayments: Array<{
    id: string;
    netPay: string;
    paidAt: Date | null;
    periodKey: string | null;
    employee: { employeeId: string; betterAuthUserId: string };
  }>;
  attendanceToday: Array<{ status: string; _count: { _all: number } }>;
  attendanceTotals: {
    _sum: {
      workedMinutes: number | null;
      breakMinutes: number | null;
      overtimeMinutes: number | null;
    };
  };
  activeSessions: Array<{ id: string; breaks: Array<{ id: string }> }>;
  pendingLeaves: number;
  tasksCreatedToday: number;
  tasksCompletedToday: number;
  tasksPending: number;
  lastPeriodNetSum: string | null;
  missingCheckout: number;
  overdueTasksTotal: number;
}

const wall = (d: Date): string => d.toISOString().replace('Z', '');
const dayStr = (d: Date): string => d.toISOString().slice(0, 10);

export class HrDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async overviewLegs(
    tenantId: string,
    args: { monthStart: Date; todayDate: Date; yesterdayDate: Date; now: Date },
  ): Promise<HrOverviewLegs> {
    const { monthStart, todayDate, yesterdayDate, now } = args;
    const tomorrow = new Date(todayDate.getTime() + 86400000);
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const count = async (
          sql: string,
          params: unknown[],
        ): Promise<number> => {
          const rows = await tx.query<{ total: string }>(sql, params);
          return Number(rows[0]?.total ?? 0);
        };
        const sumNetPay = async (
          where: string,
          params: unknown[],
        ): Promise<string | null> => {
          const rows = await tx.query<{ total: string | null }>(
            `SELECT sum(p."netPay")::text AS total FROM "Payslip" AS p ` +
              `WHERE p.tenant_id = $1 AND ${where}`,
            params,
          );
          return rows[0]?.total ?? null;
        };

        const employeeCounts = (
          await tx.query<{ status: string; total: string }>(
            `SELECT e.status::text AS status, count(*)::text AS total ` +
              `FROM "Employee" AS e WHERE e.tenant_id = $1 ` +
              `GROUP BY e.status ORDER BY e.status`,
            [tenantId],
          )
        ).map((r) => ({ status: r.status, _count: { _all: Number(r.total) } }));

        const pendingApprovals = await count(
          `SELECT count(*)::text AS total FROM "Payslip" AS p ` +
            `WHERE p.tenant_id = $1 AND p.status IN ('draft','reviewed')`,
          [tenantId],
        );
        const paidThisMonthSum = await sumNetPay(
          `p.status = 'paid' AND p."paidAt" >= $2`,
          [tenantId, wall(monthStart)],
        );
        const lastPeriodRows = await tx.query<{ periodKey: string | null }>(
          `SELECT p."periodKey" AS "periodKey" FROM "Payslip" AS p ` +
            `WHERE p.tenant_id = $1 AND p.status IN ('paid','approved') ` +
            `AND p."periodKey" IS NOT NULL ` +
            `ORDER BY p."periodStart" DESC, p.id DESC LIMIT 1`,
          [tenantId],
        );
        const lastPeriodPayslip = lastPeriodRows[0] ?? null;
        const payableSum = await sumNetPay(
          `p.status IN ('approved','partially_paid')`,
          [tenantId],
        );
        const recentPayments = (
          await tx.query<{
            id: string;
            netPay: string;
            paidAt: Date | string | null;
            periodKey: string | null;
            employeeId: string;
            betterAuthUserId: string;
          }>(
            `SELECT p.id AS id, p."netPay"::text AS "netPay", ` +
              `(p."paidAt" AT TIME ZONE 'UTC') AS "paidAt", ` +
              `p."periodKey" AS "periodKey", ` +
              `e."employeeId" AS "employeeId", ` +
              `e."betterAuthUserId" AS "betterAuthUserId" ` +
              `FROM "Payslip" AS p ` +
              `JOIN "Employee" AS e ON e.id = p."employeeId" ` +
              `AND e.tenant_id = $1 ` +
              `WHERE p.tenant_id = $1 AND p."paidAt" IS NOT NULL ` +
              `ORDER BY p."paidAt" DESC, p.id DESC LIMIT 5`,
            [tenantId],
          )
        ).map((r) => ({
          id: r.id,
          netPay: r.netPay,
          paidAt:
            r.paidAt === null
              ? null
              : r.paidAt instanceof Date
                ? r.paidAt
                : new Date(r.paidAt),
          periodKey: r.periodKey,
          employee: {
            employeeId: r.employeeId,
            betterAuthUserId: r.betterAuthUserId,
          },
        }));

        const attendanceToday = (
          await tx.query<{ status: string; total: string }>(
            `SELECT d.status::text AS status, count(*)::text AS total ` +
              `FROM "AttendanceDay" AS d ` +
              `WHERE d.tenant_id = $1 AND d.date = $2::date ` +
              `GROUP BY d.status ORDER BY d.status`,
            [tenantId, dayStr(todayDate)],
          )
        ).map((r) => ({ status: r.status, _count: { _all: Number(r.total) } }));

        const totalsRows = await tx.query<{
          workedMinutes: string | null;
          breakMinutes: string | null;
          overtimeMinutes: string | null;
        }>(
          `SELECT sum(d."workedMinutes")::text AS "workedMinutes", ` +
            `sum(d."breakMinutes")::text AS "breakMinutes", ` +
            `sum(d."overtimeMinutes")::text AS "overtimeMinutes" ` +
            `FROM "AttendanceDay" AS d ` +
            `WHERE d.tenant_id = $1 AND d.date = $2::date`,
          [tenantId, dayStr(todayDate)],
        );
        const t = totalsRows[0];
        const attendanceTotals = {
          _sum: {
            workedMinutes:
              t?.workedMinutes == null ? null : Number(t.workedMinutes),
            breakMinutes:
              t?.breakMinutes == null ? null : Number(t.breakMinutes),
            overtimeMinutes:
              t?.overtimeMinutes == null ? null : Number(t.overtimeMinutes),
          },
        };

        const sessionRows = await tx.query<{
          id: string;
          breakId: string | null;
        }>(
          `SELECT s.id AS id, b.id AS "breakId" ` +
            `FROM "AttendanceSession" AS s ` +
            `JOIN "AttendanceDay" AS d ON d.id = s."dayId" ` +
            `AND d.tenant_id = $1 AND d.date = $2::date ` +
            `LEFT JOIN "AttendanceBreak" AS b ON b."sessionId" = s.id ` +
            `AND b.tenant_id = $1 AND b."endedAt" IS NULL ` +
            `WHERE s.tenant_id = $1 AND s."checkOutAt" IS NULL ` +
            `ORDER BY s.id, b.id`,
          [tenantId, dayStr(todayDate)],
        );
        const sessionMap = new Map<string, { id: string; breaks: Array<{ id: string }> }>();
        for (const r of sessionRows) {
          let s = sessionMap.get(r.id);
          if (!s) {
            s = { id: r.id, breaks: [] };
            sessionMap.set(r.id, s);
          }
          if (r.breakId !== null) s.breaks.push({ id: r.breakId });
        }
        const activeSessions = [...sessionMap.values()];

        const pendingLeaves = await count(
          `SELECT count(*)::text AS total FROM "LeaveRequest" AS l ` +
            `WHERE l.tenant_id = $1 AND l.status = 'pending'`,
          [tenantId],
        );
        const tasksCreatedToday = await count(
          `SELECT count(*)::text AS total FROM "Task" AS t ` +
            `WHERE t.tenant_id = $1 AND t."createdAt" >= $2 ` +
            `AND t."createdAt" < $3`,
          [tenantId, wall(todayDate), wall(tomorrow)],
        );
        const tasksCompletedToday = await count(
          `SELECT count(*)::text AS total FROM "Task" AS t ` +
            `WHERE t.tenant_id = $1 AND t.status = 'done' ` +
            `AND t."updatedAt" >= $2 AND t."updatedAt" < $3`,
          [tenantId, wall(todayDate), wall(tomorrow)],
        );
        const tasksPending = await count(
          `SELECT count(*)::text AS total FROM "Task" AS t ` +
            `WHERE t.tenant_id = $1 AND t.status NOT IN ('done','canceled')`,
          [tenantId],
        );
        const lastPeriodNetSum = lastPeriodPayslip?.periodKey
          ? await sumNetPay(
              `p."periodKey" = $2 AND p.status IN ('paid','approved')`,
              [tenantId, lastPeriodPayslip.periodKey],
            )
          : null;
        const missingCheckout = await count(
          `SELECT count(*)::text AS total FROM "AttendanceSession" AS s ` +
            `JOIN "AttendanceDay" AS d ON d.id = s."dayId" ` +
            `AND d.tenant_id = $1 AND d.date = $2::date ` +
            `WHERE s.tenant_id = $1 AND s."checkOutAt" IS NULL`,
          [tenantId, dayStr(yesterdayDate)],
        );
        const overdueTasksTotal = await count(
          `SELECT count(*)::text AS total FROM "Task" AS t ` +
            `WHERE t.tenant_id = $1 AND t.status NOT IN ('done','canceled') ` +
            `AND t."dueDate" < $2`,
          [tenantId, wall(now)],
        );

        return {
          employeeCounts,
          pendingApprovals,
          paidThisMonth: { _sum: { netPay: paidThisMonthSum } },
          lastPeriodPayslip,
          payable: { _sum: { netPay: payableSum } },
          recentPayments,
          attendanceToday,
          attendanceTotals,
          activeSessions,
          pendingLeaves,
          tasksCreatedToday,
          tasksCompletedToday,
          tasksPending,
          lastPeriodNetSum,
          missingCheckout,
          overdueTasksTotal,
        };
      },
      READ_OPTIONS,
    );
  }
}
