import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ExpenseCategoriesService } from '../expense-categories.service';

/**
 * Dual-path write tests (packet16-J, 'expense-categories.writes').
 * Real ClosureFlagsService with injected registry (shipped entry
 * lands in the packet16 integration packet); fakes only for
 * Prisma/DatabaseService/cache. NOT golden proof (DEC-22;
 * packet16j golden spec covers real-DB equivalence). No money
 * surface: category CRUD + account type validation only.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawRow = {
  tenantId: TENANT_ID,
  id: 'cat-1',
  name: 'Rent',
  slug: 'rent',
  description: null,
  icon: null,
  color: null,
  expenseKind: 'fixed',
  isActive: true,
  sortOrder: 0,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  accountId: 'acc-1',
  expensesCount: '3',
  account__id: 'acc-1',
  account__code: '6100',
  account__name: 'Rent Expense',
};

const REGISTRY = {
  'expense-categories.reads': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
  'expense-categories.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function writesEnabled(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'expense-categories.writes',
  });
}

type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];

function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({ query });
    },
  );
  const readTenantPipelined = jest.fn(async () => []);
  return { database: { withTenant, readTenantPipelined }, withTenant, readTenantPipelined, calls, options };
}

function makePrisma() {
  return {
    expenseCategory: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(rawRow),
      update: jest.fn().mockResolvedValue(rawRow),
      delete: jest.fn().mockResolvedValue(rawRow),
    },
    account: { findFirst: jest.fn().mockResolvedValue(null) },
    expense: { count: jest.fn().mockResolvedValue(0) },
  };
}

function makeCache() {
  return { invalidateByPrefix: jest.fn().mockResolvedValue(undefined) };
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database: unknown,
  flags: ClosureFlagsService,
  cache = makeCache(),
) {
  return {
    cache,
    service: new ExpenseCategoriesService(
      prisma as never,
      cache as never,
      database as never,
      flags,
    ),
  };
}

function inTenant<T>(fn: () => Promise<T>, tenantId = TENANT_ID): Promise<T> {
  return runWithTenant({ tenantId, slug: 'test' }, fn);
}

/** slug check empty, account ok, existence ok, count 0, include row. */
const happy: Handler = (text) => {
  if (text.includes('LEFT JOIN')) return [rawRow]; // include read-back
  if (/^(INSERT|UPDATE|DELETE)/.test(text)) return [rawRow];
  if (text.includes('count(*)::int')) return [{ count: 0 }];
  if (text.includes('FROM "Account"'))
    return [{ id: 'acc-1', code: '6100', type: 'expense' }];
  if (text.includes('ec.slug')) return [];
  if (text.startsWith('SELECT ec.id')) return [{ id: 'cat-1' }];
  return [rawRow];
};

describe('ExpenseCategoriesService writes closure selection', () => {
  it('default off: create stays on Prisma, database untouched, cache dropped', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const { service, cache } = makeService(prisma, database, makeFlags({}));
    await inTenant(() => service.create({ name: 'Rent', slug: 'rent' }));
    expect(prisma.expenseCategory.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
    expect(cache.invalidateByPrefix).toHaveBeenCalledWith('analytics:');
  });

  it('master off / cohort mismatch: Prisma; cohort match: Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const { service } = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'expense-categories.writes',
        DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_WRITES_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(() => service.create({ name: 'Rent', slug: 'rent' }));
    expect(prisma.expenseCategory.create).toHaveBeenCalledTimes(1);
    await inTenant(
      () => service.create({ name: 'Rent', slug: 'rent' }),
      OTHER_TENANT_ID,
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(OTHER_TENANT_ID);
  });

  it('enabled: create = slug check, account check, INSERT, include read-back, one tx', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const { service, cache } = makeService(prisma, database, writesEnabled());
    const result = await inTenant(() =>
      service.create({
        name: 'Rent',
        slug: 'rent',
        accountId: 'acc-1',
        expenseKind: 'fixed',
      }),
    );
    expect(result).toMatchObject({
      id: 'cat-1',
      _count: { expenses: 3 },
      account: { id: 'acc-1', code: '6100', name: 'Rent Expense' },
    });
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls).toHaveLength(4);
    expect(calls[0].params).toEqual([TENANT_ID, 'rent']);
    expect(calls[1].text).toContain('a.tenant_id = $1 AND a.id = $2');
    const insert = calls[2];
    expect(insert.text).toContain('INSERT INTO "expense_categories" AS ec');
    expect(insert.params?.[0]).toBe(TENANT_ID);
    // defaults: description/icon/color null, isActive true, sortOrder 0
    expect(insert.params?.slice(4, 11)).toEqual([
      null,
      null,
      null,
      'fixed',
      true,
      0,
      'acc-1',
    ]);
    expect(calls[3].text).toContain('LEFT JOIN "Account" a');
    expect(prisma.expenseCategory.create).not.toHaveBeenCalled();
    expect(cache.invalidateByPrefix).toHaveBeenCalledWith('analytics:');
  });

  it('enabled: slug taken -> Conflict, no INSERT; bad account -> 404/400', async () => {
    const slugTaken = makeDatabase(() => [{ id: 'cat-9' }]);
    const { service } = makeService(
      makePrisma(),
      slugTaken.database,
      writesEnabled(),
    );
    await expect(
      inTenant(() => service.create({ name: 'Rent', slug: 'rent' })),
    ).rejects.toThrow('Category with slug "rent" already exists');
    expect(slugTaken.calls).toHaveLength(1);

    const noAccount = makeDatabase((text) =>
      text.includes('FROM "Account"') ? [] : [],
    );
    const { service: s2 } = makeService(
      makePrisma(),
      noAccount.database,
      writesEnabled(),
    );
    await expect(
      inTenant(() =>
        s2.create({ name: 'Rent', slug: 'rent', accountId: 'acc-x' }),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    const wrongType = makeDatabase((text) =>
      text.includes('FROM "Account"')
        ? [{ id: 'acc-1', code: '1000', type: 'asset' }]
        : [],
    );
    const { service: s3 } = makeService(
      makePrisma(),
      wrongType.database,
      writesEnabled(),
    );
    await expect(
      inTenant(() =>
        s3.create({ name: 'Rent', slug: 'rent', accountId: 'acc-1' }),
      ),
    ).rejects.toThrow('Account "1000" is of type asset, not expense');
  });

  it('enabled: INSERT 23505 -> Conflict slug; 23503 -> BadRequest referenced', async () => {
    for (const [code, expected] of [
      ['23505', ConflictException],
      ['23503', BadRequestException],
    ] as const) {
      const { database } = makeDatabase((text) => {
        if (text.startsWith('INSERT')) {
          throw Object.assign(new Error('pg'), { code });
        }
        return happy(text);
      });
      const { service } = makeService(makePrisma(), database, writesEnabled());
      await expect(
        inTenant(() => service.create({ name: 'Rent', slug: 'rent' })),
      ).rejects.toBeInstanceOf(expected);
    }
  });

  it('enabled: update missing -> NotFound; empty dto -> BadRequest before any query', async () => {
    const { database, calls } = makeDatabase(() => []);
    const { service } = makeService(makePrisma(), database, writesEnabled());
    await expect(
      inTenant(() => service.update('nope', { name: 'X' })),
    ).rejects.toThrow('Expense category nope not found');
    await expect(inTenant(() => service.update('cat-1', {}))).rejects.toThrow(
      'No fields provided for update',
    );
    expect(calls).toHaveLength(1);
  });

  it('enabled: update accountId null clears link, no account validation query', async () => {
    const { database, calls } = makeDatabase(happy);
    const { service } = makeService(makePrisma(), database, writesEnabled());
    await inTenant(() => service.update('cat-1', { accountId: null } as never));
    expect(calls.some((c) => c.text.includes('FROM "Account" a WHERE'))).toBe(
      false,
    );
    const update = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(update?.text).toContain('"accountId" = $3');
    expect(update?.text).toContain('WHERE ec.tenant_id = $1 AND ec.id = $2');
    expect(update?.params).toEqual([TENANT_ID, 'cat-1', null]);
  });

  it('enabled: remove with expenses -> Conflict with count; clean remove returns plain row', async () => {
    const blocked = makeDatabase((text) =>
      text.includes('count(*)::int') ? [{ count: 4 }] : [{ id: 'cat-1' }],
    );
    const { service } = makeService(
      makePrisma(),
      blocked.database,
      writesEnabled(),
    );
    await expect(inTenant(() => service.remove('cat-1'))).rejects.toThrow(
      'Cannot delete: 4 expense(s) use this category',
    );
    expect(blocked.calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);

    const clean = makeDatabase(happy);
    const { service: s2, cache } = makeService(
      makePrisma(),
      clean.database,
      writesEnabled(),
    );
    const deleted = await inTenant(() => s2.remove('cat-1'));
    expect(deleted.id).toBe('cat-1');
    expect(deleted).not.toHaveProperty('_count');
    expect(cache.invalidateByPrefix).toHaveBeenCalledWith('analytics:');
    const del = clean.calls.find((c) => c.text.startsWith('DELETE'));
    expect(del?.params).toEqual([TENANT_ID, 'cat-1']);
  });

  it('enabled but DatabaseService unwired: throws, no Prisma fallback', async () => {
    const prisma = makePrisma();
    const { service } = makeService(prisma, undefined, writesEnabled());
    await expect(
      inTenant(() => service.create({ name: 'Rent', slug: 'rent' })),
    ).rejects.toThrow('expense-categories.writes');
    expect(prisma.expenseCategory.create).not.toHaveBeenCalled();
  });
});
