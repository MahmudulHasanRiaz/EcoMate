import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
  Inject,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  PayrollDrizzleRepository,
  selectPayrollMoney,
  selectPayrollReads,
} from '../payroll/payroll-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import { LedgerStatus } from '@prisma/client';
import { CreateEarningDto } from './dto/create-earning.dto';
import { CreateDeductionDto } from './dto/create-deduction.dto';
import {
  HrLedgersEmployeeExistenceDrizzleRepository,
  selectHrLedgersEmployeeExistence,
} from './hr-ledgers-employee-existence-drizzle.repository';

@Injectable()
export class HrLedgersService {
  private readonly drizzleReads?: PayrollDrizzleRepository;
  private readonly employeeExistenceRepo?: HrLedgersEmployeeExistenceDrizzleRepository;
  constructor(
    private prisma: PrismaService,
    // Drizzle read path (packet11-E, 'payroll.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new PayrollDrizzleRepository(database)
      : undefined;
    this.employeeExistenceRepo = database
      ? new HrLedgersEmployeeExistenceDrizzleRepository(database)
      : undefined;
  }
  private drizzleRead() {
    return selectPayrollReads(this.flags, this.drizzleReads);
  }
  // packet22-C 'payroll.ledger' (flag OFF; registry/env coordinator's).
  private drizzleMoney() {
    return selectPayrollMoney(this.flags, this.drizzleReads, 'payroll.ledger');
  }

  private async ensureEmployee(employeeId: string) {
    // Packet58-B dual-path ('hr-ledgers.employee-existence',
    // flag OFF = exact Prisma leg below): the existence read
    // only, standalone before the earning/deduction money
    // creates it gates (those stay Prisma / 'payroll.ledger'
    // on both paths; no transaction split — the Prisma leg
    // is sequential calls). The 404 throw stays shared. Both
    // callers discard the return value, so the Drizzle leg
    // narrows to id only (pinned divergence: internal { id }
    // shape vs full Prisma row). Context-less stays Prisma;
    // enabled-but-unwired throws. See
    // hr-ledgers-employee-existence-drizzle.repository.ts.
    const drizzle = selectHrLedgersEmployeeExistence(
      this.flags,
      this.employeeExistenceRepo,
    );
    // Packet59-G shadow (OFF): id-only existence dual-read
    // compare (Prisma leg projected, sensitive columns never
    // compared); earning/deduction money creates never
    // dual-executed.
    const prismaLeg = async () => {
      const row = await this.prisma.employee.findFirst({
        where: { id: employeeId },
        select: { id: true },
      });
      return row ? { id: row.id } : null;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.employeeExistenceRepo;
    const employee = drizzle
      ? await drizzle.repository.findEmployeeId(drizzle.tenantId, employeeId)
      : ((await shadowReadOrNull(
          this.shadow,
          'hr-ledgers.employee-existence',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.findEmployeeId(tenantId, employeeId)
            : null,
        )) ?? (await prismaLeg()));
    if (!employee) throw new NotFoundException('Employee not found');
    return employee;
  }

  private buildWhere(filter: { employeeId?: string; status?: LedgerStatus }) {
    const where: { employeeId?: string; status?: LedgerStatus } = {};
    if (filter.employeeId) where.employeeId = filter.employeeId;
    if (filter.status) where.status = filter.status;
    return where;
  }

  async createEarning(dto: CreateEarningDto, actorId?: string) {
    const dm = this.drizzleMoney();
    if (dm) {
      return dm.repository.createLedgerMoney(
        dm.tenantId,
        'earning',
        dto,
        actorId,
      );
    }
    await this.ensureEmployee(dto.employeeId);
    return this.prisma.employeeEarning.create({
      data: {
        employeeId: dto.employeeId,
        type: dto.type,
        amount: dto.amount,
        reason: dto.reason,
        applicableFrom: dto.applicableFrom
          ? new Date(dto.applicableFrom)
          : null,
        applicableTo: dto.applicableTo ? new Date(dto.applicableTo) : null,
        status: LedgerStatus.draft,
        createdById: actorId ?? null,
      },
    });
  }

  async findEarnings(
    filter: { employeeId?: string; status?: LedgerStatus },
    page = 1,
    perPage = 20,
  ) {
    page = Math.max(1, page);
    perPage = Math.max(1, Math.min(100, perPage));
    const where = this.buildWhere(filter);
    const d = this.drizzleRead();
    const [data, total] = d
      ? await d.repository
          .listEarnings(
            d.tenantId,
            page,
            perPage,
            filter.employeeId,
            filter.status,
          )
          .then((r) => [r.data, r.total] as const)
      : await Promise.all([
          this.prisma.employeeEarning.findMany({
            where,
            skip: (page - 1) * perPage,
            take: perPage,
            orderBy: { createdAt: 'desc' },
          }),
          this.prisma.employeeEarning.count({ where }),
        ]);
    return {
      data,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  async approveEarning(id: string, actorId?: string) {
    const dm = this.drizzleMoney();
    if (dm) {
      return dm.repository.approveLedgerMoney(
        dm.tenantId,
        'earning',
        id,
        actorId,
      );
    }
    const row = await this.prisma.employeeEarning.findFirst({ where: { id } });
    if (!row) throw new NotFoundException('Earning not found');
    if (row.status !== LedgerStatus.draft)
      throw new BadRequestException(
        `Cannot approve earning with status "${row.status}"`,
      );
    return this.prisma.employeeEarning.update({
      where: { id },
      data: {
        status: LedgerStatus.approved,
        approvedById: actorId ?? null,
        approvedAt: new Date(),
      },
    });
  }

  async createDeduction(dto: CreateDeductionDto, actorId?: string) {
    const dm = this.drizzleMoney();
    if (dm) {
      return dm.repository.createLedgerMoney(
        dm.tenantId,
        'deduction',
        dto,
        actorId,
      );
    }
    await this.ensureEmployee(dto.employeeId);
    return this.prisma.employeeDeduction.create({
      data: {
        employeeId: dto.employeeId,
        type: dto.type,
        amount: dto.amount,
        reason: dto.reason,
        applicableFrom: dto.applicableFrom
          ? new Date(dto.applicableFrom)
          : null,
        applicableTo: dto.applicableTo ? new Date(dto.applicableTo) : null,
        status: LedgerStatus.draft,
        createdById: actorId ?? null,
      },
    });
  }

  async findDeductions(
    filter: { employeeId?: string; status?: LedgerStatus },
    page = 1,
    perPage = 20,
  ) {
    page = Math.max(1, page);
    perPage = Math.max(1, Math.min(100, perPage));
    const where = this.buildWhere(filter);
    const d = this.drizzleRead();
    const [data, total] = d
      ? await d.repository
          .listDeductions(
            d.tenantId,
            page,
            perPage,
            filter.employeeId,
            filter.status,
          )
          .then((r) => [r.data, r.total] as const)
      : await Promise.all([
          this.prisma.employeeDeduction.findMany({
            where,
            skip: (page - 1) * perPage,
            take: perPage,
            orderBy: { createdAt: 'desc' },
          }),
          this.prisma.employeeDeduction.count({ where }),
        ]);
    return {
      data,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  async approveDeduction(id: string, actorId?: string) {
    const dm = this.drizzleMoney();
    if (dm) {
      return dm.repository.approveLedgerMoney(
        dm.tenantId,
        'deduction',
        id,
        actorId,
      );
    }
    const row = await this.prisma.employeeDeduction.findFirst({
      where: { id },
    });
    if (!row) throw new NotFoundException('Deduction not found');
    if (row.status !== LedgerStatus.draft)
      throw new BadRequestException(
        `Cannot approve deduction with status "${row.status}"`,
      );
    return this.prisma.employeeDeduction.update({
      where: { id },
      data: {
        status: LedgerStatus.approved,
        approvedById: actorId ?? null,
        approvedAt: new Date(),
      },
    });
  }
}
