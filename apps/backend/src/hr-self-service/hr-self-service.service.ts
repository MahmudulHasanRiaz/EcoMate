import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PayrollService } from '../payroll/payroll.service';
import { HrLedgersService } from '../hr-ledgers/hr-ledgers.service';
import { CommissionsService } from '../commissions/commissions.service';
import { HrLeaveService } from '../hr-leave/hr-leave.service';
import { HrScheduleService } from '../hr-schedule/hr-schedule.service';
import { HrAttendanceService } from '../hr-attendance/hr-attendance.service';
import { parseLocalDate, dhakaToday } from '../hr-attendance/attendance-date';
import { CreateSelfLeaveRequestDto } from './dto/create-self-leave-request.dto';
import {
  loadProfileDisplays,
  type ProfileDisplay,
} from '../common/identity/profile-display';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  HrSelfServiceDrizzleRepository,
  type PerformanceInputs,
} from './hr-self-service-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';

interface SelfUser {
  betterAuthUserId?: string | null;
  userId?: string;
  id?: string;
}

@Injectable()
export class HrSelfServiceService {
  private readonly drizzleReads?: HrSelfServiceDrizzleRepository;

  constructor(
    private prisma: PrismaService,
    private payroll: PayrollService,
    private ledgers: HrLedgersService,
    private commissions: CommissionsService,
    private leave: HrLeaveService,
    private schedule: HrScheduleService,
    private attendance: HrAttendanceService,
    // Optional (appended last) so existing tests/boot without the
    // database modules keep working on Prisma (fail-to-Prisma);
    // construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new HrSelfServiceDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet13-D, tags pattern):
   * 'hr-self-service.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_HR_SELF_SERVICE_READS (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; rollback
   * is flipping the flag off. Scope: this module's direct reads
   * (resolveEmployee/getProfile/getPerformance inputs).
   * Delegated reads stay under their own modules' closures;
   * writes stay Prisma pinned incl. resolveEmployeePrisma.
   * Packet20a census: this module has NO direct Prisma write
   * sites — createLeaveRequest/cancelLeaveRequest delegate to
   * HrLeaveService ('hr-leave.writes'), check-in/break/check-out
   * delegate to HrAttendanceService ('hr-attendance.writes'),
   * and every write closure loads via resolveEmployeePrisma
   * (salaryStructures + bankAccounts include = salary/bank
   * pinned). There is therefore no 'hr-self-service.writes'
   * closure to register; flipping one would flip nothing.
   * registry entry + env companions land in the integration
   * packet; until then the key is unknown to the shipped
   * registry and this fails to Prisma. Enabled but unwired
   * throws rather than silently serving Prisma.
   */
  private drizzleRead(): {
    repository: HrSelfServiceDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('hr-self-service.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "hr-self-service.reads" is enabled but ' +
          'DatabaseService is not wired into HrSelfServiceModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Resolve the Employee linked to the authenticated session user.
   * employeeId is ALWAYS derived from the session (betterAuthUserId) — never
   * from a client-supplied value. Returns 404 when no Employee is linked.
   */
  async resolveEmployee(user: SelfUser) {
    const drizzle = this.drizzleRead();
    if (!drizzle) return this.resolveEmployeePrisma(user);
    const linkId = user?.betterAuthUserId;
    if (!linkId) {
      throw new NotFoundException(
        'No employee record is linked to this account',
      );
    }
    const read = await drizzle.repository.resolveEmployee(
      drizzle.tenantId,
      linkId,
    );
    if (!read) {
      throw new NotFoundException(
        'No employee record is linked to this account',
      );
    }
    return this.attachDisplays(read.employee, read.displays);
  }

  /** Write-closure load, Prisma pinned on both flag states. */
  private async resolveEmployeePrisma(user: SelfUser) {
    const linkId = user?.betterAuthUserId;
    if (!linkId) {
      throw new NotFoundException(
        'No employee record is linked to this account',
      );
    }
    const employee = await this.prisma.employee.findFirst({
      where: { betterAuthUserId: linkId },
      include: {
        department: true,
        designation: true,
        reportingTo: {
          select: {
            employeeId: true,
            betterAuthUserId: true,
          },
        },
        salaryStructures: { where: { isActive: true }, take: 1 },
        bankAccounts: true,
        weeklyOffs: { where: { effectiveTo: null } },
        reports: {
          select: {
            id: true,
            employeeId: true,
            status: true,
            betterAuthUserId: true,
            designation: { select: { name: true } },
          },
        },
      },
    });
    if (!employee) {
      throw new NotFoundException(
        'No employee record is linked to this account',
      );
    }
    // Names/emails live on UserProfile now — re-attach the
    // `betterAuthUser` shapes the self-service profile reads (tenant
    // BA row deleted). `image` is null: the employee's own photo is
    // `profilePictureUrl`.
    const displays = await loadProfileDisplays(
      this.prisma,
      [
        employee.betterAuthUserId,
        employee.reportingTo?.betterAuthUserId,
        ...(employee.reports ?? []).map((r) => r.betterAuthUserId),
      ].filter((v): v is string => !!v),
    );
    return this.attachDisplays(employee, displays);
  }

  private attachDisplays(employee: any, displays: Map<string, ProfileDisplay>) {
    const me = displays.get(employee.betterAuthUserId);
    return {
      ...employee,
      betterAuthUser: {
        name: me?.name ?? '',
        email: me?.email ?? '',
        image: null,
      },
      reportingTo: employee.reportingTo
        ? {
            ...employee.reportingTo,
            betterAuthUser: {
              name:
                displays.get(employee.reportingTo.betterAuthUserId)?.name ?? '',
            },
          }
        : employee.reportingTo,
      reports: (employee.reports ?? []).map((r: any) => ({
        ...r,
        betterAuthUser: {
          name: displays.get(r.betterAuthUserId)?.name ?? '',
          email: displays.get(r.betterAuthUserId)?.email ?? '',
        },
      })),
    };
  }

  async getProfile(user: SelfUser) {
    const employee = await this.resolveEmployee(user);
    const linkId = employee.betterAuthUserId;
    const drizzle = this.drizzleRead();
    // Packet53-G shadow (OFF): userProfile leg only; the
    // salary/bank resolveEmployee load is never dual-run.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaProfile = () =>
      this.prisma.userProfile.findFirst({
        where: { betterAuthUserId: linkId },
        select: { id: true, username: true, phoneNumber: true },
      });
    const userProfile = !linkId
      ? null
      : drizzle
        ? await drizzle.repository.userProfileForProfile(
            drizzle.tenantId,
            linkId,
          )
        : ((await shadowReadOrNull(
            this.shadow,
            'hr-self-service.reads',
            tenantId,
            prismaProfile,
            repo && tenantId
              ? () => repo.userProfileForProfile(tenantId, linkId)
              : null,
          )) ?? (await prismaProfile()));
    return {
      ...employee,
      userProfile,
    };
  }

  async getPerformance(user: SelfUser) {
    const employee = await this.resolveEmployee(user);
    const linkId = employee.betterAuthUserId;
    const drizzle = this.drizzleRead();
    // Packet53-G shadow (OFF): userProfile leg only; performance
    // inputs (money) and salary/bank resolve are not dual-run.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaProfile = () =>
      this.prisma.userProfile.findFirst({
        where: { betterAuthUserId: linkId },
        select: { id: true, username: true },
      });
    const userProfile = !linkId
      ? null
      : drizzle
        ? await drizzle.repository.userProfileForPerformance(
            drizzle.tenantId,
            linkId,
          )
        : ((await shadowReadOrNull(
            this.shadow,
            'hr-self-service.reads',
            tenantId,
            prismaProfile,
            repo && tenantId
              ? () => repo.userProfileForPerformance(tenantId, linkId)
              : null,
          )) ?? (await prismaProfile()));

    const now = new Date();
    const startOfMonth = new Date(
      Date.UTC(now.getFullYear(), now.getMonth(), 1),
    );
    const inputs = drizzle
      ? await drizzle.repository.performanceInputs(
          drizzle.tenantId,
          employee.id,
          userProfile,
          startOfMonth,
        )
      : await this.performanceInputsPrisma(
          employee.id,
          userProfile,
          startOfMonth,
        );

    // Aggregation below is byte-identical on both paths; only the
    // input loading differs (money inputs arrive as Decimal on
    // Prisma, ::text strings on Drizzle — Number() is identical).
    let totalAssignedOrders = 0;
    let deliveredOrders = 0;
    let processingOrders = 0;
    let cancelledOrders = 0;
    let totalDeliveredAmount = 0;
    let recentOrders: any[] = [];

    // Audit P1 unbounded scan: counts/sums arrive as per-status
    // groups aggregated in the DB (both legs); only the 10 recent
    // orders are loaded as rows. Classification precedence is
    // unchanged (deliver > cancel/fail/return > processing).
    for (const group of inputs.orderStatusGroups) {
      totalAssignedOrders += group.count;
      const statusName = (group.statusName || '').toLowerCase();
      if (statusName.includes('deliver')) {
        deliveredOrders += group.count;
        totalDeliveredAmount += Number(group.totalSum || 0);
      } else if (
        statusName.includes('cancel') ||
        statusName.includes('fail') ||
        statusName.includes('return')
      ) {
        cancelledOrders += group.count;
      } else {
        processingOrders += group.count;
      }
    }
    recentOrders = inputs.recentOrders.map((o) => ({
      id: o.id,
      displayId: o.displayId,
      customerName: o.customer?.name || o.guestName || 'Customer',
      customerPhone: o.customer?.phone || o.guestPhone || '',
      total: Number(o.total || 0),
      status: o.status?.name || 'Pending',
      statusColor: o.status?.color || '#6B7280',
      createdAt: o.createdAt,
    }));

    const assignedLeads = inputs.assignedLeads;
    const convertedLeads = inputs.convertedLeads;
    const conversionRate =
      assignedLeads > 0
        ? Math.round((convertedLeads / assignedLeads) * 100)
        : 0;

    let totalTasks = 0;
    let completedTasks = 0;
    let pendingTasks = 0;
    let recentTasks: any[] = [];
    const tasks = inputs.tasks;
    totalTasks = tasks.length;
    for (const t of tasks) {
      if (t.status === 'done') {
        completedTasks++;
      } else {
        pendingTasks++;
      }
    }
    recentTasks = tasks.map((t) => ({
      id: t.id,
      displayId: t.displayId,
      title: t.title,
      status: t.status,
      priority: t.priority,
      dueDate: t.dueDate,
      createdAt: t.createdAt,
    }));

    const attendanceDays = inputs.attendanceDays;
    let presentDays = 0;
    let lateDays = 0;
    let halfDays = 0;
    let absentDays = 0;
    let totalWorkedMinutes = 0;
    for (const d of attendanceDays) {
      if (d.status === 'PRESENT') presentDays++;
      else if (d.status === 'LATE') lateDays++;
      else if (d.status === 'HALF_DAY') halfDays++;
      else if (d.status === 'ABSENT') absentDays++;
      totalWorkedMinutes += d.workedMinutes || 0;
    }
    const onTimeRate =
      presentDays + lateDays > 0
        ? Math.round((presentDays / (presentDays + lateDays)) * 100)
        : 100;

    const commissions = inputs.commissions;
    let totalCommission = 0;
    let monthCommission = 0;
    for (const c of commissions) {
      const amt = Number(c.amount || 0);
      totalCommission += amt;
      if (new Date(c.createdAt) >= startOfMonth) {
        monthCommission += amt;
      }
    }

    const earnings = inputs.earnings;
    const totalBonuses = earnings.reduce(
      (sum, e) => sum + Number(e.amount || 0),
      0,
    );

    const latestPayslip = inputs.latestPayslip;

    const leaveBalances = await this.leave.leaveBalances(employee.id);
    const pendingLeaveCount = inputs.pendingLeaveCount;
    const totalRemainingLeave = leaveBalances.reduce(
      (sum, b) => sum + (b.remaining || 0),
      0,
    );

    return {
      orders: {
        totalAssignedOrders,
        deliveredOrders,
        processingOrders,
        cancelledOrders,
        totalDeliveredAmount,
        deliveryRate:
          totalAssignedOrders > 0
            ? Math.round((deliveredOrders / totalAssignedOrders) * 100)
            : 0,
        recentOrders,
      },
      leads: {
        assignedLeads,
        convertedLeads,
        conversionRate,
      },
      tasks: {
        totalTasks,
        completedTasks,
        pendingTasks,
        completionRate:
          totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0,
        recentTasks,
      },
      attendance: {
        presentDays,
        lateDays,
        halfDays,
        absentDays,
        totalWorkedMinutes,
        workedHours: Math.round((totalWorkedMinutes / 60) * 10) / 10,
        onTimeRate,
      },
      financial: {
        baseSalary: Number(employee.salary || 0),
        totalCommission,
        monthCommission,
        totalBonuses,
        latestPayslip: latestPayslip
          ? {
              periodKey: latestPayslip.periodKey,
              netPay: Number(latestPayslip.netPay || 0),
              status: latestPayslip.status,
              paidAt: latestPayslip.paidAt,
            }
          : null,
      },
      leaves: {
        totalRemaining: totalRemainingLeave,
        pendingCount: pendingLeaveCount,
        balances: leaveBalances,
      },
    };
  }

  /** Prisma input loading for getPerformance, verbatim queries. */
  private async performanceInputsPrisma(
    employeeId: string,
    userProfile: { id: string; username: string } | null,
    startOfMonth: Date,
  ): Promise<PerformanceInputs> {
    const userId = userProfile?.id;
    let orderStatusGroups: PerformanceInputs['orderStatusGroups'] = [];
    let recentOrders: any[] = [];
    let assignedLeads = 0;
    let convertedLeads = 0;
    let tasks: any[] = [];
    if (userId) {
      const [statusGroups, recent] = await Promise.all([
        this.prisma.order.groupBy({
          by: ['statusId'],
          where: { assignedToId: userId, trashedAt: null },
          _count: { _all: true },
          _sum: { total: true },
        }),
        this.prisma.order.findMany({
          where: { assignedToId: userId, trashedAt: null },
          select: {
            id: true,
            displayId: true,
            total: true,
            guestName: true,
            guestPhone: true,
            createdAt: true,
            status: { select: { name: true, color: true } },
            customer: { select: { name: true, phone: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 10,
        }),
      ]);
      recentOrders = recent;
      const statusIds = statusGroups
        .map((g) => g.statusId)
        .filter((id): id is string => !!id);
      const statusNames = new Map(
        statusIds.length === 0
          ? []
          : (
              await this.prisma.orderStatus.findMany({
                where: { id: { in: statusIds } },
                select: { id: true, name: true },
              })
            ).map((st) => [st.id, st.name] as const),
      );
      orderStatusGroups = statusGroups.map((g) => ({
        statusName:
          (g.statusId && statusNames.get(g.statusId)) || null,
        count: g._count._all,
        totalSum: g._sum.total?.toString() ?? '0',
      }));
      assignedLeads = await this.prisma.checkoutLead.count({
        where: { assignedToId: userId },
      });
      convertedLeads = await this.prisma.checkoutLead.count({
        where: { convertedById: userId },
      });
    }
    if (userProfile) {
      tasks = await this.prisma.task.findMany({
        where: {
          OR: [
            { assignee: userProfile.username },
            { assignee: userProfile.id },
            { createdById: userProfile.id },
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      });
    }
    const attendanceDays = await this.prisma.attendanceDay.findMany({
      where: { employeeId, date: { gte: startOfMonth } },
    });
    const commissions = await this.prisma.commissionEarning.findMany({
      where: { employeeId, status: { in: ['approved', 'paid'] } },
      select: { amount: true, createdAt: true },
    });
    const earnings = await this.prisma.employeeEarning.findMany({
      where: { employeeId, status: { in: ['approved', 'paid'] } },
      select: { amount: true },
    });
    const latestPayslip = await this.prisma.payslip.findFirst({
      where: { employeeId },
      orderBy: { periodStart: 'desc' },
      select: { periodKey: true, netPay: true, status: true, paidAt: true },
    });
    const pendingLeaveCount = await this.prisma.leaveRequest.count({
      where: { employeeId, status: 'pending' },
    });
    return {
      orderStatusGroups,
      recentOrders,
      assignedLeads,
      convertedLeads,
      tasks,
      attendanceDays,
      commissions,
      earnings,
      latestPayslip,
      pendingLeaveCount,
    } as unknown as PerformanceInputs;
  }

  async getSalary(user: SelfUser) {
    const employee = await this.resolveEmployee(user);
    return this.payroll.getSalaryStructure(employee.id);
  }

  async getPayslips(user: SelfUser, page = 1, perPage = 20) {
    const employee = await this.resolveEmployee(user);
    return this.payroll.findAllPayslips(page, perPage, undefined, employee.id);
  }

  async getPayslipPayments(user: SelfUser, payslipId: string) {
    const employee = await this.resolveEmployee(user);
    const payslip = await this.payroll.findPayslip(payslipId);
    if (payslip.employeeId !== employee.id) {
      throw new NotFoundException('Payslip not found');
    }
    return this.payroll.getPayments(payslipId);
  }

  /**
   * Full payslip statement for self-service.
   *
   * The admin "View payslip" dialog needs the payslip plus its line items, but
   * it was pointed at GET /payroll/payslips/:id, which is gated to
   * superadmin/admin/employee. An `employee` clicking View therefore got a
   * 403 — the list and net-pay figures rendered (they use /hr/my/payslips) but
   * the drill-down failed. getPayslipPayments could not serve this either: it
   * returns only payrollPayment rows, with none of the payslip's earnings and
   * deduction lines.
   *
   * Ownership is checked here so a user can only ever read their own payslip.
   */
  async getPayslip(user: SelfUser, payslipId: string) {
    const employee = await this.resolveEmployee(user);
    const payslip = await this.payroll.findPayslip(payslipId);
    if (payslip.employeeId !== employee.id) {
      // 404 rather than 403: a payslip that exists but belongs to someone else
      // must not be distinguishable from one that does not exist.
      throw new NotFoundException('Payslip not found');
    }
    return payslip;
  }

  async getCommissions(user: SelfUser, page = 1, perPage = 20) {
    const employee = await this.resolveEmployee(user);
    return this.commissions.listEarnings(
      { employeeId: employee.id },
      page,
      perPage,
    );
  }

  async getEarnings(user: SelfUser, page = 1, perPage = 20) {
    const employee = await this.resolveEmployee(user);
    return this.ledgers.findEarnings(
      { employeeId: employee.id },
      page,
      perPage,
    );
  }

  async getDeductions(user: SelfUser, page = 1, perPage = 20) {
    const employee = await this.resolveEmployee(user);
    return this.ledgers.findDeductions(
      { employeeId: employee.id },
      page,
      perPage,
    );
  }

  async getSchedule(user: SelfUser) {
    const employee = await this.resolveEmployee(user);
    return this.schedule.getSchedule(employee.id);
  }

  async getLeaveTypes(user: SelfUser) {
    await this.resolveEmployee(user);
    return this.leave.listTypes({ isActive: true });
  }

  async getLeaveBalances(user: SelfUser) {
    const employee = await this.resolveEmployee(user);
    return this.leave.leaveBalances(employee.id);
  }

  async getLeaveRequests(user: SelfUser, page = 1, perPage = 20) {
    const employee = await this.resolveEmployee(user);
    return this.leave.listRequests({ employeeId: employee.id }, page, perPage);
  }

  async createLeaveRequest(user: SelfUser, dto: CreateSelfLeaveRequestDto) {
    const employee = await this.resolveEmployeePrisma(user);
    const actorId = user?.userId ?? user?.id;
    return this.leave.createRequest(
      {
        employeeId: employee.id,
        typeId: dto.typeId,
        startDate: dto.startDate,
        endDate: dto.endDate,
        days: dto.days,
        reason: dto.reason,
      },
      actorId,
    );
  }

  async cancelLeaveRequest(user: SelfUser, id: string) {
    const employee = await this.resolveEmployeePrisma(user);
    const request = await this.prisma.leaveRequest.findFirst({ where: { id } });
    if (!request || request.employeeId !== employee.id) {
      throw new NotFoundException('Leave request not found');
    }
    const actorId = user?.userId ?? user?.id;
    return this.leave.cancelRequest(id, actorId);
  }

  async getAttendance(user: SelfUser, from?: string, to?: string) {
    const employee = await this.resolveEmployee(user);
    return this.attendance.history(employee.id, from, to);
  }

  async getTodayAttendance(user: SelfUser, date?: string) {
    const employee = await this.resolveEmployee(user);
    return this.attendance.getDayState(employee.id, date);
  }

  /**
   * Self-service clock actions are server-authoritative on the Dhaka business
   * date. If the client insists on a date, it must equal today.
   */
  private assertTodayOnly(date?: string) {
    if (!date) return;
    const given = parseLocalDate(date).getTime();
    const today = parseLocalDate(dhakaToday()).getTime();
    if (given !== today) {
      throw new BadRequestException('Can only check in for today.');
    }
  }

  async checkInSelf(user: SelfUser, note?: string, date?: string) {
    const employee = await this.resolveEmployeePrisma(user);
    this.assertTodayOnly(date);
    return this.attendance.checkIn(employee.id, { note, date });
  }

  async breakStartSelf(user: SelfUser, date?: string) {
    const employee = await this.resolveEmployeePrisma(user);
    this.assertTodayOnly(date);
    return this.attendance.breakStart(employee.id, { date });
  }

  async breakEndSelf(user: SelfUser, date?: string) {
    const employee = await this.resolveEmployeePrisma(user);
    this.assertTodayOnly(date);
    return this.attendance.breakEnd(employee.id, { date });
  }

  async checkOutSelf(user: SelfUser, note?: string, date?: string) {
    const employee = await this.resolveEmployeePrisma(user);
    this.assertTodayOnly(date);
    return this.attendance.checkOut(employee.id, { note, date });
  }

  async getAttendanceReport(user: SelfUser, from?: string, to?: string) {
    const employee = await this.resolveEmployee(user);
    return this.attendance.report(employee.id, from, to);
  }
}
