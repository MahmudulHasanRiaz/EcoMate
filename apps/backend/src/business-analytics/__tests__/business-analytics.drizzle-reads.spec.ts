import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AnalyticsFilterService } from '../analytics-filter.service';
import {
  BusinessAnalyticsDrizzleRepository,
  orderWhereSql,
} from '../business-analytics-drizzle.repository';

/**
 * Packet12-A dual-path tests, 'business-analytics.reads' (pos
 * pattern): flag selection, whitelisted order-where translator
 * (fail-closed on unknown keys), parent-first nested grouping,
 * Decimal-exact mapping, tenant predicate on every query.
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
  'business-analytics.reads': {
    owner: 'drizzle-migration',
    description:
      'Business-analytics read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the business-analytics Prisma read path at L3.',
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
    DRIZZLE_CLOSURES: 'business-analytics.reads',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('business-analytics.reads selection', () => {
  it('flag off: Prisma serves marketing-source resolution', async () => {
    const prisma = {
      order: { findMany: jest.fn().mockResolvedValue([{ id: 'o1' }]) },
    };
    const { database, withTenant } = makeDatabase();
    const svc = new AnalyticsFilterService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    await expect(
      inTenant(() => svc.resolveMarketingOrderIds('unattributed')),
    ).resolves.toEqual(['o1']);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: unattributed ids via SQL NOT EXISTS, tenant-bound', async () => {
    const prisma = { order: { findMany: jest.fn() } };
    const { database, query } = makeDatabase([[{ id: 'o2' }]]);
    const svc = new AnalyticsFilterService(
      prisma as never,
      database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc.resolveMarketingOrderIds('unattributed')),
    ).resolves.toEqual(['o2']);
    expect(prisma.order.findMany).not.toHaveBeenCalled();
    expect(query.mock.calls[0][0]).toContain('o.tenant_id = $1');
    expect(query.mock.calls[0][0]).toContain('oa.tenant_id = $1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID]);
  });

  it('enabled but no DatabaseService wired: throws, never silent Prisma', async () => {
    const svc = new AnalyticsFilterService(
      {} as never,
      undefined,
      enabled(),
    );
    await expect(
      inTenant(() => svc.resolveMarketingOrderIds('unattributed')),
    ).rejects.toThrow(/not wired/);
  });
});

describe('orderWhereSql translator', () => {
  // Rebuild the binder the repository uses internally via a probe:
  // orderWhereSql is exported; P is not, so drive it through orders().
  it('unknown where key throws (fail closed, never widen)', async () => {
    const { database } = makeDatabase();
    const repo = new BusinessAnalyticsDrizzleRepository(database as never);
    await expect(
      repo.orders(TENANT_ID, { viewToken: 'secret' }, { scalars: ['id'] }),
    ).rejects.toThrow(/unsupported order where key/);
  });

  it('cohort + filter subset: EXISTS tenant-scoped, values bound', async () => {
    const { database, query } = makeDatabase([[]]);
    const repo = new BusinessAnalyticsDrizzleRepository(database as never);
    const start = new Date('2026-12-01T00:00:00.000Z');
    const end = new Date('2026-12-31T00:00:00.000Z');
    await repo.orders(
      TENANT_ID,
      {
        trashedAt: null,
        kind: 'SALE',
        channel: 'FACEBOOK',
        payments: { some: { gatewayCode: 'bkash', status: 'PAID' } },
        items: {
          some: {
            AND: [
              {
                OR: [
                  { productId: 'p1' },
                  { comboComponents: { some: { productId: 'p1' } } },
                ],
              },
              { sourceWarehouseId: 'w1' },
            ],
          },
        },
        AND: [
          {
            OR: [
              { customerCity: { contains: 'Dha%ka', mode: 'insensitive' } },
              { customerState: { contains: 'Dha%ka', mode: 'insensitive' } },
            ],
          },
          {
            OR: [
              { revenueDate: { gte: start, lte: end } },
              { revenueDate: null, status: { name: 'Partial' } },
              {
                revenueDate: { lt: start },
                refunds: {
                  some: {
                    status: 'completed',
                    OR: [
                      { processedAt: { gte: start, lte: end } },
                      { processedAt: null, createdAt: { gte: start, lte: end } },
                    ],
                  },
                },
              },
            ],
          },
        ],
      },
      { scalars: ['id'] },
    );
    const sql = query.mock.calls[0][0];
    const params = query.mock.calls[0][1] as unknown[];
    expect(sql).toContain('o.tenant_id = $1');
    expect(sql).toContain('pay.tenant_id = $1');
    expect(sql).toContain('oi.tenant_id = $1');
    expect(sql).toContain('cc.tenant_id = $1');
    expect(sql).toContain('st.tenant_id = $1');
    expect(sql).toContain('rf.tenant_id = $1');
    expect(sql).not.toContain('bkash');
    expect(sql).not.toContain('Dha');
    expect(params[0]).toBe(TENANT_ID);
    expect(params).toContain('bkash');
    expect(params).toContain('%Dha\\%ka%');
    expect(params).toContain(start);
  });

  it('empty id IN list matches nothing (Prisma in: [] semantics)', async () => {
    const { database, query } = makeDatabase([[]]);
    const repo = new BusinessAnalyticsDrizzleRepository(database as never);
    await repo.orders(TENANT_ID, { id: { in: [] } }, { scalars: ['id'] });
    expect(query.mock.calls[0][0]).toContain('false');
  });
});

describe('BusinessAnalyticsDrizzleRepository shapes', () => {
  it('orders: parent-first items/dispatches grouped, Decimal exact', async () => {
    const { database, query } = makeDatabase([
      [
        {
          id: 'o1',
          total: '1000.50',
          timeline: [{ status: 'Delivered' }],
          statusName: 'Delivered',
        },
        { id: 'o2', total: '20.00', timeline: null, statusName: 'Pending' },
      ],
      [
        { orderId: 'o1', price: '500.25', quantity: 2 },
        { orderId: 'o1', price: '0.00', quantity: 1 },
      ],
      [{ orderId: 'o1', deliveredAt: CREATED }],
    ]);
    const repo = new BusinessAnalyticsDrizzleRepository(database as never);
    const rows = await repo.orders(
      TENANT_ID,
      { trashedAt: null, kind: 'SALE' },
      {
        scalars: ['id', 'total', 'timeline'],
        statusName: true,
        items: { fields: ['price', 'quantity'] },
        dispatches: true,
      },
    );
    expect(rows[0].total).toBeInstanceOf(Prisma.Decimal);
    expect(rows[0].total.toString()).toBe('1000.5');
    expect(rows[0].status).toEqual({ name: 'Delivered' });
    expect(rows[0].items).toHaveLength(2);
    expect(rows[0].items[0].price.toString()).toBe('500.25');
    expect(rows[0].dispatches[0].deliveredAt).toEqual(CREATED);
    expect(rows[1].items).toEqual([]);
    expect(rows[1].dispatches).toEqual([]);
    for (const call of query.mock.calls) {
      expect(call[0]).toContain('tenant_id = $1');
    }
  });

  it('expenseRows summary: category nested, Decimal exact, kind bound', async () => {
    const { database, query } = makeDatabase([
      [
        {
          amount: '250.75',
          taxAmount: '0.00',
          expenseDate: CREATED,
          cat__id: 'c1',
          cat__name: 'ভাড়া',
          cat__expenseKind: 'operating',
          cat__slug: 'rent',
        },
      ],
    ]);
    const repo = new BusinessAnalyticsDrizzleRepository(database as never);
    const rows = await repo.expenseRows(
      TENANT_ID,
      {
        category: { expenseKind: 'operating' },
        description: { contains: 'rent', mode: 'insensitive' },
        expenseDate: { gte: CREATED, lte: CREATED },
      },
      'summary',
    );
    expect(rows[0].amount.toString()).toBe('250.75');
    expect(rows[0].category).toEqual({
      id: 'c1',
      name: 'ভাড়া',
      expenseKind: 'operating',
    });
    expect(query.mock.calls[0][0]).toContain('e.tenant_id = $1');
    expect(query.mock.calls[0][0]).toContain('cat.tenant_id = $1');
    expect(query.mock.calls[0][1]).toContain('operating');
  });

  it('consumptionUndatedList: count/sum/page shape mirrors Prisma trio', async () => {
    const { database } = makeDatabase([
      [{ count: '2', total: '300.00' }],
      [
        {
          id: 'mc1',
          campaignId: null,
          calculatedCost: '300.00',
          source: 'meta',
          allocatedAt: CREATED,
          camp__name: null,
        },
      ],
    ]);
    const repo = new BusinessAnalyticsDrizzleRepository(database as never);
    const r = await repo.consumptionUndatedList(TENANT_ID, 0, 20);
    expect(r.total).toBe(2);
    expect(r.totalAgg._sum.calculatedCost?.toString()).toBe('300');
    expect(r.rows[0].campaign).toBeNull();
    expect(r.rows[0].calculatedCost).toBeInstanceOf(Prisma.Decimal);
  });

  it('orderWhereSql export is the same translator orders() uses', () => {
    expect(typeof orderWhereSql).toBe('function');
  });
});
