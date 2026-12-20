import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DashboardService } from '../dashboard.service';
import { DashboardDrizzleRepository } from '../dashboard-drizzle.repository';

/**
 * Packet12-A dual-path tests, 'dashboard.reads' (pos pattern):
 * flag selection, SQL tenant predicate/params on the formerly
 * predicate-less raw sites, Decimal-exact mapping, and the
 * getPendingDispatch exclusion (full-Order secrets stay Prisma).
 * Fakes only — golden proof is test/golden/packet12a*.spec.ts.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');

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
  'dashboard.reads': {
    owner: 'drizzle-migration',
    description: 'Dashboard read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the dashboard Prisma read path at L3.',
  },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'dashboard.reads',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('dashboard.reads selection', () => {
  it('flag off: Prisma serves stats, database untouched', async () => {
    const prisma = {
      order: {
        count: jest.fn().mockResolvedValue(3),
        findMany: jest.fn().mockResolvedValue([]),
      },
      payment: {
        aggregate: jest
          .fn()
          .mockResolvedValue({ _sum: { amount: new Prisma.Decimal('10') } }),
      },
      customerProfile: { count: jest.fn().mockResolvedValue(2) },
      product: { count: jest.fn().mockResolvedValue(1) },
    };
    const { database, withTenant } = makeDatabase();
    const svc = new DashboardService(
      prisma as never,
      undefined,
      database as never,
      makeFlags({}),
    );
    const result: any = await inTenant(() => svc.getStats());
    expect(result.totalOrders).toBe(3);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: stats SQL tenant-scoped, Decimal exact, status nested', async () => {
    const prisma = { order: { count: jest.fn() } };
    const { database, query } = makeDatabase([
      [{ count: '7' }],
      [{ amount: '1234.50' }],
      [{ count: '5' }],
      [{ count: '9' }],
      [
        {
          id: 'o1',
          displayId: '1001',
          total: '500.25',
          createdAt: CREATED,
          st__tenantId: TENANT_ID,
          st__id: 's1',
          st__name: 'Pending',
          st__color: '#000',
          st__nextStatuses: [],
          st__isInitial: true,
          st__isFinal: false,
          st__sortOrder: 1,
          st__createdAt: CREATED,
          itemCount: 2,
        },
      ],
    ]);
    const svc = new DashboardService(
      prisma as never,
      undefined,
      database as never,
      enabled(),
    );
    const result: any = await inTenant(() => svc.getStats());
    expect(prisma.order.count).not.toHaveBeenCalled();
    expect(result.totalOrders).toBe(7);
    expect(result.totalRevenue).toBe(1234.5);
    expect(result.recentOrders[0]).toEqual({
      id: 'o1',
      displayId: '1001',
      total: 500.25,
      status: 'Pending',
      itemCount: 2,
      createdAt: CREATED,
    });
    for (const call of query.mock.calls) {
      expect(call[0]).toContain('tenant_id = $1');
      expect(call[1]?.[0]).toBe(TENANT_ID);
    }
    // No secret column ever selected on the dual path.
    const allSql = query.mock.calls.map((c) => c[0]).join('\n');
    expect(allSql).not.toContain('viewToken');
    expect(allSql).not.toContain('idempotencyKey');
  });

  it('enabled but no DatabaseService wired: throws, never silent Prisma', async () => {
    const svc = new DashboardService(
      {} as never,
      undefined,
      undefined,
      enabled(),
    );
    // computeStats wraps errors; the not-wired cause is logged, and
    // crucially Prisma is never silently used instead.
    await expect(inTenant(() => svc.getStats())).rejects.toThrow(
      /Failed to fetch dashboard stats/,
    );
  });

  it('getPendingDispatch stays Prisma (full-Order secrets), status ids dual', async () => {
    const prisma = {
      order: { findMany: jest.fn().mockResolvedValue([{ id: 'o9' }]) },
    };
    const { database, query } = makeDatabase([[{ id: 's-confirmed' }]]);
    const svc = new DashboardService(
      prisma as never,
      undefined,
      database as never,
      enabled(),
    );
    const result: any = await inTenant(() => svc.getPendingDispatch());
    expect(result).toEqual([{ id: 'o9' }]);
    expect(prisma.order.findMany).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain('s.tenant_id = $1');
  });
});

describe('DashboardDrizzleRepository raw-site tenant predicates', () => {
  it('lowStock: both formerly predicate-less queries carry tenant_id=$1', async () => {
    const { database, query } = makeDatabase([
      [{ count: 1 }],
      [
        {
          id: 'p1',
          name: 'পাঞ্জাবি',
          slug: 'panjabi',
          sku: null,
          stock: 0,
          lowStockQty: 5,
          images: '[]',
        },
      ],
    ]);
    const repo = new DashboardDrizzleRepository(database as never);
    const r = await repo.lowStock(TENANT_ID);
    expect(r.countResult[0].count).toBe(1);
    expect(query.mock.calls[0][0]).toContain('pr.tenant_id = $1');
    expect(query.mock.calls[1][0]).toContain('pr.tenant_id = $1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID]);
  });

  it('operationalKpis lifecycle: tenant on Order + both Dispatch branches', async () => {
    const { database, query } = makeDatabase([
      [{ count: '4' }],
      [{ count: '1' }],
      [{ count: '2' }],
      [{ amount: '99.99' }],
      [{ status: 'Delivered', orders: 3 }],
      [{ name: 'Delivered', color: '#0f0', sortOrder: 9 }],
    ]);
    const repo = new DashboardDrizzleRepository(database as never);
    const start = new Date('2026-12-01T00:00:00.000Z');
    const end = new Date('2026-12-02T00:00:00.000Z');
    const r = await repo.operationalKpis(TENANT_ID, start, end);
    expect(r.newOrders).toBe(4);
    expect(r.revenueAgg._sum.amount).toBeInstanceOf(Prisma.Decimal);
    expect(r.revenueAgg._sum.amount?.toString()).toBe('99.99');
    const lifecycleSql = query.mock.calls[4][0];
    expect(lifecycleSql).toContain('o.tenant_id = $1');
    expect(lifecycleSql.match(/d\.tenant_id = \$1/g)).toHaveLength(2);
    expect(query.mock.calls[4][1]).toEqual([TENANT_ID, start, end]);
  });

  it('topProducts: tenant on OrderItem, Order and Product joins', async () => {
    const { database, query } = makeDatabase([
      [{ id: 'p1', name: 'X', image: '', quantity: 3 }],
    ]);
    const repo = new DashboardDrizzleRepository(database as never);
    await repo.topProducts(TENANT_ID, null, null, 10);
    const sql = query.mock.calls[0][0];
    expect(sql).toContain('oi.tenant_id = $1');
    expect(sql).toContain('o.tenant_id = $1');
    expect(sql).toContain('p.tenant_id = $1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, null, null, 10]);
  });
});
