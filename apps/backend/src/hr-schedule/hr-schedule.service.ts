import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SetScheduleDto } from './dto/set-schedule.dto';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { HrScheduleDrizzleRepository } from './hr-schedule-drizzle.repository';
import {
  HrScheduleEmployeeExistenceDrizzleRepository,
  selectHrScheduleEmployeeExistence,
} from './hr-schedule-employee-existence-drizzle.repository';

@Injectable()
export class HrScheduleService {
  private readonly drizzleReads?: HrScheduleDrizzleRepository;
  private readonly employeeExistenceRepo?: HrScheduleEmployeeExistenceDrizzleRepository;

  constructor(
    private prisma: PrismaService,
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
      ? new HrScheduleDrizzleRepository(database)
      : undefined;
    this.employeeExistenceRepo = database
      ? new HrScheduleEmployeeExistenceDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet15-D, tags pattern):
   * 'hr-schedule.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_HR_SCHEDULE_READS (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; rollback
   * is flipping the flag off. Pure reads only
   * (getSchedule/getHistory); setSchedule stays Prisma pinned
   * incl. its ensureEmployee load. Enabled but unwired throws
   * rather than silently serving Prisma.
   */
  private drizzleRead(): {
    repository: HrScheduleDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "hr-schedule.reads" is enabled but ' +
          'DatabaseService is not wired into HrScheduleModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-F, designations pattern):
   * 'hr-schedule.writes' via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_HR_SCHEDULE_WRITES
   * (+ cohort), gated by DRIZZLE_DATABASE_ENABLED. Default off =
   * Prisma; rollback is flipping the flag off. Registry + env
   * companions land in the packet17 integration packet
   * (coordinator-owned; ClosureKey cast goes away then).
   */
  private drizzleWrite(): {
    repository: HrScheduleDrizzleRepository;
    tenantId: string;
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "hr-schedule.writes" is enabled but DatabaseService ' +
          'is not wired into HrScheduleModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  private async ensureEmployee(employeeId: string) {
    // Packet57-B dual-path ('hr-schedule.employee-existence',
    // flag OFF = exact Prisma leg below): the existence read
    // only, standalone before the schedule/history reads and
    // the Prisma $transaction it gates; the 404 throw and
    // every weeklyOff/history leg stay shared/Prisma on both
    // paths. All callers discard the return value, so the
    // Drizzle leg narrows to id only (pinned divergence:
    // internal { id } shape vs full Prisma row). Context-less
    // stays Prisma; enabled-but-unwired throws. See
    // hr-schedule-employee-existence-drizzle.repository.ts.
    const drizzle = selectHrScheduleEmployeeExistence(
      this.flags,
      this.employeeExistenceRepo,
    );
    // Packet58-G shadow (OFF): id-only existence dual-read
    // compare (Prisma leg projected, sensitive columns never
    // compared); schedule/history writes never dual-executed.
    
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.employeeExistenceRepo;
    const employee = (await drizzle.repository.findEmployeeId(drizzle.tenantId, employeeId));
    if (!employee) throw new NotFoundException('Employee not found');
    return employee;
  }

  async getSchedule(employeeId: string) {
    const assemble = (rows: { dayOfWeek: number; note: string | null }[]) => {
      const days = [...new Set(rows.map((r) => r.dayOfWeek))].sort(
        (a, b) => a - b,
      );
      // The note is returned so the editor can load it back. Previously it was
      // accepted on write but never selected, making it write-only.
      const note = rows.find((r) => r.note)?.note ?? null;
      return { days, note };
    };
    const drizzle = this.drizzleRead();
    {
      const read = await drizzle.repository.getScheduleRows(
        drizzle.tenantId,
        employeeId,
      );
      if (!read) throw new NotFoundException('Employee not found');
      return assemble(read);
    }
  }

  async setSchedule(
    employeeId: string,
    dto: SetScheduleDto,
    actorId?: string | null,
  ) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.setSchedule(
        drizzle.tenantId,
        employeeId,
        dto.note,
        actorId,
        () => {
          this.validateDays(dto.days);
          return [...new Set(dto.days)].sort((a, b) => a - b);
        },
      );
    }
  }

  async getHistory(employeeId: string, page = 1, perPage = 20) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const drizzle = this.drizzleRead();
    {
      const read = await drizzle.repository.getHistoryPage(
        drizzle.tenantId,
        employeeId,
        page,
        perPage,
      );
      if (!read) throw new NotFoundException('Employee not found');
      return {
        data: read.data,
        meta: {
          total: read.total,
          page,
          perPage,
          totalPages: Math.ceil(read.total / perPage),
        },
      };
    }
  }

  private validateDays(days: number[]) {
    if (days.length > 7) {
      throw new BadRequestException('days must not exceed 7 entries');
    }
    for (const day of days) {
      if (!Number.isInteger(day) || day < 0 || day > 6) {
        throw new BadRequestException('days must be integers between 0 and 6');
      }
    }
    if (new Set(days).size !== days.length) {
      throw new BadRequestException('days must be unique');
    }
  }
}
