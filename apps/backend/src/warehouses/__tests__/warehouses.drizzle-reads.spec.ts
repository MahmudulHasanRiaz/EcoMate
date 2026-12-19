import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { PrismaService } from '../../prisma/prisma.service';
import { WarehousesModule } from '../warehouses.module';
import {
  binLocation,
  warehouse,
  warehouseType,
} from '../../database/schema/warehouse';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { WarehousesService } from '../warehouses.service';
import {
  mapBinLocationRow,
  mapWarehouseRow,
} from '../warehouses-drizzle.repository';

/**
 * Dual-path read tests (T2-prep, designations pattern). Selection
 * goes through the closure-flag system only ('warehouses.reads');
 * these tests build a real ClosureFlagsService from env objects so
 * the matrix below is the production selection logic, not a stub of
 * it.
 *
 * READS ONLY, stock-adjacent caution: packet14-E also flips
 * findAllBins/listZones etc.; writes-stay-on-Prisma test pins that.
 *
 * 'warehouses.reads' is registered in the shipped registry;
 * enabled-path tests pass an injected registry containing the key,
 * while the default-off tests use the real shipped registry and
 * prove fail-to-Prisma. Fakes only for Prisma/DatabaseService: these
 * prove flag selection, SQL/parameter shape and row mapping logic —
 * they are NOT golden/equivalence proof against a real DB (DEC-22),
 * which must pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawWarehouse = {
  tenantId: TENANT_ID,
  id: 'wh-1',
  name: 'Main Warehouse',
  slug: 'main-warehouse',
  type: 'main',
  address: null,
  city: 'Dhaka',
  country: 'Bangladesh',
  phone: null,
  email: null,
  logoUrl: null,
  hours: null,
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

/** findAll raw row: warehouse columns + count(*)::text wire value. */
const rawListRow = { ...rawWarehouse, binLocationsCount: '3' };

const rawBin = {
  tenantId: TENANT_ID,
  id: 'bin-1',
  warehouseId: 'wh-1',
  code: 'A-01',
  zoneId: null,
  rackId: null,
  shelfId: null,
  isActive: true,
  createdAt: new Date('2026-12-01T12:00:00.000Z'),
};

const rawBin2 = { ...rawBin, id: 'bin-2', code: 'A-02', isActive: false };

function makePrisma() {
  return {
    warehouse: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
    binLocation: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-bin' }]),
      create: jest.fn().mockResolvedValue({ id: 'prisma-bin' }),
    },
    zone: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-zone' }]),
    },
  };
}

/**
 * Fake DatabaseService: records withTenant args, serves queued row
 * sets in query order (findOne = warehouse rows, then bin rows).
 */
function makeDatabase(rowSets: Record<string, unknown>[][] = [[rawListRow]]) {
  const queue = [...rowSets];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 0 ? queue.shift()! : [],
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  const readTenantPipelined = jest.fn(async (_t: string, q: {text:string;params?:unknown[]}) => query(q.text,q.params));
  return { database: { withTenant, readTenantPipelined }, withTenant: readTenantPipelined, readTenantPipelined, query };
}

/** Injected registry containing the key (also in the shipped registry). */
const REGISTERED = {
  'warehouses.reads': {
    owner: 'drizzle-migration',
    description:
      'Warehouses module read closures (reads only, stock-adjacent) served by Drizzle instead of Prisma.',
    expiry: 'Remove with the warehouses Prisma read path at L3.',
  },
  'warehouses.writes': {
    owner: 'drizzle-migration',
    description: 'packet18a writes closure (registered here so write-path selection does not throw; not enabled in read tests).',
    expiry: 'Remove with the warehouses Prisma write path at L3.',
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

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'warehouses.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('warehouse schema matches the live tables', () => {
  it('Warehouse table/columns exact (physical order: logoUrl/hours appended last, Packet 39D catalog)', () => {
    const config = getTableConfig(warehouse);
    expect(config.name).toBe('Warehouse');
    expect(config.columns.map((c) => c.name)).toEqual([
      'tenant_id',
      'id',
      'name',
      'slug',
      'type',
      'address',
      'city',
      'country',
      'phone',
      'email',
      'isActive',
      'createdAt',
      'updatedAt',
      'logoUrl',
      'hours',
    ]);
    expect(config.columns.map((c) => c.notNull)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      true,
      false,
      false,
      true,
      true,
      true,
      false,
      false,
    ]);
    expect(warehouseType.enumValues).toEqual(['main', 'showroom', 'storage']);
  });

  it('BinLocation table/columns exact (no updatedAt)', () => {
    const config = getTableConfig(binLocation);
    expect(config.name).toBe('BinLocation');
    expect(config.columns.map((c) => c.name)).toEqual([
      'tenant_id',
      'id',
      'warehouseId',
      'code',
      'zoneId',
      'rackId',
      'shelfId',
      'isActive',
      'createdAt',
    ]);
    expect(config.columns.map((c) => c.notNull)).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
      false,
      true,
      true,
    ]);
  });
});

describe('row mappers', () => {
  it('mapWarehouseRow: Prisma shape, key order, nulls, Date objects', () => {
    const mapped = mapWarehouseRow({ ...rawWarehouse });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'type',
      'address',
      'city',
      'country',
      'phone',
      'email',
      'logoUrl',
      'hours',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped).toEqual(rawWarehouse);
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.updatedAt).toBeInstanceOf(Date);
  });

  it('mapBinLocationRow: Prisma shape, key order, no updatedAt key', () => {
    const mapped = mapBinLocationRow({ ...rawBin });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'warehouseId',
      'code',
      'zoneId',
      'rackId',
      'shelfId',
      'isActive',
      'createdAt',
    ]);
    expect(mapped).toEqual(rawBin);
    expect('updatedAt' in mapped).toBe(false);
  });

  it('normalises string timestamps to Date', () => {
    const mapped = mapWarehouseRow({
      ...rawWarehouse,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
    const bin = mapBinLocationRow({
      ...rawBin,
      createdAt: '2026-12-01T12:00:00.000Z',
    });
    expect(bin.createdAt).toEqual(new Date('2026-12-01T12:00:00.000Z'));
  });
});

describe('WarehousesService closure-flag read selection', () => {
  it('registered key (real shipped registry), default off: fails to Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const flags = new ClosureFlagsService({
      env: {} as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const service = new WarehousesService(
      prisma as never,
      database as never,
      flags,
    );
    await expect(inTenant(() => service.findAll())).resolves.toEqual([
      { id: 'prisma-row' },
    ]);
    await expect(inTenant(() => service.findOne('wh-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('registered key in production env config: default off = Prisma, no unknown-key warning', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const warnings: string[] = [];
    const flags = new ClosureFlagsService({
      env: {
        NODE_ENV: 'production',
        DRIZZLE_DATABASE_ENABLED: 'true',
      } as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: (line) => warnings.push(line),
    });
    const service = new WarehousesService(
      prisma as never,
      database as never,
      flags,
    );
    await expect(inTenant(() => service.findOne('wh-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(warnings.some((w) => w.includes('warehouses.reads'))).toBe(false);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('default off: findAll/findOne stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new WarehousesService(
      prisma as never,
      database as never,
      makeFlags({}),
    );

    await expect(service.findAll()).resolves.toEqual([{ id: 'prisma-row' }]);
    expect(prisma.warehouse.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: { name: 'asc' },
      include: { _count: { select: { binLocations: true } } },
    });

    await expect(service.findAll('showroom')).resolves.toEqual([
      { id: 'prisma-row' },
    ]);
    expect(prisma.warehouse.findMany).toHaveBeenLastCalledWith({
      where: { type: 'showroom', isActive: true },
      orderBy: { name: 'asc' },
      include: { _count: { select: { binLocations: true } } },
    });

    await expect(service.findOne('wh-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(prisma.warehouse.findFirst).toHaveBeenCalledWith({
      where: { id: 'wh-1' },
      include: { binLocations: { orderBy: { code: 'asc' } } },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new WarehousesService(
      prisma as never,
      database as never,
    );
    await expect(service.findOne('wh-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = new WarehousesService(prisma as never);
    await expect(service.findOne('wh-1')).resolves.toEqual({
      id: 'prisma-row',
    });
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new WarehousesService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURES: 'warehouses.reads' }),
    );
    await expect(inTenant(() => service.findOne('wh-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new WarehousesService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURE_WAREHOUSES_READS: 'true' }),
    );
    await expect(inTenant(() => service.findOne('wh-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: findAll() no type = no filter, _count exact, bare array', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([[rawListRow]]);
    const service = new WarehousesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAll());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.objectContaining({ preparedName: expect.any(String) }));
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "Warehouse" w');
    expect(sql).toContain('w.tenant_id AS "tenantId"');
    expect(sql).toContain(`(w."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE w.tenant_id = $1');
    expect(sql).not.toContain('w."type" = $');
    expect(sql).not.toContain('w."isActive" = $');
    expect(sql).toContain(
      '(SELECT count(*)::text FROM "BinLocation" b ' +
        'WHERE b.tenant_id = $1 AND b."warehouseId" = w.id)',
    );
    expect(sql).toContain('ORDER BY w.name ASC, w.id ASC');
    expect(sql).not.toContain('LIMIT');
    expect(params).toEqual([TENANT_ID]);

    // _count is the JS number Prisma returns, appended after scalars.
    expect(result).toEqual([{ ...rawWarehouse, _count: { binLocations: 3 } }]);
    expect(Object.keys(result[0])).toEqual([
      ...Object.keys(rawWarehouse),
      '_count',
    ]);
    expect(prisma.warehouse.findMany).not.toHaveBeenCalled();
  });

  it('list enable: findAll(type) filters type AND isActive=true exactly', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[rawListRow]]);
    const service = new WarehousesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await inTenant(() => service.findAll('showroom'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(
      'WHERE w.tenant_id = $1 AND w."type" = $2 AND w."isActive" = $3',
    );
    expect(params).toEqual([TENANT_ID, 'showroom', true]);
    expect(prisma.warehouse.findMany).not.toHaveBeenCalled();
  });

  it('list enable: findAll("") is falsy = no filter, like Prisma path', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[rawListRow]]);
    const service = new WarehousesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await inTenant(() => service.findAll(''));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE w.tenant_id = $1 ORDER BY');
    expect(params).toEqual([TENANT_ID]);
  });

  it('override true (no list entry): findOne nests binLocations code-asc shape, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [rawWarehouse],
      [rawBin, rawBin2],
    ]);
    const service = new WarehousesService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_WAREHOUSES_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('wh-1'));

    expect(withTenant).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledTimes(2);
    const [warehouseSql, warehouseParams] = query.mock.calls[0];
    expect(warehouseSql).toContain(
      'WHERE w.tenant_id = $1 AND w.id = $2 LIMIT 1',
    );
    expect(warehouseParams).toEqual([TENANT_ID, 'wh-1']);
    const [binSql, binParams] = query.mock.calls[1];
    expect(binSql).toContain('FROM "BinLocation" b');
    expect(binSql).toContain(
      'WHERE b.tenant_id = $1 AND b."warehouseId" = $2',
    );
    expect(binSql).toContain('ORDER BY b.code ASC, b.id ASC');
    expect(binSql).not.toContain('b."isActive" = $');
    expect(binParams).toEqual([TENANT_ID, 'wh-1']);

    // Inactive bins included (Prisma include has no isActive filter);
    // binLocations appended after the warehouse scalars.
    expect(result).toEqual({
      ...rawWarehouse,
      binLocations: [rawBin, rawBin2],
    });
    expect(Object.keys(result)).toEqual([
      ...Object.keys(rawWarehouse),
      'binLocations',
    ]);
    expect(prisma.warehouse.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new WarehousesService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'warehouses.reads',
        DRIZZLE_CLOSURE_WAREHOUSES_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findOne('wh-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[rawWarehouse], []]);
    const service = new WarehousesService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'warehouses.reads',
        DRIZZLE_CLOSURE_WAREHOUSES_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(inTenant(() => service.findOne('wh-1'))).resolves.toEqual({
      ...rawWarehouse,
      binLocations: [],
    });
    expect(withTenant).toHaveBeenCalledTimes(2);
    expect(prisma.warehouse.findFirst).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new WarehousesService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'warehouses.reads',
        DRIZZLE_CLOSURE_WAREHOUSES_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(inTenant(() => service.findOne('wh-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort configured but no tenant context: Prisma (membership unproven)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new WarehousesService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'warehouses.reads',
        DRIZZLE_CLOSURE_WAREHOUSES_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(service.findOne('wh-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = new WarehousesService(
      prisma as never,
      undefined,
      listEnabledFlags(),
    );
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into WarehousesModule/,
    );
    await expect(inTenant(() => service.findOne('wh-1'))).rejects.toThrow(
      /not wired into WarehousesModule/,
    );
    expect(prisma.warehouse.findMany).not.toHaveBeenCalled();
    expect(prisma.warehouse.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne missing row throws the identical 404, bin query never runs', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[]]);
    const service = new WarehousesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Warehouse not found',
    );
    expect(query).toHaveBeenCalledTimes(2);
    expect(prisma.warehouse.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom), readTenantPipelined: jest.fn().mockRejectedValue(boom) };
    const service = new WarehousesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('wh-1'))).rejects.toBe(boom);
    expect(prisma.warehouse.findMany).not.toHaveBeenCalled();
    expect(prisma.warehouse.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new WarehousesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const err = await service.findAll().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.warehouse.findMany).not.toHaveBeenCalled();
  });

  it('enabled: writes stay on Prisma, expanded reads flip; remove inherits flipped existence check', async () => {
    const prisma = makePrisma();
    prisma.warehouse.findFirst.mockResolvedValue(null);
    const { database, withTenant } = makeDatabase([
      [rawBin], [], [rawWarehouse], [rawBin],
    ]);
    const service = new WarehousesService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await inTenant(() =>
      service.create({ name: 'Overflow', slug: 'overflow' } as never),
    );
    expect(prisma.warehouse.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();

    // Packet14-E expansion: bin/hierarchy reads flip to Drizzle.
    await inTenant(() => service.findAllBins('wh-1'));
    expect(prisma.binLocation.findMany).not.toHaveBeenCalled();
    await inTenant(() => service.listZones('wh-1'));
    expect(prisma.zone.findMany).not.toHaveBeenCalled();
    // hierarchy reads still withTenant; pipelined alias not used there
    expect(withTenant).not.toHaveBeenCalled();

    await expect(inTenant(() => service.remove('wh-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).toHaveBeenCalledTimes(2);
    expect(prisma.warehouse.delete).toHaveBeenCalledWith({
      where: { id: 'wh-1' },
    });
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    function prismaStubModule(prisma: ReturnType<typeof makePrisma>) {
      // PrismaModule is @Global in the real app; mirror that here.
      @Global()
      @Module({
        providers: [{ provide: PrismaService, useValue: prisma }],
        exports: [PrismaService],
      })
      class PrismaStubModule {}
      return PrismaStubModule;
    }

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_WAREHOUSES_READS;
      const prisma = makePrisma();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), WarehousesModule],
      }).compile();
      try {
        const service = moduleRef.get(WarehousesService);
        await expect(service.findOne('wh-1')).resolves.toEqual({
          id: 'prisma-row',
        });
        expect(prisma.warehouse.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([
        [rawWarehouse],
        [rawBin],
      ]);
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), WarehousesModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(WarehousesService);
        await expect(inTenant(() => service.findOne('wh-1'))).resolves.toEqual(
          { ...rawWarehouse, binLocations: [rawBin] },
        );
        expect(withTenant).toHaveBeenCalledTimes(2);
        expect(prisma.warehouse.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
