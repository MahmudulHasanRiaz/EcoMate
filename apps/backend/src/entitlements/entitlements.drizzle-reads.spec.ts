import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import {
  EntitlementsDrizzleRepository,
  selectEntitlementsReads,
} from './entitlements-drizzle.repository';
import { TenantLimitsService } from './tenant-limits.service';
import { StorageGaugeService } from './storage-gauge/storage-gauge.service';
import { StorefrontMeterService } from './storefront-meter/storefront-meter.service';

/**
 * Dual-path read tests (packet13-C, tags pattern). Selection goes
 * through the closure-flag system only ('entitlements.reads');
 * a real ClosureFlagsService is built from env objects with an
 * injected registry, because the shipped registry entry lands in
 * the packet13 integration packet (coordinator-owned). Fakes only
 * for Prisma/DatabaseService: these prove flag selection,
 * SQL/parameter shape and mapping — NOT golden equivalence
 * (DEC-22), which lives in
 * test/golden/packet13c-entitlements.golden.spec.ts.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'entitlements.reads': {
    owner: 'drizzle-migration',
    description:
      'Entitlements module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the entitlements Prisma read path at L3.',
  },
  'entitlements.writes': {
    owner: 'drizzle-migration',
    description: 'packet20e writes (registered here for selection checks).',
    expiry: 'Remove with the Prisma write path at L3.',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

const enabledFlags = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'entitlements.reads',
  });

function makeDatabase(rows: Record<string, unknown>[] = [{ count: '7' }]) {
  const query = jest.fn(async (_text: string, _params?: unknown[]) => rows);
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('selectEntitlementsReads', () => {
  it('flag off / unwired / master off = Prisma path (null)', () => {
    const { database } = makeDatabase();
    const repo = new EntitlementsDrizzleRepository(database as never);
    expect(selectEntitlementsReads(undefined, repo)).toBeNull();
    expect(selectEntitlementsReads(makeFlags({}), repo)).toBeNull();
    expect(
      selectEntitlementsReads(
        makeFlags({ DRIZZLE_CLOSURES: 'entitlements.reads' }),
        repo,
      ),
    ).toBeNull();
  });

  it('enabled + wired + tenant context selects Drizzle', async () => {
    const { database } = makeDatabase();
    const repo = new EntitlementsDrizzleRepository(database as never);
    const selected = await inTenant(async () =>
      selectEntitlementsReads(enabledFlags(), repo),
    );
    expect(selected?.repository).toBe(repo);
    expect(selected?.tenantId).toBe(TENANT_ID);
  });

  it('enabled but DatabaseService unwired throws, never silent Prisma', async () => {
    await expect(
      inTenant(async () => selectEntitlementsReads(enabledFlags(), undefined)),
    ).rejects.toThrow(/not wired into EntitlementsModule/);
  });
});

describe('EntitlementsDrizzleRepository SQL shape', () => {
  it('every read carries explicit tenant_id = $1 and read-only options', async () => {
    const { database, withTenant, query } = makeDatabase([
      {
        count: '1',
        total: '3',
        storefront: '1',
        imported: '1',
        bytes: '10',
        courier: 'steadfast',
        gaugeDays: '2',
        totalBytes: '100',
        renders: '1',
        missHeavy: '0',
        missMedium: '0',
        missLight: '0',
        apiCalls: '0',
        enumUnits: '0',
      },
    ]);
    const repo = new EntitlementsDrizzleRepository(database as never);
    const from = new Date('2026-12-01T00:00:00.000Z');
    const to = new Date('2027-01-01T00:00:00.000Z');
    await repo.countProducts(TENANT_ID);
    await repo.countStaffFallback(TENANT_ID);
    await repo.countStaffByMemberIds(TENANT_ID, ['u1']);
    await repo.countOrders(TENANT_ID, from, to);
    await repo.ordersBreakdown(TENANT_ID, from, null);
    await repo.mediaBytes(TENANT_ID);
    await repo.countStores(TENANT_ID, 'WOOCOMMERCE');
    await repo.countWarehouses(TENANT_ID);
    await repo.countLandingPages(TENANT_ID);
    await repo.countSyncOperations(
      TENANT_ID,
      ['PRODUCT'],
      ['IN_SYNC', 'COOLDOWN_SUPPRESSED'],
      from,
      to,
    );
    await repo.countTrackedDispatches(TENANT_ID, from, null);
    await repo.countAttributionIntake(TENANT_ID, from, to);
    await repo.courierGroupCounts(TENANT_ID);
    await repo.storageGaugeAggregate(TENANT_ID, from, to);
    await repo.swuCounterSums(TENANT_ID, from, null);

    expect(query).toHaveBeenCalledTimes(15);
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
      expect(params?.[0]).toBe(TENANT_ID);
      // No credential/secret column is ever selected.
      expect(sql).not.toMatch(/credentialsEnc|apiKeyEnc|secretKeyEnc/);
    }
    for (const call of withTenant.mock.calls) {
      expect(call[0]).toBe(TENANT_ID);
      expect(call[2]).toEqual({
        accessMode: 'read-only',
        operationClass: 'read',
      });
    }
  });

  it('sync operations: DISTINCT dedupe, starts_with prefixes, run tenant predicate', async () => {
    const { database, query } = makeDatabase();
    const repo = new EntitlementsDrizzleRepository(database as never);
    await repo.countSyncOperations(
      TENANT_ID,
      ['PRODUCT', 'STOCK'],
      ['IN_SYNC', 'COOLDOWN_SUPPRESSED'],
      new Date('2026-12-01T00:00:00.000Z'),
      null,
    );
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('SELECT DISTINCT i."runId"');
    expect(sql).toContain('r.tenant_id = $1');
    expect(sql).toContain('starts_with(i.reason, $4)');
    expect(sql).toContain('starts_with(i.reason, $5)');
    expect(sql).not.toContain('LIKE');
    expect(params).toEqual([
      TENANT_ID,
      ['PRODUCT', 'STOCK'],
      '2026-12-01T00:00:00.000Z',
      'IN_SYNC',
      'COOLDOWN_SUPPRESSED',
    ]);
  });

  it('gauge aggregate maps totalBytes to exact BigInt', async () => {
    const { database } = makeDatabase([
      { gaugeDays: '3', totalBytes: '9007199254740993' },
    ]);
    const repo = new EntitlementsDrizzleRepository(database as never);
    const result = await repo.storageGaugeAggregate(
      TENANT_ID,
      new Date(),
      new Date(),
    );
    expect(result).toEqual({
      gaugeDays: 3,
      totalBytes: 9007199254740993n,
    });
  });
});

describe('service dual-path wiring', () => {
  function makeLimits(database: unknown, flags: unknown) {
    const prisma = {
      product: { count: jest.fn().mockResolvedValue(99) },
    };
    const service = new TenantLimitsService(
      { getLimits: () => ({}) } as never,
      prisma as never,
      {} as never,
      {} as never,
      undefined,
      database as never,
      flags as never,
    );
    return { service, prisma };
  }

  it('flag on: getUsage(products) serves Drizzle, Prisma untouched', async () => {
    const { database } = makeDatabase([{ count: '7' }]);
    const { service, prisma } = makeLimits(database, enabledFlags());
    await expect(inTenant(() => service.getUsage('products'))).resolves.toBe(7);
    expect(prisma.product.count).not.toHaveBeenCalled();
  });

  it('flag off: getUsage(products) serves Prisma', async () => {
    const { database, query } = makeDatabase();
    const { service, prisma } = makeLimits(database, makeFlags({}));
    await expect(inTenant(() => service.getUsage('products'))).resolves.toBe(
      99,
    );
    expect(prisma.product.count).toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('flag on: storage gauge average + fallback come from Drizzle', async () => {
    const { database, query } = makeDatabase([
      { gaugeDays: '2', totalBytes: String(2 * 1024 * 1024 * 1024) },
    ]);
    const prisma = {
      storageDailyGauge: { findMany: jest.fn() },
      media: { aggregate: jest.fn() },
    };
    const service = new StorageGaugeService(
      prisma as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      service.getStorageGbMonths({
        from: new Date('2026-12-01T00:00:00+06:00'),
        to: new Date('2027-01-01T00:00:00+06:00'),
      }),
    );
    expect(result.gaugeDays).toBe(2);
    expect(result.gbMonths).toBe(1);
    expect(result.fallbackUsed).toBe(false);
    expect(prisma.storageDailyGauge.findMany).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('flag on: SWU usage sums come from Drizzle aggregate', async () => {
    const { database } = makeDatabase([
      {
        renders: '10',
        missHeavy: '1',
        missMedium: '2',
        missLight: '3',
        apiCalls: '4',
        enumUnits: '5',
      },
    ]);
    const prisma = { swuDailyCounter: { findMany: jest.fn() } };
    const service = new StorefrontMeterService(
      prisma as never,
      database as never,
      enabledFlags(),
    );
    const usage = await inTenant(() => service.getSwuUsage());
    expect(usage.counters).toEqual({
      renders: 10,
      missHeavy: 1,
      missMedium: 2,
      missLight: 3,
      apiCalls: 4,
      enumUnits: 5,
    });
    expect(prisma.swuDailyCounter.findMany).not.toHaveBeenCalled();
  });
});
