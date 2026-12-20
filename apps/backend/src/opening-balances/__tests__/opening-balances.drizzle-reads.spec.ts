import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { OpeningBalancesService } from '../opening-balances.service';

/**
 * Dual-path read tests (packet16-H, hr-schedule pattern).
 * Fakes prove flag selection, SQL/params and shape — NOT
 * golden proof (real-DB golden owed before flag-on).
 * Census: getBalances is the ONLY safe pure read in
 * opening-balances; setBalance account/period loads are
 * write-closure pre-reads and stay Prisma pinned.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  // packet22-A money closure (registered at integration).
  'opening-balances.set-balance': {
    owner: 'drizzle-migration',
    description: 'Opening-balances set-balance money closure.',
    expiry: 'Remove with the Prisma path at L3.',
  },
  'opening-balances.reads': {
    owner: 'drizzle-migration',
    description: 'Opening-balances read closures served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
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
    DRIZZLE_CLOSURES: 'opening-balances.reads',
  });

function makePrisma() {
  return {
    openingBalance: {
      findMany: jest.fn().mockResolvedValue([{ id: 'ob-1' }]),
      upsert: jest.fn().mockResolvedValue({ id: 'ob-1' }),
    },
    account: { findFirst: jest.fn().mockResolvedValue({ id: 'acc-1' }) },
    financialPeriod: {
      findFirst: jest.fn().mockResolvedValue({ id: 'fp-1', isClosed: false }),
    },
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

const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('OpeningBalancesService closure-flag selection', () => {
  it('flag off: Prisma path, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = new OpeningBalancesService(
      prisma as never,
      database as never,
      makeFlags({}) as never,
    );
    await expect(inTenant(() => svc.getBalances('fp-1'))).resolves.toEqual([
      { id: 'ob-1' },
    ]);
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.openingBalance.findMany).toHaveBeenCalledWith({
      where: { periodId: 'fp-1' },
      include: { account: { select: { id: true, name: true, code: true } } },
    });
  });

  it('flag on: getBalances via tenant-bound SQL, exact shape', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [
        {
          tenantId: TENANT_ID,
          id: 'ob-1',
          accountId: 'acc-1',
          periodId: 'fp-1',
          debit: '100000.00',
          credit: '0.00',
          createdAt: new Date('2026-12-01T10:00:00.000Z'),
          updatedAt: '2026-12-01T10:00:00.000Z',
          account__id: 'acc-1',
          account__name: 'Cash',
          account__code: '1000',
        },
        {
          tenantId: TENANT_ID,
          id: 'ob-2',
          accountId: 'acc-gone',
          periodId: 'fp-1',
          debit: '0.00',
          credit: '123456789012.34',
          createdAt: '2026-12-01T10:00:00.000Z',
          updatedAt: '2026-12-01T10:00:00.000Z',
          account__id: null,
          account__name: null,
          account__code: null,
        },
      ],
    ]);
    const svc = new OpeningBalancesService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    const rows = await inTenant(() => svc.getBalances('fp-1'));
    expect(prisma.openingBalance.findMany).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(Object.keys(rows[0])).toEqual([
      'tenantId',
      'id',
      'accountId',
      'periodId',
      'debit',
      'credit',
      'createdAt',
      'updatedAt',
      'account',
    ]);
    expect(rows[0].debit).toBeInstanceOf(Prisma.Decimal);
    expect(rows[0].debit.toString()).toBe('100000');
    expect(rows[0].credit.toString()).toBe('0');
    expect(rows[1].credit.toString()).toBe('123456789012.34');
    expect(rows[0].account).toEqual({
      id: 'acc-1',
      name: 'Cash',
      code: '1000',
    });
    // RLS-invisible account: row kept, account null (never dropped).
    expect(rows[1].account).toBeNull();
    expect(rows[1].createdAt).toBeInstanceOf(Date);
    const [sql, params] = query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain('b.tenant_id = $1');
    expect(sql).toContain('a.tenant_id = $1');
    expect(sql).toContain('b."periodId" = $2');
    expect(sql).toContain('b.debit::text');
    expect(sql).toContain(`AT TIME ZONE 'UTC'`);
    expect(params).toEqual([TENANT_ID, 'fp-1']);
  });

  it('flag on: setBalance stays Prisma pinned (write closure)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = new OpeningBalancesService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    await inTenant(() =>
      svc.setBalance({
        accountId: 'acc-1',
        periodId: 'fp-1',
        debit: 100,
        credit: 0,
      } as never),
    );
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.account.findFirst).toHaveBeenCalled();
    expect(prisma.openingBalance.upsert).toHaveBeenCalled();
  });

  it('flag on but unwired database: throws, no silent Prisma', async () => {
    const svc = new OpeningBalancesService(
      makePrisma() as never,
      undefined,
      enabled() as never,
    );
    await expect(inTenant(() => svc.getBalances('fp-1'))).rejects.toThrow(
      /not wired/,
    );
  });
});
