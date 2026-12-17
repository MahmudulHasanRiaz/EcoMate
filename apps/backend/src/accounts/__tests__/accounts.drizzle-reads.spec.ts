import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AccountsService } from '../accounts.service';

/**
 * Dual-path read tests (packet16-E, hr-schedule pattern).
 * Fakes prove flag selection, SQL/params and shape — NOT
 * golden proof (real-DB golden owed before flag-on).
 * 'accounts.reads' is not yet in the shipped registry;
 * parent packet adds registry + env pass-throughs.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'accounts.reads': {
    owner: 'drizzle-migration',
    description: 'Accounts read closures served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
  // packet20b: writes closure registered here so the
  // reads-on/writes-off update path can select Prisma.
  'accounts.writes': {
    owner: 'drizzle-migration',
    description: 'Accounts write closures served by Drizzle.',
    expiry: 'Remove with the Prisma write path at L3.',
  },
};

function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'accounts.reads',
  });

function makePrisma() {
  return {
    account: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      update: jest.fn().mockResolvedValue({ id: 'acc-1' }),
      delete: jest.fn(),
    },
    journalEntryLine: { count: jest.fn() },
    paymentGateway: { count: jest.fn() },
  };
}

function makeDatabase(rowSets: Record<string, unknown>[][]) {
  const queue = [...rowSets];
  const query = jest.fn(async () => queue.shift() ?? []);
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _opts?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const accountRow = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_ID,
  id: 'acc-1',
  code: '1000',
  name: 'Assets',
  type: 'asset',
  parentId: null,
  description: null,
  isActive: true,
  isGroup: true,
  isSystem: false,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
  ...over,
});

describe('AccountsService closure-flag selection', () => {
  it('flag off: Prisma path, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = new AccountsService(
      prisma as never,
      database as never,
      makeFlags({}) as never,
    );
    await expect(inTenant(() => svc.findAll('asset'))).resolves.toEqual([]);
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.account.findMany).toHaveBeenCalled();
  });

  it('flag on: findAll with children, enum cast + tenant bound', async () => {
    const prisma = makePrisma();
    const child = accountRow({
      id: 'acc-2',
      code: '1100',
      name: 'Cash',
      parentId: 'acc-1',
      isGroup: false,
    });
    const { database, withTenant, query } = makeDatabase([
      [accountRow()],
      [child],
    ]);
    const svc = new AccountsService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    const result = (await inTenant(() => svc.findAll('asset'))) as Record<
      string,
      any
    >[];
    expect(prisma.account.findMany).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('a.tenant_id = $1');
    expect(sql).toContain('a.type = $2::"AccountType"');
    expect(sql).toContain('ORDER BY a.code ASC, a.id ASC');
    expect(params).toEqual([TENANT_ID, 'asset']);
    const [childSql, childParams] = query.mock.calls[1] as unknown as [
      string,
      unknown[],
    ];
    expect(childSql).toContain('a."parentId" = ANY($2::text[])');
    expect(childParams).toEqual([TENANT_ID, ['acc-1']]);
    expect(result[0].createdAt).toBeInstanceOf(Date);
    expect(result[0].children).toHaveLength(1);
    expect(result[0].children[0].code).toBe('1100');
    // Children carry no nested children key, as Prisma returns.
    expect(result[0].children[0]).not.toHaveProperty('children');
  });

  it('flag on: findOne missing -> NotFound; chart builds tree', async () => {
    const missing = new AccountsService(
      makePrisma() as never,
      makeDatabase([[]]).database as never,
      enabled() as never,
    );
    await expect(inTenant(() => missing.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );

    const { database, query } = makeDatabase([
      [
        accountRow(),
        accountRow({
          id: 'acc-2',
          code: '1100',
          name: 'Cash',
          parentId: 'acc-1',
          isGroup: false,
        }),
      ],
    ]);
    const svc = new AccountsService(
      makePrisma() as never,
      database as never,
      enabled() as never,
    );
    const roots = await inTenant(() => svc.getChartOfAccounts());
    expect(roots).toHaveLength(1);
    expect(roots[0].children[0].code).toBe('1100');
    const [sql] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('ORDER BY a.type ASC, a.code ASC, a.id ASC');
  });

  it('reads on, writes off: update still loads via Prisma', async () => {
    const prisma = makePrisma();
    prisma.account.findFirst.mockResolvedValue({
      ...accountRow(),
      children: [],
    });
    const { database, withTenant } = makeDatabase([]);
    const svc = new AccountsService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    await expect(
      inTenant(() => svc.update('acc-1', {} as never)),
    ).resolves.toEqual({ id: 'acc-1' });
    expect(prisma.account.findFirst).toHaveBeenCalled();
    expect(prisma.account.update).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on but unwired database: throws, no silent Prisma', async () => {
    const svc = new AccountsService(
      makePrisma() as never,
      undefined,
      enabled() as never,
    );
    await expect(inTenant(() => svc.findAll())).rejects.toThrow(/not wired/);
  });
});
