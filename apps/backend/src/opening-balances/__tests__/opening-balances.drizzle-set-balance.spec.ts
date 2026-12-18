import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { OpeningBalancesService } from '../opening-balances.service';

/**
 * Packet22-A 'opening-balances.set-balance' money closure.
 * Fakes prove selection, exact-money params, guard parity —
 * real-DB equivalence is the packet22a golden spec (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'opening-balances.reads': { owner: 'd', description: 't', expiry: 't' },
  'opening-balances.set-balance': { owner: 'd', description: 't', expiry: 't' },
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
    DRIZZLE_CLOSURES: 'opening-balances.set-balance',
  });

function makePrisma() {
  return {
    account: { findFirst: jest.fn().mockResolvedValue({ id: 'acc-1' }) },
    financialPeriod: {
      findFirst: jest.fn().mockResolvedValue({ id: 'fp-1', isClosed: false }),
    },
    openingBalance: {
      upsert: jest.fn().mockResolvedValue({ id: 'ob-prisma' }),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
}

function makeDatabase(handler: (sql: string, params?: unknown[]) => any[]) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    return handler(sql, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, calls, options };
}

const row = {
  tenantId: TENANT_ID,
  id: 'ob-1',
  accountId: 'acc-1',
  periodId: 'fp-1',
  debit: '100.01',
  credit: '0',
  createdAt: new Date(),
  updatedAt: new Date(),
};
const happy = (sql: string) =>
  sql.includes('FROM "Account"')
    ? [{ id: 'acc-1' }]
    : sql.includes('FROM "FinancialPeriod"')
      ? [{ id: 'fp-1', isClosed: false }]
      : [row];
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('opening-balances.set-balance (packet22-A)', () => {
  it('flag off: Prisma upsert, db untouched', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase(happy);
    const svc = new OpeningBalancesService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(() =>
      svc.setBalance({ accountId: 'acc-1', periodId: 'fp-1', debit: 10, credit: 0 }),
    );
    expect(prisma.openingBalance.upsert).toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('flag on: one money tx, exact HALF_UP rounding once (1.005 -> 1.01)', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = new OpeningBalancesService(
      prisma as never,
      database as never,
      enabled(),
    );
    const out: any = await inTenant(() =>
      svc.setBalance({
        accountId: 'acc-1',
        periodId: 'fp-1',
        debit: 100.005,
        credit: 0,
      }),
    );
    expect(prisma.openingBalance.upsert).not.toHaveBeenCalled();
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'money' },
    ]);
    const insert = calls.find((c) => c.sql.includes('INSERT INTO "OpeningBalance"'));
    expect(insert?.sql).toContain('ON CONFLICT ("accountId", "periodId")');
    expect(insert?.sql).toContain('"OpeningBalance".tenant_id = $1');
    // Exact decimal text param, never a JS number.
    expect(insert?.params?.[4]).toBe('100.01');
    expect(insert?.params?.[5]).toBe('0');
    expect(out.debit.toString()).toBe('100.01');
    for (const c of calls) expect(c.sql).toContain('tenant_id = $1');
  });

  it('guard parity: missing account / closed period / both-zero', async () => {
    const prisma = makePrisma();
    const missing = makeDatabase(() => []);
    const svc = new OpeningBalancesService(
      prisma as never,
      missing.database as never,
      enabled(),
    );
    await expect(
      inTenant(() =>
        svc.setBalance({ accountId: 'nope', periodId: 'fp-1', debit: 1, credit: 0 }),
      ),
    ).rejects.toThrow('Account with ID nope not found');
    const closed = makeDatabase((sql) =>
      sql.includes('FROM "Account"')
        ? [{ id: 'acc-1' }]
        : [{ id: 'fp-1', isClosed: true }],
    );
    const svc2 = new OpeningBalancesService(
      prisma as never,
      closed.database as never,
      enabled(),
    );
    await expect(
      inTenant(() =>
        svc2.setBalance({ accountId: 'acc-1', periodId: 'fp-1', debit: 1, credit: 0 }),
      ),
    ).rejects.toThrow('Cannot modify opening balances for a closed period');
    await expect(
      inTenant(() =>
        svc2.setBalance({ accountId: 'acc-1', periodId: 'fp-1', debit: 1, credit: 1 }),
      ),
    ).rejects.toThrow('Opening balance cannot have both debit and credit');
  });
});
