import {
  ForbiddenException,
  Global,
  Module,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheService } from '../../cache/cache.service';
import { MediaService } from '../../media/media.service';
import { MediaResolverService } from '../../media/media-resolver.service';
import { StorageService } from '../../storage/storage.service';
import { CategoriesModule } from '../categories.module';
import { CategoriesService } from '../categories.service';
import { mapCategoryRow } from '../categories-drizzle.repository';
import { category } from '../../database/schema/category';
import { CLOSURE_REGISTRY, ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';

/**
 * Dual-path read flip tests (T2-prep, flag-off). Selection goes
 * through the closure-flag system only ('categories.reads', now
 * registered in the shipped registry); flag-on cases build a real
 * ClosureFlagsService from env objects so the matrix is the
 * production selection logic, not a stub of it. One case pins the
 * shipped-registry override-false state (fail-to-Prisma). Fakes only
 * for Prisma/DatabaseService/cache/media: these prove flag
 * selection, SQL/parameter shape and row mapping logic — they are
 * NOT golden/equivalence proof against a real DB (DEC-22), which
 * must pass on staging (cache bypassed/cleared) before the flag is
 * turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

function rawRow(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT_ID,
    id: 'cat-root',
    name: 'Panjabi',
    slug: 'panjabi',
    parentId: null,
    image: null,
    sortOrder: 1,
    showInMenu: true,
    menuSortOrder: 2,
    isActive: true,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: new Date('2026-12-02T11:30:00.000Z'),
    sizeChartId: null,
    ...overrides,
  };
}

const ROOT = rawRow();
const CHILD = rawRow({
  id: 'cat-child',
  name: 'Premium Panjabi',
  slug: 'premium-panjabi',
  parentId: 'cat-root',
  sortOrder: 1,
});

function makePrisma() {
  return {
    category: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 'prisma-row', image: null }]),
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'prisma-row', slug: 'x', image: null }),
      create: jest.fn(),
      update: jest.fn().mockResolvedValue({ id: 'prisma-row', image: null }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      delete: jest.fn().mockResolvedValue({ id: 'prisma-row' }),
    },
  };
}

type QueryHandler = (
  sql: string,
  params?: unknown[],
) => Record<string, unknown>[];

/** Fake DatabaseService: records withTenant args, serves canned rows. */
function makeDatabase(handler: QueryHandler = () => [ROOT]) {
  const query = jest.fn(async (sql: string, params?: unknown[]) =>
    handler(sql, params),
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

function makeCache() {
  const store = new Map<string, unknown>();
  return {
    store,
    get: jest.fn(async (key: string) => store.get(key)),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    invalidateByPrefix: jest.fn(async () => undefined),
  };
}

const REGISTERED = {
  ...CLOSURE_REGISTRY,
  'categories.reads': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
  // packet17-D: known but never enabled here — writes stay Prisma.
  'categories.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry (writes closure, off)',
    expiry: 'test',
  },
};

function makeFlags(
  env: Record<string, string>,
  registered = true,
): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    ...(registered ? { registry: REGISTERED } : {}),
    auditLog: () => {},
    warnLog: () => {},
  });
}

/** Master on + closure enabled via the DRIZZLE_CLOSURES list. */
function listEnabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'categories.reads',
  });
}

function makeService(options: {
  prisma?: ReturnType<typeof makePrisma>;
  database?: { withTenant: jest.Mock };
  flags?: ClosureFlagsService;
  cache?: ReturnType<typeof makeCache>;
  mediaResolver?: { resolve: jest.Mock };
  media?: Record<string, jest.Mock>;
}) {
  const prisma = options.prisma ?? makePrisma();
  const cache = options.cache ?? makeCache();
  const mediaResolver = options.mediaResolver ?? {
    resolve: jest.fn(async () => ({})),
  };
  const media = options.media ?? {
    syncEntityImages: jest.fn(
      async (_e: string, _id: string, urls: string[]) => urls,
    ),
    detachAll: jest.fn(async () => undefined),
  };
  const service = new CategoriesService(
    prisma as never,
    media as never,
    mediaResolver as never,
    cache as never,
    options.database as never,
    options.flags,
  );
  return { service, prisma, cache, mediaResolver, media };
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('category schema matches the live table', () => {
  it('table and column names are exact (baseline migration)', () => {
    const config = getTableConfig(category);
    expect(config.name).toBe('Category');
    expect(config.columns.map((c) => c.name)).toEqual([
      'tenant_id',
      'id',
      'name',
      'slug',
      'parentId',
      'image',
      'sortOrder',
      'showInMenu',
      'menuSortOrder',
      'isActive',
      'createdAt',
      'updatedAt',
      'sizeChartId',
    ]);
    expect(config.columns.map((c) => c.notNull)).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
  });
});

describe('mapCategoryRow', () => {
  it('returns the Prisma shape: tenantId naming, key order, Date objects', () => {
    const mapped = mapCategoryRow({ ...ROOT });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'parentId',
      'image',
      'sortOrder',
      'showInMenu',
      'menuSortOrder',
      'isActive',
      'createdAt',
      'updatedAt',
      'sizeChartId',
    ]);
    expect(mapped).toEqual(ROOT);
    expect(mapped.createdAt).toBeInstanceOf(Date);
    expect(mapped.parentId).toBeNull();
    expect(mapped.sizeChartId).toBeNull();
  });

  it('normalises string timestamps to Date', () => {
    const mapped = mapCategoryRow({
      ...ROOT,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
    });
    expect(mapped.createdAt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    expect(mapped.updatedAt).toEqual(new Date('2026-12-02T11:30:00.000Z'));
  });
});

describe('CategoriesService closure-flag read selection', () => {
  it('default off: all reads stay on Prisma, database untouched', async () => {
    const { database, withTenant } = makeDatabase();
    const { service, prisma } = makeService({
      database,
      flags: makeFlags({}),
    });

    await service.findAll();
    await service.findOne('cat-root');
    await service.findTree();
    await service.findMenuCategories();
    expect(prisma.category.findMany).toHaveBeenCalledTimes(3);
    expect(prisma.category.findFirst).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma path (fail-to-Prisma), database untouched', async () => {
    const { database, withTenant } = makeDatabase();
    const { service } = makeService({ database });
    await expect(service.findOne('cat-root')).resolves.toMatchObject({
      id: 'prisma-row',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('registered key (shipped registry), override false: fail-to-Prisma', async () => {
    // Shipped registry contains 'categories.reads'; master on but the
    // per-closure override is false, so the service serves Prisma.
    const { database, withTenant } = makeDatabase();
    const { service, prisma } = makeService({
      database,
      flags: makeFlags(
        {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURE_CATEGORIES_READS: 'false',
        },
        false,
      ),
    });
    await expect(
      inTenant(() => service.findOne('cat-root')),
    ).resolves.toMatchObject({ id: 'prisma-row' });
    await inTenant(() => service.findAll());
    expect(prisma.category.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.category.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: list entry alone never enables Drizzle', async () => {
    const { database, withTenant } = makeDatabase();
    const { service } = makeService({
      database,
      flags: makeFlags({ DRIZZLE_CLOSURES: 'categories.reads' }),
    });
    await expect(
      inTenant(() => service.findOne('cat-root')),
    ).resolves.toMatchObject({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('override false beats list entry: Prisma path (rollback lever)', async () => {
    const { database, withTenant } = makeDatabase();
    const { service } = makeService({
      database,
      flags: makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'categories.reads',
        DRIZZLE_CLOSURE_CATEGORIES_READS: 'false',
      }),
    });
    await expect(
      inTenant(() => service.findOne('cat-root')),
    ).resolves.toMatchObject({ id: 'prisma-row' });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('list enable: findAll groups active children + _count, exact shape', async () => {
    const { database, withTenant, query } = makeDatabase((sql) =>
      sql.includes('productCategoriesCount')
        ? [{ ...ROOT, productCategoriesCount: '7' }]
        : [CHILD],
    );
    const { service, prisma, cache } = makeService({
      database,
      flags: listEnabledFlags(),
    });

    const result = await inTenant(() => service.findAll());

    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    const [listSql, listParams] = query.mock.calls[0];
    expect(listSql).toContain('FROM "Category" c');
    expect(listSql).toContain('c.tenant_id AS "tenantId"');
    expect(listSql).toContain(`(c."createdAt" AT TIME ZONE 'UTC')`);
    expect(listSql).toContain('FROM "ProductCategory" pc');
    expect(listSql).toContain('pc.tenant_id = $1 AND pc."categoryId" = c.id');
    expect(listSql).toContain('WHERE c.tenant_id = $1 ORDER BY');
    expect(listSql).toContain('ORDER BY c."sortOrder" ASC, c.id ASC');
    expect(listParams).toEqual([TENANT_ID]);

    const [childSql, childParams] = query.mock.calls[1];
    expect(childSql).toContain('c."parentId" = ANY($2::text[])');
    expect(childSql).toContain('c."isActive" = $3');
    expect(childParams).toEqual([TENANT_ID, ['cat-root'], true]);

    expect(result).toEqual([
      { ...ROOT, children: [CHILD], _count: { productCategories: 7 } },
    ]);
    expect(Object.keys(result[0])).toEqual([
      ...Object.keys(ROOT),
      'children',
      '_count',
    ]);
    expect(typeof result[0]._count.productCategories).toBe('number');
    expect(cache.set).toHaveBeenCalledWith('categories:all', result);
    expect(prisma.category.findMany).not.toHaveBeenCalled();
  });

  it('list enable: findAll isActive=false is bound, not dropped', async () => {
    const { database, query } = makeDatabase(() => []);
    const { service } = makeService({ database, flags: listEnabledFlags() });

    const result = await inTenant(() => service.findAll({ isActive: false }));

    const [listSql, listParams] = query.mock.calls[0];
    expect(listSql).toContain('WHERE c.tenant_id = $1 AND c."isActive" = $2');
    expect(listParams).toEqual([TENANT_ID, false]);
    // No parents -> no children query.
    expect(query).toHaveBeenCalledTimes(1);
    expect(result).toEqual([]);
  });

  it('list enable: menu/tree assemble the self-relation tree, orphans root', async () => {
    const orphan = rawRow({ id: 'cat-orphan', parentId: 'cat-missing' });
    const { database, query } = makeDatabase(() => [ROOT, CHILD, orphan]);
    const { service, prisma, cache } = makeService({
      database,
      flags: listEnabledFlags(),
    });

    const menu = await inTenant(() => service.findMenuCategories());
    const [menuSql, menuParams] = query.mock.calls[0];
    expect(menuSql).toContain('c."showInMenu" = $2');
    expect(menuSql).toContain('c."isActive" = $3');
    expect(menuSql).toContain('ORDER BY c."menuSortOrder" ASC, c.id ASC');
    expect(menuParams).toEqual([TENANT_ID, true, true]);
    expect(menu.map((c: any) => c.id)).toEqual(['cat-root', 'cat-orphan']);
    expect(menu[0].children.map((c: any) => c.id)).toEqual(['cat-child']);
    expect(cache.set).toHaveBeenCalledWith('categories:menu', menu);

    const tree = await inTenant(() => service.findTree());
    const [treeSql, treeParams] = query.mock.calls[1];
    expect(treeSql).toContain('WHERE c.tenant_id = $1 AND c."isActive" = $2');
    expect(treeSql).toContain('ORDER BY c."sortOrder" ASC, c.id ASC');
    expect(treeParams).toEqual([TENANT_ID, true]);
    expect(tree[0].children.map((c: any) => c.id)).toEqual(['cat-child']);
    expect(prisma.category.findMany).not.toHaveBeenCalled();
  });

  it('list enable: findOne returns children (all) + parent + _count, exact shape', async () => {
    const detail = { ...CHILD, productCategoriesCount: '3' };
    const { database, query } = makeDatabase((sql, params) => {
      if (sql.includes('productCategoriesCount')) return [detail];
      if (sql.includes('"parentId" = $2')) return [];
      return [ROOT]; // parent lookup
    });
    const { service, prisma } = makeService({
      database,
      flags: listEnabledFlags(),
    });

    const result: any = await inTenant(() => service.findOne('cat-child'));

    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1');
    expect(params).toEqual([TENANT_ID, 'cat-child']);
    // Children include is unfiltered in Prisma (children: true).
    const [childSql, childParams] = query.mock.calls[1];
    expect(childSql).not.toContain('"isActive" =');
    expect(childParams).toEqual([TENANT_ID, 'cat-child']);
    expect(query.mock.calls[2][1]).toEqual([TENANT_ID, 'cat-root']);

    expect(result).toEqual({
      ...CHILD,
      children: [],
      parent: ROOT,
      _count: { productCategories: 3 },
    });
    expect(Object.keys(result)).toEqual([
      ...Object.keys(CHILD),
      'children',
      'parent',
      '_count',
    ]);
    expect(prisma.category.findFirst).not.toHaveBeenCalled();
  });

  it('list enable: findOne root has parent null and skips the parent query', async () => {
    const { database, query } = makeDatabase((sql) =>
      sql.includes('productCategoriesCount')
        ? [{ ...ROOT, productCategoriesCount: '0' }]
        : [CHILD],
    );
    const { service } = makeService({ database, flags: listEnabledFlags() });

    const result: any = await inTenant(() => service.findOne('cat-root'));
    expect(result.parent).toBeNull();
    expect(result.children).toEqual([CHILD]);
    expect(result._count).toEqual({ productCategories: 0 });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('enabled: findOne missing row throws the identical 404', async () => {
    const { database, query } = makeDatabase(() => []);
    const { service, prisma } = makeService({
      database,
      flags: listEnabledFlags(),
    });

    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(inTenant(() => service.findOne('nope'))).rejects.toThrow(
      'Category not found',
    );
    expect(query).toHaveBeenCalledTimes(2); // one per attempt, no includes
    expect(prisma.category.findFirst).not.toHaveBeenCalled();
  });

  it('enrichment stays outside the DB read: _mediaMeta added after, roots only', async () => {
    const withImage = rawRow({ image: 'https://cdn.example/root.jpg' });
    const { database } = makeDatabase(() => [withImage, CHILD]);
    const mediaResolver = {
      resolve: jest.fn(async () => ({
        'https://cdn.example/root.jpg': { thumb: 't.jpg' },
      })),
    };
    const { service } = makeService({
      database,
      flags: listEnabledFlags(),
      mediaResolver,
    });

    const tree: any[] = await inTenant(() => service.findTree());
    expect(mediaResolver.resolve).toHaveBeenCalledWith([
      'https://cdn.example/root.jpg',
    ]);
    expect(tree[0]._mediaMeta).toEqual({
      'https://cdn.example/root.jpg': { thumb: 't.jpg' },
    });
    expect(tree[0].children[0]._mediaMeta).toBeUndefined();
  });

  it('warm cache serves before path selection (neither DB path touched)', async () => {
    // Documented shadow-pollution surface: cache order is unchanged,
    // so a value cached by Prisma is served after a flip (and vice
    // versa) until 'categories:*' is invalidated. Golden/shadow proof
    // must bypass or clear the cache.
    const { database, withTenant } = makeDatabase();
    const cache = makeCache();
    cache.store.set('categories:tree', [{ id: 'cached' }]);
    const { service, prisma } = makeService({
      database,
      flags: listEnabledFlags(),
      cache,
    });

    await expect(inTenant(() => service.findTree())).resolves.toEqual([
      { id: 'cached' },
    ]);
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.category.findMany).not.toHaveBeenCalled();
  });

  it('cohort match reads via Drizzle; mismatch and no-tenant stay on Prisma', async () => {
    const cohortFlags = (tenants: string) =>
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'categories.reads',
        DRIZZLE_CLOSURE_CATEGORIES_READS_TENANTS: tenants,
      });

    const match = makeDatabase();
    const a = makeService({
      database: match.database,
      flags: cohortFlags(`${OTHER_TENANT_ID},${TENANT_ID}`),
    });
    await inTenant(() => a.service.findOne('cat-root'));
    expect(match.withTenant).toHaveBeenCalledTimes(1);
    expect(a.prisma.category.findFirst).not.toHaveBeenCalled();

    const mismatch = makeDatabase();
    const b = makeService({
      database: mismatch.database,
      flags: cohortFlags(OTHER_TENANT_ID),
    });
    await expect(
      inTenant(() => b.service.findOne('cat-root')),
    ).resolves.toMatchObject({ id: 'prisma-row' });
    expect(mismatch.withTenant).not.toHaveBeenCalled();

    const noTenant = makeDatabase();
    const c = makeService({
      database: noTenant.database,
      flags: cohortFlags(TENANT_ID),
    });
    await expect(c.service.findOne('cat-root')).resolves.toMatchObject({
      id: 'prisma-row',
    });
    expect(noTenant.withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService not wired: throws, no silent Prisma fallback', async () => {
    const { service, prisma } = makeService({ flags: listEnabledFlags() });
    await expect(inTenant(() => service.findAll())).rejects.toThrow(
      /not wired into CategoriesModule/,
    );
    await expect(inTenant(() => service.findOne('cat-root'))).rejects.toThrow(
      /not wired into CategoriesModule/,
    );
    expect(prisma.category.findMany).not.toHaveBeenCalled();
    expect(prisma.category.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const { service, prisma } = makeService({
      database,
      flags: listEnabledFlags(),
    });

    await expect(inTenant(() => service.findAll())).rejects.toBe(boom);
    await expect(inTenant(() => service.findOne('cat-root'))).rejects.toBe(
      boom,
    );
    expect(prisma.category.findMany).not.toHaveBeenCalled();
    expect(prisma.category.findFirst).not.toHaveBeenCalled();
  });

  it('enabled without tenant context: fails before any query', async () => {
    const { database, withTenant } = makeDatabase();
    const { service, prisma } = makeService({
      database,
      flags: listEnabledFlags(),
    });

    const err = await service.findOne('cat-root').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required',
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.category.findFirst).not.toHaveBeenCalled();
  });

  it('writes stay on Prisma even when enabled (incl. pre-check reads)', async () => {
    const { database, withTenant } = makeDatabase();
    const { service, prisma } = makeService({
      database,
      flags: listEnabledFlags(),
    });

    await inTenant(() => service.update('cat-root', { name: 'New' } as never));
    await inTenant(() => service.remove('cat-root'));
    expect(prisma.category.findFirst).toHaveBeenCalledTimes(2);
    expect(prisma.category.update).toHaveBeenCalledTimes(1);
    expect(prisma.category.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.category.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  describe('module wiring', () => {
    const savedEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...savedEnv };
    });

    it('flag-off boot needs no DB URL and reads via Prisma', async () => {
      delete process.env.DATABASE_URL;
      delete process.env.TENANT_DATABASE_URL;
      delete process.env.DRIZZLE_DATABASE_ENABLED;
      delete process.env.DRIZZLE_CLOSURES;
      delete process.env.DRIZZLE_CLOSURE_CATEGORIES_READS;
      const prisma = makePrisma();
      const cache = makeCache();

      // PrismaModule/CacheModule are @Global in the real app.
      @Global()
      @Module({
        providers: [
          { provide: PrismaService, useValue: prisma },
          { provide: CacheService, useValue: cache },
        ],
        exports: [PrismaService, CacheService],
      })
      class GlobalStubsModule {}

      const moduleRef = await Test.createTestingModule({
        imports: [GlobalStubsModule, CategoriesModule],
      })
        .overrideProvider(MediaService)
        .useValue({})
        .overrideProvider(MediaResolverService)
        .useValue({ resolve: jest.fn(async () => ({})) })
        .overrideProvider(StorageService)
        .useValue({})
        .compile();
      try {
        const service = moduleRef.get(CategoriesService);
        await expect(service.findOne('cat-root')).resolves.toMatchObject({
          id: 'prisma-row',
        });
        expect(prisma.category.findFirst).toHaveBeenCalledTimes(1);
      } finally {
        await moduleRef.close();
      }
    });
  });
});
