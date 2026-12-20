import { Injectable, Optional, Inject } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';

import {
  PayrollDrizzleRepository,
  selectPayrollMoney,
  selectPayrollReads,
} from '../payroll/payroll-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import { LedgerStatus } from '../database/shared-types';
import { CreateEarningDto } from './dto/create-earning.dto';
import { CreateDeductionDto } from './dto/create-deduction.dto';
import {
  HrLedgersEmployeeExistenceDrizzleRepository,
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

  

  private buildWhere(filter: { employeeId?: string; status?: LedgerStatus }) {
    const where: { employeeId?: string; status?: LedgerStatus } = {};
    if (filter.employeeId) where.employeeId = filter.employeeId;
    if (filter.status) where.status = filter.status;
    return where;
  }

  async createEarning(dto: CreateEarningDto, actorId?: string) {
    const dm = this.drizzleMoney();
    {
      return dm.repository.createLedgerMoney(
        dm.tenantId,
        'earning',
        dto,
        actorId,
      );
    }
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
    const [data, total] = (await d.repository
          .listEarnings(
            d.tenantId,
            page,
            perPage,
            filter.employeeId,
            filter.status,
          )
          .then((r) => [r.data, r.total] as const));
    return {
      data,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  async approveEarning(id: string, actorId?: string) {
    const dm = this.drizzleMoney();
    {
      return dm.repository.approveLedgerMoney(
        dm.tenantId,
        'earning',
        id,
        actorId,
      );
    }
  }

  async createDeduction(dto: CreateDeductionDto, actorId?: string) {
    const dm = this.drizzleMoney();
    {
      return dm.repository.createLedgerMoney(
        dm.tenantId,
        'deduction',
        dto,
        actorId,
      );
    }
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
    const [data, total] = (await d.repository
          .listDeductions(
            d.tenantId,
            page,
            perPage,
            filter.employeeId,
            filter.status,
          )
          .then((r) => [r.data, r.total] as const));
    return {
      data,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  async approveDeduction(id: string, actorId?: string) {
    const dm = this.drizzleMoney();
    {
      return dm.repository.approveLedgerMoney(
        dm.tenantId,
        'deduction',
        id,
        actorId,
      );
    }
  }
}
