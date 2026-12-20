import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { dhakaDateString } from '../../common/utils/dhaka-time';
import { StorefrontMeterService, dhakaDayRange } from './storefront-meter.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
installTenantContext(TENANT);
const OTHER = '22222222-2222-4222-8222-222222222222';

function makeService() {
  const upsert = jest.fn().mockResolvedValue({});
  const findMany = jest.fn().mockResolvedValue([]);
  const aggregate = jest.fn().mockResolvedValue({ _sum: { renders: 0, missHeavy: 0, missMedium: 0, missLight: 0, apiCalls: 0, enumUnits: 0 } });
  const prisma = {
    swuDailyCounter: { upsert, findMany, aggregate },
  } as any;
  const service = new StorefrontMeterService(attachSqlFake(prisma), attachSqlFake(prisma) as never);
  return { service, upsert, findMany, aggregate };
}

describe('StorefrontMeterService', () => {
  it('accumulates buckets per tenant and day, never throws', () => {
    const { service } = makeService();
    // A date that is never "today", so the explicit-day bucket can never
    // merge with the default-today bucket whatever day the test runs.
    const otherDay = dhakaDateString(new Date(Date.now() - 86_400_000));
    service.record(TENANT, 'missHeavy');
    service.record(TENANT, 'missHeavy', 2);
    service.record(TENANT, 'renders', 5, otherDay);
    service.record(OTHER, 'missHeavy');
    // Invalid input is ignored, never throws.
    service.record('', 'missHeavy');
    service.record(TENANT, 'missHeavy', -1);
    service.record(TENANT, 'missHeavy', 1.5);
    expect(service.pendingBuckets()).toBe(3);
  });

  it('recordBatch whitelists keys — an unknown key never reaches the upsert', async () => {
    const { service, upsert } = makeService();
    service.recordBatch(TENANT, {
      renders: 10,
      bogus: 99,
    } as any);
    await service.flush();
    expect(upsert).toHaveBeenCalledTimes(1);
    const call = upsert.mock.calls[0][0];
    expect(call.create).toEqual(
      expect.objectContaining({ renders: 10, missHeavy: 0 }),
    );
    expect(call.create).not.toHaveProperty('bogus');
  });

  it('flush upserts increments and drains buckets', async () => {
    const { service, upsert } = makeService();
    service.record(TENANT, 'renders', 3, '2026-12-01');
    service.record(TENANT, 'missHeavy', 2, '2026-12-01');
    const result = await service.flush();
    expect(result).toEqual({ bucketsFlushed: 1 });
    expect(service.pendingBuckets()).toBe(0);
    const call = upsert.mock.calls[0][0];
    expect(call.where).toEqual({
      tenantId_date: { tenantId: TENANT, date: '2026-12-01' },
    });
    expect(call.update).toEqual({
      renders: 3,
      missHeavy: 2,
      missMedium: 0,
      missLight: 0,
      apiCalls: 0,
      enumUnits: 0,
    });
    // A second flush has nothing to do.
    await service.flush();
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('flush re-queues a failed bucket instead of dropping counts', async () => {
    const { service, upsert } = makeService();
    upsert.mockRejectedValueOnce(new Error('db down'));
    service.record(TENANT, 'renders', 4, '2026-12-01');
    const result = await service.flush();
    expect(result).toEqual({ bucketsFlushed: 0 });
    expect(service.pendingBuckets()).toBe(1);
    upsert.mockResolvedValue({});
    await service.flush();
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(service.pendingBuckets()).toBe(0);
  });

  it('getSwuUsage sums rows and computes SWU at the ASSUMPTION weights', async () => {
    const { service, aggregate } = makeService();
    aggregate.mockResolvedValue({ _sum: { renders: 300, missHeavy: 180, missMedium: 90, missLight: 360, apiCalls: 150, enumUnits: 10 } });
    if (false) findMany.mockResolvedValue([
      {
        renders: 100,
        missHeavy: 60,
        missMedium: 30,
        missLight: 120,
        apiCalls: 50,
        enumUnits: 0,
      },
      {
        renders: 200,
        missHeavy: 120,
        missMedium: 60,
        missLight: 240,
        apiCalls: 100,
        enumUnits: 10,
      },
    ]);
    const usage = await service.getSwuUsage({
      from: new Date('2026-12-01T00:00:00+06:00'),
      to: new Date('2027-01-01T00:00:00+06:00'),
    });
    // 300×0.50 + 180×0.25 + 90×0.11 + 360×0.06 + 150×0.28 + 10×1.50
    // = 150 + 45 + 9.9 + 21.6 + 42 + 15 = 283.5
    expect(usage.swu).toBe(283.5);
    expect(usage.weightsVersion).toMatch(/^assumption-/);
    expect(usage.counters).toEqual({
      renders: 300,
      missHeavy: 180,
      missMedium: 90,
      missLight: 360,
      apiCalls: 150,
      enumUnits: 10,
    });
  });

  it('dhakaDayRange includes whole overlapping days (noon-to-noon window)', () => {
    const range = dhakaDayRange({
      from: new Date('2026-12-10T12:00:00+06:00'),
      to: new Date('2026-12-12T12:00:00+06:00'),
    });
    // Dhaka Dec 10 00:00 = Dec 9 18:00Z; last included day Dec 12,
    // exclusive bound Dec 13 00:00 Dhaka = Dec 12 18:00Z.
    expect(range.from.toISOString()).toBe('2026-12-09T18:00:00.000Z');
    expect(range.to?.toISOString()).toBe('2026-12-12T18:00:00.000Z');
  });

  it('dhakaDayRange defaults to the Dhaka month start', () => {
    const range = dhakaDayRange();
    // The bound must be a Dhaka midnight (18:00Z) on the 1st of the
    // current month — no fixed month asserted, so the test cannot
    // date-bomb. (getUTCDate would read the previous UTC day: a Dhaka
    // midnight is 18:00Z the day before.)
    expect(range.from.toISOString()).toMatch(/T18:00:00\.000Z$/);
    expect(dhakaDateString(range.from).endsWith('-01')).toBe(true);
    expect(range.to).toBeUndefined();
  });
});
