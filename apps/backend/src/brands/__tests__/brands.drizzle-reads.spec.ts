import {
  ConflictException,
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { PrismaService } from '../../prisma/prisma.service';
import { BrandsModule } from '../brands.module';
import { brand } from '../../database/schema/brand';
import { DATABASE_SERVICE } from '../../database/database.module';
import { CLOSURE_FLAGS, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { BrandsService } from '../brands.service';
import { mapBrandRow } from '../brands-drizzle.repository';

/**
 * Dual-path read tests (T2-prep, designations pattern). Selection goes
 * through the closure-flag system only ('brands.reads'); these tests
 * build a real ClosureFlagsService from env objects so the matrix
 * below is the production selection logic, not a stub of it.
 *
 * 'brands.reads' is registered in the shipped registry; enabled-path
 * tests pass an injected registry containing the key, while the
 * default-off tests use the real shipped registry and prove
 * fail-to-Prisma. Fakes only for Prisma/DatabaseService: these prove
 * flag selection, SQL/parameter shape and row mapping logic — they
 * are NOT golden/equivalence proof against a real DB (DEC-22), which
 * must pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

/** Raw tx.query row: productsCount is count(*)::text on the wire. */
const rawRow = {
  tenantId: TENANT_ID,
  id: 'brand-1',
  name: 'Acme',
  slug: 'acme',
  logo: null,
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  productsCount: '3',
};

/** Exact Prisma shape: scalar fields in model order, then _count. */
const expectedRow = {
  tenantId: TENANT_ID,
  id: 'brand-1',
  name: 'Acme',
  slug: 'acme',
  logo: null,
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  _count: { products: 3 },
};

function makePrisma() {
  return {
    brand: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
  };
}

/** Fake DatabaseService: records withTenant args, serves canned rows. */
function makeDatabase(rows: Record<string, unknown>[] = [rawRow]) {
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

/** Injected registry containing the key (also in the shipped registry). */
const REGISTERED = {
  'brands.reads': {
    owner: 'drizzle-migration',
    description:
      'Brands module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the brands Prisma read path at L3.',
  },
  // packet17-D: known but never enabled here — writes stay Prisma.
  'brands.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry (writes closure, off)',
    expiry: 'test',
  },
  // packet66-B: known but never enabled here — slug gates stay Prisma.
  'brands.slug-existence': {
    owner: 'drizzle-migration',
    description: 'test registry entry (slug-existence closure, off)',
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

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'brands.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('brand schema matches the live table', () => {
  it('table and column names are exact (baseline migration)', () => {
    const config = getTableConfig(brand);
    expect(config.name).toBe('Brand');
    expect(config.columns.map((c) => c.name)).toEqual([
      'tenant_id',
      'id',
      'name',
      'slug',
      'logo',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(config.columns.map((c) => c.notNull)).toEqual([
      true,
      true,
      true,
      true,
      false,
      true,
      true,
      true,
    ]);
  });
});

describe('mapBrandRow', () => {
  it('returns the Prisma shape: tenantId naming, key order, Date objects, null logo', () => {
    const mapped = mapBrandRow({ ...rawRow });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'logo',
      'isActive',
      'createdAt',
      'updatedAt',
    ]);
    expect(mapped.logo).toBeNull();
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.updatedAt).toBeInstanceOf(Date);
  });

  it('normalises string timestamps to Date', () => {
    const mapped = mapBrandRow({
      ...rawRow,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
  });
});

describe('BrandsService closure-flag read selection', () => {
  it('registered key (real shipped registry), default off: fails to Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const flags = new ClosureFlagsService({
      env: {} as NodeJS.ProcessEnv,
      auditLog: () => {},
      warnLog: () => {},
    });
    const service = new BrandsService(
      prisma as never,
      database as never,
      flags,
    );
    await expect(inTenant(() => service.findAll())).resolves.toEqual([
      { id: 'prisma-row' },
    ]);
    await expect(inTenant(() => service.findOne('brand-1'))).resolves.toEqual({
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
    const service = new BrandsService(
      prisma as never,
      database as never,
      flags,
    );
    await expect(inTenant(() => service.findOne('brand-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(warnings.some((w) => w.includes('brands.reads'))).toBe(false);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('default off: findAll/findOne stay on Prisma with exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BrandsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );

    await expect(service.findAll()).resolves.toEqual([{ id: 'prisma-row' }]);
    expect(prisma.brand.findMany).toHaveBeenCalledWith({
      where: undefined,
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { products: true } } },
    });
    await expect(service.findAll(true)).resolves.toEqual([
      { id: 'prisma-row' },
    ]);
    expect(prisma.brand.findMany).toHaveBeenLastCalledWith({
      where: { isActive: true },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { products: true } } },
    });
    await expect(service.findOne('brand-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BrandsService(prisma as never, database as never);
    await expect(service.findOne('brand-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags and DatabaseService unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = new BrandsService(prisma as never);
    await expect(service.findOne('brand-1')).resolves.toEqual({
      id: 'prisma-row',
    });
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BrandsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURES: 'brands.reads' }),
    );
    await expect(inTenant(() => service.findOne('brand-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: per-closure override alone never enables Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BrandsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURE_BRANDS_READS: 'true' }),
    );
    await expect(inTenant(() => service.findOne('brand-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: findAll runs tenant-scoped pure SQL with _count, bare array shape unchanged', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([rawRow]);
    const service = new BrandsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAll());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('FROM "Brand" b');
    expect(sql).toContain('b.tenant_id AS "tenantId"');
    expect(sql).toContain(`(b."createdAt" AT TIME ZONE 'UTC')`);
    expect(sql).toContain('WHERE b.tenant_id = $1');
    // _count.products: correlated count, tenant predicate inside too.
    expect(sql).toContain('SELECT count(*)::text FROM "Product" p');
    expect(sql).toContain('p.tenant_id = $1 AND p."brandId" = b.id');
    expect(sql).toContain('ORDER BY b."createdAt" DESC, b.id DESC');
    expect(sql).not.toContain('LIMIT');
    expect(sql).not.toContain('b."isActive" =');
    expect(params).toEqual([TENANT_ID]);

    // Exact Prisma shape incl. _count {products:number}; no meta invented.
    expect(result).toEqual([expectedRow]);
    expect(Object.keys(result[0])).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'logo',
      'isActive',
      'createdAt',
      'updatedAt',
      '_count',
    ]);
    expect(typeof result[0]._count.products).toBe('number');
    expect(prisma.brand.findMany).not.toHaveBeenCalled();
  });

  it('list enable + activeOnly: isActive filter is a bound parameter', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = new BrandsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    const result = await inTenant(() => service.findAll(true));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE b.tenant_id = $1 AND b."isActive" = $2');
    expect(params).toEqual([TENANT_ID, true]);
    expect(result).toEqual([expectedRow]);
    expect(prisma.brand.findMany).not.toHaveBeenCalled();
  });

  it('override true (no list entry): findOne returns the mapped row, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([rawRow]);
    const service = new BrandsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURE_BRANDS_READS: 'true',
      }),
    );

    const result = await inTenant(() => service.findOne('brand-1'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE b.tenant_id = $1 AND b.id = $2 LIMIT 1');
    expect(sql).toContain('p.tenant_id = $1 AND p."brandId" = b.id');
    expect(params).toEqual([TENANT_ID, 'brand-1']);
    expect(result).toEqual(expectedRow);
    expect(prisma.brand.findFirst).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BrandsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'brands.reads',
        DRIZZLE_CLOSURE_BRANDS_READS: 'false',
      }),
    );
    await expect(inTenant(() => service.findOne('brand-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort match: listed tenant reads via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([rawRow]);
    const service = new BrandsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'brands.reads',
        DRIZZLE_CLOSURE_BRANDS_READS_TENANTS: `${OTHER_TENANT_ID},${TENANT_ID}`,
      }),
    );
    await expect(inTenant(() => service.findOne('brand-1'))).resolves.toEqual(
      expectedRow,
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.brand.findFirst).not.toHaveBeenCalled();
  });

  it('cohort mismatch: unlisted tenant stays on Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BrandsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'brands.reads',
        DRIZZLE_CLOSURE_BRANDS_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await expect(inTenant(() => service.findOne('brand-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort configured but no tenant context: Prisma (membership unproven)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BrandsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'brands.reads',
        DRIZZLE_CLOSURE_BRANDS_READS_TENANTS: TENANT_ID,
      }),
    );
    await expect(service.findOne('brand-1')).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = new BrandsService(
      prisma as never,
      undefined,
      listEnabledFlags(),
    );
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into BrandsModule/,
    );
    await expect(inTenant(() => service.findOne('brand-1'))).rejects.toThrow(
      /not wired into BrandsModule/,
    );
    expect(prisma.brand.findMany).not.toHaveBeenCalled();
    expect(prisma.brand.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findOne missing row throws the identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const service = new BrandsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Brand with ID nope not found',
    );
    expect(prisma.brand.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = new BrandsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('brand-1'))).rejects.toBe(boom);
    expect(prisma.brand.findMany).not.toHaveBeenCalled();
    expect(prisma.brand.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new BrandsService(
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
    expect(prisma.brand.findMany).not.toHaveBeenCalled();
  });

  it('enabled: writes stay on Prisma; remove inherits only the flipped _count check', async () => {
    const prisma = makePrisma();
    prisma.brand.findFirst.mockResolvedValue(null);
    const { database, withTenant } = makeDatabase([
      { ...rawRow, productsCount: '0' },
    ]);
    const service = new BrandsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await inTenant(() => service.create({ name: 'New', slug: 'new' } as never));
    expect(prisma.brand.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();

    await expect(inTenant(() => service.remove('brand-1'))).resolves.toEqual({
      id: 'prisma-row',
    });
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.brand.delete).toHaveBeenCalledWith({
      where: { id: 'brand-1' },
    });
  });

  it('enabled: remove blocked by Drizzle _count.products with identical conflict', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([rawRow]); // productsCount '3'
    const service = new BrandsService(
      prisma as never,
      database as never,
      listEnabledFlags(),
    );

    await expect(inTenant(() => service.remove('brand-1'))).rejects.toThrow(
      ConflictException,
    );
    await expect(inTenant(() => service.remove('brand-1'))).rejects.toThrow(
      'Cannot delete brand "Acme": 3 product(s) are associated with it',
    );
    expect(prisma.brand.delete).not.toHaveBeenCalled();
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
      delete process.env.DRIZZLE_CLOSURE_BRANDS_READS;
      const prisma = makePrisma();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), BrandsModule],
      }).compile();
      try {
        const service = moduleRef.get(BrandsService);
        await expect(service.findOne('brand-1')).resolves.toEqual({
          id: 'prisma-row',
        });
        expect(prisma.brand.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('wired flags + database providers reach the service', async () => {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase([rawRow]);
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), BrandsModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .overrideProvider(CLOSURE_FLAGS)
        .useValue(listEnabledFlags())
        .compile();
      try {
        const service = moduleRef.get(BrandsService);
        await expect(
          inTenant(() => service.findOne('brand-1')),
        ).resolves.toEqual(expectedRow);
        expect(withTenant).toHaveBeenCalledTimes(1);
        expect(prisma.brand.findFirst).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
