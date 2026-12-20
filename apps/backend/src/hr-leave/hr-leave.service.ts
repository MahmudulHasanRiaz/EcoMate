import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CreateLeaveTypeDto } from './dto/create-leave-type.dto';
import { UpdateLeaveTypeDto } from './dto/update-leave-type.dto';
import { CreateLeaveRequestDto } from './dto/create-leave-request.dto';
import { DecideLeaveRequestDto } from './dto/decide-leave-request.dto';
import { loadProfileDisplays } from '../common/identity/profile-display';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { HrLeaveDrizzleRepository } from './hr-leave-drizzle.repository';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import {
  HrLeaveBalancesCalendarDrizzleRepository,
  selectHrLeaveBalancesCalendar,
} from './hr-leave-balances-calendar-drizzle.repository';
import { HrLeaveOverlapGateDrizzleRepository } from './hr-leave-overlap-gate-drizzle.repository';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';

@Injectable()
export class HrLeaveService {
  private readonly drizzleReads?: HrLeaveDrizzleRepository;
  private readonly balancesCalendarRepo?: HrLeaveBalancesCalendarDrizzleRepository;
  private readonly overlapGateRepo?: HrLeaveOverlapGateDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional (appended
   * after the existing param) so existing tests and any boot
   * without those modules keep working on the Prisma path
   * (fail-to-Prisma). HrLeaveModule imports both; construction
   * never connects (lazy pool), so flag-off boot is unchanged.
   */
  private readonly db: LaneDPinnedClient;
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
    this.db = laneDPinned(database, prisma);
    this.drizzleReads = database
      ? new HrLeaveDrizzleRepository(database)
      : undefined;
    this.balancesCalendarRepo = database
      ? new HrLeaveBalancesCalendarDrizzleRepository(database)
      : undefined;
    this.overlapGateRepo = database
      ? new HrLeaveOverlapGateDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet7, notifications pattern): the
   * closure-flag system is the only enable path — 'hr-leave.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_HR_LEAVE_READS (+
   * optional tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED
   * master switch. Anything else — flags unwired, default off,
   * master off, cohort mismatch — is the Prisma path. Rollback is
   * flipping the closure flag off.
   *
   * Scope is the pure list reads ONLY (listTypes/listRequests;
   * no detail read exists). Type/request writes and their
   * internal checks (name/code conflicts, overlap guard,
   * loadPending) stay on Prisma under this flag;
   * leaveBalances + leaveCalendar are
   * 'hr-leave.balances-calendar' (packet45-B, whole-op, flag
   * OFF). See hr-leave-drizzle.repository.ts header.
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
   * The 'hr-leave.reads' registry entry + env companions land in
   * the packet7 integration packet (not touched here); defaults
   * off (fail-to-Prisma) until then.
   */
  private drizzleRead(): {
    repository: HrLeaveDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "hr-leave.reads" is enabled but DatabaseService ' +
          'is not wired into HrLeaveModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-F, designations pattern):
   * 'hr-leave.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_HR_LEAVE_WRITES (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma; rollback is
   * flipping the flag off. Registry entry + env companions land
   * in the packet17 integration packet (coordinator-owned; the
   * ClosureKey cast goes away then) — until registered,
   * production warns + fails to Prisma. Flags-unwired
   * short-circuits before tenant context is touched.
   * leaveBalances/leaveCalendar are not served by this flag
   * ('hr-leave.balances-calendar', packet45-B).
   */
  private drizzleWrite(): {
    repository: HrLeaveDrizzleRepository;
    tenantId: string;
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "hr-leave.writes" is enabled but DatabaseService ' +
          'is not wired into HrLeaveModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async createType(dto: CreateLeaveTypeDto) {
    const drizzle = this.drizzleWrite();
    {
      try {
        return await drizzle.repository.createType(drizzle.tenantId, {
          name: dto.name,
          code: dto.code,
          daysPerYear: dto.daysPerYear,
          isPaid: dto.isPaid ?? true,
          isActive: dto.isActive ?? true,
        });
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2002') {
          throw new ConflictException(
            'Leave type with this name or code already exists',
          );
        }
        throw err;
      }
    }
  }

  async listTypes(filter: { isActive?: boolean } = {}) {
    const drizzle = this.drizzleRead();
    {
      return drizzle.repository.listTypes(drizzle.tenantId, filter.isActive);
    }
  }

  async updateType(id: string, dto: UpdateLeaveTypeDto) {
    const drizzle = this.drizzleWrite();
    {
      try {
        return await drizzle.repository.updateType(drizzle.tenantId, id, dto);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2002') {
          throw new ConflictException(
            'Leave type with this name or code already exists',
          );
        }
        throw err;
      }
    }
  }

  async deleteType(id: string) {
    const drizzle = this.drizzleWrite();
    {
      try {
        await drizzle.repository.deleteType(drizzle.tenantId, id);
        return { success: true, id };
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2003') {
          throw new ConflictException(
            'Cannot delete leave type that has requests',
          );
        }
        throw err;
      }
    }
  }

  private computeDays(start: Date, end: Date): number {
    return Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
  }

  /**
   * Overlap guard (G-14): a leave request must not overlap another request
   * that is still pending or already approved. Existing rejected/cancelled
   * requests never block (they are excluded by the status filter). `excludeId`
   * is used at decision time so a pending request does not block its own
   * approval.
   */
  

  async createRequest(dto: CreateLeaveRequestDto, actorId?: string) {
    const drizzle = this.drizzleWrite();
    {
      const startDate = new Date(dto.startDate);
      const endDate = new Date(dto.endDate);
      return drizzle.repository.createRequest(drizzle.tenantId, {
        employeeId: dto.employeeId,
        typeId: dto.typeId,
        startDate,
        endDate,
        days: dto.days ?? this.computeDays(startDate, endDate),
        reason: dto.reason,
        actorId,
      });
    }
  }

  async listRequests(
    filter: { employeeId?: string; status?: string } = {},
    page = 1,
    perPage = 20,
  ) {
    page = Math.max(1, page);
    perPage = Math.max(1, Math.min(100, perPage));
    const drizzle = this.drizzleRead();
    {
      const { data, meta } = await drizzle.repository.listRequests(
        drizzle.tenantId,
        page,
        perPage,
        filter.employeeId,
        filter.status,
      );
      return this.attachEmployeeNames(data, meta);
    }
  }

  /**
   * Names live on UserProfile now — re-attach the
   * `employee.betterAuthUser.name` shape the admin leave list reads
   * (tenant BA row deleted). Runs via Prisma on BOTH read paths,
   * unchanged (employees precedent).
   */
  private async attachEmployeeNames(
    data: any[],
    meta: { total: number; page: number; perPage: number; totalPages: number },
  ) {
    const displays = await loadProfileDisplays(
      this.db,
      data
        .map((r: any) => r.employee?.betterAuthUserId)
        .filter(Boolean) as string[],
    );
    return {
      data: data.map((r: any) => ({
        ...r,
        employee: r.employee
          ? {
              ...r.employee,
              betterAuthUser: {
                name: displays.get(r.employee.betterAuthUserId)?.name ?? '',
              },
            }
          : r.employee,
      })),
      meta,
    };
  }

  private async loadPending(id: string) {
    const req = await this.db.leaveRequest.findFirst({ where: { id } });
    if (!req) throw new NotFoundException('Leave request not found');
    if (req.status !== 'pending') {
      throw new BadRequestException(
        `Leave request is already ${req.status}; only pending requests can be decided`,
      );
    }
    return req;
  }

  async approveRequest(
    id: string,
    dto: DecideLeaveRequestDto,
    actorId?: string,
  ) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.approveRequest(
        drizzle.tenantId,
        id,
        dto.decisionNote,
        actorId,
      );
    }
  }

  async rejectRequest(
    id: string,
    dto: DecideLeaveRequestDto,
    actorId?: string,
  ) {
    if (!dto.decisionNote || !dto.decisionNote.trim()) {
      throw new BadRequestException('decisionNote is required to reject');
    }
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.rejectRequest(
        drizzle.tenantId,
        id,
        dto.decisionNote,
        actorId,
      );
    }
  }

  async cancelRequest(id: string, actorId?: string) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.cancelRequest(drizzle.tenantId, id);
    }
  }

  async leaveBalances(employeeId: string) {
    // Packet45-B 'hr-leave.balances-calendar' (flag OFF):
    // employee check + active types + approved-days aggregate
    // in ONE read-only tx; same year bounds as the Prisma leg.
    const drizzle = selectHrLeaveBalancesCalendar(
      this.flags,
      this.balancesCalendarRepo,
    );
    {
      const year = new Date().getFullYear();
      const balances = await drizzle.repository.leaveBalances(
        drizzle.tenantId,
        employeeId,
        new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0)),
        new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)),
      );
      if (!balances) throw new NotFoundException('Employee not found');
      return balances;
    }
  }

  async leaveCalendar(
    filter: {
      employeeId?: string;
      year?: number;
      month?: number;
    } = {},
  ) {
    // Packet45-B 'hr-leave.balances-calendar' (flag OFF): same
    // approved-only filter + UTC window bounds as the Prisma
    // leg below, one read-only tx.
    const drizzle = selectHrLeaveBalancesCalendar(
      this.flags,
      this.balancesCalendarRepo,
    );
    {
      let start: Date | undefined;
      let endExclusive: Date | undefined;
      if (filter.year !== undefined) {
        const y = filter.year;
        if (filter.month !== undefined) {
          const m = filter.month - 1;
          start = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0));
          endExclusive = new Date(Date.UTC(y, m + 1, 1, 0, 0, 0, 0));
        } else {
          start = new Date(Date.UTC(y, 0, 1, 0, 0, 0, 0));
          endExclusive = new Date(Date.UTC(y + 1, 0, 1, 0, 0, 0, 0));
        }
      }
      return drizzle.repository.leaveCalendar(drizzle.tenantId, {
        employeeId: filter.employeeId,
        start,
        endExclusive,
      });
    }
  }
}
