import { ClosureFlagsService } from '../database/flags';
import { StorageGaugeService } from './storage-gauge/storage-gauge.service';
import { StorefrontMeterService } from './storefront-meter/storefront-meter.service';

/** Dual-path writes (packet20e, 'entitlements.writes'):
 * gauge overwrite + SWU atomic increment, exactly-once pins. */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: {
      'entitlements.writes': {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
    } as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'entitlements.writes',
  });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({ query });
    },
  );
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    media: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { size: 1234 } }),
    },
    storageDailyGauge: { upsert: jest.fn().mockResolvedValue({}) },
    swuDailyCounter: { upsert: jest.fn().mockResolvedValue({}) },
  };
}

describe('entitlements.writes selection', () => {
  it('default off: gauge + SWU stay Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const gauge = new StorageGaugeService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    const res = await gauge.recordDailyGauge(TENANT_ID, '2026-12-16');
    expect(res.bytes).toBe(1234n);
    const meter = new StorefrontMeterService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    meter.record(TENANT_ID, 'renders', 3, '2026-12-17');
    await meter.flush();
    expect(prisma.storageDailyGauge.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.swuDailyCounter.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: gauge SUM + overwrite upsert in one tx, BigInt exact', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase((t) =>
      t.includes('SUM(size)')
        ? [{ bytes: '9007199254740993' }]
        : [{ bytes: '9007199254740993' }],
    );
    const gauge = new StorageGaugeService(
      prisma as never,
      database as never,
      enabled(),
    );
    const res = await gauge.recordDailyGauge(TENANT_ID, '2026-12-16');
    expect(res).toEqual({ date: '2026-12-16', bytes: 9007199254740993n });
    expect(prisma.media.aggregate).not.toHaveBeenCalled();
    expect(calls[1].text).toContain('ON CONFLICT (tenant_id, date)');
    expect(calls[1].text).toContain('bytes = EXCLUDED.bytes');
    expect(calls.every((c) => c.params?.[0] === TENANT_ID)).toBe(true);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
  });

  it('enabled: SWU flush is one atomic increment-upsert', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase(() => []);
    const meter = new StorefrontMeterService(
      prisma as never,
      database as never,
      enabled(),
    );
    meter.record(TENANT_ID, 'renders', 3, '2026-12-17');
    meter.record(TENANT_ID, 'apiCalls', 2, '2026-12-17');
    const res = await meter.flush();
    expect(res.bucketsFlushed).toBe(1);
    expect(prisma.swuDailyCounter.upsert).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain(
      'renders = "SwuDailyCounter".renders + EXCLUDED.renders',
    );
    expect(calls[0].params).toEqual([
      TENANT_ID,
      expect.any(String),
      '2026-12-17',
      3,
      0,
      0,
      0,
      2,
      0,
    ]);
    expect(meter.pendingBuckets()).toBe(0);
  });

  it('enabled: SWU failure re-queues bucket (no double-count, no loss)', async () => {
    const { database } = makeDatabase(() => {
      throw new Error('db down');
    });
    const meter = new StorefrontMeterService(
      makePrisma() as never,
      database as never,
      enabled(),
    );
    meter.record(TENANT_ID, 'renders', 3, '2026-12-17');
    const res = await meter.flush();
    expect(res.bucketsFlushed).toBe(0);
    expect(meter.pendingBuckets()).toBe(1);
  });
});
