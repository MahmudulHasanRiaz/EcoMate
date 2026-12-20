import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { StoreLocationsService } from '../store-locations.service';
/** packet17-E 'store-locations.writes': fakes only; golden = real-DB proof. */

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

const row = {
  tenantId: TENANT_ID,
  id: 'loc-1',
  name: 'Main',
  type: 'SHOWROOM',
  address: 'Dhaka',
  city: null,
  district: null,
  phone: null,
  email: null,
  hours: null,
  mapUrl: null,
  socials: [],
  photo: null,
  comingSoon: false,
  openingDate: null,
  isActive: true,
  sortOrder: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const happy: Handler = (text) =>
  text.startsWith('SELECT s.id') ? [{ id: 'loc-1' }] : [row];
function makePrisma() {
  return {
    storeLocation: {
      create: jest.fn().mockResolvedValue(row),
      findFirst: jest.fn().mockResolvedValue(row),
      update: jest.fn().mockResolvedValue(row),
      delete: jest.fn().mockResolvedValue(row),
    },
  };
}
describe('store-locations.writes', () => {
  it('default off: Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = new StoreLocationsService(
      prisma as never,
      database as never,
      makeFlags('store-locations.writes', false),
    );
    await inTenant(() =>
      svc.create({ name: 'Main', type: 'SHOWROOM', address: 'Dhaka' }),
    );
    expect(prisma.storeLocation.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
  it('enabled: create/update/remove, blank->null, socials ::jsonb, date ::timestamptz', async () => {
    const { database, calls, options } = makeDatabase(happy);
    const svc = new StoreLocationsService(
      makePrisma() as never,
      database as never,
      makeFlags('store-locations.writes', true),
    );
    await inTenant(() =>
      svc.create({
        name: 'Main',
        type: 'SHOWROOM',
        address: 'Dhaka',
        city: '',
        socials: [{ platform: 'fb', url: 'https://fb.example' }],
        openingDate: '2027-01-01T00:00:00.000Z',
      }),
    );
    const insert = calls.find((c) =>
      c.text.includes('INSERT INTO "StoreLocation" AS s'),
    )!;
    expect(insert.params?.[0]).toBe(TENANT_ID);
    expect(insert.params).toContain(null);
    expect(insert.text).toContain('::jsonb');
    expect(insert.text).toContain("::timestamptz AT TIME ZONE 'UTC'");
    await inTenant(() => svc.update('loc-1', { name: 'Renamed' }));
    await expect(inTenant(() => svc.remove('loc-1'))).resolves.toEqual({
      message: 'Store location deleted',
    });
    expect(options).toEqual(Array(3).fill(WRITE_OPTS));
  });
  it('missing id -> 404', async () => {
    const { database } = makeDatabase(() => []);
    const svc = new StoreLocationsService(
      makePrisma() as never,
      database as never,
      makeFlags('store-locations.writes', true),
    );
    await expect(
      inTenant(() => svc.update('nope', { name: 'x' })),
    ).rejects.toThrow('Store location not found');
    await expect(inTenant(() => svc.remove('nope'))).rejects.toThrow(
      'Store location not found',
    );
  });
});
