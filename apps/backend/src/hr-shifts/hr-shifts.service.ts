import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { HrShiftsDrizzleRepository } from './hr-shifts-drizzle.repository';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import {
  HrShiftsRotationResolutionDrizzleRepository,
  selectHrShiftsRotationResolution,
} from './hr-shifts-rotation-resolution-drizzle.repository';
import { HrShiftsEmployeeExistenceDrizzleRepository } from './hr-shifts-employee-existence-drizzle.repository';
import { HrShiftsPresetAssignmentGateDrizzleRepository } from './hr-shifts-preset-assignment-gate-drizzle.repository';
import {
  detectOvernight,
  parseWallClock,
  type DerivableShift,
} from '../hr-attendance/attendance-derivation';
import type {
  CreateShiftPresetDto,
  UpdateShiftPresetDto,
  FindOrCreateCustomPresetDto,
} from './dto/shift.dto';

const DAY_MS = 86400000;

@Injectable()
export class ShiftService {
  private readonly drizzleReads?: HrShiftsDrizzleRepository;
  private readonly rotationResolutionRepo?: HrShiftsRotationResolutionDrizzleRepository;
  private readonly employeeExistenceRepo?: HrShiftsEmployeeExistenceDrizzleRepository;
  private readonly presetAssignmentGateRepo?: HrShiftsPresetAssignmentGateDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional (appended
   * after the existing param) so existing tests and any boot
   * without those modules keep working on the Prisma path
   * (fail-to-Prisma). HrShiftsModule imports both; construction
   * never connects (lazy pool), so flag-off boot is unchanged.
   */
  constructor(
    private prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new HrShiftsDrizzleRepository(database)
      : undefined;
    this.rotationResolutionRepo = database
      ? new HrShiftsRotationResolutionDrizzleRepository(database)
      : undefined;
    this.employeeExistenceRepo = database
      ? new HrShiftsEmployeeExistenceDrizzleRepository(database)
      : undefined;
    this.presetAssignmentGateRepo = database
      ? new HrShiftsPresetAssignmentGateDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet7, notifications pattern): the
   * closure-flag system is the only enable path — 'hr-shifts.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_HR_SHIFTS_READS
   * (+ optional tenant cohort), gated by the
   * DRIZZLE_DATABASE_ENABLED master switch. Anything else — flags
   * unwired, default off, master off, cohort mismatch — is the
   * Prisma path. Rollback is flipping the closure flag off.
   *
   * Scope is the pure preset reads ONLY (listPresets/getPreset,
   * including their open-assignment includes). Preset writes and
   * rotation mutations are 'hr-shifts.writes'; getRotation +
   * resolveFor are 'hr-shifts.rotation-resolution' (packet44-B,
   * whole-op, flag OFF) — neither is served by this flag.
   * See hr-shifts-drizzle.repository.ts header.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per
   * closure-flag semantics); requireTenantId() runs only once
   * Drizzle is selected, for the query itself, so the Prisma path
   * never gains a tenant-context requirement it did not have.
   * Enabled but no DatabaseService wired is a misconfiguration and
   * throws — silently serving Prisma would mask it, and a Drizzle
   * error likewise surfaces instead of falling back.
   *
   * The 'hr-shifts.reads' registry entry + env companions land in
   * the packet7 integration packet (not touched here); defaults
   * off (fail-to-Prisma) until then.
   */
  private drizzleRead(): {
    repository: HrShiftsDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "hr-shifts.reads" is enabled but DatabaseService ' +
          'is not wired into HrShiftsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-F, designations pattern):
   * 'hr-shifts.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_HR_SHIFTS_WRITES (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma; rollback is
   * flipping the flag off. Registry + env companions land in the
   * packet17 integration packet (coordinator-owned; ClosureKey
   * cast goes away then). getRotation/resolveFor are the
   * separate 'hr-shifts.rotation-resolution' closure (packet44-B).
   */
  private drizzleWrite(): {
    repository: HrShiftsDrizzleRepository;
    tenantId: string;
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "hr-shifts.writes" is enabled but DatabaseService ' +
          'is not wired into HrShiftsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  // ── Presets ──────────────────────────────────────────────────────────

  /**
   * Standard minutes for a shift: the span it covers, minus its standard break.
   * Overnight spans cross midnight, so the end is taken relative to the start.
   */
  private computeStandardMinutes(
    startTime: string,
    endTime: string,
    breakMinutes: number,
  ): number {
    const start = parseWallClock(startTime);
    const end = parseWallClock(endTime);
    if (start === end) {
      throw new BadRequestException(
        'startTime and endTime must differ — a shift cannot be zero-length',
      );
    }
    const overnight = detectOvernight(startTime, endTime);
    const span = overnight ? end + DAY_MS / 60000 - start : end - start;
    const standard = span - breakMinutes;
    if (standard <= 0) {
      throw new BadRequestException(
        `Break (${breakMinutes}m) must be shorter than the shift span (${span}m)`,
      );
    }
    if (standard >= 1440) {
      throw new BadRequestException('A shift cannot exceed 24 hours');
    }
    return standard;
  }

  async listPresets(includeInactive = false) {
    const drizzle = this.drizzleRead();
    {
      return drizzle.repository.listPresets(drizzle.tenantId, includeInactive);
    }
  }

  async getPreset(id: string) {
    const drizzle = this.drizzleRead();
    {
      const preset = await drizzle.repository.getPreset(drizzle.tenantId, id);
      if (!preset) throw new NotFoundException('Shift preset not found');
      return preset;
    }
  }

  async createPreset(dto: CreateShiftPresetDto) {
    const standardMinutes = this.computeStandardMinutes(
      dto.startTime,
      dto.endTime,
      dto.breakMinutes,
    );
    const drizzle = this.drizzleWrite();
    {
      try {
        return await drizzle.repository.createPreset(drizzle.tenantId, {
          name: dto.name,
          code: dto.code,
          startTime: dto.startTime,
          endTime: dto.endTime,
          graceMinutes: dto.graceMinutes,
          breakMinutes: dto.breakMinutes,
          standardMinutes,
          overnight: detectOvernight(dto.startTime, dto.endTime),
          notes: dto.notes ?? null,
        });
      } catch (err) {
        throw this.translateUnique(err, dto.name, dto.code);
      }
    }
  }

  async updatePreset(id: string, dto: UpdateShiftPresetDto) {
    const drizzle = this.drizzleWrite();
    {
      try {
        return await drizzle.repository.updatePreset(
          drizzle.tenantId,
          id,
          dto,
          (existing) => {
            const startTime = dto.startTime ?? existing.startTime;
            const endTime = dto.endTime ?? existing.endTime;
            const breakMinutes = dto.breakMinutes ?? existing.breakMinutes;
            return {
              startTime,
              endTime,
              breakMinutes,
              standardMinutes: this.computeStandardMinutes(
                startTime,
                endTime,
                breakMinutes,
              ),
              overnight: detectOvernight(startTime, endTime),
            };
          },
        );
      } catch (err) {
        throw this.translateUnique(err, dto.name, undefined);
      }
    }
  }

  /**
   * Soft delete only. A preset still in a live rotation is refused outright —
   * deactivating it would silently strip shifts from employees mid-week.
   */
  async deactivatePreset(id: string) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.deactivatePreset(drizzle.tenantId, id);
    }
  }

  /**
   * Find an existing active preset with the identical shift hours and break,
   * or auto-create a custom one. This enables custom schedules without losing
   * the DerivableShift maths used by attendance metrics.
   */
  async findOrCreateCustomPreset(dto: FindOrCreateCustomPresetDto) {
    const graceMinutes = dto.graceMinutes ?? 10;
    const breakMinutes = dto.breakMinutes ?? 60;
    const drizzle = this.drizzleWrite();
    {
      const name =
        dto.name?.trim() || `Custom (${dto.startTime}–${dto.endTime})`;
      const baseCode = `CUSTOM_${dto.startTime.replace(':', '')}_${dto.endTime.replace(':', '')}`;
      return drizzle.repository.findOrCreateCustomPreset(
        drizzle.tenantId,
        {
          startTime: dto.startTime,
          endTime: dto.endTime,
          graceMinutes,
          breakMinutes,
          name,
          baseCode,
          overnight: detectOvernight(dto.startTime, dto.endTime),
        },
        () =>
          this.computeStandardMinutes(dto.startTime, dto.endTime, breakMinutes),
      );
    }
  }

  private translateUnique(err: unknown, name?: string, code?: string) {
    if (
      (err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002') ||
      (err as { code?: string } | null)?.code === 'P2002'
    ) {
      return new ConflictException(
        'A shift preset with that name or code already exists',
      );
    }
    return err;
  }

  // ── Rotation ──────────────────────────────────────────────────────────

  

  async getRotation(employeeId: string) {
    // Packet44-B 'hr-shifts.rotation-resolution' (flag OFF):
    // employee check + open assignments in ONE read-only tx.
    const drizzle = selectHrShiftsRotationResolution(
      this.flags,
      this.rotationResolutionRepo,
    );
    let rows: {
      dayOfWeek: number;
      shift: { id: string; name: string; code: string };
    }[];
    {
      const resolved = await drizzle.repository.getRotation(
        drizzle.tenantId,
        employeeId,
      );
      if (!resolved) throw new NotFoundException('Employee not found');
      rows = resolved;
    }
    const byDay: Record<
      number,
      { dayOfWeek: number; shift: { id: string; name: string; code: string } }
    > = {};
    for (const r of rows) {
      byDay[r.dayOfWeek] = { dayOfWeek: r.dayOfWeek, shift: r.shift };
    }
    return {
      employeeId,
      rotation: Object.values(byDay).sort((a, b) => a.dayOfWeek - b.dayOfWeek),
    };
  }

  

  /**
   * Replace one weekday's shift, effective-dated. Closes the current row and
   * opens a new one, so historical attendance days keep the shift that was in
   * force when they were worked.
   */
  async setRotationDay(
    employeeId: string,
    dayOfWeek: number,
    shiftPresetId: string,
    actorId?: string | null,
  ) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.setRotationDay(
        drizzle.tenantId,
        employeeId,
        dayOfWeek,
        shiftPresetId,
        actorId,
      );
    }
  }

  /** Clear one weekday's shift (off that day from the rotation). */
  async clearRotationDay(
    employeeId: string,
    dayOfWeek: number,
    actorId?: string | null,
  ) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.clearRotationDay(
        drizzle.tenantId,
        employeeId,
        dayOfWeek,
        actorId,
      );
    }
  }

  /**
   * Set or clear rotation for multiple weekdays atomically.
   */
  async bulkSetRotation(
    employeeId: string,
    rotations: { dayOfWeek: number; shiftPresetId?: string | null }[],
    actorId?: string | null,
  ) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.bulkSetRotation(
        drizzle.tenantId,
        employeeId,
        rotations,
        actorId,
      );
    }
  }

  /**
   * Quick-assign a preset template to multiple days.
   *
   * `days: undefined` means "the caller did not choose" and falls back to the
   * Sun-Thu default. `days: []` means "the caller chose NOTHING" and is honoured
   * as-is — treating it as "unset" silently assigned five days the admin had
   * explicitly deselected.
   */
  async quickAssignPreset(
    employeeId: string,
    shiftPresetId: string,
    days?: number[],
    actorId?: string | null,
  ) {
    const targetDays = Array.isArray(days) ? days : [0, 1, 2, 3, 4];
    const rotations = targetDays.map((dayOfWeek) => ({
      dayOfWeek,
      shiftPresetId,
    }));
    return this.bulkSetRotation(employeeId, rotations, actorId);
  }

  // ── Resolution ────────────────────────────────────────────────────────

  /**
   * The shift in force for an employee on a business day, or null when that
   * weekday has no assignment. Date is the stored convention (UTC midnight for
   * the Dhaka calendar date) — the same value as AttendanceDay.date.
   */
  async resolveFor(
    employeeId: string,
    day: Date,
  ): Promise<DerivableShift | null> {
    // Day-of-week is taken in Dhaka terms: a business day is named by its
    // calendar date, and getUTCDay() on the stored UTC-midnight value is
    // exactly that weekday.
    const dayOfWeek = day.getUTCDay();

    // An assignment takes effect from the START of the business day it was
    // made, not the instant it was saved. Without this, a shift assigned at
    // 09:00 would not resolve for the very day it was assigned — the row's
    // effectiveFrom (a real timestamp) is later than the day boundary.
    const dayStart = day;
    // Packet44-B 'hr-shifts.rotation-resolution' (flag OFF): same
    // window/order as the Prisma leg below, one read-only tx.
    const drizzle = selectHrShiftsRotationResolution(
      this.flags,
      this.rotationResolutionRepo,
    );
    {
      return drizzle.repository.resolveFor(
        drizzle.tenantId,
        employeeId,
        dayOfWeek,
        dayStart,
        new Date(day.getTime() + DAY_MS),
      );
    }
  }
}
