import {
  Inject,
  Injectable,
  ConflictException,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateFinancialPeriodDto } from './dto/create-financial-period.dto';
import { FinancialPeriod } from '@prisma/client';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { FinancialPeriodsDrizzleRepository } from './financial-periods-drizzle.repository';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

@Injectable()
export class FinancialPeriodsService {
  private readonly drizzleReads?: FinancialPeriodsDrizzleRepository;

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
      ? new FinancialPeriodsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet16-G, hr-schedule pattern):
   * 'financial-periods.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_FINANCIAL_PERIODS_READS (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; rollback
   * is flipping the flag off. Pure reads only (findAll,
   * findOne); writes have their own closure
   * ('financial-periods.writes', drizzleWrite below) including
   * create/close/open pre-reads and findCoveringPeriod.
   * Enabled but unwired throws rather than silently serving
   * Prisma.
   */
  private drizzleRead(): {
    repository: FinancialPeriodsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('financial-periods.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "financial-periods.reads" is enabled but ' +
          'DatabaseService is not wired into FinancialPeriodsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet18-B, categories pattern):
   * 'financial-periods.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_FINANCIAL_PERIODS_WRITES (+ optional
   * _TENANTS cohort), gated by DRIZZLE_DATABASE_ENABLED.
   * Default off = Prisma; rollback is flipping the flag off.
   * Registry entry + env companions land in the packet18
   * integration packet (not touched here; the ClosureKey cast
   * goes away then) — until registered, production warns +
   * fails to Prisma and dev/test throw on the unknown key.
   * Flags-unwired short-circuits first. ensure* orchestration
   * delegates to create/findCoveringPeriod, so it inherits
   * whichever path is selected per leg.
   */
  private drizzleWrite(): {
    repository: FinancialPeriodsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'financial-periods.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "financial-periods.writes" is enabled but ' +
          'DatabaseService is not wired into FinancialPeriodsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async create(dto: CreateFinancialPeriodDto) {
    if (dto.startDate > dto.endDate) {
      throw new BadRequestException('Start date must be before end date');
    }

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.createPeriod(drizzle.tenantId, dto);
    }

    return this.prisma.$transaction(async (tx) => {
      const overlapping = await tx.financialPeriod.findFirst({
        where: {
          startDate: { lte: dto.endDate },
          endDate: { gte: dto.startDate },
        },
      });

      if (overlapping) {
        throw new ConflictException(
          'A financial period already exists for this date range',
        );
      }

      return tx.financialPeriod.create({ data: dto });
    });
  }

  async findAll() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.listPeriods(drizzle.tenantId);
    }
    // Packet48-G shadow dual-read; period writes/close/open excluded.
    const prismaRead = () =>
      this.prisma.financialPeriod.findMany({
        orderBy: { startDate: 'desc' },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'financial-periods.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.listPeriods(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.financialPeriod.findFirst({ where: { id } });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const period = drizzle
      ? await drizzle.repository.findPeriod(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'financial-periods.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findPeriod(tenantId, id) : null,
        ) ?? prismaRead());

    if (!period) {
      throw new NotFoundException(`Financial period with ID ${id} not found`);
    }

    return period;
  }

  async closePeriod(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.closePeriod(drizzle.tenantId, id);
    }
    return this.prisma.$transaction(async (tx) => {
      const period = await tx.financialPeriod.findFirst({
        where: { id },
      });

      if (!period) {
        throw new NotFoundException(`Financial period with ID ${id} not found`);
      }

      if (period.isClosed) {
        throw new BadRequestException('Financial period is already closed');
      }

      const entryCount = await tx.journalEntry.count({
        where: { periodId: id },
      });

      if (entryCount === 0) {
        throw new BadRequestException(
          'Cannot close a financial period with no journal entries',
        );
      }

      return tx.financialPeriod.update({
        where: { id },
        data: { isClosed: true },
      });
    });
  }

  async openPeriod(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.openPeriod(drizzle.tenantId, id);
    }
    return this.prisma.$transaction(async (tx) => {
      const period = await tx.financialPeriod.findFirst({
        where: { id },
      });

      if (!period) {
        throw new NotFoundException(`Financial period with ID ${id} not found`);
      }

      if (!period.isClosed) {
        throw new BadRequestException('Financial period is already open');
      }

      return tx.financialPeriod.update({
        where: { id },
        data: { isClosed: false },
      });
    });
  }

  /**
   * Idempotently ensures the twelve monthly periods of `year` exist.
   * Never modifies, re-opens or deletes an existing period.
   */
  async ensureYearPeriods(
    year: number,
  ): Promise<{ created: number; existing: number }> {
    let created = 0;
    let existing = 0;

    for (let month = 0; month < 12; month++) {
      const startDate = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
      const endDate = new Date(Date.UTC(year, month + 1, 0, 23, 59, 59, 999));
      const name = `${MONTH_NAMES[month]} ${year}`;

      try {
        await this.create({ name, startDate, endDate });
        created++;
      } catch (err) {
        if (err instanceof ConflictException || this.isUniqueViolation(err)) {
          existing++;
        } else {
          throw err;
        }
      }
    }

    return { created, existing };
  }

  /** ensureYearPeriods(new Date().getUTCFullYear()) */
  async ensureCurrentYearPeriods(): Promise<{
    created: number;
    existing: number;
  }> {
    // The UTC calendar year is the defensible default: this codebase has no
    // fiscal-year / fiscal-year-start configuration anywhere (Bangladesh's
    // Jul–Jun cycle is not modelled), so calendar months are what we can honour.
    return this.ensureYearPeriods(new Date().getUTCFullYear());
  }

  /**
   * The period covering `date`, creating that calendar month when missing.
   * Returns null only when no period could be resolved.
   */
  async ensurePeriodCovering(date: Date): Promise<FinancialPeriod | null> {
    const covering = await this.findCoveringPeriod(date);
    if (covering) return covering;

    const year = date.getUTCFullYear();
    const month = date.getUTCMonth();
    const startDate = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
    const endDate = new Date(Date.UTC(year, month + 1, 0, 23, 59, 59, 999));
    const name = `${MONTH_NAMES[month]} ${year}`;

    try {
      return await this.create({ name, startDate, endDate });
    } catch {
      // A concurrent creator (P2002) or an overlapping admin period wins the
      // race; fall back to whatever now covers `date`. Never throws.
      try {
        return await this.findCoveringPeriod(date);
      } catch {
        return null;
      }
    }
  }

  private findCoveringPeriod(date: Date): Promise<FinancialPeriod | null> {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.findCoveringPeriod(drizzle.tenantId, date);
    }
    return this.prisma.financialPeriod.findFirst({
      where: { startDate: { lte: date }, endDate: { gte: date } },
      orderBy: { startDate: 'desc' },
    });
  }

  private isUniqueViolation(err: unknown): boolean {
    return (err as { code?: string } | null)?.code === 'P2002';
  }
}
