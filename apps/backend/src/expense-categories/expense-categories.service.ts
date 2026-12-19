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
  type ClosureKey,
} from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { ExpenseCategoriesDrizzleRepository } from './expense-categories-drizzle.repository';
import {
  CreateExpenseCategoryDto,
  UpdateExpenseCategoryDto,
} from './dto/expense-category.dto';
import { TenantEventsService } from '../realtime/tenant-events.service';
import { publishTenantTopics } from '../realtime/publish-tenant-topic';

@Injectable()
export class ExpenseCategoriesService {
  private readonly drizzleRepo?: ExpenseCategoriesDrizzleRepository;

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
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
    // WS-first topic publisher (ADR-010), appended last so positional
    // manual constructions keep their meaning. Optional so unit
    // constructions without RealtimeModule keep working; fail-closed.
    @Optional() private readonly tenantEvents?: TenantEventsService,
  ) {
    this.drizzleRepo = database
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
   * error likewise surfaces instead of falling back. Writes have
   * their own closure ('expense-categories.writes', drizzleWrite
   * below); with reads on and writes off, update/remove only
   * inherit the flipped findOne existence check. Expense money
   * paths are not in either closure.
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
    if (!this.drizzleRepo) {
      throw new Error(
        'Closure "expense-categories.reads" is enabled but ' +
          'DatabaseService is not wired into ExpenseCategoriesModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleRepo, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet16-J, blocked-entries pattern):
   * 'expense-categories.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_WRITES (+ optional
   * DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_WRITES_TENANTS cohort),
   * gated by DRIZZLE_DATABASE_ENABLED. Default off = Prisma;
   * rollback is flipping the flag off. The registry entry + env
   * companions land in the packet16 integration packet (not touched
   * here; the ClosureKey cast goes away then) — until registered,
   * production warns + fails to Prisma and dev/test throw on the
   * unknown key. Flags-unwired short-circuits before tenant context.
   * Cache invalidation stays in the service, after the write tx
   * commits — never inside it.
   */
  private drizzleWrite(): {
    repository: ExpenseCategoriesDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'expense-categories.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleRepo) {
      throw new Error(
        'Closure "expense-categories.writes" is enabled but ' +
          'DatabaseService is not wired into ExpenseCategoriesModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleRepo, tenantId: requireTenantId() };
  }

  /**
   * Map the repository's Prisma-shaped coded errors to the HTTP
   * outcomes the Prisma path produced: P2002 slug race -> 409 (the
   * pre-check message), P2025 -> 404 category, P2003 FK race -> 400
   * 'Referenced record not found.' (GlobalExceptionFilter's P2003
   * mapping). Anything else rethrows untouched.
   */
  private mapWriteError(err: unknown, id?: string, slug?: string): never {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'P2002' && slug) {
      throw new ConflictException(
        `Category with slug "${slug}" already exists`,
      );
    }
    if (code === 'P2025' && id) {
      throw new NotFoundException(`Expense category ${id} not found`);
    }
    if (code === 'P2003') {
      throw new BadRequestException('Referenced record not found.');
    }
    throw err;
  }

  /**
   * Business analytics freshness (P2 §6): the expenses summary groups by
   * category kind, so kind changes drop `analytics:*`. No-op without cache.
   */
  private async invalidateAnalytics(): Promise<void> {
    // WS-first (ADR-010): category kind/name moves expense analytics
    // groupings; dashboard co-publish, action only.
    publishTenantTopics(this.tenantEvents, ['dashboard'], {
      action: 'expense_category_changed',
    });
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
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      let created;
      try {
        created = await drizzle.repository.create(drizzle.tenantId, dto);
      } catch (err) {
        this.mapWriteError(err, undefined, dto.slug);
      }
      await this.invalidateAnalytics();
      return created;
    }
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
    // Packet45-G shadow dual-read (expense-categories.reads), OFF
    // default; expense money paths are never shadowed/dual-executed.
    const prismaRead = () =>
      this.prisma.expenseCategory.findMany({
        orderBy: { sortOrder: 'asc' },
        include: this.include,
      });
    const repo = this.drizzleRepo;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'expense-categories.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAll(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.expenseCategory.findFirst({
        where: { id },
        include: this.include,
      });
    const repo = this.drizzleRepo;
    const tenantId = getTenantContext()?.tenantId;
    const cat = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'expense-categories.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!cat) throw new NotFoundException(`Expense category ${id} not found`);
    return cat;
  }

  async update(id: string, dto: UpdateExpenseCategoryDto) {
    if (Object.keys(dto).length === 0) {
      throw new BadRequestException('No fields provided for update');
    }
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      let updated;
      try {
        updated = await drizzle.repository.update(drizzle.tenantId, id, dto);
      } catch (err) {
        this.mapWriteError(err, id, dto.slug);
      }
      await this.invalidateAnalytics();
      return updated;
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
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      let deleted;
      try {
        deleted = await drizzle.repository.remove(drizzle.tenantId, id);
      } catch (err) {
        this.mapWriteError(err, id);
      }
      await this.invalidateAnalytics();
      return deleted;
    }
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
