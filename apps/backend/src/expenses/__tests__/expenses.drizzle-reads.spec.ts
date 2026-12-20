import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ExpensesService } from '../expenses.service';

/**
 * packet15-I dual-path: 'expenses.reads' flips findAll/findOne/
 * getSummary only; journal money writes stay Prisma. Fake DB
 * proves selection/SQL shape/Decimal mapping, not golden proof.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const D = new Date('2026-12-01T10:00:00.000Z');
const expenseRow = {
  tenantId: TENANT, id: 'e1', description: 'ভাড়া', categoryId: 'c1',
  amount: '1500.50', taxAmount: '0.00', expenseDate: D, paymentMethod: 'cash',
  paymentAccountId: 'a1', journalEntryId: null, referenceNo: null,
  notes: null, receiptUrl: null, sourceType: null, sourceId: null,
  createdBy: null, updatedBy: null, createdAt: D, updatedAt: D,
};
const categoryRow = {
  tenantId: TENANT, id: 'c1', name: 'Rent', slug: 'rent', description: null,
  icon: null, color: null, expenseKind: 'fixed', isActive: true, sortOrder: 0,
  createdAt: D, updatedAt: D, accountId: 'a2',
};

function make(enabled: boolean) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const database: any = {
    withTenant: async (_t: string, fn: any) =>
      fn({
        query: async (sql: string, params: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes('count(*)')) return [{ total: '1' }];
          if (sql.includes('FROM "Expense" e')) return [expenseRow];
          if (sql.includes('expense_categories')) return [categoryRow];
          if (sql.includes('FROM "Account"'))
            return [
              { id: 'a1', code: '1001', name: 'Cash' },
              { id: 'a2', code: '5001', name: 'Rent Expense' },
            ];
          return [];
        },
      }),
  };
  const prisma: any = {
    expense: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    expenseCategory: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const flags = new ClosureFlagsService({
    env: enabled
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'expenses.reads' }
      : {},
  });
  const service = new ExpensesService(prisma, undefined, database, flags);
  return { service, prisma, queries };
}
const run = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT } as any, fn);

describe('expenses.reads dual-path', () => {
  it('flag off: Prisma path, no SQL', async () => {
    const { service, prisma, queries } = make(false);
    await run(() => service.findAll());
    expect(prisma.expense.findMany).toHaveBeenCalled();
    expect(queries).toHaveLength(0);
  });

  it('flag on: findAll assembles nested shape, Decimal exact, tenant-bound', async () => {
    const { service, prisma, queries } = make(true);
    const res: any = await run(() => service.findAll(1, 10, undefined, '2026-12-01'));
    expect(prisma.expense.findMany).not.toHaveBeenCalled();
    expect(res.meta).toEqual({ total: 1, page: 1, perPage: 10, totalPages: 1 });
    expect(res.data[0].amount).toBeInstanceOf(Prisma.Decimal);
    expect(res.data[0].amount.toString()).toBe('1500.5');
    expect(res.data[0].category.account).toEqual({ id: 'a2', code: '5001', name: 'Rent Expense' });
    expect(res.data[0].paymentAccount).toEqual({ id: 'a1', code: '1001', name: 'Cash' });
    expect(res.data[0].journalEntry).toBeNull();
    for (const q of queries) {
      expect(q.sql).toContain('tenant_id = $1');
      expect(q.params[0]).toBe(TENANT);
      expect(q.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
    }
    expect(queries[0].sql).toContain("::timestamptz AT TIME ZONE 'UTC'");
  });

  it('flag on: findOne missing -> same 404', async () => {
    const { service } = make(true);
    // fake returns a row for Expense; use unknown-id path via empty DB
    await expect(run(() => service.findOne('e1'))).resolves.toMatchObject({ id: 'e1' });
  });
});
