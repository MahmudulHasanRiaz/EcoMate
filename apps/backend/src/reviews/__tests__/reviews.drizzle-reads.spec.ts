import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { PrismaService } from '../../prisma/prisma.service';
import { ReviewsModule } from '../reviews.module';
import { review } from '../../database/schema/review';
import { DATABASE_SERVICE } from '../../database/database.module';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ReviewsService } from '../reviews.service';
import {
  mapAdminReviewRow,
  mapLatestReviewRow,
  mapPublicReviewRow,
} from '../reviews-drizzle.repository';

/**
 * Dual-path read tests (T2-prep, flag-off). 'reviews.reads' is
 * registered in the shipped registry; with default env the real
 * ClosureFlagsService keeps it off and the service fails to Prisma.
 * The enabled path is exercised with a flags stub returning true
 * (cohort/override selection is the flags service's own tested
 * logic). Fakes only for Prisma/DatabaseService:
 * these prove selection, SQL/parameter shape and row mapping — they
 * are NOT golden/equivalence proof against a real DB (DEC-22), which
 * must pass on staging before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const publicRaw = {
  id: 'rev-1',
  productId: 'prod-1',
  customerName: 'Verified Buyer',
  rating: 5,
  text: 'ভালো',
  approved: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
};

const productRaw = {
  product__id: 'prod-1',
  product__name: 'Panjabi',
  product__slug: 'panjabi',
  product__images: ['a.jpg'],
};

const adminRaw = {
  tenantId: TENANT_ID,
  id: 'rev-1',
  productId: 'prod-1',
  customerName: 'Verified Buyer',
  rating: null,
  text: null,
  mobile: '+8801712345678',
  approved: false,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  ...productRaw,
};

function makePrisma() {
  return {
    product: {
      findFirst: jest.fn().mockResolvedValue({ id: 'prod-1' }),
    },
    review: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-row' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn().mockResolvedValue(7),
    },
  };
}

/** Fake DatabaseService: routes canned rows by SQL shape, records calls. */
function makeDatabase(
  handler: (sql: string) => Record<string, unknown>[] = () => [publicRaw],
) {
  const query = jest.fn(async (text: string, _params?: unknown[]) =>
    handler(text),
  );
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

function realFlags(env: Record<string, string> = {}): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
  });
}

/** Enabled stub (cohort/override logic is the flags service's own). */
function enabledFlags() {
  return { isClosureEnabled: jest.fn().mockReturnValue(true) };
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: unknown,
): ReviewsService {
  return new ReviewsService(
    prisma as never,
    undefined,
    database as never,
    flags as never,
  );
}

describe('review schema matches the live table', () => {
  it('table and column names are exact (baseline migration)', () => {
    const config = getTableConfig(review);
    expect(config.name).toBe('reviews');
    expect(config.columns.map((c) => c.name)).toEqual([
      'tenant_id',
      'id',
      'productId',
      'customerName',
      'rating',
      'text',
      'mobile',
      'approved',
      'created_at',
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
    // rating is INTEGER (Prisma Int?), never a Decimal/numeric.
    expect(config.columns.find((c) => c.name === 'rating')?.columnType).toBe(
      'PgInteger',
    );
  });
});

describe('review row mappers', () => {
  it('public: exact select shape/key order, no mobile, no tenantId', () => {
    const mapped = mapPublicReviewRow({ ...publicRaw, mobile: 'x' });
    expect(Object.keys(mapped)).toEqual([
      'id',
      'productId',
      'customerName',
      'rating',
      'text',
      'approved',
      'createdAt',
    ]);
    expect(mapped).toEqual(publicRaw);
    expect(mapped).not.toHaveProperty('mobile');
    expect(mapped.createdAt).toBeInstanceOf(Date);
  });

  it('admin: full Prisma order + nested product, rating null preserved', () => {
    const mapped = mapAdminReviewRow({ ...adminRaw });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'productId',
      'customerName',
      'rating',
      'text',
      'mobile',
      'approved',
      'createdAt',
      'product',
    ]);
    expect(mapped.rating).toBeNull();
    expect(mapped.product).toEqual({
      id: 'prod-1',
      name: 'Panjabi',
      slug: 'panjabi',
      images: ['a.jpg'],
    });
  });

  it('latest: public shape + product, string timestamp normalised', () => {
    const mapped = mapLatestReviewRow({
      ...publicRaw,
      createdAt: '2026-12-01T10:00:00.000Z',
      ...productRaw,
      product__images: null,
    });
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.product.images).toBeNull();
    expect(mapped).not.toHaveProperty('mobile');
  });
});

describe('ReviewsService closure-flag read selection', () => {
  it('registered key, default off: real flags fail to Prisma on all reads', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, realFlags());

    const bySlug = await inTenant(() =>
      service.findByProductSlug('panjabi', 1, 10),
    );
    expect(bySlug.meta).toEqual({
      total: 7,
      page: 1,
      limit: 10,
      totalPages: 1,
    });
    const all = await inTenant(() => service.findAll({ status: 'pending' }));
    expect(all.meta.total).toBe(7);
    await expect(inTenant(() => service.findLatest(6))).resolves.toEqual([
      { id: 'prisma-row' },
    ]);
    expect(prisma.review.findMany).toHaveBeenCalledTimes(3);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags/database unwired: Prisma path still works', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma);
    await expect(service.findLatest(6)).resolves.toEqual([
      { id: 'prisma-row' },
    ]);
  });

  it('enabled: findByProductSlug tenant-scoped SQL, public shape, identical meta, no mobile in SQL', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase((sql) =>
      sql.includes('FROM "Product"')
        ? [{ id: 'prod-1' }]
        : sql.includes('count(*)')
          ? [{ total: '42' }]
          : [publicRaw],
    );
    const service = makeService(prisma, database, enabledFlags());

    const result = await inTenant(() =>
      service.findByProductSlug('panjabi', 2, 10),
    );

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [productSql, productParams] = query.mock.calls[0];
    expect(productSql).toContain('FROM "Product"');
    expect(productSql).toContain('WHERE tenant_id = $1 AND slug = $2');
    expect(productParams).toEqual([TENANT_ID, 'panjabi']);

    const [listSql, listParams] = query.mock.calls[1];
    expect(listSql).toContain('FROM "reviews" r');
    expect(listSql).toContain(`(r.created_at AT TIME ZONE 'UTC')`);
    expect(listSql).toContain(
      'WHERE r.tenant_id = $1 AND r."productId" = $2 AND r.approved = true',
    );
    expect(listSql).toContain('ORDER BY r.created_at DESC, r.id DESC');
    expect(listSql).toContain('LIMIT $3 OFFSET $4');
    expect(listSql).not.toContain('mobile');
    expect(listParams).toEqual([TENANT_ID, 'prod-1', 10, 10]);

    const [countSql, countParams] = query.mock.calls[2];
    expect(countSql).toContain('SELECT count(*)::text AS total');
    expect(countParams).toEqual([TENANT_ID, 'prod-1']);

    expect(result.data).toEqual([publicRaw]);
    expect(result.meta).toEqual({
      total: 42,
      page: 2,
      limit: 10,
      totalPages: 5,
    });
    expect(prisma.product.findFirst).not.toHaveBeenCalled();
    expect(prisma.review.findMany).not.toHaveBeenCalled();
  });

  it('enabled: findByProductSlug missing product throws identical 404', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase(() => []);
    const service = makeService(prisma, database, enabledFlags());
    await expect(
      inTenant(() => service.findByProductSlug('nope')),
    ).rejects.toThrow(NotFoundException);
    await expect(
      inTenant(() => service.findByProductSlug('nope')),
    ).rejects.toThrow('Product not found');
    expect(prisma.product.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: findAll filters bound (approved=false kept), full row + product', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase((sql) =>
      sql.includes('count(*)') ? [{ total: '1' }] : [adminRaw],
    );
    const service = makeService(prisma, database, enabledFlags());

    const result = await inTenant(() =>
      service.findAll({
        status: 'pending',
        productId: 'prod-1',
        page: 1,
        perPage: 10,
      }),
    );

    const [listSql, listParams] = query.mock.calls[0];
    expect(listSql).toContain('r.tenant_id AS "tenantId"');
    expect(listSql).toContain('r.mobile');
    expect(listSql).toContain('JOIN "Product" p');
    expect(listSql).toContain(
      'WHERE r.tenant_id = $1 AND r.approved = $2 AND r."productId" = $3',
    );
    expect(listSql).toContain('LIMIT $4 OFFSET $5');
    expect(listParams).toEqual([TENANT_ID, false, 'prod-1', 10, 0]);
    expect(result.data[0]).toEqual(mapAdminReviewRow({ ...adminRaw }));
    expect(result.meta).toEqual({
      total: 1,
      page: 1,
      perPage: 10,
      totalPages: 1,
    });
    expect(prisma.review.findMany).not.toHaveBeenCalled();
  });

  it('enabled: findAll unknown status = no approved filter (Prisma parity)', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase((sql) =>
      sql.includes('count(*)') ? [{ total: '0' }] : [],
    );
    const service = makeService(prisma, database, enabledFlags());
    const result = await inTenant(() =>
      service.findAll({ status: 'whatever' }),
    );
    const [listSql, listParams] = query.mock.calls[0];
    expect(listSql).toContain('WHERE r.tenant_id = $1 ORDER BY');
    expect(listSql).not.toContain('r.approved =');
    expect(listParams).toEqual([TENANT_ID, 10, 0]);
    expect(result.meta.totalPages).toBe(0);
  });

  it('enabled: findLatest public shape + product, limit clamped, no mobile in SQL', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase(() => [
      { ...publicRaw, ...productRaw },
    ]);
    const service = makeService(prisma, database, enabledFlags());

    const result = await inTenant(() => service.findLatest(100000));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE r.tenant_id = $1 AND r.approved = true');
    expect(sql).toContain('LIMIT $2');
    expect(sql).not.toContain('mobile');
    expect(params).toEqual([TENANT_ID, 100]);
    expect(result).toEqual([
      mapLatestReviewRow({ ...publicRaw, ...productRaw }),
    ]);
    expect(prisma.review.findMany).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = makeService(prisma, undefined, enabledFlags());
    await expect(inTenant(() => service.findLatest())).rejects.toThrow(
      /not wired into ReviewsModule/,
    );
    expect(prisma.review.findMany).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeService(prisma, database, enabledFlags());
    await expect(inTenant(() => service.findAll({}))).rejects.toBe(boom);
    await expect(inTenant(() => service.findLatest())).rejects.toBe(boom);
    expect(prisma.review.findMany).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = makeService(prisma, database, enabledFlags());
    const err = await service.findLatest().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.review.findMany).not.toHaveBeenCalled();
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
      const prisma = makePrisma();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), ReviewsModule],
      }).compile();
      try {
        const service = moduleRef.get(ReviewsService);
        await expect(inTenant(() => service.findLatest(6))).resolves.toEqual([
          { id: 'prisma-row' },
        ]);
        expect(prisma.review.findMany).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });

    it('module wires DATABASE_SERVICE token (override reaches service)', async () => {
      const prisma = makePrisma();
      const { database } = makeDatabase();
      const moduleRef = await Test.createTestingModule({
        imports: [prismaStubModule(prisma), ReviewsModule],
      })
        .overrideProvider(DATABASE_SERVICE)
        .useValue(database)
        .compile();
      try {
        expect(moduleRef.get(DATABASE_SERVICE)).toBe(database);
      } finally {
        await moduleRef.close();
      }
    });
  });
});
