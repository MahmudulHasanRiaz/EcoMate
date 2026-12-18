import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DeliveryAreasController } from '../delivery-areas.controller';
import { mapSystemSettingRow } from '../delivery-areas-drizzle.repository';

/**
 * Packet13e golden (delivery-areas): exact-output equivalence of the
 * district_charges read on both paths + SQL/parameter shape. Fakes
 * only — NOT real-DB golden proof (DEC-22), which must pass on
 * staging before 'delivery-areas.reads' is enabled anywhere.
 * Customization cluster: verified zero DB reads (pure service), so
 * no closure/spec is invented for it.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const CHARGES = { Dhaka: 60, Chittagong: 120 };

const REGISTERED = {
  'delivery-areas.reads': {
    owner: 'drizzle-migration',
    description: 'Delivery-areas read closure served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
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
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'delivery-areas.reads',
  });

function makePrisma(value: string | null = JSON.stringify(CHARGES)) {
  return {
    systemSetting: {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          value === null
            ? null
            : { tenantId: TENANT_ID, key: 'district_charges', value, updatedAt: new Date() },
        ),
    },
  };
}
function makeCache() {
  return {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
  };
}
function makeDatabase(rows: unknown[] = [
  {
    tenantId: TENANT_ID,
    key: 'district_charges',
    value: JSON.stringify(CHARGES),
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
  },
]) {
  const query = jest.fn(async (_t: string, _p?: unknown[]) => rows);
  const withTenant = jest.fn(
    async (_id: string, fn: (tx: { query: typeof query }) => Promise<unknown>, _o?: unknown) =>
      fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('packet13e delivery golden', () => {
  it('mapSystemSettingRow: exact Prisma shape/key order/Date', () => {
    const mapped = mapSystemSettingRow({
      tenantId: TENANT_ID,
      key: 'district_charges',
      value: '{}',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });
    expect(Object.keys(mapped)).toEqual(['tenantId', 'key', 'value', 'updatedAt']);
    expect(mapped.updatedAt).toBeInstanceOf(Date);
  });

  it('flag off: Prisma exact args, database untouched, golden districts', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const c = new DeliveryAreasController(
      prisma as never, makeCache() as never, database as never, makeFlags({}),
    );
    const result = await inTenant(() => c.getDistricts());
    expect(prisma.systemSetting.findFirst).toHaveBeenCalledWith({
      where: { key: 'district_charges' },
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(result.find((d) => d.name === 'Dhaka')?.charge).toBe(60);
    expect(result.find((d) => d.name === 'Chittagong')?.charge).toBe(120);
    expect(result.every((d) => 'nameBn' in d && 'thanaCount' in d)).toBe(true);
  });

  it('flag on: identical golden output via tenant-scoped pure SQL', async () => {
    const prisma = makePrisma();
    const cache = makeCache();
    const { database, withTenant, query } = makeDatabase();
    const c = new DeliveryAreasController(
      prisma as never, cache as never, database as never, enabled(),
    );
    const result = await inTenant(() => c.getDistricts());
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "SystemSetting" WHERE tenant_id = $1 AND key = $2 LIMIT 1');
    expect(sql).toContain('tenant_id AS "tenantId"');
    expect(sql).toContain(`("updatedAt" AT TIME ZONE 'UTC')`);
    expect(params).toEqual([TENANT_ID, 'district_charges']);
    expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
    expect(result.find((d) => d.name === 'Dhaka')?.charge).toBe(60);
    expect(cache.set).toHaveBeenCalledWith(
      'delivery_areas:district_charges', CHARGES, 600_000,
    );
  });

  it('flag on + no setting row: charges null, same as Prisma null', async () => {
    const { database } = makeDatabase([]);
    const c = new DeliveryAreasController(
      makePrisma(null) as never, makeCache() as never, database as never, enabled(),
    );
    const result = await inTenant(() => c.getDistricts());
    expect(result.every((d) => d.charge === null)).toBe(true);
  });

  it('cohort mismatch + master off: Prisma path', async () => {
    for (const flags of [
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'delivery-areas.reads',
        DRIZZLE_CLOSURE_DELIVERY_AREAS_READS_TENANTS: OTHER_TENANT_ID,
      }),
      makeFlags({ DRIZZLE_CLOSURES: 'delivery-areas.reads' }),
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const c = new DeliveryAreasController(
        prisma as never, makeCache() as never, database as never, flags,
      );
      await inTenant(() => c.getDistricts());
      expect(prisma.systemSetting.findFirst).toHaveBeenCalledTimes(1);
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('flag on + Drizzle error: existing catch-all -> {} charges (Prisma-failure parity)', async () => {
    const database = {
      withTenant: jest.fn().mockRejectedValue(new Error('connection refused')),
    };
    const c = new DeliveryAreasController(
      makePrisma() as never, makeCache() as never, database as never, enabled(),
    );
    const result = await inTenant(() => c.getDistricts());
    expect(result.every((d) => d.charge === null)).toBe(true);
  });

  it('flag on but DatabaseService unwired: catch-all -> {} (no silent Prisma)', async () => {
    const prisma = makePrisma();
    const c = new DeliveryAreasController(
      prisma as never, makeCache() as never, undefined, enabled(),
    );
    const result = await inTenant(() => c.getDistricts());
    expect(result.every((d) => d.charge === null)).toBe(true);
    expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
  });

  it('cache hit: neither path queries', async () => {
    const prisma = makePrisma();
    const cache = makeCache();
    cache.get.mockResolvedValue(CHARGES);
    const { database, withTenant } = makeDatabase();
    const c = new DeliveryAreasController(
      prisma as never, cache as never, database as never, enabled(),
    );
    const result = await inTenant(() => c.getDistricts());
    expect(result.find((d) => d.name === 'Dhaka')?.charge).toBe(60);
    expect(prisma.systemSetting.findFirst).not.toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });
});
