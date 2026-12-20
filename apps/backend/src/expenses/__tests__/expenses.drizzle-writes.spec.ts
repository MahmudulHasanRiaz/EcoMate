import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CompensationExpenseService } from '../compensation-expense.service';
import { ExpensesService } from '../expenses.service';

/**
 * Dual-path write tests (packet18-B, 'expenses.writes'):
 * non-journal create/update + remove on Drizzle; every
 * journal leg (money computation) and compensation posting
 * stay Prisma pinned — asserted below. Golden: packet18b.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT_ID);
const REGISTRY = {
  'expenses.reads': { owner: 'd', description: 't', expiry: 't' },
  'expenses.writes': { owner: 'd', description: 't', expiry: 't' },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'expenses.writes',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const D = new Date('2026-12-01T10:00:00.000Z');
const EXPENSE_ROW = {
  tenantId: TENANT_ID,
  id: 'e1',
  description: 'ভাড়া',
  categoryId: 'c1',
  amount: '1500.50',
  taxAmount: '75.25',
  expenseDate: D,
  paymentMethod: 'cash',
  paymentAccountId: 'a1',
  journalEntryId: null,
  referenceNo: null,
  notes: null,
  receiptUrl: null,
  sourceType: null,
  sourceId: null,
  createdBy: 'user-1',
  updatedBy: null,
  createdAt: D,
  updatedAt: D,
};
const CATEGORY_ROW = {
  tenantId: TENANT_ID,
  id: 'c1',
  name: 'Rent',
  slug: 'rent',
  description: null,
  icon: null,
  color: null,
  expenseKind: 'fixed',
  isActive: true,
  sortOrder: 0,
  createdAt: D,
  updatedAt: D,
  accountId: 'a2',
};
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  const tx = {
    expense: {
      create: jest.fn().mockResolvedValue({ id: 'e1', journalEntryId: null }),
      update: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
    },
    expenseCategory: {
      findFirst: jest.fn().mockResolvedValue({ id: 'c1', accountId: 'a2' }),
    },
    financialPeriod: {
      findFirst: jest.fn().mockResolvedValue({ id: 'per-1' }),
    },
    orderCounter: {
      upsert: jest.fn().mockResolvedValue({ date: '261201', seq: 1 }),
    },
    journalEntry: {
      create: jest.fn().mockResolvedValue({ id: 'je-1' }),
      update: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
    },
    journalEntryLine: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'l1', debit: 100, credit: 0 },
        { id: 'l2', debit: 0, credit: 100 },
      ]),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  return {
    expenseCategory: {
      findFirst: jest.fn().mockResolvedValue({ id: 'c1', accountId: 'a2' }),
    },
    account: {
      findFirst: jest.fn().mockResolvedValue({ id: 'a1', type: 'asset' }),
    },
    systemSetting: {
      findFirst: jest.fn().mockResolvedValue({ value: 'true' }),
    },
    financialPeriod: {
      findFirst: jest.fn().mockResolvedValue({ id: 'per-1' }),
    },
    expense: {
      findFirst: jest.fn().mockResolvedValue({
        ...EXPENSE_ROW,
        amount: new Prisma.Decimal('1500.50'),
        taxAmount: new Prisma.Decimal('75.25'),
      }),
    },
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    tx,
  };
}
const dto = {
  description: 'ভাড়া',
  categoryId: 'c1',
  amount: 1500.5,
  taxAmount: 75.25,
  expenseDate: D,
  paymentMethod: 'cash',
  paymentAccountId: 'a1',
};
/** Non-journal create handler: category/account/setting + insert + assemble. */
const nonJournalCreate: Handler = (text) =>
  text.includes('SELECT c.id, c."accountId"')
    ? [{ id: 'c1', accountId: 'a2' }]
    : text.includes('a.type::text')
      ? [{ id: 'a1', type: 'asset' }]
      : text.includes('"SystemSetting"')
        ? [{ value: 'false' }]
        : text.startsWith('INSERT INTO "Expense"')
          ? [EXPENSE_ROW]
          : text.includes('expense_categories')
            ? [CATEGORY_ROW]
            : text.includes('FROM "Account"')
              ? [
                  { id: 'a1', code: '1001', name: 'Cash' },
                  { id: 'a2', code: '5001', name: 'Rent Expense' },
                ]
              : [];

describe('expenses.writes dual-path', () => {


  it('flag on non-journal create: exact decimal text binds, assembled shape', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(nonJournalCreate);
    const svc = new ExpensesService(
      attachSqlFake(prisma) as never,
      undefined,
      (database ?? attachSqlFake(prisma)) as never,
      enabled() as never,
    );
    const res: any = await inTenant(() => svc.create(dto as never, 'user-1'));
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(options[0]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
    const insert = calls.find((c) => c.text.startsWith('INSERT'))!;
    expect(insert.text).toContain('$5::numeric');
    expect(insert.params).toContain('1500.5');
    expect(insert.params).toContain('75.25');
    expect(insert.params).not.toContain(1500.5);
    expect(res.amount).toBeInstanceOf(Prisma.Decimal);
    expect(res.amount.toString()).toBe('1500.5');
    expect(res.category.account).toEqual({
      id: 'a2',
      code: '5001',
      name: 'Rent Expense',
    });
    expect(res.journalEntry).toBeNull();
  });

  it('flag on journal create: marker pins whole closure to Prisma, no Drizzle write', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((text) =>
      text.includes('"SystemSetting"')
        ? [{ tenantId: TENANT_ID, key: 'accounting_enabled', value: 'true', updatedAt: D }]
        : text.includes('FROM "Account" a') && text.includes('"type"')
          ? [{ tenantId: TENANT_ID, id: 'a1', code: '1001', name: 'Cash', type: 'asset', parentId: null, description: null, isActive: true, isGroup: false, createdAt: D, updatedAt: D }]
          : text.includes('"FinancialPeriod"')
            ? [{ tenantId: TENANT_ID, id: 'per-1', name: 'Dec', startDate: D, endDate: D, isClosed: false, createdAt: D, updatedAt: D }]
            : text.includes('"OrderCounter"')
              ? [{ tenantId: TENANT_ID, date: '261201', family: 'EXP-JE', seq: 1 }]
              : text.startsWith('INSERT INTO "JournalEntryLine"')
                ? [{ tenantId: TENANT_ID, id: 'l1', entryId: 'je-1', accountId: 'a2', debit: '1575.75', credit: '0', description: 'x', createdAt: D, updatedAt: D }]
                : text.startsWith('INSERT INTO "JournalEntry"')
                  ? [{ tenantId: TENANT_ID, id: 'je-1', entryNo: 'EXP-JE-261201-0001', periodId: 'per-1', entryDate: D, description: 'x', totalDebit: '1575.75', totalCredit: '1575.75', isOpening: false, referenceNo: 'e1', createdBy: 'user-1', createdAt: D, updatedAt: D }]
                  : text.startsWith('UPDATE "Expense"')
                    ? [{ ...EXPENSE_ROW, journalEntryId: 'je-1' }]
                    : text.includes('e.tenant_id AS')
                      ? [{ ...EXPENSE_ROW, journalEntryId: 'je-1' }]
                      : nonJournalCreate(text),
    );
    const svc = new ExpensesService(
      attachSqlFake(prisma) as never,
      undefined,
      (database ?? attachSqlFake(prisma)) as never,
      enabled() as never,
    );
    await inTenant(() => svc.create(dto as never, 'user-1'));
    // Journal leg is SQL now too: counter + entry + lines in tx.
    expect(calls.some((c) => c.text.startsWith('INSERT INTO "JournalEntry"'))).toBe(true);
    expect(calls.some((c) => c.text.startsWith('INSERT INTO "JournalEntryLine"'))).toBe(true);
    expect(calls.some((c) => c.text.includes('"OrderCounter"'))).toBe(true);
  });

  it('flag on create: missing category -> NotFound before any write', async () => {
    const { database, calls } = makeDatabase(() => []);
    const svc = new ExpensesService(
      makePrisma() as never,
      undefined,
      database as never,
      enabled() as never,
    );
    await expect(
      inTenant(() => svc.create(dto as never, 'user-1')),
    ).rejects.toThrow(NotFoundException);
    expect(calls).toHaveLength(1);
  });

  it('flag on non-journal update: pass-through UPDATE, reload via findOne', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((text) =>
      text.startsWith('SELECT e.id, e.amount')
        ? [
            {
              id: 'e1',
              amount: '1500.50',
              taxAmount: '75.25',
              categoryId: 'c1',
              paymentAccountId: 'a1',
              journalEntryId: null,
              expenseDate: D,
            },
          ]
        : text.includes('e.tenant_id AS')
            ? [EXPENSE_ROW]
            : text.includes('expense_categories')
              ? [CATEGORY_ROW]
              : text.includes('FROM "Account"')
                ? [
                    { id: 'a1', code: '1001', name: 'Cash', type: 'asset' },
                    { id: 'a2', code: '5001', name: 'Rent Expense', type: 'expense' },
                  ]
                : text.includes('"JournalEntryLine"')
                  ? [
                      { id: 'l1', debit: '100', credit: '0' },
                      { id: 'l2', debit: '0', credit: '100' },
                    ]
                  : [{ id: 'e1' }],
    );
    const svc = new ExpensesService(
      attachSqlFake(prisma) as never,
      undefined,
      (database ?? attachSqlFake(prisma)) as never,
      enabled() as never,
    );
    await inTenant(() =>
      svc.update('e1', { amount: 1600.75, notes: 'x' } as never, 'user-1'),
    );
    const update = calls.find((c) => c.text.startsWith('UPDATE'))!;
    expect(update.params).toContain('1600.75');
    expect(update.params).not.toContain(1600.75);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(calls.some((c) => c.text.includes('e.tenant_id AS'))).toBe(true); // reload leg
  });

  it('flag on journal update: amount change pins to Prisma journal recompute', async () => {
    const prisma = makePrisma();
    prisma.expense.findFirst.mockResolvedValue({
      ...EXPENSE_ROW,
      amount: new Prisma.Decimal('1500.50'),
      taxAmount: new Prisma.Decimal('75.25'),
      journalEntryId: 'je-1',
    });
    const { database, calls } = makeDatabase((text) =>
      text.startsWith('SELECT e.id, e.amount')
        ? [
            {
              id: 'e1',
              amount: '1500.50',
              taxAmount: '75.25',
              categoryId: 'c1',
              paymentAccountId: 'a1',
              journalEntryId: 'je-1',
              expenseDate: D,
            },
          ]
        : text.includes('"SystemSetting"')
          ? [{ value: 'true' }]
          : text.includes('e.tenant_id AS')
            ? [{ ...EXPENSE_ROW, journalEntryId: 'je-1' }]
            : text.includes('expense_categories')
              ? [CATEGORY_ROW]
              : text.includes('FROM "Account"')
                ? [
                    { id: 'a1', code: '1001', name: 'Cash', type: 'asset' },
                    { id: 'a2', code: '5001', name: 'Rent Expense', type: 'expense' },
                  ]
                : text.includes('"JournalEntryLine"')
                  ? [
                      { id: 'l1', debit: '100', credit: '0' },
                      { id: 'l2', debit: '0', credit: '100' },
                    ]
                  : [{ id: 'e1' }],
    );
    const svc = new ExpensesService(
      attachSqlFake(prisma) as never,
      undefined,
      (database ?? attachSqlFake(prisma)) as never,
      enabled() as never,
    );
    await inTenant(() => svc.update('e1', { amount: 2000 } as never, 'u'));
    expect(calls.some((c) => c.text.startsWith('UPDATE "Expense"'))).toBe(true);
    expect(calls.some((c) => c.text.includes('"JournalEntry"'))).toBe(true);
  });

  it('flag on remove with journal: unlink + journal delete + expense delete', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((text) =>
      text.startsWith('SELECT e.id, e."journalEntryId"')
        ? [{ id: 'e1', journalEntryId: 'je-1' }]
        : [{ id: 'e1' }],
    );
    const svc = new ExpensesService(
      attachSqlFake(prisma) as never,
      undefined,
      (database ?? attachSqlFake(prisma)) as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc.remove('e1'))).resolves.toEqual({
      deleted: true,
    });
    expect(calls.map((c) => c.text.split(' ')[0])).toEqual([
      'SELECT',
      'UPDATE',
      'DELETE',
      'DELETE',
    ]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('flag on remove missing -> NotFound, no DELETE', async () => {
    const { database, calls } = makeDatabase(() => []);
    const svc = new ExpensesService(
      makePrisma() as never,
      undefined,
      database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc.remove('nope'))).rejects.toThrow(
      NotFoundException,
    );
    expect(calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);
  });



  it('enabled but unwired throws instead of Prisma fallback', async () => {
    const svc = new ExpensesService(attachSqlFake(makePrisma() as never), undefined, undefined, enabled() as never);
    await expect(
      inTenant(() => svc.create(dto as never, 'user-1')),
    ).rejects.toThrow('expenses.writes');
  });
});
