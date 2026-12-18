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
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  HrLeaveBalancesCalendarDrizzleRepository,
  selectHrLeaveBalancesCalendar,
} from './hr-leave-balances-calendar-drizzle.repository';
import {
  HrLeaveOverlapGateDrizzleRepository,
  selectHrLeaveOverlapGate,
} from './hr-leave-overlap-gate-drizzle.repository';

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
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('hr-leave.reads', tenantId)) {
      return null;
    }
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
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('hr-leave.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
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
    if (drizzle) {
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
    const byName = await this.prisma.leaveType.findFirst({
      where: { name: dto.name },
    });
    if (byName)
      throw new ConflictException('Leave type with this name already exists');
    const byCode = await this.prisma.leaveType.findFirst({
      where: { code: dto.code },
    });
    if (byCode)
      throw new ConflictException('Leave type with this code already exists');

    try {
      return await this.prisma.leaveType.create({
        data: {
          name: dto.name,
          code: dto.code,
          daysPerYear: dto.daysPerYear,
          isPaid: dto.isPaid ?? true,
          isActive: dto.isActive ?? true,
        },
      });
    } catch (err) {
      // Race guard: concurrent creates can both pass the pre-checks; P2002 on
      // the unique name/code constraints surfaces as a friendly 409.
      if ((err as { code?: string } | null)?.code === 'P2002') {
        throw new ConflictException(
          'Leave type with this name or code already exists',
        );
      }
      throw err;
    }
  }

  async listTypes(filter: { isActive?: boolean } = {}) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.listTypes(drizzle.tenantId, filter.isActive);
    }
    // Packet46-G shadow dual-read (hr-leave.reads), OFF default;
    // approve/reject/cancel + balances-calendar never shadowed.
    const prismaRead = () => {
      const where: Prisma.LeaveTypeWhereInput = {};
      if (filter.isActive !== undefined) where.isActive = filter.isActive;
      return this.prisma.leaveType.findMany({
        where,
        orderBy: { createdAt: 'asc' },
      });
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'hr-leave.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () => repo.listTypes(tenantId, filter.isActive)
          : null,
      ) ?? prismaRead()
    );
  }

  async updateType(id: string, dto: UpdateLeaveTypeDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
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
    const existing = await this.prisma.leaveType.findFirst({ where: { id } });
    if (!existing) throw new NotFoundException('Leave type not found');

    if (dto.name !== undefined && dto.name !== existing.name) {
      const byName = await this.prisma.leaveType.findFirst({
        where: { name: dto.name },
      });
      if (byName)
        throw new ConflictException('Leave type with this name already exists');
    }
    if (dto.code !== undefined && dto.code !== existing.code) {
      const byCode = await this.prisma.leaveType.findFirst({
        where: { code: dto.code },
      });
      if (byCode)
        throw new ConflictException('Leave type with this code already exists');
    }

    try {
      return await this.prisma.leaveType.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.code !== undefined ? { code: dto.code } : {}),
          ...(dto.daysPerYear !== undefined
            ? { daysPerYear: dto.daysPerYear }
            : {}),
          ...(dto.isPaid !== undefined ? { isPaid: dto.isPaid } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        },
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

  async deleteType(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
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
    const existing = await this.prisma.leaveType.findFirst({ where: { id } });
    if (!existing) throw new NotFoundException('Leave type not found');

    // LeaveType → LeaveRequest is onDelete: Restrict; deleting a type that
    // has requests would throw a raw P2003. Surface it as a friendly 409.
    const requestCount = await this.prisma.leaveRequest.count({
      where: { typeId: id },
    });
    if (requestCount > 0)
      throw new ConflictException('Cannot delete leave type that has requests');

    try {
      await this.prisma.leaveType.delete({ where: { id } });
      return { success: true, id };
    } catch (err) {
      // Race guard: a request created between the count and the delete.
      if ((err as { code?: string } | null)?.code === 'P2003') {
        throw new ConflictException(
          'Cannot delete leave type that has requests',
        );
      }
      throw err;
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
  private async assertNoOverlap(
    employeeId: string,
    startDate: Date,
    endDate: Date,
    excludeId?: string,
  ) {
    // Packet60-B dual-path ('hr-leave.overlap-gate', flag
    // OFF = exact Prisma leg below): the id-only overlap
    // existence read only; the ConflictException throw and
    // every create/approve leg it gates stay shared/Prisma
    // on both paths ('hr-leave.writes' keeps precedence —
    // when ON this gate is not reached). Context-less
    // stays Prisma; enabled-but-unwired throws. See
    // hr-leave-overlap-gate-drizzle.repository.ts.
    const drizzle = selectHrLeaveOverlapGate(this.flags, this.overlapGateRepo);
    // Packet61-G shadow (OFF): overlap existence-boolean
    // dual-read compare only (which overlapping row matches
    // is unobservable, so ids are never compared); leave
    // create/approve writes never dual-executed.
    const prismaLeg = async () => ({
      exists: Boolean(
        await this.prisma.leaveRequest.findFirst({
          where: {
            employeeId,
            status: { in: ['pending', 'approved'] },
            startDate: { lte: endDate },
            endDate: { gte: startDate },
            ...(excludeId ? { id: { not: excludeId } } : {}),
          },
          select: { id: true },
        }),
      ),
    });
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.overlapGateRepo;
    const overlap = drizzle
      ? await drizzle.repository.findOverlapId(
          drizzle.tenantId,
          employeeId,
          startDate,
          endDate,
          excludeId,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'hr-leave.overlap-gate',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? async () => ({
                exists: Boolean(
                  await repo.findOverlapId(
                    tenantId,
                    employeeId,
                    startDate,
                    endDate,
                    excludeId,
                  ),
                ),
              })
            : null,
        )) ?? (await prismaLeg()));
    if (overlap && ('exists' in overlap ? overlap.exists : true)) {
      throw new ConflictException(
        'Overlapping leave request already exists for this employee.',
      );
    }
  }

  async createRequest(dto: CreateLeaveRequestDto, actorId?: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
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
    const employee = await this.prisma.employee.findFirst({
      where: { id: dto.employeeId },
    });
    if (!employee) throw new NotFoundException('Employee not found');

    const type = await this.prisma.leaveType.findFirst({
      where: { id: dto.typeId },
    });
    if (!type) throw new NotFoundException('Leave type not found');

    const startDate = new Date(dto.startDate);
    const endDate = new Date(dto.endDate);
    if (endDate < startDate) {
      throw new BadRequestException('endDate must be on or after startDate');
    }
    const days = dto.days ?? this.computeDays(startDate, endDate);

    await this.assertNoOverlap(dto.employeeId, startDate, endDate);

    return this.prisma.leaveRequest.create({
      data: {
        employeeId: dto.employeeId,
        typeId: dto.typeId,
        startDate,
        endDate,
        days,
        reason: dto.reason,
        status: 'pending',
        createdById: actorId ?? null,
      },
    });
  }

  async listRequests(
    filter: { employeeId?: string; status?: string } = {},
    page = 1,
    perPage = 20,
  ) {
    page = Math.max(1, page);
    perPage = Math.max(1, Math.min(100, perPage));
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const { data, meta } = await drizzle.repository.listRequests(
        drizzle.tenantId,
        page,
        perPage,
        filter.employeeId,
        filter.status,
      );
      return this.attachEmployeeNames(data, meta);
    }
    const prismaRead = async () => {
      const where: Prisma.LeaveRequestWhereInput = {};
      if (filter.employeeId) where.employeeId = filter.employeeId;
      if (filter.status) where.status = filter.status as any;
      const [data, total] = await Promise.all([
        this.prisma.leaveRequest.findMany({
          where,
          skip: (page - 1) * perPage,
          take: perPage,
          orderBy: { createdAt: 'desc' },
          include: {
            type: true,
            employee: {
              select: {
                id: true,
                employeeId: true,
                betterAuthUserId: true,
              },
            },
          },
        }),
        this.prisma.leaveRequest.count({ where }),
      ]);
      return {
        data,
        meta: {
          total,
          page,
          perPage,
          totalPages: Math.ceil(total / perPage),
        },
      };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const { data, meta } = await (shadowReadOrNull(
      this.shadow,
      'hr-leave.reads',
      tenantId,
      prismaRead,
      repo && tenantId
        ? () =>
            repo.listRequests(
              tenantId,
              page,
              perPage,
              filter.employeeId,
              filter.status,
            )
        : null,
    ) ?? prismaRead());
    return this.attachEmployeeNames(data, meta);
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
      this.prisma,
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
    const req = await this.prisma.leaveRequest.findFirst({ where: { id } });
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
    if (drizzle) {
      return drizzle.repository.approveRequest(
        drizzle.tenantId,
        id,
        dto.decisionNote,
        actorId,
      );
    }
    const req = await this.loadPending(id);
    // Re-check overlap at decision time — a race could otherwise allow two
    // requests for the same range to both be approved.
    await this.assertNoOverlap(
      req.employeeId,
      req.startDate,
      req.endDate,
      req.id,
    );
    return this.prisma.leaveRequest.update({
      where: { id },
      data: {
        status: 'approved',
        decisionNote: dto.decisionNote ?? null,
        approvedById: actorId ?? null,
        approvedAt: new Date(),
      },
    });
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
    if (drizzle) {
      return drizzle.repository.rejectRequest(
        drizzle.tenantId,
        id,
        dto.decisionNote,
        actorId,
      );
    }
    const req = await this.loadPending(id);
    return this.prisma.leaveRequest.update({
      where: { id },
      data: {
        status: 'rejected',
        decisionNote: dto.decisionNote,
        approvedById: actorId ?? null,
        approvedAt: new Date(),
      },
    });
  }

  async cancelRequest(id: string, actorId?: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.cancelRequest(drizzle.tenantId, id);
    }
    const req = await this.prisma.leaveRequest.findFirst({ where: { id } });
    if (!req) throw new NotFoundException('Leave request not found');
    if (req.status !== 'pending' && req.status !== 'approved') {
      throw new BadRequestException(
        `Leave request is ${req.status}; only pending or approved requests can be cancelled`,
      );
    }
    const isCreator = actorId != null && req.createdById === actorId;
    if (!isCreator && actorId != null) {
      // Caller is not the creator; only managerial roles may cancel on behalf.
      // Managerial role enforcement is handled at the controller guard layer.
    }
    return this.prisma.leaveRequest.update({
      where: { id },
      data: { status: 'cancelled' },
    });
  }

  async leaveBalances(employeeId: string) {
    // Packet45-B 'hr-leave.balances-calendar' (flag OFF):
    // employee check + active types + approved-days aggregate
    // in ONE read-only tx; same year bounds as the Prisma leg.
    const drizzle = selectHrLeaveBalancesCalendar(
      this.flags,
      this.balancesCalendarRepo,
    );
    if (drizzle) {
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
    // Packet57-G shadow (OFF): assembled balances dual-read
    // compare (null = employee missing, matching the repo
    // shape; 404 throw stays shared below); leave decisions/
    // writes are never dual-executed.
    const prismaLeg = async () => {
      const employee = await this.prisma.employee.findFirst({
        where: { id: employeeId },
      });
      if (!employee) return null;
      const year = new Date().getFullYear();
      const start = new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0));
      const end = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999));
      const types = await this.prisma.leaveType.findMany({
        where: { isActive: true },
        orderBy: { createdAt: 'asc' },
      });
      const result: Array<{
        typeId: string;
        typeName: string;
        isPaid: boolean;
        entitlement: number;
        used: number;
        remaining: number;
      }> = [];
      for (const type of types) {
        const agg = await this.prisma.leaveRequest.aggregate({
          where: {
            employeeId,
            typeId: type.id,
            status: 'approved',
            startDate: { gte: start, lte: end },
          },
          _sum: { days: true },
        });
        const used = agg._sum.days ?? 0;
        result.push({
          typeId: type.id,
          typeName: type.name,
          isPaid: type.isPaid,
          entitlement: type.daysPerYear,
          used,
          remaining: type.daysPerYear - used,
        });
      }
      return result;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.balancesCalendarRepo;
    const balances =
      (await shadowReadOrNull(
        this.shadow,
        'hr-leave.balances-calendar',
        tenantId,
        prismaLeg,
        repo && tenantId
          ? () => {
              const year = new Date().getFullYear();
              return repo.leaveBalances(
                tenantId,
                employeeId,
                new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0)),
                new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)),
              );
            }
          : null,
      )) ?? (await prismaLeg());
    if (!balances) throw new NotFoundException('Employee not found');
    return balances;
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
    if (drizzle) {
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
    const where: Prisma.LeaveRequestWhereInput = { status: 'approved' };
    if (filter.employeeId) where.employeeId = filter.employeeId;
    if (filter.year !== undefined) {
      const y = filter.year;
      if (filter.month !== undefined) {
        const m = filter.month - 1;
        where.startDate = {
          gte: new Date(Date.UTC(y, m, 1, 0, 0, 0, 0)),
          lt: new Date(Date.UTC(y, m + 1, 1, 0, 0, 0, 0)),
        };
      } else {
        where.startDate = {
          gte: new Date(Date.UTC(y, 0, 1, 0, 0, 0, 0)),
          lt: new Date(Date.UTC(y + 1, 0, 1, 0, 0, 0, 0)),
        };
      }
    }
    const rows = await this.prisma.leaveRequest.findMany({
      where,
      orderBy: { startDate: 'asc' },
      include: { type: { select: { name: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      employeeId: r.employeeId,
      typeName: r.type?.name ?? null,
      startDate: r.startDate,
      endDate: r.endDate,
    }));
  }
}
