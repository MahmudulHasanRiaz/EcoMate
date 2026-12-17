import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { ExpenseCategoriesDrizzleRepository } from './expense-categories-drizzle.repository';
import {
  CreateExpenseCategoryDto,
  UpdateExpenseCategoryDto,
} from './dto/expense-category.dto';

@Injectable()
export class ExpenseCategoriesService {
  private readonly drizzleReads?: ExpenseCategoriesDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). ExpenseCategoriesModule imports
   * both; construction never connects (lazy pool), so flag-off boot
   * is unchanged. They sit after the pre-existing optional
   * CacheService so positional construction is unchanged.
   */
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly cache?: CacheService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new ExpenseCategoriesDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet4, tags pattern): the
   * closure-flag system is the only enable path —
   * 'expense-categories.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_READS (+ optional tenant
   * cohort), gated by the DRIZZLE_DATABASE_ENABLED master switch.
   * Anything else — flags unwired, default off, master off, cohort
   * mismatch — is the Prisma path. Rollback is flipping the closure
   * flag off.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per
   * closure-flag semantics); requireTenantId() runs only once
   * Drizzle is selected, for the query itself, so the Prisma path
   * never gains a tenant-context requirement it did not have.
   * Enabled but no DatabaseService wired is a misconfiguration and
   * throws — silently serving Prisma would mask it, and a Drizzle
   * error likewise surfaces instead of falling back. Writes stay on
   * Prisma; update/remove only inherit the flipped findOne existence
   * check (they were never atomic with it on the Prisma path
   * either). Expense money paths are not in this closure.
   *
   * 'expense-categories.reads' is registered in
   * closure-flags.registry.ts with env companions in the integration
   * packet; defaults off.
   */
  private drizzleRead(): {
    repository: ExpenseCategoriesDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('expense-categories.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "expense-categories.reads" is enabled but ' +
          'DatabaseService is not wired into ExpenseCategoriesModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Business analytics freshness (P2 §6): the expenses summary groups by
   * category kind, so kind changes drop `analytics:*`. No-op without cache.
   */
  private async invalidateAnalytics(): Promise<void> {
    try {
      await this.cache?.invalidateByPrefix('analytics:');
    } catch {
      /* cache failure must not fail category writes */
    }
  }

  private include = {
    _count: { select: { expenses: true } },
    account: { select: { id: true, code: true, name: true } },
  };

  async create(dto: CreateExpenseCategoryDto) {
    const existing = await this.prisma.expenseCategory.findFirst({
      where: { slug: dto.slug },
    });
    if (existing)
      throw new ConflictException(
        `Category with slug "${dto.slug}" already exists`,
      );

    if (dto.accountId) {
      const account = await this.prisma.account.findFirst({
        where: { id: dto.accountId },
      });
      if (!account)
        throw new NotFoundException(`Account ${dto.accountId} not found`);
      if (account.type !== 'expense') {
        throw new BadRequestException(
          `Account "${account.code}" is of type ${account.type}, not expense`,
        );
      }
    }

    const created = await this.prisma.expenseCategory.create({
      data: dto,
      include: this.include,
    });
    await this.invalidateAnalytics();
    return created;
  }

  async findAll() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(drizzle.tenantId);
    }
    return this.prisma.expenseCategory.findMany({
      orderBy: { sortOrder: 'asc' },
      include: this.include,
    });
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const cat = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await this.prisma.expenseCategory.findFirst({
          where: { id },
          include: this.include,
        });
    if (!cat) throw new NotFoundException(`Expense category ${id} not found`);
    return cat;
  }

  async update(id: string, dto: UpdateExpenseCategoryDto) {
    if (Object.keys(dto).length === 0) {
      throw new BadRequestException('No fields provided for update');
    }
    await this.findOne(id);
    if (dto.slug) {
      const existing = await this.prisma.expenseCategory.findFirst({
        where: { slug: dto.slug },
      });
      if (existing && existing.id !== id) {
        throw new ConflictException(
          `Category with slug "${dto.slug}" already exists`,
        );
      }
    }
    if (dto.accountId) {
      const account = await this.prisma.account.findFirst({
        where: { id: dto.accountId },
      });
      if (!account)
        throw new NotFoundException(`Account ${dto.accountId} not found`);
      if (account.type !== 'expense') {
        throw new BadRequestException(
          `Account "${account.code}" is of type ${account.type}, not expense`,
        );
      }
    }
    const updated = await this.prisma.expenseCategory.update({
      where: { id },
      data: dto,
      include: this.include,
    });
    await this.invalidateAnalytics();
    return updated;
  }

  async remove(id: string) {
    await this.findOne(id);
    const count = await this.prisma.expense.count({
      where: { categoryId: id },
    });
    if (count > 0) {
      throw new ConflictException(
        `Cannot delete: ${count} expense(s) use this category`,
      );
    }
    const deleted = await this.prisma.expenseCategory.delete({ where: { id } });
    await this.invalidateAnalytics();
    return deleted;
  }
}
