import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import {
  AttendanceStatus,
  type AttendanceDayInclude,
  type AttendanceDayUpdateInput,
  type AttendanceMethod,
  type AttendanceSessionSource,
  type TransactionClient,
} from '../database/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { ShiftService } from '../hr-shifts/hr-shifts.service';
import { deriveDayMetrics } from './attendance-derivation';
import { dhakaDateParts } from '../common/utils/dhaka-time';
import {
  dhakaToday,
  dhakaDateOf,
  parseLocalDate,
  dhakaStartOfDay,
  dhakaRangeForToday,
} from './attendance-date';
import { loadProfileDisplays } from '../common/identity/profile-display';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import {
  HrAttendanceDrizzleRepository,
} from './hr-attendance-drizzle.repository';
import {
  HrAttendanceDailyOverviewDrizzleRepository,
  selectHrAttendanceDailyOverview,
} from './hr-attendance-daily-overview-drizzle.repository';
import {
  HrAttendanceReportDrizzleRepository,
  selectHrAttendanceReport,
  type ReportDayData,
} from './hr-attendance-report-drizzle.repository';
import {
  HrAttendanceHistoryDrizzleRepository,
  selectHrAttendanceHistory,
  type HistoryDayRow,
} from './hr-attendance-history-drizzle.repository';
import {
  HrAttendanceSettingsModeDrizzleRepository,
  selectHrAttendanceSettingsMode,
} from './hr-attendance-settings-mode-drizzle.repository';
import {
  HrAttendanceDayStateDrizzleRepository,
  selectHrAttendanceDayState,
} from './hr-attendance-day-state-drizzle.repository';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';

const DAY_INCLUDE = {
  sessions: {
    include: { breaks: true },
    orderBy: { checkInAt: 'asc' as const },
  },
} satisfies AttendanceDayInclude;

/** AttendanceDay scalars + sessions/breaks, mirroring DAY_INCLUDE. */
interface DayWithSessions {
  tenantId: string;
  id: string;
  employeeId: string;
  date: Date;
  status: AttendanceStatus;
  attendanceMethod: AttendanceMethod;
  workedMinutes: number | null;
  breakMinutes: number | null;
  scheduledMinutes: number | null;
  overtimeMinutes: number | null;
  lateMinutes: number | null;
  earlyLeaveMinutes: number | null;
  outsideShift: boolean;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
  sessions: {
    tenantId: string;
    id: string;
    dayId: string;
    source: AttendanceSessionSource;
    deviceId: string | null;
    checkInAt: Date;
    checkOutAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    breaks: {
      tenantId: string;
      id: string;
      sessionId: string;
      startedAt: Date;
      endedAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
    }[];
  }[];
}

const STATUS_VALUES: string[] = Object.values(AttendanceStatus);

/** Structural punch shape shared by Prisma + packet52-B SQL rows. */
type PunchSession = {
  id: string;
  checkInAt: Date;
  checkOutAt: Date | null;
  breaks: { id: string; startedAt: Date; endedAt: Date | null }[];
};


export interface MachineEventInput {
  employeeId: string;
  deviceId: string;
  eventType: 'CHECK_IN' | 'CHECK_OUT' | 'BREAK_START' | 'BREAK_END' | 'PUNCH';
  occurredAt: Date;
}



@Injectable()
export class HrAttendanceService {
  private readonly drizzleReads?: HrAttendanceDrizzleRepository;
  private readonly dailyOverviewRepo?: HrAttendanceDailyOverviewDrizzleRepository;
  private readonly reportRepo?: HrAttendanceReportDrizzleRepository;
  private readonly historyRepo?: HrAttendanceHistoryDrizzleRepository;
  private readonly settingsModeRepo?: HrAttendanceSettingsModeDrizzleRepository;
  private readonly dayStateRepo?: HrAttendanceDayStateDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional (appended
   * after the existing params) so existing tests and any boot
   * without those modules keep working on the Prisma path
   * (fail-to-Prisma). HrAttendanceModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  private readonly db: LaneDPinnedClient;
  constructor(
    private prisma: PrismaService,
    private shifts: ShiftService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.db = laneDPinned(database, prisma);
    this.drizzleReads = database
      ? new HrAttendanceDrizzleRepository(database)
      : undefined;
    this.dailyOverviewRepo = database
      ? new HrAttendanceDailyOverviewDrizzleRepository(database)
      : undefined;
    this.reportRepo = database
      ? new HrAttendanceReportDrizzleRepository(database)
      : undefined;
    this.historyRepo = database
      ? new HrAttendanceHistoryDrizzleRepository(database)
      : undefined;
    this.settingsModeRepo = database
      ? new HrAttendanceSettingsModeDrizzleRepository(database)
      : undefined;
    this.dayStateRepo = database
      ? new HrAttendanceDayStateDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet8 batch C, hr-leave pattern):
   * the closure-flag system is the only enable path —
   * 'hr-attendance.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_HR_ATTENDANCE_READS (+ optional tenant
   * cohort), gated by the DRIZZLE_DATABASE_ENABLED master switch.
   * Anything else — flags unwired, default off, master off,
   * cohort mismatch — is the Prisma path. Rollback is flipping
   * the closure flag off.
   *
   * Scope is the two bounded paginated list reads ONLY (findAll/
   * listAdjustments). All writes + internal checks and
   * getDayState (shift metrics) stay on Prisma; dailyOverview
   * converted packet46-B under its own closure
   * ('hr-attendance.daily-overview', flag OFF), report converted
   * packet47-B under its own closure ('hr-attendance.report',
   * flag OFF), history converted packet48-B under its own
   * closure ('hr-attendance.history', flag OFF), getSettings
   * mode leg converted packet51-B under its own closure
   * ('hr-attendance.settings-mode', flag OFF; effectiveMethod
   * derivation shared, write gates' write paths stay Prisma),
   * getDayState employee-method + day/sessions/breaks legs
   * converted packet52-B under its own closure
   * ('hr-attendance.day-state', flag OFF; metrics derivation
   * shared, runDayTx state machine stays Prisma).
   * See hr-attendance-drizzle.repository.ts header.
   *
   * The cohort check uses the tenant from request context when
   * one is present (cohort configured + no tenant = off, per
   * closure-flag semantics); requireTenantId() runs only once
   * Drizzle is selected, for the query itself, so the Prisma
   * path never gains a tenant-context requirement it did not
   * have. Enabled but no DatabaseService wired is a
   * misconfiguration and throws — silently serving Prisma would
   * mask it, and a Drizzle error likewise surfaces instead of
   * falling back.
   *
   * The 'hr-attendance.reads' registry entry + env companions
   * land in the packet8 integration packet (not touched here);
   * defaults off (fail-to-Prisma) until then.
   */
  private drizzleRead(): {
    repository: HrAttendanceDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "hr-attendance.reads" is enabled but DatabaseService ' +
          'is not wired into HrAttendanceModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet18c, categories pattern):
   * 'hr-attendance.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_HR_ATTENDANCE_WRITES (+ optional _TENANTS
   * cohort), gated by DRIZZLE_DATABASE_ENABLED. Default off =
   * Prisma; rollback is flipping the flag off. Registry entry +
   * env companions land in the packet18 integration packet (not
   * touched here; the ClosureKey cast goes away then).
   * Flags-unwired short-circuits first. Scope: createDay,
   * closeSession, adjust. PINNED: runDayTx state machine
   * (checkIn/breaks/checkOut/machine ingest — day lock,
   * exactly-once punches, overtime materialize).
   */
  private drizzleWrite(): {
    repository: HrAttendanceDrizzleRepository;
    tenantId: string;
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "hr-attendance.writes" is enabled but ' +
          'DatabaseService is not wired into HrAttendanceModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /** loadEmployee on the selected write path (same 404). */
  private async loadEmployeeForWrite(
    drizzle: ReturnType<HrAttendanceService['drizzleWrite']>,
    employeeId: string,
  ): Promise<{ id: string; status: string; attendanceMethod: string }> {
    if (drizzle) {
      const employee = await drizzle.repository.employeeForWrite(
        drizzle.tenantId,
        employeeId,
      );
      if (!employee) throw new NotFoundException('Employee not found');
      return employee;
    }
    const employee = await this.loadEmployee(employeeId);
    return {
      id: employee.id,
      status: employee.status,
      attendanceMethod: employee.attendanceMethod ?? 'APP',
    };
  }

  /**
   * The admin attendance lists read `employee.betterAuthUser.name`.
   * Names live on UserProfile now — re-attach that compatibility
   * shape (tenant BA row deleted) for a page of rows carrying an
   * employee selected with `betterAuthUserId`.
   */
  private async withEmployeeNames<
    T extends { employee?: { betterAuthUserId: string } | null },
  >(rows: T[]): Promise<T[]> {
    if (rows.length === 0) return rows;
    const ids = rows
      .map((r) => r.employee?.betterAuthUserId)
      .filter(Boolean) as string[];
    const displays = await loadProfileDisplays(this.db, ids);
    return rows.map((row) => {
      const emp: any = row.employee;
      if (!emp) return row;
      return {
        ...row,
        employee: {
          ...emp,
          betterAuthUser: {
            name: displays.get(emp.betterAuthUserId)?.name ?? '',
          },
        },
      };
    });
  }

  /**
   * Resolve a user-supplied local date string to the stored UTC-midnight
   * convention, or — when absent — the server-authoritative Dhaka "today".
   * `now` is an injection point for tests; production callers never pass it.
   */
  private resolveDate(date?: string, now?: Date): Date {
    if (!date) return dhakaStartOfDay(dhakaToday(now));
    try {
      return parseLocalDate(date);
    } catch {
      throw new BadRequestException(`Invalid date '${date}'`);
    }
  }

  private missingCheckoutOf(sessions: { checkOutAt?: Date | null }[]): boolean {
    return (sessions ?? []).some((s) => !s.checkOutAt);
  }

  private async loadEmployee(employeeId: string) {
    const employee = await this.db.employee.findFirst({
      where: { id: employeeId },
    });
    if (!employee) throw new NotFoundException('Employee not found');
    return employee;
  }

  // ------------------------------------------------------------------
  // Settings & mode enforcement
  // ------------------------------------------------------------------

  async getSettings(): Promise<{ mode: 'APP' | 'MACHINE' | 'BOTH' }> {
    // Packet51-B whole-op dual-path ('hr-attendance.settings-mode',
    // flag OFF = exact Prisma leg below): the mode lookup only;
    // effectiveMethod/enforceMachinePath derivation and every
    // write it gates stay shared/Prisma on both paths.
    // Context-less stays Prisma; enabled-but-unwired throws.
    const drizzle = selectHrAttendanceSettingsMode(
      this.flags,
      this.settingsModeRepo,
    );
    // Packet56-G shadow (OFF): mode-only dual-read compare
    // (Prisma leg projected to {mode}); attendance writes
    // are never dual-executed.
    
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.settingsModeRepo;
    const settings = (await drizzle.repository.findMode(drizzle.tenantId));
    return { mode: settings?.mode ?? 'APP' };
  }

  /**
   * App-path permission for an employee given the global mode.
   * APP mode: app events authoritative (employee method ignored, NONE excepted).
   * MACHINE mode: app check-in blocked for ALL employees.
   * BOTH: per employee method.
   */
  async effectiveMethod(employee: {
    attendanceMethod?: string | null;
  }): Promise<{
    allowed: boolean;
    method: string;
    blockedReason?: string;
  }> {
    const { mode } = await this.getSettings();
    if (employee.attendanceMethod === 'NONE') {
      return {
        allowed: false,
        method: 'NONE',
        blockedReason: "This employee's attendance is disabled.",
      };
    }
    if (mode === 'MACHINE') {
      return {
        allowed: false,
        method: employee.attendanceMethod ?? 'APP',
        blockedReason: 'Application attendance is disabled in MACHINE mode.',
      };
    }
    if (mode === 'BOTH' && employee.attendanceMethod === 'MACHINE') {
      return {
        allowed: false,
        method: 'MACHINE',
        blockedReason:
          'This employee uses machine attendance. Application check-in is disabled.',
      };
    }
    return {
      allowed: true,
      method: mode === 'BOTH' ? (employee.attendanceMethod ?? 'APP') : 'APP',
    };
  }

  private async enforceAppPath(employee: { attendanceMethod?: string | null }) {
    const res = await this.effectiveMethod(employee);
    if (!res.allowed) {
      throw new BadRequestException(res.blockedReason);
    }
  }

  private async enforceMachinePath(employee: {
    attendanceMethod?: string | null;
  }) {
    const { mode } = await this.getSettings();
    if (employee.attendanceMethod === 'NONE') {
      throw new BadRequestException("This employee's attendance is disabled.");
    }
    if (mode === 'APP') {
      throw new BadRequestException(
        'Machine attendance is disabled in APP mode.',
      );
    }
    if (mode === 'BOTH' && employee.attendanceMethod !== 'MACHINE') {
      throw new BadRequestException(
        'This employee uses application attendance. Machine events are disabled.',
      );
    }
  }

  // ------------------------------------------------------------------
  // Day lock + transaction helpers
  // ------------------------------------------------------------------

  private findDayById(tx: TransactionClient, id: string) {
    return tx.attendanceDay.findFirst({
      where: { id },
      include: DAY_INCLUDE,
    });
  }

  /**
   * Runs a state transition inside an interactive transaction that locks the
   * AttendanceDay row for (employeeId, date). Concurrent transitions for the
   * same day serialize on the lock; day creation races surface as P2002 and
   * are mapped to a friendly 409.
   */
  private async runDayTx<T>(
    employeeId: string,
    date: Date,
    fn: (tx: TransactionClient, day: DayWithSessions) => Promise<T>,
    opts: {
      createDay?: boolean;
      dayMethod?: string;
      note?: string;
      missingDayMessage?: string;
    } = {},
  ): Promise<T> {
    try {
      return await this.db.$transaction(async (tx) => {
        const locked: { id: string }[] = await tx.$queryRaw`
          SELECT id FROM "AttendanceDay"
          WHERE "employeeId" = ${employeeId} AND date = ${date}::date
          FOR UPDATE
        `;
        let day: DayWithSessions | null =
          locked.length > 0 ? await this.findDayById(tx, locked[0].id) : null;
        if (!day) {
          if (!opts.createDay) {
            throw new BadRequestException(
              opts.missingDayMessage ??
                'Check In করার আগে Break শুরু করা যাবে না।',
            );
          }
          const created = await tx.attendanceDay.create({
            data: {
              employeeId,
              date,
              status: 'PRESENT',
              attendanceMethod: (opts.dayMethod as any) ?? 'APP',
              note: opts.note ?? null,
            },
          });
          day = { ...created, sessions: [] } as DayWithSessions;
        } else if (opts.note !== undefined) {
          day = await tx.attendanceDay.update({
            where: { id: day.id },
            data: { note: opts.note },
            include: DAY_INCLUDE,
          });
        }
        if (!day) {
          throw new BadRequestException(
            opts.missingDayMessage ??
              'Check In করার আগে Break শুরু করা যাবে না।',
          );
        }
        return fn(tx, day);
      });
    } catch (err) {
      // Concurrent day creation for the same (employeeId, date) — friendly 409.
      if ((err as { code?: string } | null)?.code === 'P2002') {
        throw new ConflictException(
          'এই Employee-এর জন্য আজকের Attendance ইতিমধ্যে শুরু হয়েছে।',
        );
      }
      throw err;
    }
  }

  private openSessionOf(day: { sessions: PunchSession[] }) {
    return day.sessions.find((s) => !s.checkOutAt);
  }

  private openBreakOf(session: PunchSession) {
    return session.breaks.find((b) => !b.endedAt);
  }

  /** worked = Σ(checkIn→checkOut per session, open counted to `at`) − Σ(break durations, running counted to `at`). */
  private computeMinutes(sessions: PunchSession[], at: Date) {
    let workedMs = 0;
    let breakMs = 0;
    for (const s of sessions) {
      const end = s.checkOutAt ?? at;
      workedMs += Math.max(0, end.getTime() - s.checkInAt.getTime());
      for (const b of s.breaks) {
        const bend = b.endedAt ?? at;
        const dur = Math.max(0, bend.getTime() - b.startedAt.getTime());
        breakMs += dur;
        workedMs -= dur;
      }
    }
    return {
      workedMinutes: Math.max(0, Math.floor(workedMs / 60000)),
      breakMinutes: Math.max(0, Math.floor(breakMs / 60000)),
      // Second precision for the header clock pill's counting elapsed time;
      // minutes alone would make it tick from a value up to 59s stale.
      workedSeconds: Math.max(0, Math.floor(workedMs / 1000)),
      breakSeconds: Math.max(0, Math.floor(breakMs / 1000)),
    };
  }

  /**
   * Recompute the shift-derived metrics for a day. Returns the metrics without
   * writing, so read paths can use them too.
   *
   * A day with no shift resolves to all-null metrics — never zero — so a
   * weekly-off or leave day can never accumulate phantom overtime.
   */
  private async metricsFor(
    employeeId: string,
    day: Date,
    sessions: PunchSession[],
    workedMinutes: number,
    at: Date,
  ) {
    const shift = await this.shifts.resolveFor(employeeId, day);
    return deriveDayMetrics({
      day,
      workedMinutes,
      shift,
      sessions: sessions.map((s) => ({
        checkInAt: s.checkInAt,
        checkOutAt: s.checkOutAt,
      })),
      at,
    });
  }

  private async materializeDay(
    tx: TransactionClient,
    day: DayWithSessions,
    at: Date,
    note?: string,
  ) {
    const { workedMinutes, breakMinutes } = this.computeMinutes(
      day.sessions,
      at,
    );
    const metrics = await this.metricsFor(
      day.employeeId,
      day.date,
      day.sessions,
      workedMinutes,
      at,
    );

    const data: AttendanceDayUpdateInput = {
      workedMinutes,
      breakMinutes,
      scheduledMinutes: metrics.scheduledMinutes,
      overtimeMinutes: metrics.overtimeMinutes,
      lateMinutes: metrics.lateMinutes,
      earlyLeaveMinutes: metrics.earlyLeaveMinutes,
      outsideShift: metrics.outsideShift,
    };
    if (note !== undefined) data.note = note;

    // LATE is derived, not hand-set — which finally makes the "Late" tile mean
    // something. A manual adjustment for `status` must win, so only a day that
    // is still at the auto-assigned PRESENT is promoted.
    if (metrics.lateMinutes !== null && metrics.lateMinutes > 0) {
      const manuallySet = await tx.attendanceAdjustment.findFirst({
        where: { dayId: day.id, field: 'status' },
        select: { id: true },
      });
      if (!manuallySet && (day.status === 'PRESENT' || day.status === 'LATE')) {
        data.status = 'LATE';
      }
    }

    await tx.attendanceDay.update({ where: { id: day.id }, data });
    day.workedMinutes = workedMinutes;
    day.breakMinutes = breakMinutes;
    day.scheduledMinutes = metrics.scheduledMinutes;
    day.overtimeMinutes = metrics.overtimeMinutes;
    day.lateMinutes = metrics.lateMinutes;
    day.earlyLeaveMinutes = metrics.earlyLeaveMinutes;
    day.outsideShift = metrics.outsideShift;
    if (data.status) day.status = data.status as AttendanceStatus;
    return day;
  }

  // ------------------------------------------------------------------
  // State machine (APP flow)
  // ------------------------------------------------------------------

  async checkIn(
    employeeId: string,
    opts: { note?: string; date?: string; now?: Date } = {},
  ) {
    const employee = await this.loadEmployee(employeeId);
    if (employee.status === 'terminated' || employee.status === 'inactive') {
      throw new BadRequestException(
        `Cannot record attendance for an ${employee.status} employee`,
      );
    }
    await this.enforceAppPath(employee);
    const date = this.resolveDate(opts.date, opts.now);
    return this.runDayTx(
      employeeId,
      date,
      async (tx, day) => {
        if (this.openSessionOf(day)) {
          throw new ConflictException(
            'এই Employee-এর জন্য আজকের Attendance ইতিমধ্যে শুরু হয়েছে।',
          );
        }
        return tx.attendanceSession.create({
          data: { dayId: day.id, source: 'APP', checkInAt: new Date() },
        });
      },
      {
        createDay: true,
        dayMethod: employee.attendanceMethod,
        note: opts.note,
      },
    );
  }

  async breakStart(
    employeeId: string,
    opts: { date?: string; now?: Date } = {},
  ) {
    const employee = await this.loadEmployee(employeeId);
    await this.enforceAppPath(employee);
    const date = this.resolveDate(opts.date, opts.now);
    return this.runDayTx(
      employeeId,
      date,
      async (tx, day) => {
        const session = this.openSessionOf(day);
        if (!session) {
          throw new BadRequestException(
            'Check In করার আগে Break শুরু করা যাবে না।',
          );
        }
        if (this.openBreakOf(session)) {
          throw new ConflictException('ইতিমধ্যে Break চলছে।');
        }
        return tx.attendanceBreak.create({
          data: { sessionId: session.id, startedAt: new Date() },
        });
      },
      {
        createDay: false,
        missingDayMessage: 'Check In করার আগে Break শুরু করা যাবে না।',
      },
    );
  }

  async breakEnd(employeeId: string, opts: { date?: string; now?: Date } = {}) {
    const employee = await this.loadEmployee(employeeId);
    await this.enforceAppPath(employee);
    const date = this.resolveDate(opts.date, opts.now);
    return this.runDayTx(
      employeeId,
      date,
      async (tx, day) => {
        const session = this.openSessionOf(day);
        if (!session) {
          throw new BadRequestException('কোনো চলমান Session নেই।');
        }
        const brk = this.openBreakOf(session);
        if (!brk) {
          throw new BadRequestException('কোনো চলমান Break নেই।');
        }
        return tx.attendanceBreak.update({
          where: { id: brk.id },
          data: { endedAt: new Date() },
        });
      },
      { createDay: false, missingDayMessage: 'কোনো চলমান Session নেই।' },
    );
  }

  async checkOut(
    employeeId: string,
    opts: { note?: string; date?: string; now?: Date } = {},
  ) {
    const employee = await this.loadEmployee(employeeId);
    await this.enforceAppPath(employee);
    const date = this.resolveDate(opts.date, opts.now);
    return this.runDayTx(
      employeeId,
      date,
      async (tx, day) => {
        const session = this.openSessionOf(day);
        if (!session) {
          throw new BadRequestException('কোনো চলমান Session নেই।');
        }
        if (this.openBreakOf(session)) {
          throw new BadRequestException(
            'Check Out করার আগে active Break শেষ করুন।',
          );
        }
        const at = new Date();
        session.checkOutAt = at;
        return tx.attendanceSession
          .update({ where: { id: session.id }, data: { checkOutAt: at } })
          .then(() => this.materializeDay(tx, day, at, opts.note));
      },
      { createDay: false, missingDayMessage: 'কোনো চলমান Session নেই।' },
    );
  }

  // ------------------------------------------------------------------
  // Manual absence days (G-03) & missing-checkout close (G-12)
  // ------------------------------------------------------------------

  async createDay(
    dto: {
      employeeId: string;
      date: string;
      status: 'ABSENT' | 'ON_LEAVE' | 'WEEKLY_OFF';
      reason: string;
      note?: string;
    },
    actorId?: string,
  ) {
    const date = parseLocalDate(dto.date);
    const drizzle = this.drizzleWrite();
    const employee = await this.loadEmployeeForWrite(drizzle, dto.employeeId);
    if (employee.status === 'terminated' || employee.status === 'inactive') {
      throw new BadRequestException(
        'Cannot record attendance for a terminated/inactive employee',
      );
    }
    if (!dto.reason) {
      throw new BadRequestException('Adjustment reason is required');
    }
    const status = dto.status;
    if (!['ABSENT', 'ON_LEAVE', 'WEEKLY_OFF'].includes(status)) {
      throw new BadRequestException(
        `Invalid status '${status}'. Allowed: ABSENT, ON_LEAVE, WEEKLY_OFF`,
      );
    }
    {
      return drizzle.repository.createDay(drizzle.tenantId, {
        employeeId: employee.id,
        date,
        status,
        attendanceMethod: employee.attendanceMethod ?? 'APP',
        note: dto.note ?? null,
        reason: dto.reason,
        actorId,
      });
    }
  }

  async closeSession(dto: { dayId: string; reason: string }, actorId?: string) {
    if (!dto.reason) {
      throw new BadRequestException('Adjustment reason is required');
    }
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.closeSession(
        drizzle.tenantId,
        dto.dayId,
        dto.reason,
        actorId,
        (sessions, at) =>
          this.computeMinutes(sessions as DayWithSessions['sessions'], at),
      );
    }
  }

  // ------------------------------------------------------------------
  // Day state for the UI
  // ------------------------------------------------------------------

  async getDayState(employeeId: string, date?: string, now?: Date) {
    const d = date ? this.resolveDate(date) : dhakaRangeForToday(now).from;
    // Expose the app-path gate so any client can hide/disable check-in instead of
    // rendering a live button that is guaranteed to 400 under MACHINE mode.
    // Packet52-B whole-op dual-path ('hr-attendance.day-state',
    // flag OFF = exact Prisma legs): employee-method leg, then
    // effectiveMethod/getSettings shared, then day leg — original
    // statement order; metrics derivation shared, writes Prisma.
    // Context-less stays Prisma; enabled-but-unwired throws.
    const drizzle = selectHrAttendanceDayState(this.flags, this.dayStateRepo);
    const employee = (await drizzle.repository.employeeAttendanceMethod(
          drizzle.tenantId,
          employeeId,
        ));
    if (!employee) throw new NotFoundException('Employee not found');
    const access = await this.effectiveMethod(employee);
    const gate = {
      appAllowed: access.allowed,
      appMethod: access.method,
      ...(access.blockedReason
        ? { appBlockedReason: access.blockedReason }
        : {}),
    };
    // Packet57-G shadow (OFF): day+sessions row dual-read
    // compare at the day leg only (employee-method leg above
    // not shadowed); punches/adjust writes never dual-executed.
    
    const tenantId = getTenantContext()?.tenantId;
    const dayRepo = this.dayStateRepo;
    const day: HistoryDayRow | null = (await drizzle.repository.dayState(drizzle.tenantId, employeeId, d));
    const nowDate = new Date();

    // Shift metrics are resolved for EVERY state, including before any punch.
    // An employee who has not checked in yet should still see the hours they
    // are scheduled for — that is what makes the widget useful at 08:00. With
    // no sessions the derived metrics are all zero/null by definition.
    const live = await this.metricsFor(
      employeeId,
      d,
      day?.sessions ?? [],
      day ? this.computeMinutes(day.sessions, nowDate).workedMinutes : 0,
      nowDate,
    );

    if (!day) {
      return {
        state: 'none',
        workedMinutes: 0,
        breakMinutes: 0,
        workedSeconds: 0,
        breakSeconds: 0,
        missingCheckout: false,
        ...live,
        ...gate,
      };
    }
    if (day.sessions.length === 0) {
      return {
        state: 'before_work',
        workedMinutes: 0,
        breakMinutes: 0,
        workedSeconds: 0,
        breakSeconds: 0,
        missingCheckout: false,
        ...live,
        ...gate,
      };
    }
    const open = this.openSessionOf(day);
    if (open) {
      const { workedMinutes, breakMinutes, workedSeconds, breakSeconds } =
        this.computeMinutes(day.sessions, nowDate);
      const openBreak = this.openBreakOf(open);
      return {
        state: openBreak ? 'on_break' : 'working',
        checkInAt: open.checkInAt,
        workedMinutes,
        breakMinutes,
        workedSeconds,
        breakSeconds,
        // Current break's start, so the pill counts THIS break up from
        // zero instead of showing the day's accumulated break total.
        ...(openBreak ? { breakStartedAt: openBreak.startedAt } : {}),
        missingCheckout: true,
        ...live,
        ...gate,
      };
    }
    const first = day.sessions[0];
    const last = day.sessions[day.sessions.length - 1];
    const { workedMinutes, breakMinutes, workedSeconds, breakSeconds } =
      this.computeMinutes(day.sessions, nowDate);
    return {
      state: 'checked_out',
      checkInAt: first.checkInAt,
      checkOutAt: last.checkOutAt ?? undefined,
      workedMinutes: day.workedMinutes ?? workedMinutes,
      breakMinutes: day.breakMinutes ?? breakMinutes,
      // Static total for the pill; stored (possibly adjusted) minutes win
      // over the session-derived seconds so pill and popover agree.
      workedSeconds:
        day.workedMinutes != null ? day.workedMinutes * 60 : workedSeconds,
      breakSeconds:
        day.breakMinutes != null ? day.breakMinutes * 60 : breakSeconds,
      missingCheckout: false,
      // Stored metrics were written at check-out. If a shift has since been
      // assigned for this weekday, recompute rather than reporting the stale
      // nulls the day was checked out with.
      ...(day.scheduledMinutes === null
        ? live
        : {
            scheduledMinutes: day.scheduledMinutes,
            overtimeMinutes: day.overtimeMinutes,
            lateMinutes: day.lateMinutes,
            earlyLeaveMinutes: day.earlyLeaveMinutes,
            outsideShift: day.outsideShift,
          }),
      ...gate,
    };
  }

  // ------------------------------------------------------------------
  // Manager adjustments (audit trail)
  // ------------------------------------------------------------------

  

  async adjust(
    employeeId: string,
    dto: {
      field: string;
      originalValue?: string;
      correctedValue?: string;
      reason?: string;
      dayId?: string;
      sessionId?: string;
      breakId?: string;
    },
    actorId?: string,
  ) {
    const drizzle = this.drizzleWrite();
    await this.loadEmployeeForWrite(drizzle, employeeId);

    const FIELD_DAY = ['status', 'workedMinutes', 'breakMinutes'];
    const FIELD_SESSION = ['checkInAt', 'checkOutAt'];
    const FIELD_BREAK = ['startedAt', 'endedAt'];
    const ALL_FIELDS = [...FIELD_DAY, ...FIELD_SESSION, ...FIELD_BREAK];

    if (!dto.field || !ALL_FIELDS.includes(dto.field)) {
      throw new BadRequestException(
        `Unknown adjustment field '${dto.field}'. Allowed: ${ALL_FIELDS.join(', ')}`,
      );
    }
    if (!dto.reason) {
      throw new BadRequestException('Adjustment reason is required');
    }
    if (dto.correctedValue === undefined || dto.correctedValue === '') {
      throw new BadRequestException('correctedValue is required');
    }
    const reason = dto.reason;
    const correctedValue = dto.correctedValue;

    {
      return drizzle.repository.adjust(drizzle.tenantId, {
        employeeId,
        field: dto.field,
        originalValue: dto.originalValue,
        correctedValue,
        reason,
        dayId: dto.dayId,
        sessionId: dto.sessionId,
        breakId: dto.breakId,
        actorId,
        statusValues: STATUS_VALUES,
      });
    }
  }

  async listAdjustments(employeeId?: string, page = 1, perPage = 20) {
    page = Math.max(1, page);
    perPage = Math.max(1, Math.min(100, perPage));
    const drizzle = this.drizzleRead();
    {
      const { data, meta } = await drizzle.repository.listAdjustments(
        drizzle.tenantId,
        page,
        perPage,
        employeeId,
      );
      return { data: await this.withEmployeeNames(data), meta };
    }
  }

  // ------------------------------------------------------------------
  // List / overview / history over the Day model
  // ------------------------------------------------------------------

  async findAll(
    filter: {
      date?: string;
      from?: string;
      to?: string;
      employeeId?: string;
      status?: string;
      departmentId?: string;
    } = {},
    page = 1,
    perPage = 20,
  ) {
    page = Math.max(1, page);
    perPage = Math.max(1, Math.min(100, perPage));
    // Date bounds resolve before path selection so an invalid
    // date throws the identical BadRequest on both paths.
    let dateGte: Date | undefined;
    let dateLte: Date | undefined;
    let dateLt: Date | undefined;
    if (filter.from || filter.to) {
      if (filter.from) dateGte = this.resolveDate(filter.from);
      if (filter.to) dateLte = this.resolveDate(filter.to);
    } else if (filter.date) {
      dateGte = this.resolveDate(filter.date);
      dateLt = new Date(dateGte.getTime() + 86400000);
    }
    const drizzle = this.drizzleRead();
    {
      const { data, meta } = await drizzle.repository.findAll(
        drizzle.tenantId,
        page,
        perPage,
        {
          employeeId: filter.employeeId,
          status: filter.status,
          departmentId: filter.departmentId,
          dateGte,
          dateLte,
          dateLt,
        },
      );
      return {
        data: (await this.withEmployeeNames(data)).map((row) => ({
          ...row,
          missingCheckout: this.missingCheckoutOf(row.sessions),
        })),
        meta,
      };
    }
  }

  async dailyOverview(dateStr: string) {
    const date = this.resolveDate(dateStr);
    // Packet46-B 'hr-attendance.daily-overview' (flag OFF,
    // whole-op): date resolves before selection so an invalid
    // date throws the identical BadRequest on both paths;
    // context-less callers stay Prisma (selector-pinned).
    const drizzle = selectHrAttendanceDailyOverview(
      this.flags,
      this.dailyOverviewRepo,
    );
    {
      const data = await drizzle.repository.dailyOverview(
        drizzle.tenantId,
        date,
        new Date(date.getTime() - 86400000),
      );
      return { date, ...data };
    }
  }

  async history(employeeId: string, from?: string, to?: string) {
    // Packet48-B 'hr-attendance.history' (flag OFF, whole-op):
    // bounds resolve (from before to) before selection so an
    // invalid date throws the identical BadRequest on both
    // paths; context-less callers stay Prisma (selector-pinned).
    const fromDate = from ? this.resolveDate(from) : undefined;
    const toDate = to ? this.resolveDate(to) : undefined;
    const drizzle = selectHrAttendanceHistory(this.flags, this.historyRepo);
    let rows: HistoryDayRow[];
    {
      rows = await drizzle.repository.history(
        drizzle.tenantId,
        employeeId,
        fromDate,
        toDate,
      );
    }
    return rows.map((row) => ({
      ...row,
      missingCheckout: this.missingCheckoutOf(row.sessions),
    }));
  }

  /**
   * Derived attendance report (G-18). Pure read — never auto-generates days.
   * present = days with any session OR status PRESENT;
   * absent = daysInRange − present − leaveDays − weeklyOffDays (>=0).
   */
  async report(employeeId: string, from?: string, to?: string, now?: Date) {
    const today = dhakaDateParts(now ?? new Date());
    const y = today.year;
    const m = String(today.month).padStart(2, '0');
    const fromStr = from ?? `${y}-${m}-01`;
    const toStr =
      to ??
      `${y}-${m}-${String(new Date(Date.UTC(y, today.month, 0)).getUTCDate()).padStart(2, '0')}`;

    // Packet47-B 'hr-attendance.report' (flag OFF, whole-op):
    // existence + days/leaves/weekly-offs fold into one read-only
    // tx; the range resolves inside it after the existence leg,
    // so missing-employee + invalid-date still 404s before the
    // BadRequest, exactly as the Prisma order below.
    // Context-less callers stay Prisma (selector-pinned).
    const drizzle = selectHrAttendanceReport(this.flags, this.reportRepo);
    {
      let range: { fromDate: Date; toDate: Date } | undefined;
      const data = await drizzle.repository.reportData(
        drizzle.tenantId,
        employeeId,
        () => {
          range = {
            fromDate: this.resolveDate(fromStr),
            toDate: this.resolveDate(toStr),
          };
          return range;
        },
      );
      if (!data || !range) throw new NotFoundException('Employee not found');
      return this.buildReport(
        employeeId,
        fromStr,
        toStr,
        range.fromDate,
        range.toDate,
        data.days,
        data.leaves,
        data.weeklyOffs,
      );
    }
  }

  /** Single-sourced report rollup for both paths (packet47-B). */
  private buildReport(
    employeeId: string,
    fromStr: string,
    toStr: string,
    fromDate: Date,
    toDate: Date,
    days: ReportDayData[],
    leaves: { startDate: Date; endDate: Date }[],
    weeklyOffs: {
      dayOfWeek: number;
      effectiveFrom: Date;
      effectiveTo: Date | null;
    }[],
  ) {
    const dayByKey = new Map<string, ReportDayData>();
    for (const day of days)
      dayByKey.set(day.date.toISOString().slice(0, 10), day);

    const leaveSet = new Set<string>();
    for (const lv of leaves) {
      let cursor = lv.startDate > fromDate ? lv.startDate : fromDate;
      while (cursor <= toDate && cursor <= lv.endDate) {
        leaveSet.add(cursor.toISOString().slice(0, 10));
        cursor = new Date(cursor.getTime() + 86400000);
      }
    }

    const weeklyOffSet = new Set<string>();
    for (const wo of weeklyOffs) {
      const from = wo.effectiveFrom > fromDate ? wo.effectiveFrom : fromDate;
      const effTo = wo.effectiveTo;
      for (let t = fromDate.getTime(); t <= toDate.getTime(); t += 86400000) {
        const d = new Date(t);
        if (d.getUTCDay() !== wo.dayOfWeek) continue;
        if (d < from) continue;
        if (effTo && d > effTo) continue;
        weeklyOffSet.add(d.toISOString().slice(0, 10));
      }
    }

    const first = fromDate.getTime();
    const last = toDate.getTime();
    const daysInRange = Math.round((last - first) / 86400000) + 1;
    let present = 0;
    let missingCheckout = 0;
    let workedMinutes = 0;
    let breakMinutes = 0;
    let overtimeMinutes = 0;
    let scheduledMinutes = 0;
    let daysWithOvertime = 0;
    let daysLate = 0;
    let totalLateMinutes = 0;
    let earlyLeaveMinutes = 0;
    let daysOutsideShift = 0;
    const rows: {
      date: string;
      status: string | null;
      present: boolean;
      leave: boolean;
      weeklyOff: boolean;
      workedMinutes: number;
      breakMinutes: number;
      missingCheckout: boolean;
      scheduledMinutes: number | null;
      overtimeMinutes: number | null;
      lateMinutes: number | null;
      earlyLeaveMinutes: number | null;
      outsideShift: boolean;
    }[] = [];
    for (let t = first; t <= last; t += 86400000) {
      const key = new Date(t).toISOString().slice(0, 10);
      const raw = dayByKey.get(key);
      const isPresent =
        !!raw && (raw.hasSessions || raw.status === 'PRESENT');
      const isLeave = leaveSet.has(key);
      const isWeeklyOff =
        weeklyOffSet.has(key) || (!!raw && raw.status === 'WEEKLY_OFF');
      const isMissing = !!raw && raw.hasOpenSession;
      if (isPresent) present += 1;
      if (isMissing) missingCheckout += 1;
      workedMinutes += raw?.workedMinutes ?? 0;
      breakMinutes += raw?.breakMinutes ?? 0;
      // Shift metrics are NULL on days with no shift — those contribute nothing
      // to the totals rather than dragging them to zero.
      overtimeMinutes += raw?.overtimeMinutes ?? 0;
      scheduledMinutes += raw?.scheduledMinutes ?? 0;
      earlyLeaveMinutes += raw?.earlyLeaveMinutes ?? 0;
      if ((raw?.overtimeMinutes ?? 0) > 0) daysWithOvertime += 1;
      if ((raw?.lateMinutes ?? 0) > 0) {
        daysLate += 1;
        totalLateMinutes += raw!.lateMinutes ?? 0;
      }
      if (raw?.outsideShift) daysOutsideShift += 1;
      rows.push({
        date: key,
        status: raw?.status ?? null,
        present: isPresent,
        leave: isLeave,
        weeklyOff: isWeeklyOff,
        workedMinutes: raw?.workedMinutes ?? 0,
        breakMinutes: raw?.breakMinutes ?? 0,
        missingCheckout: isMissing,
        scheduledMinutes: raw?.scheduledMinutes ?? null,
        overtimeMinutes: raw?.overtimeMinutes ?? null,
        lateMinutes: raw?.lateMinutes ?? null,
        earlyLeaveMinutes: raw?.earlyLeaveMinutes ?? null,
        outsideShift: raw?.outsideShift ?? false,
      });
    }

    const leaveDays = leaveSet.size;
    const weeklyOffDays = weeklyOffSet.size;
    return {
      employeeId,
      from: fromStr,
      to: toStr,
      daysInRange,
      present,
      absent: Math.max(0, daysInRange - present - leaveDays - weeklyOffDays),
      leaveDays,
      weeklyOffDays,
      missingCheckout,
      workedMinutes,
      breakMinutes,
      // Shift/overtime rollup. `hasShiftData` distinguishes "zero overtime
      // because none was worked" from "unknown — no shift is assigned at all".
      hasShiftData: scheduledMinutes > 0,
      scheduledMinutes,
      overtimeMinutes,
      daysWithOvertime,
      daysLate,
      lateMinutes: totalLateMinutes,
      earlyLeaveMinutes,
      daysOutsideShift,
      days: rows,
    };
  }

  // ------------------------------------------------------------------
  // Machine device ingestion (shared contract with the devices agent)
  // ------------------------------------------------------------------

  async ingestMachineEvent(
    employeeId: string,
    deviceId: string,
    eventType: 'CHECK_IN' | 'CHECK_OUT' | 'BREAK_START' | 'BREAK_END' | 'PUNCH',
    occurredAt: Date,
  ): Promise<{ dayId: string; sessionId?: string; breakId?: string }> {
    const EVENTS = [
      'CHECK_IN',
      'CHECK_OUT',
      'BREAK_START',
      'BREAK_END',
      'PUNCH',
    ];
    if (!EVENTS.includes(eventType)) {
      throw new BadRequestException(
        `Unknown machine event type '${eventType}'`,
      );
    }
    const employee = await this.loadEmployee(employeeId);
    await this.enforceMachinePath(employee);
    const date = dhakaStartOfDay(dhakaDateOf(occurredAt));

    return this.runDayTx(
      employeeId,
      date,
      async (tx, day) => {
        if (eventType === 'CHECK_IN' || eventType === 'PUNCH') {
          const open = this.openSessionOf(day);
          if (open) {
            if (eventType === 'CHECK_IN') {
              throw new ConflictException(
                'এই Employee-এর জন্য আজকের Attendance ইতিমধ্যে শুরু হয়েছে।',
              );
            }
            // PUNCH with an open session = one-punch checkout toggle.
            if (this.openBreakOf(open)) {
              throw new BadRequestException(
                'Break শেষ না করে Punch Out করা যাবে না।',
              );
            }
            open.checkOutAt = occurredAt;
            await tx.attendanceSession.update({
              where: { id: open.id },
              data: { checkOutAt: occurredAt },
            });
            await this.materializeDay(tx, day, occurredAt);
            return { dayId: day.id, sessionId: open.id };
          }
          const session = await tx.attendanceSession.create({
            data: {
              dayId: day.id,
              source: 'MACHINE',
              deviceId,
              checkInAt: occurredAt,
            },
          });
          return { dayId: day.id, sessionId: session.id };
        }

        if (eventType === 'BREAK_START' || eventType === 'BREAK_END') {
          const open = this.openSessionOf(day);
          if (!open) {
            throw new BadRequestException('কোনো চলমান Session নেই।');
          }
          const brk = this.openBreakOf(open);
          if (eventType === 'BREAK_START') {
            if (brk) throw new ConflictException('ইতিমধ্যে Break চলছে।');
            const created = await tx.attendanceBreak.create({
              data: { sessionId: open.id, startedAt: occurredAt },
            });
            return { dayId: day.id, sessionId: open.id, breakId: created.id };
          }
          if (!brk) {
            throw new BadRequestException('কোনো চলমান Break নেই।');
          }
          await tx.attendanceBreak.update({
            where: { id: brk.id },
            data: { endedAt: occurredAt },
          });
          return { dayId: day.id, sessionId: open.id, breakId: brk.id };
        }

        // CHECK_OUT
        const open = this.openSessionOf(day);
        if (!open) {
          throw new BadRequestException('কোনো চলমান Session নেই।');
        }
        if (this.openBreakOf(open)) {
          throw new BadRequestException(
            'Check Out করার আগে active Break শেষ করুন।',
          );
        }
        open.checkOutAt = occurredAt;
        await tx.attendanceSession.update({
          where: { id: open.id },
          data: { checkOutAt: occurredAt },
        });
        await this.materializeDay(tx, day, occurredAt);
        return { dayId: day.id, sessionId: open.id };
      },
      { createDay: true, dayMethod: employee.attendanceMethod },
    );
  }
}
