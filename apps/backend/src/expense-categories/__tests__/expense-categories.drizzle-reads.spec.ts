import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { ExpenseCategoriesModule } from '../expense-categories.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ExpenseCategoriesService } from '../expense-categories.service';
import { mapExpenseCategoryRow } from '../expense-categories-drizzle.repository';

/**
 * Dual-path read tests (packet4, tags pattern). Selection goes
 * through the closure-flag system only
 * ('expense-categories.reads'); these tests build a real
 * ClosureFlagsService from env objects so the matrix below is the
 * production selection logic, not a stub of it.
 *
 * 'expense-categories.reads' is NOT in the shipped registry yet —
 * its registry entry and env pass-throughs land in the integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key (enabled and
 * default-off alike); the one shipped-registry boot test runs in
 * production mode, where an unknown key warns + fails to Prisma
 * (suppliers precedent). Fakes only for Prisma/DatabaseService:
 * these prove flag selection, SQL/parameter shape and row mapping
 * logic — they are NOT golden/equivalence proof against a real DB
 * (DEC-22), which must pass on staging before the flag is turned on
 * anywhere. Golden comparison must be tie-aware: sortOrder is not
 * unique and the Drizzle path pins ties by id where Prisma leaves
 * them unspecified.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const INCLUDE = {
  _count: { select: { expenses: true } },
  account: { select: { id: true, code: true, name: true } },
};

/** Raw tx.query row: expensesCount is count(*)::text on the wire. */
const rawRow = {
  tenantId: TENANT_ID,
  id: 'cat-1',
  name: 'Rent',
  slug: 'rent',
  description: 'Office rent',
  icon: 'home',
  color: '#ff0000',
  expenseKind: 'fixed',
  isActive: true,
  sortOrder: 2,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  accountId: 'acc-1',
  expensesCount: '7',
  account__id: 'acc-1',
  account__code: '6100',
  account__name: 'Rent Expense',
};

/** Exact Prisma shape: scalars in model order, then include order. */
const expectedRow = {
  tenantId: TENANT_ID,
  id: 'cat-1',
  name: 'Rent',
  slug: 'rent',
  description: 'Office rent',
  icon: 'home',
  color: '#ff0000',
  expenseKind: 'fixed',
  isActive: true,
  sortOrder: 2,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  accountId: 'acc-1',
  _count: { expenses: 7 },
  account: { id: 'acc-1', code: '6100', name: 'Rent Expense' },
};

/** Raw row with no account and nullables null (LEFT JOIN miss). */
const rawRowNoAccount = {
  ...rawRow,
  id: 'cat-2',
  name: 'Misc',
  slug: 'misc',
  description: null,
  icon: null,
  color: null,
  expenseKind: 'unclassified',
  sortOrder: 0,
  accountId: null,
  expensesCount: '0',
  account__id: null,
  account__code: null,
  account__name: null,
};

const expectedRowNoAccount = {
  ...expectedRow,
  id: 'cat-2',
  name: 'Misc',
  slug: 'misc',
  description: null,
  icon: null,
  color: null,
  expenseKind: 'unclassified',
  sortOrder: 0,
  accountId: null,
  _count: { expenses: 0 },
  account: null,
};

function makePrisma() {
  return {
    expenseCategory: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
    expense: { count: jest.fn().mockResolvedValue(0) },
    account: { findFirst: jest.fn().mockResolvedValue(null) },
  };
}

/** Fake DatabaseService: records withTenant args, serves canned rows. */
function makeDatabase(rows: Record<string, unknown>[] = [rawRow]) {
  const query = jest.fn(async (_text: string, _params?: unknown[]) => rows);
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  const readTenantPipelined = jest.fn(async (_t: string, q: {text:string;params?:unknown[]}) => query(q.text,q.params));
  return { database: { withTenant, readTenantPipelined }, withTenant: readTenantPipelined, readTenantPipelined, query };
}

/** Injected registry containing the key (not yet in the shipped one). */
const REGISTERED = {
  'expense-categories.reads': {
    owner: 'drizzle-migration',
    description:
      'Expense categories module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the expense-categories Prisma read path at L3.',
  },
  // packet16-J: known but never enabled here — writes stay Prisma.
  'expense-categories.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry (writes closure, off)',
    expiry: 'test',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'expense-categories.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

/** Positional construction: (prisma, cache, database, flags). */
function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): ExpenseCategoriesService {
  return new ExpenseCategoriesService(
    prisma as never,
    undefined,
    database as never,
    flags,
  );
}

describe('mapExpenseCategoryRow', () => {
  it('returns the Prisma shape: tenantId naming, key order, Date objects', () => {
    const mapped = mapExpenseCategoryRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'description',
      'icon',
      'color',
      'expenseKind',
      'isActive',
      'sortOrder',
      'createdAt',
      'updatedAt',
      'accountId',
    ]);
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.updatedAt).toBeInstanceOf(Date);
  });

  it('keeps nullables null and normalises string timestamps to Date', () => {
    const mapped = mapExpenseCategoryRow({
      ...rawRowNoAccount,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.description).toBeNull();
    expect(mapped.icon).toBeNull();
    expect(mapped.color).toBeNull();
    expect(mapped.accountId).toBeNull();
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
  });
});

describe('ExpenseCategoriesService closure-flag read selection', () => {
  it('default off: findAll/findOne stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, makeFlags({}));

    await expect(service.findAll()).resolves.toEqual([{ id: 'prisma-row' }]);
    expect(prisma.expenseCategory.findMany).toHaveBeenCalledWith({
      orderBy: { sortOrder: 'asc' },
      include: INCLUDE,
    });
    await expect(service.findOne('cat-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(prisma.expenseCategory.findFirst).toHaveBeenCalledWith({
      where: { id: 'cat-1' },
      include: INCLUDE,
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database);
    await expect(service.findOne('cat-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma);
    await expect(service.findOne('cat-1')).resolves.toEqual({
      id: 'prisma-row',
    });
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURES: 'expense-categories.reads' }),
    );
    await expect(inTenant(() => service.findOne('cat-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_READS: 'true' }),
    );
    await expect(inTenant(() => service.findOne('cat-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: findAll runs tenant-scoped pure SQL with _count + account, bare array shape unchanged', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      rawRow,
      rawRowNoAccount,
    ]);
    const service = makeService(prisma, database, listEnabledFlags());

    const result = await inTenant(() => service.findAll());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.objectContaining({ preparedName: expect.any(String) }));
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    // @@map table name, not the model name.
    expect(sql).toContain('FROM "expense_categories" ec');
    expect(sql).toContain('ec.tenant_id AS "tenantId"');
    expect(sql).toContain('ec."expenseKind"');
    expect(sql).toContain('ec."sortOrder"');
    expect(sql).toContain(`(ec."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`(ec."updatedAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('ec."accountId"');
    expect(sql).toContain('WHERE ec.tenant_id = $1');
    // _count.expenses counts Expense rows, tenant predicate inside;
    // no money column is ever selected.
    expect(sql).toContain('SELECT count(*)::text FROM "Expense" e');
    expect(sql).toContain('e.tenant_id = $1 AND e."categoryId" = ec.id');
    expect(sql).not.toContain('amount');
    // account select via tenant-scoped LEFT JOIN.
    expect(sql).toContain(
      'LEFT JOIN "Account" a ON a.id = ec."accountId" AND a.tenant_id = $1',
    );
    expect(sql).toContain('a.code AS "account__code"');
    expect(sql).toContain('ORDER BY ec."sortOrder" ASC, ec.id ASC');
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual([TENANT_ID]);

    // Exact Prisma shape incl. _count {expenses:number} and account
    // object/null; no meta invented.
    expect(result).toEqual([expectedRow, expectedRowNoAccount]);
    expect(Object.keys(result[0])).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'description',
      'icon',
      'color',
      'expenseKind',
      'isActive',
      'sortOrder',
      'createdAt',
      'updatedAt',
      'accountId',
      '_count',
      'account',
    ]);
    expect(typeof result[0]._count.expenses).toBe('number');
    expect(Object.keys(result[0].account ?? {})).toEqual([
      'id',
      'code',
      'name',
    ]);
    expect(result[1].account).toBeNull();
    expect(prisma.expenseCategory.findMany).not.toHaveBeenCalled();
  });

  it('override true (no list entry): findOne returns the mapped row, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('cat-1'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE ec.tenant_id = $1 AND ec.id = $2 LIMIT 1');
    expect(sql).toContain('e.tenant_id = $1 AND e."categoryId" = ec.id');
    expect(params).toEqual([TENANT_ID, 'cat-1']);
    expect(result).toEqual(expectedRow);
    expect(prisma.expenseCategory.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'expense-categories.reads',
        DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findOne('cat-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'expense-categories.reads',
        DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(inTenant(() => service.findOne('cat-1'))).resolves.toEqual(
      expectedRow,
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.expenseCategory.findFirst).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'expense-categories.reads',
        DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(inTenant(() => service.findOne('cat-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort configured but no tenant context: Prisma (membership unproven)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'expense-categories.reads',
        DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(service.findOne('cat-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, listEnabledFlags());
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into ExpenseCategoriesModule/,
    );
    await expect(inTenant(() => service.findOne('cat-1'))).rejects.toThrow(
      /not wired into ExpenseCategoriesModule/,
    );
    expect(prisma.expenseCategory.findMany).not.toHaveBeenCalled();
    expect(prisma.expenseCategory.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne missing row throws the identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Expense category nope not found',
    );
    expect(prisma.expenseCategory.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom), readTenantPipelined: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, listEnabledFlags());

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('cat-1'))).rejects.toBe(boom);
    expect(prisma.expenseCategory.findMany).not.toHaveBeenCalled();
    expect(prisma.expenseCategory.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, listEnabledFlags());

    const err = await service.findAll().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.expenseCategory.findMany).not.toHaveBeenCalled();
  });

  it('enabled: create stays on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    prisma.expenseCategory.findFirst.mockResolvedValue(null);
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() => service.create({ name: 'New', slug: 'new' } as never));
    expect(prisma.expenseCategory.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: update/remove writes stay on Prisma, only the findOne existence check flips', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = makeService(prisma, database, listEnabledFlags());

    await inTenant(() => service.update('cat-1', { name: 'Rent 2' }));
    expect(prisma.expenseCategory.update).toHaveBeenCalledTimes(1);
    await inTenant(() => service.remove('cat-1'));
    expect(prisma.expense.count).toHaveBeenCalledWith({
      where: { categoryId: 'cat-1' },
    });
    expect(prisma.expenseCategory.delete).toHaveBeenCalledTimes(1);
    // Exactly the two findOne existence checks went via Drizzle;
    // no Prisma findFirst was used for them.
    expect(withTenant).toHaveBeenCalledTimes(2);
    expect(prisma.expenseCategory.findFirst).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      // Production mode: shipped registry default-off (warn + off
      // until the coordinator registers 'expense-categories.reads').
      process.env.NODE_ENV = 'production';
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_EXPENSE_CATEGORIES_READS;
      const prisma = makePrisma();
      const moduleRef = await Test.createTestingModule({
        imports: [ExpenseCategoriesModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .compile();
      try {
        const service = moduleRef.get(ExpenseCategoriesService);
        await expect(service.findOne('cat-1')).resolves.toEqual({
          id: 'prisma-row',
        });
        expect(prisma.expenseCategory.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([rawRow]);
      const moduleRef = await Test.createTestingModule({
        imports: [ExpenseCategoriesModule],
      })
        .overrideProvider(PrismaService)
        .useValue(prisma)
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(ExpenseCategoriesService);
        await expect(inTenant(() => service.findOne('cat-1'))).resolves.toEqual(
          expectedRow,
        );
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.expenseCategory.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
