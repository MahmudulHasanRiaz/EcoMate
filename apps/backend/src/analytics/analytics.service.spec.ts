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
    return { service: new AnalyticsService(prisma, cache), queryRawUnsafe };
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
    expect(sql).toContain(`(p."createdAt" AT TIME ZONE 'UTC') >= $1`);
    expect(sql).toContain(`(p."createdAt" AT TIME ZONE 'UTC') <= $2`);
  });
});
