import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ShippingService } from '../shipping.service';
/** packet17-E 'shipping.writes': selection/SQL/error mapping fakes only; golden = real-DB proof. */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
function makeFlags(key: string, on: boolean): ClosureFlagsService {
  return new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: key }
      : {}) as NodeJS.ProcessEnv,
    registry: {
      [key]: {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
    },
    auditLog: () => {},
    warnLog: () => {},
  });
}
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
function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}
const WRITE_OPTS = { accessMode: 'read-write', operationClass: 'write' };

const optionRow = {
  tenantId: TENANT_ID,
  id: 'opt-1',
  name: 'Inside Dhaka',
  amount: '60.00',
  isActive: true,
  sortOrder: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const zoneRow = {
  tenantId: TENANT_ID,
  id: 'zone-1',
  label: 'Dhaka',
  type: 'custom_amount',
  amount: '60.00',
  districts: ['Dhaka'],
  isActive: true,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const happy: Handler = (text) => {
  if (text.includes('count(*)')) return [{ count: 0 }];
  if (text.includes('z.label, z.districts')) return [];
  if (text.startsWith('SELECT'))
    return text.includes('ShippingZoneGroup') ? [zoneRow] : [{ id: 'opt-1' }];
  return text.includes('ShippingZoneGroup') ? [zoneRow] : [optionRow];
};
function makePrisma() {
  return {
    shippingOption: {
      create: jest.fn().mockResolvedValue(optionRow),
      findFirst: jest.fn().mockResolvedValue(optionRow),
      update: jest.fn().mockResolvedValue(optionRow),
      delete: jest.fn().mockResolvedValue(optionRow),
    },
    shippingZoneGroup: {
      create: jest.fn().mockResolvedValue(zoneRow),
      findFirst: jest.fn().mockResolvedValue(zoneRow),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue(zoneRow),
      delete: jest.fn().mockResolvedValue(zoneRow),
    },
    order: { count: jest.fn().mockResolvedValue(0) },
  };
}
describe('shipping.writes', () => {
  it('default off: Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = new ShippingService(
      prisma as never,
      undefined,
      database as never,
      makeFlags('shipping.writes', false),
    );
    await inTenant(() =>
      svc.createOption({ name: 'Inside Dhaka', amount: 60 }),
    );
    await inTenant(() =>
      svc.createZoneGroup({ type: 'no_delivery', districts: ['Dhaka'] }),
    );
    expect(prisma.shippingOption.create).toHaveBeenCalledTimes(1);
    expect(prisma.shippingZoneGroup.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
  it('enabled: 6 writes in write txs, tenant_id=$1, amount exact text ::numeric', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = new ShippingService(
      prisma as never,
      undefined,
      database as never,
      makeFlags('shipping.writes', true),
    );
    const created = await inTenant(() =>
      svc.createOption({ name: 'Inside Dhaka', amount: 60.5 }),
    );
    expect(created.amount.toString()).toBe('60');
    const insert = calls.find((c) =>
      c.text.includes('INSERT INTO "ShippingOption" AS o'),
    )!;
    expect(insert.text).toContain('RETURNING o.tenant_id AS "tenantId"');
    expect(insert.params?.[0]).toBe(TENANT_ID);
    expect(insert.params).toContain('60.5');
    expect(insert.text).toContain('::numeric');
    await inTenant(() => svc.updateOption('opt-1', { amount: 70 }));
    await inTenant(() => svc.deleteOption('opt-1'));
    await inTenant(() =>
      svc.createZoneGroup({
        type: 'custom_amount',
        amount: 60,
        districts: ['Dhaka'],
      }),
    );
    const zoneInsert = calls.find((c) =>
      c.text.includes('INSERT INTO "ShippingZoneGroup" AS z'),
    )!;
    expect(zoneInsert.text).toContain('::jsonb');
    expect(zoneInsert.params).toContain(JSON.stringify(['Dhaka']));
    await inTenant(() =>
      svc.updateZoneGroup('zone-1', { type: 'no_delivery' }),
    );
    const zoneUpdate = calls
      .filter((c) => c.text.includes('UPDATE "ShippingZoneGroup" AS z'))
      .pop()!;
    expect(zoneUpdate.params).toContain(null);
    await inTenant(() => svc.deleteZoneGroup('zone-1'));
    expect(options).toEqual(Array(6).fill(WRITE_OPTS));
    expect(prisma.shippingOption.create).not.toHaveBeenCalled();
  });
  it('missing id -> 404; order-count and overlap conflicts preserved', async () => {
    const missing = makeDatabase(() => []);
    const svc = new ShippingService(
      makePrisma() as never,
      undefined,
      missing.database as never,
      makeFlags('shipping.writes', true),
    );
    await expect(
      inTenant(() => svc.updateOption('nope', { amount: 1 })),
    ).rejects.toThrow('Shipping option not found');
    await expect(inTenant(() => svc.deleteZoneGroup('nope'))).rejects.toThrow(
      'Zone group not found',
    );
    const inUse = makeDatabase((t) =>
      t.includes('count(*)') ? [{ count: 2 }] : [{ id: 'opt-1' }],
    );
    const svc2 = new ShippingService(
      makePrisma() as never,
      undefined,
      inUse.database as never,
      makeFlags('shipping.writes', true),
    );
    await expect(inTenant(() => svc2.deleteOption('opt-1'))).rejects.toThrow(
      'in use by active orders',
    );
    const overlap = makeDatabase((t) =>
      t.includes('z.label')
        ? [{ id: 'z2', label: 'Other', districts: ['Dhaka'] }]
        : [zoneRow],
    );
    const svc3 = new ShippingService(
      makePrisma() as never,
      undefined,
      overlap.database as never,
      makeFlags('shipping.writes', true),
    );
    await expect(
      inTenant(() =>
        svc3.createZoneGroup({ type: 'no_delivery', districts: ['Dhaka'] }),
      ),
    ).rejects.toThrow('already assigned to zone "Other"');
  });
});
