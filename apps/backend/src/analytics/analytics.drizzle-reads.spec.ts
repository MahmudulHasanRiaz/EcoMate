import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { AnalyticsService } from './analytics.service';
import { AnalyticsDrizzleRepository } from './analytics-drizzle.repository';

/**
 * Packet12-D dual-path tests, 'analytics.reads': flag selection,
 * explicit tenant_id=$1 (live raw SQL has none), Decimal-exact
 * sums. Fakes only — golden is test/golden/packet12d*.spec.ts.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_t: string, _p?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) =>
    fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}
const REGISTERED = {
  'analytics.reads': {
    owner: 'drizzle-migration',
    description: 'Analytics read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the analytics Prisma read path at L3.',
  },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'analytics.reads',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const cache = () =>
  ({ get: jest.fn().mockResolvedValue(null), set: jest.fn() }) as never;

describe('analytics.reads selection', () => {
  it('flag off: Prisma raw serves, database untouched', async () => {
    const prisma = { $queryRawUnsafe: jest.fn().mockResolvedValue([]) };
    const { database, withTenant } = makeDatabase();
    const svc = new AnalyticsService(
      prisma as never,
      cache(),
      database as never,
      makeFlags({}),
    );
    await inTenant(() => svc.getRevenueTrend());
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: sales KPI via SQL, tenant_id=$1 everywhere, Decimal exact', async () => {
    const prisma = { order: { aggregate: jest.fn() } };
    const { database, query } = makeDatabase([
      [{ count: '4', total: '1000.50' }],
      [{ amount: '800.25' }],
      [{ amount: null }],
    ]);
    const svc = new AnalyticsService(
      prisma as never,
      cache(),
      database as never,
      enabled(),
    );
    const r = await inTenant(() => svc.getSalesKpi('2026-11-25', '2026-11-26'));
    expect(prisma.order.aggregate).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(3);
    for (const call of query.mock.calls) {
      expect(call[0]).toContain('tenant_id = $1');
      expect(call[1]![0]).toBe(TENANT_ID);
    }
    expect(query.mock.calls[1][0]).toContain('o.tenant_id = $1');
    expect(r).toEqual({
      totalRevenue: 800.25,
      totalOrders: 4,
      aov: 200.06,
      refundRate: 0,
      totalRefunds: 0,
    });
  });

  it('enabled but no DatabaseService wired: throws, never silent Prisma', async () => {
    const svc = new AnalyticsService(
      {} as never,
      cache(),
      undefined,
      enabled(),
    );
    await expect(inTenant(() => svc.getTrafficSources())).rejects.toThrow(
      /not wired/,
    );
  });
});

describe('AnalyticsDrizzleRepository SQL shapes', () => {
  it('revenueTrend keeps Dhaka bucket + tenant predicates, bounds shifted', async () => {
    const { database, query } = makeDatabase([
      [{ date: '2026-11-25', revenue: '10.00' }],
    ]);
    const repo = new AnalyticsDrizzleRepository(database as never);
    const start = new Date('2026-11-24T18:00:00Z');
    await repo.revenueTrend(TENANT_ID, start, null);
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain(`AT TIME ZONE 'Asia/Dhaka'`);
    expect(sql).toContain('p.tenant_id = $1');
    expect(sql).toContain('o.tenant_id = $1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, start, null]);
  });

  it('marketingKpi/trafficSources tenant-scoped; traffic numeric order', async () => {
    const { database, query } = makeDatabase([
      [
        {
          pageViews: '3',
          uniqueVisitors: '2',
          sessions: '2',
          bounceSessions: '1',
        },
      ],
      [{ source: 'direct', visits: '10' }],
    ]);
    const repo = new AnalyticsDrizzleRepository(database as never);
    await repo.marketingKpi(TENANT_ID, null, null);
    expect(query.mock.calls[0][0]).toContain('WHERE tenant_id = $1');
    await repo.trafficSources(TENANT_ID, null, null);
    expect(query.mock.calls[1][0]).toContain('ORDER BY COUNT(*) DESC');
    expect(query.mock.calls[1][0]).not.toContain('ORDER BY visits DESC');
  });

  it('salesAggregates wraps sums in Prisma.Decimal, null stays null', async () => {
    const { database } = makeDatabase([
      [{ count: '0', total: null }],
      [{ amount: '0.10' }],
      [{ amount: null }],
    ]);
    const repo = new AnalyticsDrizzleRepository(database as never);
    const r = await repo.salesAggregates(TENANT_ID, null, null);
    expect(r.orderAgg._sum.total).toBeNull();
    expect(r.revenueAgg._sum.amount).toBeInstanceOf(Prisma.Decimal);
    expect(r.revenueAgg._sum.amount!.toString()).toBe('0.1');
  });
});
