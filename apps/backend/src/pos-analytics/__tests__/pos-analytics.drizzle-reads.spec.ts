import { BadRequestException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PosAnalyticsService } from '../pos-analytics.service';

/**
 * Dual-path read tests (packet16-D, hr-schedule pattern). Fakes
 * prove flag selection, SQL/params and shape — NOT golden proof
 * (real-DB golden owed before flag-on). Census note: of the four
 * packet16-D modules only pos-analytics has Prisma sites (2);
 * permissions is a static catalogue, hr-audit is tests-only and
 * tenant-domains is an HTTP proxy — see packet report.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'pos-analytics.reads': {
    owner: 'drizzle-migration',
    description: 'Pos-analytics read closures served by Drizzle.',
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
    DRIZZLE_CLOSURES: 'pos-analytics.reads',
  });

function makePrisma() {
  return {
    posSession: {
      findFirst: jest.fn().mockResolvedValue({
        status: 'open',
        showroom: {
          id: 'sh-1',
          name: 'Gulshan',
          slug: 'gulshan',
          type: 'showroom',
        },
        cashier: { firstName: 'Arif', lastName: 'Khan' },
      }),
    },
    order: { findMany: jest.fn().mockResolvedValue([]) },
  };
}

function makeDatabase(rowSets: Record<string, unknown>[][]) {
  const queue = [...rowSets];
  const query = jest.fn(
    async (_sql: string, _params?: unknown[]) => queue.shift() ?? [],
  );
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

const req = (query: Record<string, unknown> = {}) =>
  ({
    sessionId: 'sess-1',
    userId: 'cash-A',
    query: {
      scope: 'showroom',
      preset: 'custom',
      from: '2026-09-01',
      to: '2026-09-30',
      ...query,
    },
  }) as never;

const sessionRows = [
  {
    status: 'open',
    showroom__id: 'sh-1',
    showroom__name: 'Gulshan',
    showroom__slug: 'gulshan',
    showroom__type: 'showroom',
  },
];

const orderRows = [
  {
    id: 'ord-1',
    displayId: 'POS-1',
    kind: 'SALE',
    source: 'POS',
    paymentStatus: 'PAID',
    trashedAt: null,
    total: '1000.00',
    discount: '50.00',
    guestName: null,
    guestPhone: null,
    createdAt: new Date('2026-09-10T04:00:00Z'),
    status__name: 'Delivered',
    customer__name: 'Rahim',
    customer__phone: '01700000000',
    posSession__cashierId: 'cash-A',
    cashier__firstName: 'Arif',
    cashier__lastName: 'Khan',
  },
];
const paymentRows = [
  {
    orderId: 'ord-1',
    status: 'PAID',
    amount: '1000.00',
    gatewayCode: 'CASH',
    verifiedAt: new Date('2026-09-10T04:00:00Z'),
    createdAt: new Date('2026-09-10T04:00:00Z'),
  },
];
const refundRows = [
  {
    orderId: 'ord-1',
    amount: '200.00',
    status: 'completed',
    processedAt: new Date('2026-09-11T04:00:00Z'),
  },
];
const itemRows = [
  {
    orderId: 'ord-1',
    quantity: 2,
    price: '500.00',
    product__name: 'Tea',
    variant__sku: null,
    variantProduct__name: null,
    combo__name: null,
  },
];

describe('PosAnalyticsService closure-flag selection', () => {
  it('flag off: Prisma path, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = new PosAnalyticsService(
      prisma as never,
      database as never,
      makeFlags({}) as never,
    );
    const res = await inTenant(() => svc.getOverview(req()));
    expect(res.data.totalOrders).toBe(0);
    expect(prisma.posSession.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.order.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on: overview from Drizzle rows, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      sessionRows,
      orderRows,
      paymentRows,
      refundRows,
      itemRows,
    ]);
    const svc = new PosAnalyticsService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    const res = await inTenant(() => svc.getOverview(req()));
    expect(res.data).toEqual({
      netSales: 800,
      grossSales: 1000,
      refundsTotal: 200,
      discountTotal: 50,
      totalOrders: 1,
      unitsSold: 2,
      avgOrderValue: 800,
    });
    expect(prisma.posSession.findFirst).not.toHaveBeenCalled();
    expect(prisma.order.findMany).not.toHaveBeenCalled();
    // session tx + one chunk tx, both read-only for this tenant
    expect(withTenant).toHaveBeenCalledTimes(2);
    expect(withTenant.mock.calls[0][0]).toBe(TENANT_ID);
    expect(withTenant.mock.calls[0][2]).toEqual({
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const sql = query.mock.calls.map((c) => c[0]).join('\n');
    expect(sql).toContain('tenant_id = $1');
    expect(sql).toContain('total::text');
    expect(sql).toContain('"orderId" = ANY($2)');
    expect(sql).not.toContain('sess-1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'sess-1']);
    // orders chunk params: tenant, showroom, range-end ISO, take
    expect(query.mock.calls[1][1]).toEqual([
      TENANT_ID,
      'sh-1',
      expect.any(String),
      500,
    ]);
    expect(query.mock.calls[2][1]).toEqual([TENANT_ID, ['ord-1']]);
  });

  it('flag on, mine scope: cashier bound as a parameter', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([sessionRows, []]);
    const svc = new PosAnalyticsService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    const res = await inTenant(() => svc.getOverview(req({ scope: 'mine' })));
    expect(res.data.totalOrders).toBe(0);
    expect(query.mock.calls[1][0]).toContain('ps."cashierId" = $4');
    expect(query.mock.calls[1][1]).toEqual([
      TENANT_ID,
      'sh-1',
      expect.any(String),
      'cash-A',
      500,
    ]);
  });

  it('flag on, session missing: same BadRequest as Prisma path', async () => {
    const { database } = makeDatabase([[]]);
    const svc = new PosAnalyticsService(
      makePrisma() as never,
      database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc.getOverview(req()))).rejects.toThrow(
      new BadRequestException('POS session not found'),
    );
  });

  it('flag on, closed session / non-showroom: same guards', async () => {
    const closed = makeDatabase([[{ ...sessionRows[0], status: 'closed' }]]);
    const svcClosed = new PosAnalyticsService(
      makePrisma() as never,
      closed.database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svcClosed.getOverview(req()))).rejects.toThrow(
      'POS session is not active',
    );

    const warehouse = makeDatabase([
      [{ ...sessionRows[0], showroom__type: 'main' }],
    ]);
    const svcWh = new PosAnalyticsService(
      makePrisma() as never,
      warehouse.database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svcWh.getOverview(req()))).rejects.toThrow(
      'POS session must belong to a showroom warehouse',
    );
  });

  it('flag on but unwired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const svc = new PosAnalyticsService(
      prisma as never,
      undefined,
      enabled() as never,
    );
    await expect(inTenant(() => svc.getOverview(req()))).rejects.toThrow(
      /pos-analytics\.reads.*not wired/,
    );
    expect(prisma.posSession.findFirst).not.toHaveBeenCalled();
  });

  it('flag on, full chunk: cursor advances to last id', async () => {
    const full = Array.from({ length: 500 }, (_, i) => ({
      ...orderRows[0],
      id: `ord-${String(i).padStart(4, '0')}`,
    }));
    const { database, query } = makeDatabase([
      sessionRows,
      full,
      [],
      [],
      [],
      [],
    ]);
    const svc = new PosAnalyticsService(
      makePrisma() as never,
      database as never,
      enabled() as never,
    );
    const res = await inTenant(() => svc.getOverview(req()));
    expect(res.data.totalOrders).toBe(500);
    // second chunk query carries cursor param = last id of chunk 1
    const chunk2 = query.mock.calls[5];
    expect(chunk2[0]).toContain('o.id > $4');
    expect(chunk2[1]).toEqual([
      TENANT_ID,
      'sh-1',
      expect.any(String),
      'ord-0499',
      500,
    ]);
  });
});
