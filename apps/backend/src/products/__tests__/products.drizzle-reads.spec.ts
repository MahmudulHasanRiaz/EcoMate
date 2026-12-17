import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ProductsService } from '../products.service';
import {
  escapeLikePattern,
  mapProductRow,
  mapVariantRow,
  toPrismaDecimal,
} from '../products-drizzle.repository';

/**
 * Dual-path read tests (packet9 batch C, customers pattern).
 * Selection goes through the closure-flag system only
 * ('products.reads'); these tests build a real
 * ClosureFlagsService from env objects so the matrix below is
 * the production selection logic, not a stub.
 *
 * Scope under test: findAll, findAllCursor, findBySlug,
 * findOne, resolveCategorySlug, getCategoryWithDescendants,
 * checkSlug/SkuAvailability and the physical-inventory sums
 * behind availableStock flip. Every write (asserted via
 * update's existence check) and media-derivative enrichment
 * stay on Prisma even with the closure enabled.
 *
 * 'products.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the packet9
 * integration packet, which this batch must not touch. Every
 * test therefore passes an injected registry containing the
 * key; there is deliberately no real-shipped-registry test.
 * Fakes only for Prisma/DatabaseService/cache/media-resolver:
 * these prove flag selection, SQL/parameter shape and row
 * shape logic — they are NOT golden/equivalence proof against
 * a real DB (DEC-22); that lives in
 * test/golden/packet9-products.golden.spec.ts and must pass
 * before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');
const UPDATED = new Date('2026-12-02T11:30:00.000Z');

/** Raw tx.query product row: Decimals as ::text strings. */
const rawProductRow = {
  tenantId: TENANT_ID,
  id: 'prod-1',
  name: 'পাঞ্জাবি 100%_\\',
  slug: 'panjabi-1',
  type: 'variable',
  description: '<p>desc</p>',
  shortDesc: null,
  basePrice: '1500.50',
  salePrice: '1200.00',
  effectivePrice: '999.90',
  sku: null,
  managedStockQuantity: 0,
  lowStockQty: null,
  weightGram: 400,
  customizations: null,
  availabilityMode: 'MANAGED_STOCK',
  standardCost: '700.25',
  categoryId: 'cat-1',
  tags: ['eid'],
  images: ['https://cdn.example.com/a.jpg'],
  seoMeta: { title: 'Panjabi' },
  isFeatured: true,
  isActive: true,
  status: 'active',
  manageStock: true,
  syncManagedStock: false,
  createdAt: CREATED,
  updatedAt: UPDATED,
  brandId: 'brand-1',
  reservedStock: 2,
  warehouseId: 'wh-1',
  defaultBinLocationId: null,
  sizeChartId: null,
  videoUrl: null,
  detailRows: null,
  descriptionSections: null,
  brand__tenantId: TENANT_ID,
  brand__id: 'brand-1',
  brand__name: 'Brand One',
  brand__slug: 'brand-one',
  brand__logo: null,
  brand__isActive: true,
  brand__createdAt: CREATED,
  brand__updatedAt: UPDATED,
  cat__id: 'cat-1',
  cat__name: 'Panjabi',
  cat__slug: 'panjabi',
};

const rawVariantRow = {
  tenantId: TENANT_ID,
  id: 'var-1',
  productId: 'prod-1',
  sku: 'SKU-BLACK-L',
  sortOrder: 1,
  price: '1100.00',
  salePrice: null,
  managedStockQuantity: 10,
  standardCost: null,
  image: null,
  images: null,
  isActive: true,
  createdAt: CREATED,
  updatedAt: UPDATED,
  reservedStock: 3,
  warehouseId: null,
  binLocationId: null,
};

const rawPcRow = {
  tenantId: TENANT_ID,
  productId: 'prod-1',
  categoryId: 'cat-1',
  cat__id: 'cat-1',
  cat__name: 'Panjabi',
  cat__slug: 'panjabi',
};

const rawAvRow = {
  tenantId: TENANT_ID,
  id: 'pvav-1',
  variantId: 'var-1',
  attributeValueId: 'av-1',
  av__tenantId: TENANT_ID,
  av__id: 'av-1',
  av__value: 'Black',
  av__hexCode: '#000000',
  av__image: null,
  av__attributeId: 'attr-1',
  av__sortOrder: 0,
  a__tenantId: TENANT_ID,
  a__id: 'attr-1',
  a__name: 'Color',
  a__swatchFit: null,
  a__createdAt: CREATED,
};

function makePrisma() {
  return {
    product: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'prisma-prod',
          name: 'Prisma Row',
          slug: 'prisma-row',
          type: 'simple',
          availabilityMode: 'ALWAYS_IN_STOCK',
          managedStockQuantity: 0,
          reservedStock: 0,
          variants: [],
          createdAt: CREATED,
        },
      ]),
      count: jest.fn().mockResolvedValue(41),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    productVariant: { findFirst: jest.fn().mockResolvedValue(null) },
    category: {
      findFirst: jest.fn().mockResolvedValue({ id: 'cat-prisma' }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    physicalInventory: { groupBy: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
}

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_text: string, _params?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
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

const REGISTERED = {
  'products.reads': {
    owner: 'drizzle-migration',
    description:
      'Products module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the products Prisma read path at L3.',
  },
  'products.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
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

function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'products.reads',
  });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
  cache: unknown = {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
  },
): ProductsService {
  return new ProductsService(
    prisma as never,
    {} as never, // media
    cache as never,
    {} as never, // stockRouter
    { resolve: jest.fn().mockResolvedValue({}) } as never,
    {} as never, // stockService
    {} as never, // customization
    undefined,
    undefined,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

/** Standard list response queue: data, count, pc, variants, av, sums. */
function listResponses() {
  return [
    [{ ...rawProductRow }],
    [{ total: '41' }],
    [{ ...rawPcRow }],
    [{ ...rawVariantRow }],
    [{ ...rawAvRow }],
    [
      {
        productId: 'prod-1',
        variantId: 'var-1',
        quantity: '20',
        reservedQuantity: '5',
      },
    ],
  ];
}

describe('Row mapping (exact shape, Decimal exact, no widening)', () => {
  it('mapProductRow: key order, Decimal JSON, nulls, date normalise', () => {
    const mapped = mapProductRow({
      ...rawProductRow,
      createdAt: CREATED.toISOString(),
    });
    expect(Object.keys(mapped)).toEqual([
      'tenantId',
      'id',
      'name',
      'slug',
      'type',
      'description',
      'shortDesc',
      'basePrice',
      'salePrice',
      'effectivePrice',
      'sku',
      'managedStockQuantity',
      'lowStockQty',
      'weightGram',
      'customizations',
      'availabilityMode',
      'standardCost',
      'categoryId',
      'tags',
      'images',
      'seoMeta',
      'isFeatured',
      'isActive',
      'status',
      'manageStock',
      'syncManagedStock',
      'createdAt',
      'updatedAt',
      'brandId',
      'reservedStock',
      'warehouseId',
      'defaultBinLocationId',
      'sizeChartId',
      'videoUrl',
      'detailRows',
      'descriptionSections',
    ]);
    // Prisma serialises Decimal("1500.50") as "1500.5" in JSON.
    expect(mapped.basePrice).toBeInstanceOf(Prisma.Decimal);
    expect(JSON.stringify(mapped.basePrice)).toBe('"1500.5"');
    expect(JSON.stringify(mapped.salePrice)).toBe('"1200"');
    expect(mapped.shortDesc).toBeNull();
    expect(mapped.createdAt).toEqual(CREATED);
    // No include keys leak into the scalar shape.
    expect(mapped).not.toHaveProperty('brand');
    expect(mapped).not.toHaveProperty('brand__id');
  });

  it('mapVariantRow: nullable Decimals stay null, never Decimal(0)', () => {
    const mapped = mapVariantRow({ ...rawVariantRow });
    expect(JSON.stringify(mapped.price)).toBe('"1100"');
    expect(mapped.salePrice).toBeNull();
    expect(mapped.standardCost).toBeNull();
    expect(mapped.managedStockQuantity).toBe(10);
  });

  it('toPrismaDecimal refuses non-string money (float guard)', () => {
    expect(() => toPrismaDecimal(10.5)).toThrow(/non-string/);
    expect(toPrismaDecimal('10.50').toString()).toBe('10.5');
  });

  it('escapeLikePattern escapes %, _ and backslash literally', () => {
    expect(escapeLikePattern('100%_\\')).toBe('100\\%\\_\\\\');
    expect(escapeLikePattern('plain')).toBe('plain');
  });
});

describe('Flag selection (fail-to-Prisma matrix)', () => {
  it('flag off: findAll serves Prisma, database never touched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(listResponses());
    const svc = makeService(prisma, database, makeFlags({}));
    const result = await inTenant(() => svc.findAll({ page: 1, perPage: 24 }));
    expect(prisma.product.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
    expect(result.meta).toEqual({
      total: 41,
      page: 1,
      perPage: 24,
      totalPages: 2,
      nextCursor: expect.any(String),
      hasMore: true,
    });
  });

  it('master off: closure listed but Prisma serves', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(listResponses());
    const svc = makeService(
      prisma,
      database,
      makeFlags({ DRIZZLE_CLOSURES: 'products.reads' }),
    );
    await inTenant(() => svc.findAll({}));
    expect(prisma.product.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort mismatch: Prisma serves; cohort match: Drizzle serves', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(listResponses());
    const cohortFlags = makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'products.reads',
      DRIZZLE_CLOSURE_PRODUCTS_READS_TENANTS: OTHER_TENANT_ID,
    });
    const svc = makeService(prisma, database, cohortFlags);
    await inTenant(() => svc.findAll({}));
    expect(prisma.product.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();

    const prisma2 = makePrisma();
    const db2 = makeDatabase(listResponses());
    const svc2 = makeService(prisma2, db2.database, enabledFlags());
    await inTenant(() => svc2.findAll({}));
    expect(prisma2.product.findMany).not.toHaveBeenCalled();
    expect(db2.withTenant).toHaveBeenCalled();
    expect(db2.withTenant.mock.calls[0][0]).toBe(TENANT_ID);
    expect(db2.withTenant.mock.calls[0][2]).toEqual({
      accessMode: 'read-only',
      operationClass: 'read',
    });
  });

  it('enabled but DatabaseService unwired: throws, never silent Prisma', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma, undefined, enabledFlags());
    await expect(inTenant(() => svc.findAll({}))).rejects.toThrow(
      /not wired into ProductsModule/,
    );
    expect(prisma.product.findMany).not.toHaveBeenCalled();
  });

  it('write exclusion: update existence check stays Prisma flag-on', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(listResponses());
    const svc = makeService(prisma, database, enabledFlags());
    await expect(
      inTenant(() => svc.update('prod-1', {} as never)),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.product.findFirst).toHaveBeenCalledWith({
      where: { id: 'prod-1' },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });
});

describe('findAll Drizzle path', () => {
  it('list shape/meta, tenant predicate, children attach, stock enrich, public strip', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase(listResponses());
    const svc = makeService(prisma, database, enabledFlags());
    const result = await inTenant(() =>
      svc.findAll({ page: 2, perPage: 10, search: '100%_\\' }),
    );

    expect(result.meta).toEqual({
      total: 41,
      page: 2,
      perPage: 10,
      totalPages: 5,
      nextCursor: expect.any(String),
      hasMore: true,
    });
    const [row] = result.data as any[];
    expect(row.brand).toEqual({
      tenantId: TENANT_ID,
      id: 'brand-1',
      name: 'Brand One',
      slug: 'brand-one',
      logo: null,
      isActive: true,
      createdAt: CREATED,
      updatedAt: UPDATED,
    });
    expect(row.category).toEqual({
      id: 'cat-1',
      name: 'Panjabi',
      slug: 'panjabi',
    });
    expect(row.productCategories).toEqual([
      {
        tenantId: TENANT_ID,
        productId: 'prod-1',
        categoryId: 'cat-1',
        category: { id: 'cat-1', name: 'Panjabi', slug: 'panjabi' },
      },
    ]);
    // List attributeValues: select shape only, no PVAV scalars.
    expect(row.variants[0].attributeValues).toEqual([
      {
        attributeValue: {
          id: 'av-1',
          value: 'Black',
          attribute: { id: 'attr-1', name: 'Color' },
        },
      },
    ]);
    // MANAGED_STOCK variable: active variant 10 - 3 reserved.
    expect(row.availableStock).toBe(7);
    expect(row.variants[0].availableStock).toBe(7);
    // Public strip (no isStaff): internal fields gone.
    expect(row).not.toHaveProperty('standardCost');
    expect(row).not.toHaveProperty('reservedStock');
    expect(row.variants[0]).not.toHaveProperty('standardCost');

    const sql = query.mock.calls.map((c) => c[0] as string);
    // data, count, pc, variants, av, physical sums
    expect(sql).toHaveLength(6);
    expect(sql[0]).toContain('p.tenant_id = $1');
    expect(sql[0]).toContain('ILIKE $2');
    expect(sql[0]).toContain('"ProductVariantAttributeValue"');
    expect(sql[0]).toContain('p.status <> $3');
    expect(sql[0]).toContain('ORDER BY p."createdAt" DESC');
    expect(sql[1]).toContain('count(*)::text');
    expect(sql[5]).toContain('"PhysicalInventory"');
    expect(sql[5]).toContain('GROUP BY');
    // Search needle escaped, bound — never interpolated.
    expect(query.mock.calls[0][1]).toEqual([
      TENANT_ID,
      '%100\\%\\_\\\\%',
      'draft',
      10,
      10,
    ]);
    expect(prisma.product.findMany).not.toHaveBeenCalled();
    expect(prisma.physicalInventory.groupBy).not.toHaveBeenCalled();
  });

  it('all filters: category descendants, tag/brand slug, price, hasStock, popularity', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [{ id: 'cat-2' }], // descendants level 1
      [], // descendants level 2
      [{ ...rawProductRow }],
      [{ total: '1' }],
      [],
      [],
      [],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const result = await inTenant(() =>
      svc.findAll(
        {
          categoryId: 'cat-1',
          tagSlug: 'Eid_2026',
          brandSlug: 'Brand-One',
          minPrice: 100.5,
          maxPrice: 2000,
          hasStock: true,
          type: 'variable',
          isActive: true,
          sort: 'popularity',
          order: 'asc',
        },
        { isStaff: true },
      ),
    );
    expect(result.meta.total).toBe(1);
    const sql = query.mock.calls.map((c) => c[0] as string);
    expect(sql[0]).toContain('"parentId" = ANY($2::text[])');
    const dataSql = sql[2];
    expect(dataSql).toContain('p."categoryId" = ANY(');
    expect(dataSql).toContain('"ProductCategory" pc');
    expect(dataSql).toContain('"ProductTag" pt');
    expect(dataSql).toContain('t.slug ILIKE');
    expect(dataSql).toContain('b.slug ILIKE');
    expect(dataSql).toContain('::numeric');
    expect(dataSql).toContain("'ALWAYS_IN_STOCK'");
    expect(dataSql).toContain("'INVENTORY_CONTROLLED'");
    expect(dataSql).toContain('p.stock - p."reservedStock" > 0');
    expect(dataSql).toContain('(SELECT count(*) FROM "OrderItem" oi');
    expect(dataSql).toContain('ASC NULLS LAST, p.id DESC');
    const params = query.mock.calls[2][1] as unknown[];
    expect(params).toContain('100.5'); // exact decimal string bind
    expect(params).toContain('2000');
    expect(params).toContain('Eid\\_2026'); // escaped exact slug
    expect(params[0]).toBe(TENANT_ID);
    // Staff keeps internal fields.
    expect((result.data as any[])[0].standardCost).toBeInstanceOf(
      Prisma.Decimal,
    );
  });

  it('price sort + invalid sort/order normalisation shared', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase(listResponses());
    const svc = makeService(prisma, database, enabledFlags());
    const queryObj: any = { sort: 'price', order: 'asc' };
    const result = await inTenant(() => svc.findAll(queryObj));
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain(
      'ORDER BY p."effectivePrice" ASC NULLS LAST, p.id ASC',
    );
    expect(result.meta.nextCursor).toBe('2'); // sorted: page-number cursor

    const db2 = makeDatabase(listResponses());
    const svc2 = makeService(makePrisma(), db2.database, enabledFlags());
    const bad: any = { sort: 'evil; DROP', order: 'sideways' };
    await inTenant(() => svc2.findAll(bad));
    expect(bad.sort).toBeUndefined();
    expect(bad.order).toBeUndefined();
    expect(db2.query.mock.calls[0][0]).toContain('ORDER BY p."createdAt" DESC');
  });

  it('empty page: no child queries, sums skipped, meta exact', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[], [{ total: '0' }]]);
    const svc = makeService(prisma, database, enabledFlags());
    const result = await inTenant(() => svc.findAll({}));
    expect(result.data).toEqual([]);
    expect(result.meta).toEqual({
      total: 0,
      page: 1,
      perPage: 24,
      totalPages: 0,
      nextCursor: null,
      hasMore: false,
    });
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe('findAllCursor Drizzle path', () => {
  it('createdAt keyset: cursor filter, count without cursor, nextCursor', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase(listResponses());
    const svc = makeService(prisma, database, enabledFlags());
    const cursor = Buffer.from(
      `${CREATED.toISOString()}|prod-9`,
      'utf8',
    ).toString('base64url');
    const result = await inTenant(() =>
      svc.findAllCursor({ cursor, perPage: 1 }),
    );
    const sql = query.mock.calls.map((c) => c[0] as string);
    expect(sql[0]).toContain('p."createdAt" < ($3::timestamptz');
    expect(sql[0]).toContain('AND p.id < $4');
    expect(query.mock.calls[0][1]).toEqual([
      TENANT_ID,
      'draft',
      CREATED.toISOString(),
      'prod-9',
      1,
    ]);
    // Count params carry no cursor binds.
    expect(query.mock.calls[1][1]).toEqual([TENANT_ID, 'draft']);
    expect(result.meta).toEqual({
      total: 41,
      perPage: 1,
      nextCursor: expect.any(String),
      hasMore: true,
    });
    const decoded = Buffer.from(
      result.meta.nextCursor as string,
      'base64url',
    ).toString('utf8');
    expect(decoded).toBe(`${CREATED.toISOString()}|prod-1`);
  });

  it('price keyset + category slug resolved in-tx', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [{ id: 'cat-1' }], // slug resolve
      [], // descendants
      [{ ...rawProductRow }],
      [{ total: '1' }],
      [{ ...rawPcRow }],
      [{ ...rawVariantRow }],
      [{ ...rawAvRow }],
      [],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const cursor = Buffer.from('999.9|prod-0', 'utf8').toString('base64url');
    const result = await inTenant(() =>
      svc.findAllCursor({
        cursor,
        perPage: 1,
        category: 'panjabi',
        sort: 'price',
        order: 'asc',
      }),
    );
    const sql = query.mock.calls.map((c) => c[0] as string);
    expect(sql[0]).toContain('c.slug = $2');
    expect(sql[2]).toContain('p."effectivePrice" > $');
    expect(sql[2]).toContain('::numeric');
    expect(sql[2]).toContain('ORDER BY p."effectivePrice" ASC');
    expect(result.meta.hasMore).toBe(true);
    const decoded = Buffer.from(
      result.meta.nextCursor as string,
      'base64url',
    ).toString('utf8');
    expect(decoded).toBe('999.9|prod-1');
  });

  it('undecodable cursor: no cursor filter, first page', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase(listResponses());
    const svc = makeService(prisma, database, enabledFlags());
    await inTenant(() => svc.findAllCursor({ cursor: '!!!' }));
    expect(query.mock.calls[0][0]).not.toContain('timestamptz');
  });
});

describe('findBySlug / findOne Drizzle path', () => {
  const slugRow = {
    ...rawProductRow,
    cat__tenantId: TENANT_ID,
    cat__parentId: null,
    cat__image: null,
    cat__sortOrder: 0,
    cat__showInMenu: true,
    cat__menuSortOrder: 0,
    cat__isActive: true,
    cat__createdAt: CREATED,
    cat__updatedAt: UPDATED,
    cat__sizeChartId: null,
    orderItemsCount: '7',
  };

  it('slug detail: full shapes, _count, strip, cache set', async () => {
    const prisma = makePrisma();
    const cache = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
    };
    const { database, query } = makeDatabase([
      [{ ...slugRow }],
      [{ ...rawVariantRow }],
      [{ ...rawAvRow }],
      [
        {
          ...rawPcRow,
          cat__tenantId: TENANT_ID,
          cat__parentId: null,
          cat__image: null,
          cat__sortOrder: 0,
          cat__showInMenu: true,
          cat__menuSortOrder: 0,
          cat__isActive: true,
          cat__createdAt: CREATED,
          cat__updatedAt: UPDATED,
          cat__sizeChartId: null,
        },
      ],
      [], // physical sums
    ]);
    const svc = makeService(prisma, database, enabledFlags(), cache);
    const result: any = await inTenant(() =>
      svc.findBySlug('panjabi-1', { isStaff: true }),
    );
    expect(result._count).toEqual({ orderItems: 7 });
    expect(result.category.tenantId).toBe(TENANT_ID);
    expect(result.variants[0].attributeValues[0].attributeValue).toEqual({
      tenantId: TENANT_ID,
      id: 'av-1',
      value: 'Black',
      hexCode: '#000000',
      image: null,
      attributeId: 'attr-1',
      sortOrder: 0,
      attribute: {
        tenantId: TENANT_ID,
        id: 'attr-1',
        name: 'Color',
        swatchFit: null,
        createdAt: CREATED,
      },
    });
    // Staff payload keeps internal fields + _count (the public
    // strip deletes both, as on the Prisma path).
    expect(result.standardCost).toBeInstanceOf(Prisma.Decimal);
    expect(cache.set).toHaveBeenCalledWith(
      'product:slug:panjabi-1:staff',
      result,
      10_000,
    );
    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain('p.slug = $2');
    expect(sql).toContain('p."isActive" = $3');
    expect(sql).toContain('p.status <> $4');
    expect(query.mock.calls[0][1]).toEqual([
      TENANT_ID,
      'panjabi-1',
      true,
      'draft',
    ]);
    expect(prisma.product.findFirst).not.toHaveBeenCalled();
  });

  it('slug miss: identical 404; cache hit: no DB at all', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([[]]);
    const svc = makeService(prisma, database, enabledFlags());
    await expect(inTenant(() => svc.findBySlug('nope'))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(query).toHaveBeenCalledTimes(1);

    const cachedSvc = makeService(makePrisma(), database, enabledFlags(), {
      get: jest.fn().mockResolvedValue({ id: 'cached' }),
      set: jest.fn(),
    });
    await expect(cachedSvc.findBySlug('panjabi-1')).resolves.toEqual({
      id: 'cached',
    });
    expect(query).toHaveBeenCalledTimes(1); // unchanged
  });

  it('findOne detail: brand select, comboItems, variant order SQL', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase([
      [{ ...slugRow }],
      [
        {
          tenantId: TENANT_ID,
          id: 'ci-1',
          comboId: 'combo-1',
          productId: 'prod-1',
          variantId: null,
          quantity: 2,
          price: '500.00',
          createdAt: CREATED,
          combo__id: 'combo-1',
          combo__name: 'Eid Combo',
          combo__slug: 'eid-combo',
          combo__isActive: true,
        },
      ],
      [{ ...rawPcRow }],
      [{ ...rawVariantRow }],
      [{ ...rawAvRow }],
      [],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const result: any = await inTenant(() => svc.findOne('prod-1'));
    expect(result.brand).toEqual({
      id: 'brand-1',
      name: 'Brand One',
      slug: 'brand-one',
    });
    expect(result.comboItems[0].combo).toEqual({
      id: 'combo-1',
      name: 'Eid Combo',
      slug: 'eid-combo',
      isActive: true,
    });
    expect(JSON.stringify(result.comboItems[0].price)).toBe('"500"');
    const sql = query.mock.calls.map((c) => c[0] as string);
    expect(sql[0]).toContain('p.id = $2');
    expect(sql[3]).toContain('ORDER BY v."sortOrder" ASC, v.id ASC');
    expect(prisma.product.findFirst).not.toHaveBeenCalled();
  });

  it('findOne miss: identical 404, no child queries', async () => {
    const { database, query } = makeDatabase([[]]);
    const svc = makeService(makePrisma(), database, enabledFlags());
    await expect(inTenant(() => svc.findOne('nope'))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('Category + availability reads', () => {
  it('resolveCategorySlug: empty slug no DB; hit/miss flag-on', async () => {
    const { database, query } = makeDatabase([[{ id: 'cat-9' }], []]);
    const svc = makeService(makePrisma(), database, enabledFlags());
    await expect(svc.resolveCategorySlug('')).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
    await expect(
      inTenant(() => svc.resolveCategorySlug('panjabi')),
    ).resolves.toBe('cat-9');
    await expect(
      inTenant(() => svc.resolveCategorySlug('nope')),
    ).resolves.toBeUndefined();
  });

  it('getCategoryWithDescendants: BFS, root kept, cycle-safe', async () => {
    const { database } = makeDatabase([
      [{ id: 'cat-2' }, { id: 'cat-3' }],
      [{ id: 'cat-1' }, { id: 'cat-4' }], // cycle back to root
      [],
    ]);
    const svc = makeService(makePrisma(), database, enabledFlags());
    await expect(
      inTenant(() => svc.getCategoryWithDescendants('cat-1')),
    ).resolves.toEqual(['cat-1', 'cat-2', 'cat-3', 'cat-4']);
  });

  it('checkSlug/Sku flag-on: shapes, excludeId, product-hit short-circuit', async () => {
    const { database, query } = makeDatabase([
      [], // slug free
      [{ id: 'prod-2' }], // sku product hit -> no variant query
      [], // sku product miss
      [{ id: 'var-9' }], // sku variant hit
    ]);
    const svc = makeService(makePrisma(), database, enabledFlags());
    await expect(
      inTenant(() => svc.checkSlugAvailability('new-slug')),
    ).resolves.toEqual({ available: true });
    await expect(
      inTenant(() => svc.checkSkuAvailability('SKU-1', 'prod-1')),
    ).resolves.toEqual({ available: false });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][0]).toContain('p.status <> $3');
    expect(query.mock.calls[1][0]).toContain('p.id <> $4');
    await expect(
      inTenant(() => svc.checkSkuAvailability('SKU-2')),
    ).resolves.toEqual({ available: false });
    expect(query.mock.calls[3][0]).toContain('"ProductVariant"');
  });

  it('checkSlug flag-off stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([[]]);
    const svc = makeService(prisma, database, makeFlags({}));
    await expect(svc.checkSlugAvailability('x')).resolves.toEqual({
      available: true,
    });
    expect(prisma.product.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });
});
