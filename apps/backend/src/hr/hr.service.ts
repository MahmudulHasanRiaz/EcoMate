import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  HrDrizzleRepository,
  selectHrReads,
  type HrOverviewLegs,
} from './hr-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { dhakaToday, dhakaStartOfDay } from '../hr-attendance/attendance-date';
import { OrderStaffPerformanceService } from '../orders/order-staff-performance.service';
import { loadProfileDisplays } from '../common/identity/profile-display';

const toNumber = (
  value: { toString(): string } | string | null | undefined,
): number => (value ? Number(value) : 0);

@Injectable()
export class HrService {
  constructor(
    private readonly prisma: PrismaService,
    // The order funnel has exactly one definition, and it lives in the
    // performance service. Counting OrderStaffEvent rows inline here would
    // drift from it immediately — and it did: the literals below were
    // 'ASSIGNED'/'STATUS_CHANGED', which no code path has ever written, so
    // every number rendered as a silent 0.
    private readonly staffPerformance: OrderStaffPerformanceService,
    // Drizzle read path (packet27-A, 'hr.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new HrDrizzleRepository(database)
      : undefined;
  }
  private readonly drizzleReads?: HrDrizzleRepository;

  /**
   * HR dashboard payload.
   *
   * `includePayroll: false` skips the payroll queries entirely and omits the
   * figures, for callers who hold view_hr but not manage_payroll. Gating only
   * the response would still have run the queries.
   */
  async getOverview(opts: { includePayroll?: boolean } = {}) {
    const includePayroll = opts.includePayroll !== false;
    const now = new Date();
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    // Today's date stored-convention UTC midnight (Dhaka calendar date)
    const todayStr = dhakaToday(now);
    const todayDate = dhakaStartOfDay(todayStr);

    // packet27-A dual-path ('hr.reads', flag OFF): all 16 delegate
    // legs in one read-only withTenant tx, or the Prisma legs below.
    // Packet53-G shadow (OFF): on the Prisma path the assembled legs
    // dual-read compare vs overviewLegs; staff-performance and
    // profile-display assembly stay live-only outside the compare.
    const tenantId = getTenantContext()?.tenantId;
    const drizzle = selectHrReads(this.flags, this.drizzleReads, tenantId);
    const legsArgs = {
      monthStart,
      todayDate,
      yesterdayDate: new Date(todayDate.getTime() - 86400000),
      now,
    };
    const prismaLegs = () => this.overviewLegsPrisma(legsArgs);
    const repo = this.drizzleReads;
    const legs = drizzle
      ? await drizzle.repository.overviewLegs(drizzle.tenantId, legsArgs)
      : ((await shadowReadOrNull(
          this.shadow,
          'hr.reads',
          tenantId,
          prismaLegs,
          repo && tenantId ? () => repo.overviewLegs(tenantId, legsArgs) : null,
        )) ?? (await prismaLegs()));
    const {
      employeeCounts,
      pendingApprovals,
      paidThisMonth,
      lastPeriodPayslip,
      payable,
      recentPayments,
      attendanceToday,
      attendanceTotals,
      activeSessions,
      pendingLeaves,
      tasksCreatedToday,
      tasksCompletedToday,
      tasksPending,
    } = legs;

    const total = employeeCounts.reduce((sum, row) => sum + row._count._all, 0);
    const byStatus = (name: string) =>
      employeeCounts.find((row) => row.status === name)?._count._all ?? 0;

    let lastPeriodKey: string | null = null;
    let lastPeriodNet = 0;
    if (lastPeriodPayslip?.periodKey) {
      lastPeriodKey = lastPeriodPayslip.periodKey;
      lastPeriodNet = toNumber(legs.lastPeriodNetSum);
    }

    // Attendance: status counts for today
    const attCounts: Record<string, number> = {
      PRESENT: 0,
      ABSENT: 0,
      LATE: 0,
      HALF_DAY: 0,
      ON_LEAVE: 0,
      WEEKLY_OFF: 0,
    };
    let attTotal = 0;
    for (const row of attendanceToday) {
      attCounts[row.status] = row._count._all;
      attTotal += row._count._all;
    }

    // Live state from sessions with no checkout
    const onBreak = activeSessions.filter((s) => s.breaks.length > 0).length;
    const currentlyWorking = activeSessions.length - onBreak;

    // Missing checkout: sessions from yesterday that still have no checkout
    const missingCheckout = legs.missingCheckout;

    // Order operations KPIs for this month.
    //
    // Delegated to OrderStaffPerformanceService so the dashboard and the
    // performance page can never disagree about what "confirmation rate" means.
    // It also dedupes per order: a raw OrderStaffEvent.count() would count one
    // order several times, once per status transition it went through.
    const monthStartStr = `${todayStr.slice(0, 8)}01`;
    const orderOpsRange = { from: monthStartStr, to: todayStr };
    const firstPage = await this.staffPerformance.getStaffPerformance({
      ...orderOpsRange,
      page: 1,
      perPage: 200,
    });

    // getStaffPerformance clamps perPage to 200 and aggregates the summary over
    // the employees on the returned page, so a larger workforce needs the
    // remaining pages walked too. The dashboard tile must reflect everyone.
    const orderOpsTotals = {
      totalOrdersHandled: firstPage.summary.totalOrdersHandled,
      totalConfirmed: firstPage.summary.totalConfirmed,
      totalDelivered: firstPage.summary.totalDelivered,
      totalReturned: firstPage.summary.totalReturned,
      totalCancelled: firstPage.summary.totalCancelled,
    };
    for (let page = 2; page <= firstPage.meta.totalPages; page++) {
      const next = await this.staffPerformance.getStaffPerformance({
        ...orderOpsRange,
        page,
        perPage: 200,
      });
      orderOpsTotals.totalOrdersHandled += next.summary.totalOrdersHandled;
      orderOpsTotals.totalConfirmed += next.summary.totalConfirmed;
      orderOpsTotals.totalDelivered += next.summary.totalDelivered;
      orderOpsTotals.totalReturned += next.summary.totalReturned;
      orderOpsTotals.totalCancelled += next.summary.totalCancelled;
    }

    const pct = (num: number, den: number) =>
      den > 0 ? Math.round((num / den) * 1000) / 10 : 0;
    const orderOps = {
      handled: orderOpsTotals.totalOrdersHandled,
      confirmed: orderOpsTotals.totalConfirmed,
      confirmationRate: pct(
        orderOpsTotals.totalConfirmed,
        orderOpsTotals.totalOrdersHandled,
      ),
      delivered: orderOpsTotals.totalDelivered,
      deliveryRateFromConfirmed: pct(
        orderOpsTotals.totalDelivered,
        orderOpsTotals.totalConfirmed,
      ),
      endToEndDeliveryRate: pct(
        orderOpsTotals.totalDelivered,
        orderOpsTotals.totalOrdersHandled,
      ),
      returned: orderOpsTotals.totalReturned,
      returnRate: pct(
        orderOpsTotals.totalReturned,
        orderOpsTotals.totalDelivered,
      ),
      cancelled: orderOpsTotals.totalCancelled,
      cancellationRate: pct(
        orderOpsTotals.totalCancelled,
        orderOpsTotals.totalOrdersHandled,
      ),
    };

    // Names live on UserProfile now (tenant BA row deleted) — one
    // batch lookup for the recent-payments rows below.
    const paymentDisplays = includePayroll
      ? await loadProfileDisplays(
          this.prisma,
          recentPayments.map((p) => p.employee.betterAuthUserId),
        )
      : new Map();

    // Real commission earned this month, net of reversals against those
    // earnings (same net definition as CommissionsService.listEarnings).
    // Was hardcoded 0, which rendered as a real figure. Payroll-gated
    // like the other money figures: workforce callers get null, not a
    // leaked total and not a fake zero.
    let commissionThisMonth: number | null = null;
    if (includePayroll) {
      const [earned, reversed] = await Promise.all([
        this.prisma.commissionEarning.aggregate({
          where: { createdAt: { gte: monthStart } },
          _sum: { amount: true },
        }),
        this.prisma.commissionReversal.aggregate({
          where: { commissionEarning: { createdAt: { gte: monthStart } } },
          _sum: { amount: true },
        }),
      ]);
      commissionThisMonth =
        Math.round(
          (toNumber(earned._sum.amount) - toNumber(reversed._sum.amount)) *
            100,
        ) / 100;
    }

    return {
      employees: {
        total,
        active: byStatus('active'),
        inactive: byStatus('inactive'),
        on_leave: byStatus('on_leave'),
        suspended: byStatus('suspended'),
        terminated: byStatus('terminated'),
        resigned: byStatus('resigned'),
      },
      ...(includePayroll
        ? {
            payroll: {
              lastPeriodKey,
              lastPeriodNet,
              pendingApprovals,
              paidThisMonth: toNumber(paidThisMonth._sum.netPay),
              payable: toNumber(payable._sum.netPay),
            },
            recentPayments: recentPayments.map((p) => ({
              id: p.id,
              employeeId: p.employee.employeeId,
              employeeName:
                paymentDisplays.get(p.employee.betterAuthUserId)?.name ??
                'Unknown',
              netPay: toNumber(p.netPay),
              paidAt: p.paidAt,
              periodKey: p.periodKey,
            })),
          }
        : {}),
      queues: {
        pendingLeaveRequests: pendingLeaves,
      },
      commissionThisMonth,
      // ── New KPI sections ───────────────────────────────────────────────────
      attendance: {
        date: todayStr,
        total: attTotal,
        present:
          (attCounts['PRESENT'] ?? 0) +
          (attCounts['LATE'] ?? 0) +
          (attCounts['HALF_DAY'] ?? 0),
        absent: attCounts['ABSENT'] ?? 0,
        onLeave: attCounts['ON_LEAVE'] ?? 0,
        weeklyOff: attCounts['WEEKLY_OFF'] ?? 0,
        late: attCounts['LATE'] ?? 0,
        currentlyWorking,
        onBreak,
        missingCheckout,
        workedMinutes: attendanceTotals._sum.workedMinutes ?? 0,
        breakMinutes: attendanceTotals._sum.breakMinutes ?? 0,
        overtimeMinutes: attendanceTotals._sum.overtimeMinutes ?? 0,
      },
      tasks: {
        createdToday: tasksCreatedToday,
        completedToday: tasksCompletedToday,
        pendingTotal: tasksPending,
        completionRateToday:
          tasksCreatedToday > 0
            ? Math.round((tasksCompletedToday / tasksCreatedToday) * 1000) / 10
            : 0,
      },
      orderOperations: {
        periodLabel: 'This Month',
        ...orderOps,
      },
      exceptions: {
        missingCheckout,
        pendingLeaveRequests: pendingLeaves,
        overdueTasksTotal: legs.overdueTasksTotal,
      },
    };
  }

  /**
   * Prisma form of the overview legs, assembled to the exact
   * HrOverviewLegs shape (Decimal netPay as ::text-equivalent
   * strings) so packet53-G shadow compares like-for-like.
   * Queries verbatim from the pre-shadow inline legs.
   */
  private async overviewLegsPrisma(args: {
    monthStart: Date;
    todayDate: Date;
    yesterdayDate: Date;
    now: Date;
  }): Promise<HrOverviewLegs> {
    const { monthStart, todayDate, yesterdayDate, now } = args;
    const [
      employeeCounts,
      pendingApprovals,
      paidThisMonth,
      lastPeriodPayslip,
      payable,
      recentPayments,
      attendanceToday,
      attendanceTotals,
      activeSessions,
      pendingLeaves,
      tasksCreatedToday,
      tasksCompletedToday,
      tasksPending,
    ] = await Promise.all([
      this.prisma.employee.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.payslip.count({
        where: { status: { in: ['draft', 'reviewed'] } },
      }),
      this.prisma.payslip.aggregate({
        where: { status: 'paid', paidAt: { gte: monthStart } },
        _sum: { netPay: true },
      }),
      this.prisma.payslip.findFirst({
        where: {
          status: { in: ['paid', 'approved'] },
          periodKey: { not: null },
        },
        orderBy: { periodStart: 'desc' },
        select: { periodKey: true },
      }),
      this.prisma.payslip.aggregate({
        where: { status: { in: ['approved', 'partially_paid'] } },
        _sum: { netPay: true },
      }),
      this.prisma.payslip.findMany({
        where: { paidAt: { not: null } },
        orderBy: { paidAt: 'desc' },
        take: 5,
        select: {
          id: true,
          netPay: true,
          paidAt: true,
          periodKey: true,
          employee: {
            select: {
              employeeId: true,
              betterAuthUserId: true,
            },
          },
        },
      }),
      // Attendance day status counts for today
      this.prisma.attendanceDay.groupBy({
        by: ['status'],
        where: { date: todayDate },
        _count: { _all: true },
      }),
      // Worked + break minutes totals for today
      this.prisma.attendanceDay.aggregate({
        where: { date: todayDate },
        _sum: {
          workedMinutes: true,
          breakMinutes: true,
          overtimeMinutes: true,
        },
      }),
      // Live sessions (active = no checkOutAt, not on break)
      this.prisma.attendanceSession.findMany({
        where: { day: { date: todayDate }, checkOutAt: null },
        include: {
          breaks: { where: { endedAt: null }, select: { id: true } },
        },
      }),
      this.prisma.leaveRequest.count({ where: { status: 'pending' } }),
      // Tasks today
      this.prisma.task.count({
        where: {
          createdAt: {
            gte: todayDate,
            lt: new Date(todayDate.getTime() + 86400000),
          },
        },
      }),
      this.prisma.task.count({
        where: {
          status: 'done',
          updatedAt: {
            gte: todayDate,
            lt: new Date(todayDate.getTime() + 86400000),
          },
        },
      }),
      this.prisma.task.count({
        where: { status: { notIn: ['done', 'canceled'] } },
      }),
    ]);
    const lastPeriodNetSum = lastPeriodPayslip?.periodKey
      ? ((
          await this.prisma.payslip.aggregate({
            where: {
              periodKey: lastPeriodPayslip.periodKey,
              status: { in: ['paid', 'approved'] },
            },
            _sum: { netPay: true },
          })
        )._sum.netPay?.toString() ?? null)
      : null;
    const missingCheckout = await this.prisma.attendanceSession.count({
      where: { day: { date: yesterdayDate }, checkOutAt: null },
    });
    const overdueTasksTotal = await this.prisma.task.count({
      where: {
        status: { notIn: ['done', 'canceled'] },
        dueDate: { lt: now },
      },
    });
    return {
      employeeCounts: employeeCounts.map((r) => ({
        status: r.status as string,
        _count: { _all: r._count._all },
      })),
      pendingApprovals,
      paidThisMonth: {
        _sum: { netPay: paidThisMonth._sum.netPay?.toString() ?? null },
      },
      lastPeriodPayslip,
      payable: {
        _sum: { netPay: payable._sum.netPay?.toString() ?? null },
      },
      recentPayments: recentPayments.map((r) => ({
        id: r.id,
        netPay: r.netPay.toString(),
        paidAt: r.paidAt,
        periodKey: r.periodKey,
        employee: r.employee,
      })),
      attendanceToday: attendanceToday.map((r) => ({
        status: r.status as string,
        _count: { _all: r._count._all },
      })),
      attendanceTotals,
      activeSessions: activeSessions.map((s) => ({
        id: s.id,
        breaks: s.breaks.map((b) => ({ id: b.id })),
      })),
      pendingLeaves,
      tasksCreatedToday,
      tasksCompletedToday,
      tasksPending,
      lastPeriodNetSum,
      missingCheckout,
      overdueTasksTotal,
    };
  }
}
