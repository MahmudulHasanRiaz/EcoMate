import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { StoreLocationsModule } from '../store-locations.module';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { StoreLocationsService } from '../store-locations.service';
import { mapStoreLocationRow } from '../store-locations-drizzle.repository';

/**
 * Dual-path tests (packet4, tags pattern). Real ClosureFlagsService
 * with injected registry ('store-locations.reads' not yet shipped;
 * integration packet registers it — no shipped-registry test).
 * Fakes only Prisma/Database: selection, SQL/params, mapping.
 * NOT golden proof (DEC-22) — staging real-DB before flag-on.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawRow = {
  tenantId: TENANT_ID,
  id: 'loc-1',
  name: 'Dhaka Showroom',
  type: 'SHOWROOM',
  address: 'Bashundhara, Dhaka',
  city: 'Dhaka',
  district: null,
  phone: null,
  email: null,
  hours: null,
  mapUrl: null,
  socials: [{ platform: 'facebook', url: 'https://fb.example/x' }],
  photo: null,
  comingSoon: false,
  openingDate: null,
  isActive: true,
  sortOrder: 2,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};
const expectedRow = { ...rawRow };
const KEYS = [
  'tenantId','id','name','type','address','city','district','phone',
  'email','hours','mapUrl','socials','photo','comingSoon',
  'openingDate','isActive','sortOrder','createdAt','updatedAt',
];

function makePrisma() {
  return {
    storeLocation: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
  };
}
function makeDatabase(rows: Record<string, unknown>[] = [rawRow]) {
  const query = jest.fn(async (_t: string, _p?: unknown[]) => rows);
  const withTenant = jest.fn(
    async (_id: string, fn: (tx: { query: typeof query }) => Promise<unknown>, _o?: unknown) =>
      fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}
const REGISTERED = {
  'store-locations.reads': {
    owner: 'drizzle-migration',
    description: 'Store-locations reads served by Drizzle instead of Prisma.',
    expiry: 'Remove with the store-locations Prisma read path at L3.',
  },
  // packet17-E: known but never enabled here — writes stay Prisma.
  'store-locations.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry (writes closure, off)',
    expiry: 'test',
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
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'store-locations.reads' });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('mapStoreLocationRow', () => {
  it('Prisma shape/key order, nulls, JSONB passthrough, Dates', () => {
    const m = mapStoreLocationRow({ ...rawRow });
    expect(Object.keys(m)).toEqual(KEYS);
    expect(m).toEqual(expectedRow);
    expect(m.openingDate).toBeNull();
    expect(m.createdAt).toBeInstanceOf(Date);
  });
  it('string timestamps normalised; openingDate string -> Date', () => {
    const m = mapStoreLocationRow({
      ...rawRow,
      openingDate: '2027-01-01T00:00:00.000Z',
      createdAt: '2026-12-01T10:00:00.000Z',
      socials: null,
    });
    expect(m.openingDate).toEqual(new Date('2027-01-01T00:00:00.000Z'));
    expect(m.socials).toBeNull();
  });
});

describe('StoreLocationsService closure selection', () => {
  it('default off: all 4 reads Prisma exact args, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const svc = new StoreLocationsService(prisma as never, database as never, makeFlags({}));
    await svc.findAllPublic();
    expect(prisma.storeLocation.findMany).toHaveBeenCalledWith({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    await svc.findOnePublic('loc-1');
    expect(prisma.storeLocation.findFirst).toHaveBeenCalledWith({
      where: { id: 'loc-1', isActive: true },
    });
    await svc.findAllAdmin();
    expect(prisma.storeLocation.findMany).toHaveBeenLastCalledWith({
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    });
    await svc.findOneAdmin('loc-1');
    expect(prisma.storeLocation.findFirst).toHaveBeenLastCalledWith({ where: { id: 'loc-1' } });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('unwired flags/db: Prisma path', async () => {
    const prisma = makePrisma();
    await expect(new StoreLocationsService(prisma as never).findAllPublic())
      .resolves.toEqual([{ id: 'prisma-row' }]);
  });

  it('master off: list/override alone never enable', async () => {
    for (const env of [
      { DRIZZLE_CLOSURES: 'store-locations.reads' },
      { DRIZZLE_CLOSURE_STORE_LOCATIONS_READS: 'true' },
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const svc = new StoreLocationsService(prisma as never, database as never, makeFlags(env));
      await expect(inTenant(() => svc.findAllPublic())).resolves.toEqual([{ id: 'prisma-row' }]);
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('enabled: findAllPublic SQL/order/params/shape', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase();
    const svc = new StoreLocationsService(prisma as never, database as never, enabled());
    const result = await inTenant(() => svc.findAllPublic());
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only', operationClass: 'read',
    });
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "StoreLocation" s');
    expect(sql).toContain('s.tenant_id AS "tenantId"');
    expect(sql).toContain(`(s."openingDate" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE s.tenant_id = $1 AND s."isActive" = $2');
    expect(sql).toContain('ORDER BY s."sortOrder" ASC, s."createdAt" ASC, s.id ASC');
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual([TENANT_ID, true]);
    expect(result).toEqual([expectedRow]);
    expect(Object.keys(result[0])).toEqual(KEYS);
    expect(prisma.storeLocation.findMany).not.toHaveBeenCalled();
  });

  it('enabled: findAllAdmin no isActive filter, createdAt DESC', async () => {
    const { database, query } = makeDatabase();
    const svc = new StoreLocationsService(makePrisma() as never, database as never, enabled());
    await inTenant(() => svc.findAllAdmin());
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE s.tenant_id = $1 ORDER BY');
    expect(sql).toContain('ORDER BY s."sortOrder" ASC, s."createdAt" DESC, s.id ASC');
    expect(params).toEqual([TENANT_ID]);
  });

  it('enabled override: findOnePublic/findOneAdmin params', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase();
    const svc = new StoreLocationsService(prisma as never, database as never, makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURE_STORE_LOCATIONS_READS: 'true',
    }));
    await expect(inTenant(() => svc.findOnePublic('loc-1'))).resolves.toEqual(expectedRow);
    expect(query.mock.calls[0][0]).toContain(
      'WHERE s.tenant_id = $1 AND s.id = $2 AND s."isActive" = $3 LIMIT 1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'loc-1', true]);
    await expect(inTenant(() => svc.findOneAdmin('loc-1'))).resolves.toEqual(expectedRow);
    expect(query.mock.calls[1][0]).toContain('WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1');
    expect(query.mock.calls[1][1]).toEqual([TENANT_ID, 'loc-1']);
    expect(prisma.storeLocation.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list (rollback)', async () => {
    const { database, withTenant } = makeDatabase();
    const svc = new StoreLocationsService(makePrisma() as never, database as never, makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'store-locations.reads',
      DRIZZLE_CLOSURE_STORE_LOCATIONS_READS: 'false',
    }));
    await expect(inTenant(() => svc.findAllPublic())).resolves.toEqual([{ id: 'prisma-row' }]);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match/mismatch/no-context', async () => {
    const base = { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'store-locations.reads' };
    let d = makeDatabase();
    let svc = new StoreLocationsService(makePrisma() as never, d.database as never,
      makeFlags({ ...base, DRIZZLE_CLOSURE_STORE_LOCATIONS_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}` }));
    await expect(inTenant(() => svc.findOneAdmin('loc-1'))).resolves.toEqual(expectedRow);
    d = makeDatabase();
    svc = new StoreLocationsService(makePrisma() as never, d.database as never,
      makeFlags({ ...base, DRIZZLE_CLOSURE_STORE_LOCATIONS_READS_TENANTS: OTHER_TENANT_ID }));
    await expect(inTenant(() => svc.findOneAdmin('loc-1'))).resolves.toEqual({ id: 'prisma-row' });
    expect(d.withTenant).not.toHaveBeenCalled();
    // cohort + no tenant context (@Public without middleware): Prisma
    d = makeDatabase();
    svc = new StoreLocationsService(makePrisma() as never, d.database as never,
      makeFlags({ ...base, DRIZZLE_CLOSURE_STORE_LOCATIONS_READS_TENANTS: TENANT_ID }));
    await expect(svc.findAllPublic()).resolves.toEqual([{ id: 'prisma-row' }]);
    expect(d.withTenant).not.toHaveBeenCalled();
  });

  it('enabled but db unwired: throws all reads, no fallback', async () => {
    const prisma = makePrisma();
    const svc = new StoreLocationsService(prisma as never, undefined, enabled());
    await expect(inTenant(() => svc.findAllPublic())).rejects.toThrow(/not wired into StoreLocationsModule/);
    await expect(inTenant(() => svc.findOneAdmin('x'))).rejects.toThrow(/not wired/);
    expect(prisma.storeLocation.findMany).not.toHaveBeenCalled();
  });

  it('enabled missing/inactive: identical 404 both singles', async () => {
    const { database } = makeDatabase([]);
    const svc = new StoreLocationsService(makePrisma() as never, database as never, enabled());
    await expect(inTenant(() => svc.findOnePublic('nope'))).rejects.toThrow(NotFoundException);
    await expect(inTenant(() => svc.findOnePublic('nope'))).rejects.toThrow('Store location not found');
    await expect(inTenant(() => svc.findOneAdmin('nope'))).rejects.toThrow('Store location not found');
  });

  it('enabled: Drizzle error surfaces', async () => {
    const boom = new Error('connection refused');
    const svc = new StoreLocationsService(makePrisma() as never,
      { withTenant: jest.fn().mockRejectedValue(boom) } as never, enabled());
    await expect(inTenant(() => svc.findAllPublic())).rejects.toBe(boom);
    await expect(inTenant(() => svc.findOneAdmin('x'))).rejects.toBe(boom);
  });

  it('enabled without tenant context (@Public caveat): Forbidden before query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const svc = new StoreLocationsService(prisma as never, database as never, enabled());
    const err = await svc.findAllPublic().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.storeLocation.findMany).not.toHaveBeenCalled();
  });

  it('enabled: writes stay Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const svc = new StoreLocationsService(prisma as never, database as never, enabled());
    await inTenant(() => svc.create({ name: 'N', address: 'A' } as never));
    expect(prisma.storeLocation.create).toHaveBeenCalledTimes(1);
    await inTenant(() => svc.remove('loc-1'));
    expect(prisma.storeLocation.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const saved = { ...process.env };
    afterEach(() => { process.env = { ...saved }; });
    function stub(prisma: ReturnType<typeof makePrisma>) {
      @Global()
      @Module({ providers: [{ provide: PrismaService, useValue: prisma }], exports: [PrismaService] })
      class Stub {}
      return Stub;
    }
    it('flag-off boot no DB URL, Prisma read', async () => {
      for (const k of ['DATABASE_URL','TENANT_DATABASE_URL','DRIZZLE_DATABASE_ENABLED','DRIZZLE_CLOSURES','DRIZZLE_CLOSURE_STORE_LOCATIONS_READS'])
        delete process.env[k];
      const prisma = makePrisma();
      const ref = await Test.createTestingModule({
        imports: [stub(prisma), StoreLocationsModule],
      }).overrideProvider(CLOSURE_FLAGS).useValue(makeFlags({})).compile();
      try {
        await expect(ref.get(StoreLocationsService).findAllPublic())
          .resolves.toEqual([{ id: 'prisma-row' }]);
      } finally { await ref.close(); }
    });
    it('wired providers reach service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const ref = await Test.createTestingModule({
        imports: [stub(prisma), StoreLocationsModule],
      }).overrideProvider(DATABASE_SERVICE).useValue(database)
        .overrideProvider(CLOSURE_FLAGS).useValue(enabled()).compile();
      try {
        await expect(inTenant(() => ref.get(StoreLocationsService).findOneAdmin('loc-1')))
          .resolves.toEqual(expectedRow);
        expect(withTenant).toHaveBeenCalledTimes(1);
      } finally { await ref.close(); }
    });
  });
});
