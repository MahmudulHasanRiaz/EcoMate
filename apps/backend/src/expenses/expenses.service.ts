import { tenantCompound } from '../tenancy/tenant-context';
import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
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
import { ExpensesDrizzleRepository } from './expenses-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { UpdateExpenseDto } from './dto/update-expense.dto';
import { dhakaDateParts, dhakaDayRange } from '../common/utils/dhaka-time';
import { TenantEventsService } from '../realtime/tenant-events.service';
import { publishTenantTopics } from '../realtime/publish-tenant-topic';

@Injectable()
export class ExpensesService {
  private readonly drizzleReads?: ExpensesDrizzleRepository;

  constructor(
    private prisma: PrismaService,
    @Optional() private readonly cache?: CacheService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
    // WS-first topic publisher (ADR-010), appended last so positional
    // manual constructions keep their meaning. Optional so unit
    // constructions without RealtimeModule keep working; fail-closed.
    @Optional() private readonly tenantEvents?: TenantEventsService,
  ) {
    this.drizzleReads = database
      ? new ExpensesDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet15-I, coupons pattern):
   * 'expenses.reads' closure flag only, default off =
   * fail-to-Prisma. Scope: findAll/findOne/getSummary ONLY.
   * Writes have their own closure ('expenses.writes',
   * drizzleWrite below): non-journal create/update branches +
   * remove; every journal leg (money computation) stays
   * Prisma pinned via the repository's pre-write marker.
   * Enabled but unwired throws instead of silently serving
   * Prisma.
   */
  private drizzleRead() {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('expenses.reads', tenantId)) return null;
    if (!this.drizzleReads)
      throw new Error(
        'Closure "expenses.reads" is enabled but DatabaseService is not wired into ExpensesModule; refusing to silently fall back to Prisma',
      );
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet18-B, categories pattern):
   * 'expenses.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_EXPENSES_WRITES (+ optional _TENANTS
   * cohort), gated by DRIZZLE_DATABASE_ENABLED. Default off =
   * Prisma; rollback is flipping the flag off. Registry entry
   * + env companions land in the packet18 integration packet
   * (not touched here; the ClosureKey cast goes away then) —
   * until registered, production warns + fails to Prisma and
   * dev/test throw on the unknown key. Flags-unwired
   * short-circuits first.
   */
  private drizzleWrite(): {
    repository: ExpensesDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('expenses.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "expenses.writes" is enabled but DatabaseService is not wired into ExpensesModule; refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Business analytics freshness (P2 §6): expenses feed Operating Expenses
   * and the R4 tie-out. No-op without cache; resilient.
   */
  private async invalidateAnalytics(action = 'expense_changed'): Promise<void> {
    // WS-first (ADR-010): expenses move dashboard/analytics aggregates
    // but have no topic of their own, so dashboard is co-published with
    // an action-only payload (never amounts) at this post-write point,
    // which every create/update/remove path already funnels through.
    publishTenantTopics(this.tenantEvents, ['dashboard'], { action });
    try {
      await this.cache?.invalidateByPrefix('analytics:');
    } catch {
      /* cache failure must not fail expenses */
    }
  }

  private expenseInclude = {
    category: {
      include: { account: { select: { id: true, code: true, name: true } } },
    },
    paymentAccount: { select: { id: true, code: true, name: true } },
    journalEntry: {
      include: {
        lines: {
          include: {
            account: { select: { id: true, code: true, name: true } },
          },
        },
        period: { select: { id: true, name: true } },
      },
    },
  };

  async create(createExpenseDto: CreateExpenseDto, userId?: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const result = await drizzle.repository.createExpense(
        drizzle.tenantId,
        createExpenseDto,
        userId,
      );
      if (result.kind === 'created') {
        await this.invalidateAnalytics('expense_created');
        return result.expense;
      }
      // Journal branch: money computation pinned to the
      // untouched Prisma closure below (marker returned before
      // any Drizzle write; Prisma re-validates authoritatively).
    }
    return this.createPrisma(createExpenseDto, userId);
  }

  /** Prisma-pinned create (journal money leg; see header). */
  private async createPrisma(
    createExpenseDto: CreateExpenseDto,
    userId?: string,
  ) {
    const cat = await this.prisma.expenseCategory.findFirst({
      where: { id: createExpenseDto.categoryId },
    });
    if (!cat)
      throw new NotFoundException(
        `Expense category ${createExpenseDto.categoryId} not found`,
      );

    // Validate paymentAccountId is asset-type if provided
    if (createExpenseDto.paymentAccountId) {
      const acct = await this.prisma.account.findFirst({
        where: { id: createExpenseDto.paymentAccountId },
      });
      if (!acct)
        throw new NotFoundException(
          `Payment account ${createExpenseDto.paymentAccountId} not found`,
        );
      if (acct.type !== 'asset')
        throw new BadRequestException(
          'Payment account must be an Asset-type account (Cash/Bank)',
        );
    }

    // Check accounting_enabled
    const accountingEnabled = await this.isAccountingEnabled();

    // Warn if accounting enabled but no financial period exists
    if (
      accountingEnabled &&
      cat.accountId &&
      createExpenseDto.paymentAccountId
    ) {
      const periodExists = await this.prisma.financialPeriod.findFirst({
        where: {
          startDate: { lte: createExpenseDto.expenseDate },
          endDate: { gte: createExpenseDto.expenseDate },
        },
      });
      if (!periodExists) {
        throw new BadRequestException(
          'No open financial period covers this expense date. Create a financial period in Chart of Accounts first.',
        );
      }
    }

    // Create expense in transaction — if accounting is active, generate journal entry too
    const expense = await this.prisma.$transaction(async (tx) => {
      const exp = await tx.expense.create({
        data: {
          ...createExpenseDto,
          createdBy: userId ?? undefined,
          paymentMethod: createExpenseDto.paymentMethod ?? undefined,
          paymentAccountId: createExpenseDto.paymentAccountId ?? undefined,
        },
      });

      if (
        accountingEnabled &&
        cat.accountId &&
        createExpenseDto.paymentAccountId
      ) {
        const je = await this.createExpenseJournalEntry(tx, {
          expenseId: exp.id,
          amount: createExpenseDto.amount,
          taxAmount: createExpenseDto.taxAmount ?? 0,
          expenseDate: createExpenseDto.expenseDate,
          description: createExpenseDto.description,
          expenseAccountId: cat.accountId,
          paymentAccountId: createExpenseDto.paymentAccountId,
          userId,
        });

        await tx.expense.update({
          where: { id: exp.id },
          data: { journalEntryId: je.id },
        });

        exp.journalEntryId = je.id;
      }

      return exp;
    });

    const created = await this.prisma.expense.findFirst({
      where: { id: expense.id },
      include: this.expenseInclude,
    });
    await this.invalidateAnalytics('expense_created');
    return created;
  }

  async findAll(
    page = 1,
    perPage = 10,
    categoryId?: string,
    fromDate?: string,
    toDate?: string,
  ) {
    const where: any = {};

    if (categoryId) {
      const uuidRegex =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(categoryId))
        throw new BadRequestException(`Invalid categoryId: ${categoryId}`);
      where.categoryId = categoryId;
    }
    if (fromDate) {
      const d = dhakaDayRange(fromDate).start;
      if (!d || isNaN(d.getTime()))
        throw new BadRequestException(`Invalid fromDate: ${fromDate}`);
      where.expenseDate = { ...where.expenseDate, gte: d };
    }
    if (toDate) {
      const d = dhakaDayRange(toDate).end;
      if (!d || isNaN(d.getTime()))
        throw new BadRequestException(`Invalid toDate: ${toDate}`);
      where.expenseDate = { ...where.expenseDate, lte: d };
    }

    page = Math.max(1, page);
    perPage = Math.min(100, Math.max(1, perPage));

    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(
        drizzle.tenantId,
        page,
        perPage,
        categoryId,
        where.expenseDate?.gte,
        where.expenseDate?.lte,
      );
    }

    // Packet47-G shadow dual-read (expenses.reads), OFF default;
    // expense journal/summary/writes never shadowed/dual-executed.
    const prismaRead = async () => {
      const [data, total] = await Promise.all([
        this.prisma.expense.findMany({
          where,
          skip: (page - 1) * perPage,
          take: perPage,
          orderBy: { expenseDate: 'desc' },
          include: this.expenseInclude,
        }),
        this.prisma.expense.count({ where }),
      ]);
      return {
        data,
        meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
      };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'expenses.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () =>
              repo.findAll(
                tenantId,
                page,
                perPage,
                categoryId,
                where.expenseDate?.gte,
                where.expenseDate?.lte,
              )
          : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.expense.findFirst({
        where: { id },
        include: this.expenseInclude,
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const expense = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'expenses.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!expense)
      throw new NotFoundException(`Expense with ID ${id} not found`);
    return expense;
  }

  async update(
    id: string,
    updateExpenseDto: UpdateExpenseDto,
    userId?: string,
  ) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      const result = await drizzle.repository.updateExpense(
        drizzle.tenantId,
        id,
        updateExpenseDto,
        userId,
      );
      if (result === 'updated') {
        const reloaded = await this.findOne(id);
        await this.invalidateAnalytics('expense_updated');
        return reloaded;
      }
      // Journal-recompute branch: pinned Prisma closure below.
    }
    return this.updatePrisma(id, updateExpenseDto, userId);
  }

  /** Prisma-pinned update (journal money leg; see header). */
  private async updatePrisma(
    id: string,
    updateExpenseDto: UpdateExpenseDto,
    userId?: string,
  ) {
    const existing = await this.findOne(id);

    if (updateExpenseDto.categoryId) {
      const cat = await this.prisma.expenseCategory.findFirst({
        where: { id: updateExpenseDto.categoryId },
      });
      if (!cat)
        throw new NotFoundException(
          `Expense category ${updateExpenseDto.categoryId} not found`,
        );
    }

    if (updateExpenseDto.paymentAccountId) {
      const acct = await this.prisma.account.findFirst({
        where: { id: updateExpenseDto.paymentAccountId },
      });
      if (!acct)
        throw new NotFoundException(
          `Payment account ${updateExpenseDto.paymentAccountId} not found`,
        );
      if (acct.type !== 'asset')
        throw new BadRequestException(
          'Payment account must be an Asset-type account (Cash/Bank)',
        );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.expense.update({
        where: { id },
        data: { ...updateExpenseDto, updatedBy: userId },
      });

      // If expense has a journal entry and amount, taxAmount, category, or paymentAccount changed, update it
      const amountChanged =
        updateExpenseDto.amount != null &&
        Number(updateExpenseDto.amount) !== Number(existing.amount);
      const taxChanged =
        updateExpenseDto.taxAmount != null &&
        Number(updateExpenseDto.taxAmount) !== Number(existing.taxAmount ?? 0);
      const categoryChanged =
        updateExpenseDto.categoryId != null &&
        updateExpenseDto.categoryId !== existing.categoryId;
      const paymentAccountChanged =
        updateExpenseDto.paymentAccountId != null &&
        updateExpenseDto.paymentAccountId !== existing.paymentAccountId;
      const dateChanged =
        updateExpenseDto.expenseDate != null &&
        new Date(updateExpenseDto.expenseDate).getTime() !==
          existing.expenseDate.getTime();
      if (
        existing.journalEntryId &&
        (amountChanged ||
          taxChanged ||
          categoryChanged ||
          paymentAccountChanged ||
          dateChanged)
      ) {
        const newAmount = Number(updateExpenseDto.amount ?? existing.amount);
        const newTaxAmount = Number(
          updateExpenseDto.taxAmount ?? existing.taxAmount ?? 0,
        );
        const newTotal = newAmount + newTaxAmount;

        const cat = await tx.expenseCategory.findFirst({
          where: { id: updateExpenseDto.categoryId || existing.categoryId },
        });
        const paymentAccountId =
          updateExpenseDto.paymentAccountId || existing.paymentAccountId;

        if (cat?.accountId && paymentAccountId) {
          await tx.journalEntry.update({
            where: { id: existing.journalEntryId },
            data: {
              totalDebit: newTotal,
              totalCredit: newTotal,
              description:
                updateExpenseDto.description != null
                  ? `Expense: ${updateExpenseDto.description}`
                  : undefined,
              entryDate:
                dateChanged && updateExpenseDto.expenseDate
                  ? new Date(updateExpenseDto.expenseDate)
                  : undefined,
              updatedAt: new Date(),
              updatedBy: userId,
            },
          });

          // Identify lines by debit/credit nature (not order) for robustness
          const lines = await tx.journalEntryLine.findMany({
            where: { entryId: existing.journalEntryId },
          });

          const drLine = lines.find((l) => Number(l.debit) > 0);
          const crLine = lines.find((l) => Number(l.credit) > 0);

          if (drLine) {
            await tx.journalEntryLine.update({
              where: { id: drLine.id },
              data: {
                debit: newTotal,
                credit: 0,
                accountId: cat.accountId,
              },
            });
          }
          if (crLine) {
            await tx.journalEntryLine.update({
              where: { id: crLine.id },
              data: {
                credit: newTotal,
                debit: 0,
                accountId: paymentAccountId,
              },
            });
          }
        }
      }
    });

    const reloaded = await this.findOne(id);
    await this.invalidateAnalytics('expense_updated');
    return reloaded;
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.removeExpense(drizzle.tenantId, id);
      await this.invalidateAnalytics('expense_deleted');
      return { deleted: true };
    }
    const expense = await this.findOne(id);

    await this.prisma.$transaction(async (tx) => {
      // Delete journal entry if exists (cascade handles lines)
      if (expense.journalEntryId) {
        await tx.expense.update({
          where: { id },
          data: { journalEntryId: null },
        });
        await tx.journalEntry.delete({ where: { id: expense.journalEntryId } });
      }

      await tx.expense.delete({ where: { id } });
    });

    await this.invalidateAnalytics('expense_deleted');
    return { deleted: true };
  }

  async getSummary(fromDate?: string, toDate?: string) {
    const where: any = {};
    if (fromDate) {
      const d = dhakaDayRange(fromDate).start;
      if (!d || isNaN(d.getTime()))
        throw new BadRequestException(`Invalid fromDate: ${fromDate}`);
      where.expenseDate = { ...where.expenseDate, gte: d };
    }
    if (toDate) {
      const d = dhakaDayRange(toDate).end;
      if (!d || isNaN(d.getTime()))
        throw new BadRequestException(`Invalid toDate: ${toDate}`);
      where.expenseDate = { ...where.expenseDate, lte: d };
    }

    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.getSummary(
        drizzle.tenantId,
        where.expenseDate?.gte,
        where.expenseDate?.lte,
      );
    }

    const grouped = await this.prisma.expense.groupBy({
      by: ['categoryId'],
      _sum: { amount: true },
      _count: true,
      where,
    });

    const categoryIds = grouped.map((g) => g.categoryId);
    const categories = await this.prisma.expenseCategory.findMany({
      where: { id: { in: categoryIds } },
      include: { account: { select: { id: true, code: true, name: true } } },
    });
    const catMap = new Map(
      categories.map((c) => [
        c.id,
        { id: c.id, name: c.name, slug: c.slug, account: c.account },
      ]),
    );

    return grouped.map((g) => ({
      category: catMap.get(g.categoryId) || {
        id: g.categoryId,
        name: g.categoryId.slice(0, 8),
        slug: 'unknown',
      },
      total: Number(g._sum.amount) || 0,
      count: g._count,
    }));
  }

  // ── Private helpers ──

  private async isAccountingEnabled(): Promise<boolean> {
    try {
      const setting = await this.prisma.systemSetting.findFirst({
        where: { key: 'accounting_enabled' },
      });
      return setting?.value === 'true';
    } catch {
      return false;
    }
  }

  private async createExpenseJournalEntry(
    tx: any,
    params: {
      expenseId: string;
      amount: number;
      taxAmount: number;
      expenseDate: Date;
      description: string;
      expenseAccountId: string;
      paymentAccountId: string;
      userId?: string;
    },
  ) {
    const {
      expenseId,
      amount,
      taxAmount,
      expenseDate,
      description,
      expenseAccountId,
      paymentAccountId,
      userId,
    } = params;
    const totalAmount = amount + taxAmount;

    // Find financial period for expense date
    const period = await tx.financialPeriod.findFirst({
      where: {
        startDate: { lte: expenseDate },
        endDate: { gte: expenseDate },
      },
    });
    if (!period) {
      // No matching period — skip journal entry
      return null;
    }

    // Generate entry number — stamped with the Dhaka calendar day of the expense.
    // 'EXP-JE' family of OrderCounter: expense journals never consume order numbers.
    const { year, month, day } = dhakaDateParts(expenseDate);
    const dateStr = `${String(year).slice(2)}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
    const counter = await tx.orderCounter.upsert({
      where: {
        tenantId_date_family: tenantCompound({
          date: dateStr,
          family: 'EXP-JE',
        }),
      },
      update: { seq: { increment: 1 } },
      create: { date: dateStr, family: 'EXP-JE', seq: 1 },
    });
    const entryNo = `EXP-JE-${counter.date}-${String(counter.seq).padStart(4, '0')}`;

    return tx.journalEntry.create({
      data: {
        entryNo,
        periodId: period.id,
        entryDate: expenseDate,
        description: `Expense: ${description}`,
        totalDebit: totalAmount,
        totalCredit: totalAmount,
        referenceNo: expenseId,
        createdBy: userId,
        lines: {
          create: [
            {
              accountId: expenseAccountId,
              debit: totalAmount,
              credit: 0,
              description: description,
            },
            {
              accountId: paymentAccountId,
              debit: 0,
              credit: totalAmount,
              description: `Payment via account`,
            },
          ],
        },
      },
    });
  }
}
