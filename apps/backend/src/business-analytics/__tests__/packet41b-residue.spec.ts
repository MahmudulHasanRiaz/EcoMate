import {
  BusinessAnalyticsDrizzleRepository,
  selectBusinessAnalyticsRollupCoverage,
} from '../business-analytics-drizzle.repository';
import { runWithTenant } from '../../tenancy/tenant-context';

/**
 * Packet41-B unit: 'business-analytics.rollup-coverage' (3 sites)
 * selection + SQL shape. Flag OFF / context-less = Prisma
 * (null); enabled-but-unwired throws; every query carries
 * explicit tenant_id = $1 and no secret column.
 */
const TENANT = '22222222-2222-4222-8222-222222222222';
const flags = (on: boolean) =>
  ({ isClosureEnabled: () => on }) as never;

describe('packet41-B residue selection', () => {
  it('flag OFF and context-less stay Prisma', () => {
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectBusinessAnalyticsRollupCoverage(flags(false), {} as never),
      ).toBeNull();
    });
    expect(
      selectBusinessAnalyticsRollupCoverage(flags(true), {} as never),
    ).toBeNull();
    expect(
      selectBusinessAnalyticsRollupCoverage(undefined, undefined),
    ).toBeNull();
  });

  it('enabled but unwired throws instead of silent Prisma fallback', () => {
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(() =>
        selectBusinessAnalyticsRollupCoverage(flags(true), undefined),
      ).toThrow(/business-analytics\.rollup-coverage.*not wired/);
    });
  });

  it('repository SQL is parameterized with explicit tenant_id', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const database = {
      withTenant: async (
        _t: string,
        fn: (tx: unknown) => Promise<unknown>,
      ) =>
        fn({
          query: async (sql: string, params: unknown[] = []) => {
            queries.push({ sql, params });
            if (sql.includes('MIN(o."revenueDate")'))
              return [
                {
                  revenueDate: new Date('2026-01-03T20:00:00.000Z'),
                  createdAt: new Date('2026-01-02T10:00:00.000Z'),
                },
              ];
            if (sql.includes('GROUP BY adr.date'))
              return [{ date: '2026-01-02' }, { date: '2026-01-04' }];
            return [{ minDate: '2026-01-02', maxDate: '2026-01-10', total: 4 }];
          },
        }),
    };
    const repo = new BusinessAnalyticsDrizzleRepository(database as never);
    const earliest = await repo.earliestOrderAggregate(TENANT);
    expect(earliest._min.revenueDate?.toISOString()).toBe(
      '2026-01-03T20:00:00.000Z',
    );
    const coverage = await repo.rollupCoverage(
      TENANT,
      '2026-01-01',
      '2026-01-05',
    );
    expect(coverage.grouped.map((g) => g.date.toISOString())).toEqual([
      '2026-01-02T00:00:00.000Z',
      '2026-01-04T00:00:00.000Z',
    ]);
    expect(coverage.agg._count._all).toBe(4);
    expect(coverage.agg._max.date?.toISOString()).toBe(
      '2026-01-10T00:00:00.000Z',
    );
    expect(queries).toHaveLength(3);
    for (const q of queries) {
      expect(q.sql).toContain('tenant_id = $1');
      expect(q.params[0]).toBe(TENANT);
      expect(q.sql).not.toMatch(/password|secret|token/i);
    }
    expect(queries[0].sql).toContain(`o.kind = 'SALE'::"OrderKind"`);
    expect(queries[0].sql).toContain('o."trashedAt" IS NULL');
    expect(queries[1].params).toEqual([TENANT, '2026-01-01', '2026-01-05']);
    expect(queries[1].sql).toContain('adr.date >= $2::date');
  });
});
