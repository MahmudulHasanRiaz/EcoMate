import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { BusinessAnalyticsDrizzleRepository } from '../business-analytics-drizzle.repository';
import { AnalyticsDailyRollupRefreshService } from '../rollups/rollup-refresh.service';

/**
 * Packet20j dual-path tests, 'business-analytics.writes': flag
 * selection for the rollup whole-day replace (derived cache),
 * SQL shape (tenant_id=$1, AS alias, delete+insert one tx),
 * exact-Decimal money binding, empty-day delete-only, P2002
 * parity, fail-closed row shape. Fakes only — golden proof is
 * the embedded-PG packet20j run.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';

const MONEY = [
  'grossSales', 'discounts', 'cogs', 'fulfillmentCost', 'paymentFees',
  'deliveryChargeRetained', 'partialGrossSales', 'partialNetSales',
  'partialReturnedAmount', 'costNotSetAmount',
  'excludedCodShippingCharge', 'returnsAmount', 'returnedCogs',
  'damagedCogs', 'refundsReversal', 'informationalRefunds',
  'cashCollected', 'bookedAmount', 'netSales', 'cogsNet',
];
const INTS = [
  'recognisedOrders', 'partialOrders', 'costNotSetUnits',
  'costNotSetLines', 'cogsActualUnits', 'cogsEstimatedUnits',
  'cogsUnavailableUnits', 'cogsUnavailableItems', 'shipActualOrders',
  'shipEstimatedOrders', 'shipUnavailableOrders', 'paidPayments',
  'paymentsWithFee', 'paymentsWithoutFee', 'onlineRecognisedOrders',
  'codRecognisedOrders', 'codSettledOrders', 'codUnsettledOrders',
  'deliveryChargeInferences', 'returnEvents', 'receivedReturnEvents',
  'cashPayments', 'bookedOrders',
];

function rollupRow(over: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = {
    date: new Date(Date.UTC(2026, 8, 10)),
    status: 'Delivered',
    channel: 'WEBSITE',
  };
  for (const k of INTS) row[k] = 1;
  for (const k of MONEY) row[k] = new Prisma.Decimal('100.50');
  return { ...row, ...over };
}

function makeDatabase(failWith?: unknown) {
  const query = jest.fn(async (_sql: string, _p?: unknown[]) => {
    if (failWith) throw failWith;
    return [];
  });
  const withTenant = jest.fn(
    async (_id: string, fn: any, _o?: unknown) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const REGISTERED = {
  'business-analytics.writes': {
    owner: 'drizzle-migration',
    description:
      'Business-analytics write closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the business-analytics Prisma write path at L3.',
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
    DRIZZLE_CLOSURES: 'business-analytics.writes',
  });

function makePrisma() {
  const prisma: any = {
    order: { findMany: jest.fn(async () => []) },
    payment: { findMany: jest.fn(async () => []) },
    refund: { findMany: jest.fn(async () => []) },
    return: { findMany: jest.fn(async () => []) },
    analyticsDailyRollup: {
      deleteMany: jest.fn(async () => ({ count: 1 })),
      createMany: jest.fn(async () => ({ count: 0 })),
    },
  };
  prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));
  return prisma;
}

describe('business-analytics.writes selection', () => {
  it('flag off: Prisma deleteMany serves refreshDay, no withTenant', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const svc = new AnalyticsDailyRollupRefreshService(
      prisma,
      undefined,
      undefined,
      database as never,
      makeFlags({}),
    );
    await expect(svc.refreshDay(TENANT, '2026-09-10')).resolves.toEqual({
      dayKey: '2026-09-10',
      rowsWritten: 0,
    });
    expect(prisma.analyticsDailyRollup.deleteMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: SQL replace serves refreshDay, Prisma write untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase();
    const svc = new AnalyticsDailyRollupRefreshService(
      prisma,
      undefined,
      undefined,
      database as never,
      enabled(),
    );
    await expect(svc.refreshDay(TENANT, '2026-09-10')).resolves.toEqual({
      dayKey: '2026-09-10',
      rowsWritten: 0,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(TENANT);
    expect(withTenant.mock.calls[0][2]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
    // Empty day: delete only, tenant-bound.
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain(
      'DELETE FROM "AnalyticsDailyRollup" AS r',
    );
    expect(query.mock.calls[0][0]).toContain('r.tenant_id = $1');
    expect(query.mock.calls[0][1]).toEqual([TENANT, '2026-09-10']);
  });

  it('enabled but no DatabaseService wired: throws, never silent Prisma', async () => {
    const prisma = makePrisma();
    const svc = new AnalyticsDailyRollupRefreshService(
      prisma,
      undefined,
      undefined,
      undefined,
      enabled(),
    );
    await expect(svc.refreshDay(TENANT, '2026-09-10')).rejects.toThrow(
      'business-analytics.writes',
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('replaceRollupDay SQL', () => {
  it('delete + multi-row insert, money exact strings, AS alias', async () => {
    const { database, query } = makeDatabase();
    const repo = new BusinessAnalyticsDrizzleRepository(database as never);
    const n = await repo.replaceRollupDay(TENANT, '2026-09-10', [
      rollupRow(),
      rollupRow({ channel: 'POS', grossSales: new Prisma.Decimal('0.10') }),
    ]);
    expect(n).toBe(2);
    expect(query).toHaveBeenCalledTimes(2);
    const [sql, params] = query.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO "AnalyticsDailyRollup" AS r');
    expect(sql).toContain('(tenant_id, id, "date", "status", "channel"');
    expect(sql).toContain('::numeric');
    expect(sql).toContain('::date');
    expect(params[0]).toBe(TENANT);
    expect(params).toContain('100.50');
    expect(params).toContain('0.10');
    expect(params).toContain('2026-09-10');
    // No float money anywhere in params.
    expect(params.some((p) => typeof p === 'number' && p % 1 !== 0)).toBe(
      false,
    );
  });

  it('unknown/missing row fields fail closed before any query', async () => {
    const { database, withTenant } = makeDatabase();
    const repo = new BusinessAnalyticsDrizzleRepository(database as never);
    await expect(
      repo.replaceRollupDay(TENANT, '2026-09-10', [
        rollupRow({ bogus: 1 }),
      ]),
    ).rejects.toThrow('unsupported rollup write field bogus');
    const missing = rollupRow();
    delete missing.grossSales;
    await expect(
      repo.replaceRollupDay(TENANT, '2026-09-10', [missing]),
    ).rejects.toThrow('missing rollup write field grossSales');
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('23505 maps to coded P2002', async () => {
    const { database } = makeDatabase(
      Object.assign(new Error('dup'), { code: '23505' }),
    );
    const repo = new BusinessAnalyticsDrizzleRepository(database as never);
    await expect(
      repo.replaceRollupDay(TENANT, '2026-09-10', [rollupRow()]),
    ).rejects.toMatchObject({ code: 'P2002' });
  });
});
