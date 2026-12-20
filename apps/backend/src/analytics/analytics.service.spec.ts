import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { AnalyticsService } from './analytics.service';

/**
 * Regression guard (2026-12-08 staging DB proof): Payment.createdAt is
 * `timestamp without time zone` storing UTC wall time (Prisma
 * convention). The revenue-trend day bucket must pin the naive value to
 * UTC before reading the Dhaka date — a bare
 * `createdAt AT TIME ZONE 'Asia/Dhaka'` treats UTC wall time AS Dhaka
 * wall time and shifts every bucket by -6h (the same bug fixed in
 * prisma/verify-recognition-dates.sql). Range comparisons pin the same
 * way instead of depending on the session TimeZone.
 */
describe('AnalyticsService.getRevenueTrend timezone handling', () => {
  function makeService() {
    const queryRawUnsafe = jest.fn().mockResolvedValue([]);
    const prisma = { $queryRawUnsafe: queryRawUnsafe } as never;
    const cache = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
    } as never;
    const database = {
      withTenant: async (_t: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          query: async (sql: string, params: unknown[] = []) =>
            queryRawUnsafe(sql, ...params),
        }),
    } as never;
    return { service: new AnalyticsService(prisma, cache, database), queryRawUnsafe };
  }

  it('buckets by Dhaka day via UTC-then-Dhaka conversion', async () => {
    const { service, queryRawUnsafe } = makeService();
    await service.getRevenueTrend('2026-11-25', '2026-11-26');
    const sql = queryRawUnsafe.mock.calls[0][0] as string;
    expect(sql).toContain(
      `((p."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date`,
    );
    expect(sql).not.toContain(`DATE(p."createdAt" AT TIME ZONE 'Asia/Dhaka')`);
  });

  it('pins range comparisons to UTC instead of session TimeZone', async () => {
    const { service, queryRawUnsafe } = makeService();
    await service.getRevenueTrend('2026-11-25', '2026-11-26');
    const sql = queryRawUnsafe.mock.calls[0][0] as string;
    expect(sql).toContain(`(p."createdAt" AT TIME ZONE 'UTC') >= $2`);
    expect(sql).toContain(`(p."createdAt" AT TIME ZONE 'UTC') <= $3`);
  });
});

/**
 * Chunk 4 slice B: getMarketingKpi collapsed from three queries (the third
 * shipping every (sessionId, count) group to JS) into one grouped query.
 * Old-vs-new numeric parity was proven against a real Postgres fixture
 * across null/start-only/end-only/empty/inverted ranges; these tests pin
 * the query shape and the JS-side result mapping.
 */
describe('AnalyticsService.getMarketingKpi single query', () => {
  function makeService(row: Record<string, string>) {
    const queryRawUnsafe = jest.fn().mockResolvedValue([row]);
    const prisma = { $queryRawUnsafe: queryRawUnsafe } as never;
    const cache = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
    } as never;
    const database = {
      withTenant: async (_t: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          query: async (sql: string, params: unknown[] = []) =>
            queryRawUnsafe(sql, ...params),
        }),
    } as never;
    return { service: new AnalyticsService(prisma, cache, database), queryRawUnsafe };
  }

  it('runs exactly one query with bounce counted in SQL', async () => {
    const { service, queryRawUnsafe } = makeService({
      pageViews: '100',
      uniqueVisitors: '40',
      sessions: '40',
      bounceSessions: '10',
    });
    const result = await service.getMarketingKpi('2026-11-25', '2026-11-25');
    expect(queryRawUnsafe).toHaveBeenCalledTimes(1);
    const sql = queryRawUnsafe.mock.calls[0][0] as string;
    expect(sql).toContain('GROUP BY "sessionId"');
    expect(sql).toContain('cnt = 1');
    // Bound-side UTC conversion (index-usable), never the row-side form
    // that seq-scanned PageView, and never a bare Dhaka conversion.
    expect(sql).toContain(`"timestamp" >= ($2::timestamptz AT TIME ZONE 'UTC')`);
    expect(sql).toContain(`"timestamp" <= ($3::timestamptz AT TIME ZONE 'UTC')`);
    expect(sql).not.toContain(`"timestamp" AT TIME ZONE`);
    expect(result).toEqual({
      pageViews: 100,
      uniqueVisitors: 40,
      bounceRate: 25,
      pagesPerSession: 2.5,
    });
  });

  it('returns zeros (no divide-by-zero) when there are no sessions', async () => {
    const { service } = makeService({
      pageViews: '0',
      uniqueVisitors: '0',
      sessions: '0',
      bounceSessions: '0',
    });
    await expect(service.getMarketingKpi()).resolves.toEqual({
      pageViews: 0,
      uniqueVisitors: 0,
      bounceRate: 0,
      pagesPerSession: 0,
    });
  });
});

/**
 * Regression guard (2026-12-08): getDateRange took BOTH bounds from
 * dhakaDayRange(startDate) — multi-day ranges truncated to the start day
 * and end-only ranges had no upper bound. Each bound must come from its
 * own argument's Dhaka day (start of startDate's day, end of endDate's
 * day), matching DashboardService.getDateRange. Dhaka = UTC+6, so
 * 2026-11-25 starts 2026-11-24T18:00:00Z and 2026-11-26 ends
 * 2026-11-26T17:59:59.999Z.
 */
describe('AnalyticsService date-range bounds', () => {
  function makeService(rows: unknown[] = []) {
    const queryRawUnsafe = jest.fn().mockResolvedValue(rows);
    const prisma = { $queryRawUnsafe: queryRawUnsafe } as never;
    const cache = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
    } as never;
    const database = {
      withTenant: async (_t: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          query: async (sql: string, params: unknown[] = []) =>
            queryRawUnsafe(sql, ...params),
        }),
    } as never;
    return { service: new AnalyticsService(prisma, cache, database), queryRawUnsafe };
  }

  function bounds(queryRawUnsafe: jest.Mock) {
    const [, , start, end] = queryRawUnsafe.mock.calls[0] as [
      string,
      string,
      Date | null,
      Date | null,
    ];
    return {
      start: start ? start.toISOString() : null,
      end: end ? end.toISOString() : null,
    };
  }

  it('multi-day range spans start of start day to end of end day', async () => {
    const { service, queryRawUnsafe } = makeService();
    await service.getRevenueTrend('2026-11-25', '2026-11-26');
    expect(bounds(queryRawUnsafe)).toEqual({
      start: '2026-11-24T18:00:00.000Z',
      end: '2026-11-26T17:59:59.999Z',
    });
  });

  it('end-only range has an upper bound and no lower bound', async () => {
    const { service, queryRawUnsafe } = makeService([
      { pageViews: '0', uniqueVisitors: '0', sessions: '0', bounceSessions: '0' },
    ]);
    await service.getMarketingKpi(undefined, '2026-11-26');
    expect(bounds(queryRawUnsafe)).toEqual({
      start: null,
      end: '2026-11-26T17:59:59.999Z',
    });
  });

  it('start-only range has a lower bound and no upper bound', async () => {
    const { service, queryRawUnsafe } = makeService();
    await service.getTrafficSources('2026-11-25');
    expect(bounds(queryRawUnsafe)).toEqual({
      start: '2026-11-24T18:00:00.000Z',
      end: null,
    });
  });

  it('same-day range is unchanged (one full Dhaka day)', async () => {
    const { service, queryRawUnsafe } = makeService();
    await service.getRevenueTrend('2026-11-25', '2026-11-25');
    expect(bounds(queryRawUnsafe)).toEqual({
      start: '2026-11-24T18:00:00.000Z',
      end: '2026-11-25T17:59:59.999Z',
    });
  });

  it('no dates means unbounded on both sides', async () => {
    const { service, queryRawUnsafe } = makeService();
    await service.getTrafficSources();
    expect(bounds(queryRawUnsafe)).toEqual({ start: null, end: null });
  });
});
