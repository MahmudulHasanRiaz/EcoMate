import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
/**
 * P2 cost-capture tests — ExpenseCategory.expenseKind (§2.9).
 *
 * fixed | variable | unclassified, default unclassified, never inferred.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { ExpenseCategoriesService } from '../expense-categories.service';
import {
  CreateExpenseCategoryDto,
  UpdateExpenseCategoryDto,
} from '../dto/expense-category.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheService } from '../../cache/cache.service';

describe('ExpenseCategoryDto expenseKind', () => {
  it('accepts fixed / variable / unclassified', async () => {
    for (const expenseKind of ['fixed', 'variable', 'unclassified']) {
      const dto = plainToInstance(CreateExpenseCategoryDto, {
        name: 'Rent',
        slug: 'rent',
        expenseKind,
      });
      expect(await validate(dto)).toHaveLength(0);
    }
  });

  it('rejects invented kinds', async () => {
    const dto = plainToInstance(UpdateExpenseCategoryDto, {
      expenseKind: 'marketing-ish',
    });
    expect((await validate(dto)).length).toBeGreaterThanOrEqual(1);
  });
});

describe('ExpenseCategoriesService expenseKind', () => {
  let service: ExpenseCategoriesService;
  const mockPrisma: any = {
    expenseCategory: {
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      findMany: jest.fn(),
    },
    expense: { count: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    account: { findFirst: jest.fn() },
  };
  mockPrisma.expense_categories = mockPrisma.expenseCategory;
  mockPrisma.expenseCategories = mockPrisma.expenseCategory;
  const mockCache: any = {
    invalidateByPrefix: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    (mockPrisma as any).__sqlStore?.clear();
    if ((mockPrisma as any).__sqlCalls) (mockPrisma as any).__sqlCalls.length = 0;
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExpenseCategoriesService,
        ...(() => { const __p = attachSqlFake(mockPrisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
        { provide: CacheService, useValue: mockCache },
      ],
    }).compile();
    service = module.get(ExpenseCategoriesService);
  });

  it('persists an explicit expenseKind on create', async () => {
    let calls = 0;
    mockPrisma.expenseCategory.findFirst.mockImplementation(async () =>
      ++calls === 1 ? null : { id: 'c1', name: 'Rent', slug: 'rent', expenseKind: 'fixed' },
    );
    mockPrisma.expenseCategory.create.mockImplementation(async (args: any) => args.data);
    mockPrisma.expense.findFirst.mockResolvedValue({ id: 'c1', name: 'Rent', slug: 'rent', expenseKind: 'fixed', expensesCount: '0' });
    const created = await service.create({
      name: 'Rent',
      slug: 'rent',
      expenseKind: 'fixed',
    } as any);
    expect(mockPrisma.expenseCategory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ expenseKind: 'fixed' }),
      }),
    );
    expect(created).toMatchObject({ expenseKind: 'fixed' });
  });

  it('persists expenseKind changes on update', async () => {
    mockPrisma.expenseCategory.findFirst.mockResolvedValue({
      id: 'c1',
      slug: 'rent',
    });
    mockPrisma.expenseCategory.update.mockImplementation(
      async (args: any) => args.data,
    );
    mockPrisma.expense.findFirst.mockResolvedValue({ id: 'c1', name: 'Rent', slug: 'rent', expenseKind: 'variable', expensesCount: '0' });
    await service.update('c1', { expenseKind: 'variable' } as any);
    expect(mockPrisma.expenseCategory.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'c1' },
        data: expect.objectContaining({ expenseKind: 'variable' }),
      }),
    );
  });

  it('drops analytics:* after create (P2 §6)', async () => {
    let calls = 0;
    mockPrisma.expenseCategory.findFirst.mockImplementation(async () =>
      ++calls === 1 ? null : { id: 'c1', name: 'Rent', slug: 'rent', expenseKind: 'unclassified' },
    );
    mockPrisma.expenseCategory.create.mockImplementation(
      async (args: any) => args.data,
    );
    mockPrisma.expense.findFirst.mockResolvedValue({ id: 'c1', name: 'Rent', slug: 'rent', expenseKind: 'unclassified', expensesCount: '0' });
    await service.create({ name: 'Rent', slug: 'rent' } as any);
    expect(mockCache.invalidateByPrefix).toHaveBeenCalledWith('analytics:');
  });
});
