import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import {
  CreateExpenseCategoryDto,
  UpdateExpenseCategoryDto,
} from './dto/expense-category.dto';
import { TenantEventsService } from '../realtime/tenant-events.service';
import { publishTenantTopics } from '../realtime/publish-tenant-topic';

@Injectable()
export class ExpenseCategoriesService {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly cache?: CacheService,
    // WS-first topic publisher (ADR-010), appended last so positional
    // manual constructions keep their meaning. Optional so unit
    // constructions without RealtimeModule keep working; fail-closed.
    @Optional() private readonly tenantEvents?: TenantEventsService,
  ) {}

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
    return this.prisma.expenseCategory.findMany({
      orderBy: { sortOrder: 'asc' },
      include: this.include,
    });
  }

  async findOne(id: string) {
    const cat = await this.prisma.expenseCategory.findFirst({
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
