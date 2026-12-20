import * as fs from 'node:fs';
import * as path from 'node:path';
import { ClosureFlagsService } from '../../database/flags';
import { DatabaseModule } from '../../database/database.module';
import { ClosureFlagsModule } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  ImportDrizzleRepository,
  mapImportCategoryRow,
  selectImportDrizzleRead,
} from '../import-drizzle.repository';
import { ImportModule } from '../import.module';
import { ImportService } from '../import.service';
import { OrderImportService } from '../order-import.service';

/**
 * Dual-path preload-read tests (packet13-A, tags/orders pattern).
 * Selection goes through the closure-flag system only
 * ('import.reads'); these tests build a real ClosureFlagsService
 * from env objects so the matrix below is the production selection
 * logic, not a stub of it.
 *
 * 'import.reads' is NOT in the shipped registry yet — its registry
 * entry and env pass-throughs land in the coordinator integration
 * packet, which this batch must not touch. Every test therefore
 * passes an injected registry containing the key; there is
 * deliberately no real-shipped-registry test, because until
 * registration the flag service treats the key as unknown
 * (fail-to-Prisma in production, throw in dev/test) and such a test
 * would have to be deleted at integration. Fakes only for
 * Prisma/DatabaseService: these prove flag selection, SQL/parameter
 * shape and row mapping logic — they are NOT golden/equivalence
 * proof against a real DB (DEC-22), which lives in
 * test/golden/packet13a-import.golden.spec.ts.
 *
 * Scope pinned here: ONLY the product-import cache preload (8
 * sites) and order-import batch preload (3 sites) convert. Job
 * execution, per-group reads, stock, money, idempotency and every
 * write stay on Prisma even with the closure enabled.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const REGISTERED = {
  'import.reads': {
    owner: 'drizzle-migration',
    description:
      'Import module preload read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the import Prisma preload read path at L3.',
  },
  'import.ensure-statuses': {
    owner: 'drizzle-migration',
    description: 'test',
    expiry: 'test',
  },
  // Packet29-B owning keys (shipped registry = coordinator).
  'import.product-group': {
    owner: 'test',
    description: 'test',
    expiry: 'test',
  },
  'import.order-create': { owner: 'test', description: 'test', expiry: 'test' },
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
    DRIZZLE_CLOSURES: 'import.reads',
  });
}

function inTenant<T>(fn: () => Promise<T>, tenantId = TENANT_ID): Promise<T> {
  return runWithTenant({ tenantId, slug: 'test' }, fn);
}

const D1 = new Date('2026-12-01T10:00:00.000Z');
const D2 = new Date('2026-12-02T11:30:00.000Z');

/** Canned raw rows keyed by the table each preload query reads. */
function cannedRows(sql: string): Record<string, unknown>[] {
  if (sql.includes('max(c."sortOrder")')) return [{ maxSortOrder: 7 }];
  if (sql.includes('FROM "Category"'))
    return [
      {
        tenantId: TENANT_ID,
        id: 'cat-1',
        name: 'পাঞ্জাবি',
        slug: 'panjabi',
        parentId: null,
        image: null,
        sortOrder: 7,
        showInMenu: true,
        menuSortOrder: 0,
        isActive: true,
        createdAt: D1,
        updatedAt: D2,
        sizeChartId: null,
      },
    ];
  if (sql.includes('FROM "Tag"'))
    return [
      {
        tenantId: TENANT_ID,
        id: 'tag-1',
        name: 'Cotton',
        slug: 'cotton',
        productCount: 3,
        createdAt: D1,
        updatedAt: D2,
      },
    ];
  if (sql.includes('FROM "Brand"'))
    return [
      {
        tenantId: TENANT_ID,
        id: 'brand-1',
        name: 'Brand',
        slug: 'brand',
        logo: null,
        isActive: true,
        createdAt: D1,
        updatedAt: D2,
      },
    ];
  if (sql.includes('FROM "AttributeValue"'))
    return [
      {
        tenantId: TENANT_ID,
        id: 'av-1',
        value: 'M',
        hexCode: null,
        image: null,
        attributeId: 'attr-1',
        sortOrder: 0,
      },
    ];
  if (sql.includes('FROM "Attribute"'))
    return [
      {
        tenantId: TENANT_ID,
        id: 'attr-1',
        name: 'Size',
        swatchFit: null,
        createdAt: D1,
      },
      {
        tenantId: TENANT_ID,
        id: 'attr-2',
        name: 'Empty',
        swatchFit: null,
        createdAt: D1,
      },
    ];
  if (sql.includes('FROM "Media"'))
    return [{ sourceUrl: 'https://x.test/a.jpg', url: '/a.jpg' }];
  if (sql.includes('FROM "ProductVariant"'))
    return sql.includes('"productId"')
      ? [{ id: 'var-1', productId: 'prod-1', sku: 'SKU-1-M' }]
      : [{ id: 'var-1', sku: 'SKU-1-M' }];
  if (sql.includes('FROM "Product"'))
    return sql.includes('"availabilityMode"')
      ? [
          {
            id: 'prod-1',
            sku: 'SKU-1',
            slug: 'prod-1',
            availabilityMode: 'MANAGED_STOCK',
          },
        ]
      : [{ id: 'prod-1', name: 'Prod', sku: 'SKU-1' }];
  if (sql.includes('FROM "User"'))
    return [
      { id: 'user-1', phoneNumber: '+8801000000000', betterAuthUserId: null },
    ];
  throw new Error(`unexpected SQL: ${sql}`);
}

function makeDatabase(
  rowsFor: (sql: string) => Record<string, unknown>[] = cannedRows,
) {
  const query = jest.fn(async (text: string, _params?: unknown[]) =>
    rowsFor(text),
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

describe('ImportDrizzleRepository.preloadProductImport', () => {
  it('one read-only tenant tx, explicit tenant predicate on every query, exact shapes', async () => {
    const { database, withTenant, query } = makeDatabase();
    const repo = new ImportDrizzleRepository(database as never);

    const preload = await repo.preloadProductImport(TENANT_ID);

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    // 8 converted sites, 9 statements (attribute values child query).
    expect(query).toHaveBeenCalledTimes(9);
    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('tenant_id = $1');
      expect(params?.[0]).toBe(TENANT_ID);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
    }
    expect(Object.keys(preload.categories[0])).toEqual([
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
    expect(preload.categories[0].createdAt).toBeInstanceOf(Date);
    expect(preload.tags[0]).toMatchObject({ slug: 'cotton', productCount: 3 });
    expect(preload.brands[0]).toMatchObject({ slug: 'brand' });
    // Values appended after scalars; empty attribute gets [].
    expect(Object.keys(preload.attributes[0])).toEqual([
      'tenantId',
      'id',
      'name',
      'swatchFit',
      'createdAt',
      'values',
    ]);
    expect(preload.attributes[0].values).toHaveLength(1);
    expect(preload.attributes[1].values).toEqual([]);
    expect(preload.mediaItems).toEqual([
      { sourceUrl: 'https://x.test/a.jpg', url: '/a.jpg' },
    ]);
    expect(preload.dbProducts).toEqual([
      {
        id: 'prod-1',
        sku: 'SKU-1',
        slug: 'prod-1',
        availabilityMode: 'MANAGED_STOCK',
      },
    ]);
    expect(preload.dbVariants).toEqual([{ id: 'var-1', sku: 'SKU-1-M' }]);
    expect(preload.maxSortOrderResult).toEqual({ _max: { sortOrder: 7 } });
  });

  it('empty tenant: aggregate null, no attribute-values query', async () => {
    const { database, query } = makeDatabase((sql) =>
      sql.includes('max(c."sortOrder")') ? [{ maxSortOrder: null }] : [],
    );
    const repo = new ImportDrizzleRepository(database as never);

    const preload = await repo.preloadProductImport(TENANT_ID);

    expect(preload.maxSortOrderResult).toEqual({ _max: { sortOrder: null } });
    expect(preload.categories).toEqual([]);
    expect(preload.attributes).toEqual([]);
    expect(query).toHaveBeenCalledTimes(8);
    expect(
      query.mock.calls.some(([sql]) => sql.includes('"AttributeValue"')),
    ).toBe(false);
  });

  it('mapImportCategoryRow normalises string timestamps to Date', () => {
    const mapped = mapImportCategoryRow({
      tenantId: TENANT_ID,
      id: 'cat-1',
      name: 'C',
      slug: 'c',
      parentId: null,
      image: null,
      sortOrder: 0,
      showInMenu: true,
      menuSortOrder: 0,
      isActive: true,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T11:30:00.000Z',
      sizeChartId: null,
    });
    expect(mapped.createdAt).toEqual(D1);
    expect(mapped.updatedAt).toEqual(D2);
  });
});

describe('ImportDrizzleRepository.preloadOrderBatch', () => {
  it('both arms + variants + customers: lower-cased bound arrays, literal %/_ kept', async () => {
    const { database, withTenant, query } = makeDatabase();
    const repo = new ImportDrizzleRepository(database as never);

    const preload = await repo.preloadOrderBatch(
      TENANT_ID,
      ['SKU-1', 'A%B_C'],
      ['Prod'],
      ['+8801000000000'],
    );

    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(query).toHaveBeenCalledTimes(3);
    const [productSql, productParams] = query.mock.calls[0];
    expect(productSql).toContain('lower(p.sku) = ANY($2::text[])');
    expect(productSql).toContain(' OR ');
    expect(productSql).toContain('lower(p.name) = ANY($3::text[])');
    // Wildcard characters travel as literal bound values, never
    // interpolated into SQL text (no ILIKE anywhere).
    expect(productParams).toEqual([TENANT_ID, ['sku-1', 'a%b_c'], ['prod']]);
    expect(productSql).not.toContain('ILIKE');
    const [variantSql, variantParams] = query.mock.calls[1];
    expect(variantSql).toContain('lower(v.sku) = ANY($2::text[])');
    expect(variantParams).toEqual([TENANT_ID, ['sku-1', 'a%b_c']]);
    const [customerSql, customerParams] = query.mock.calls[2];
    expect(customerSql).toContain('u."phoneNumber" = ANY($2::text[])');
    expect(customerParams).toEqual([TENANT_ID, ['+8801000000000']]);
    expect(preload.dbProducts).toEqual([
      { id: 'prod-1', name: 'Prod', sku: 'SKU-1' },
    ]);
    expect(preload.dbVariants).toEqual([
      { id: 'var-1', productId: 'prod-1', sku: 'SKU-1-M' },
    ]);
    expect(preload.dbCustomers).toEqual([
      { id: 'user-1', phoneNumber: '+8801000000000', betterAuthUserId: null },
    ]);
  });

  it('empty lists short-circuit exactly like Prisma: no queries, empty arrays', async () => {
    const { database, query } = makeDatabase();
    const repo = new ImportDrizzleRepository(database as never);

    await expect(
      repo.preloadOrderBatch(TENANT_ID, [], [], []),
    ).resolves.toEqual({ dbProducts: [], dbVariants: [], dbCustomers: [] });
    expect(query).not.toHaveBeenCalled();
  });

  it('name-only arm: no sku arm, no variant query', async () => {
    const { database, query } = makeDatabase();
    const repo = new ImportDrizzleRepository(database as never);

    await repo.preloadOrderBatch(TENANT_ID, [], ['Prod'], []);

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain('lower(p.name) = ANY($2::text[])');
    expect(query.mock.calls[0][0]).not.toContain('lower(p.sku)');
  });
});

describe('selectImportDrizzleRead', () => {
  const { database } = makeDatabase();
  const repo = new ImportDrizzleRepository(database as never);

  it('default off / master off / flags unwired: null (Prisma)', async () => {
    await inTenant(async () => {
      expect(selectImportDrizzleRead(makeFlags({}), repo)).toBeNull();
      expect(
        selectImportDrizzleRead(
          makeFlags({ DRIZZLE_CLOSURES: 'import.reads' }),
          repo,
        ),
      ).toBeNull();
      expect(selectImportDrizzleRead(undefined, repo)).toBeNull();
    });
  });

  it('cohort mismatch or cohort without tenant: null (Prisma)', async () => {
    const flags = makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURE_IMPORT_READS: 'true',
      DRIZZLE_CLOSURE_IMPORT_READS_TENANTS: OTHER_TENANT_ID,
    });
    await inTenant(async () => {
      expect(selectImportDrizzleRead(flags, repo)).toBeNull();
    });
    expect(selectImportDrizzleRead(flags, repo)).toBeNull();
  });

  it('enabled: repository + validated tenant id', async () => {
    await inTenant(async () => {
      expect(selectImportDrizzleRead(enabledFlags(), repo)).toEqual({
        repository: repo,
        tenantId: TENANT_ID,
      });
    });
  });

  it('enabled but database unwired: throws, never silently Prisma', async () => {
    await inTenant(async () => {
      expect(() => selectImportDrizzleRead(enabledFlags(), undefined)).toThrow(
        /not wired into ImportModule/,
      );
    });
  });

  it('enabled without tenant context: fails before any query', () => {
    expect(() => selectImportDrizzleRead(enabledFlags(), repo)).toThrow(
      /Tenant context is required/,
    );
  });
});

/** Orphan-variation CSV: preload runs, group is skipped, no writes. */
const ORPHAN_CSV = [
  'ID,Type,SKU,Name,Parent',
  '2,variation,VAR-1,Var One,id:999',
].join('\n');

function makeImportPrisma() {
  return {
    category: {
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _max: { sortOrder: null } }),
    },
    tag: { findMany: jest.fn().mockResolvedValue([]) },
    brand: { findMany: jest.fn().mockResolvedValue([]) },
    attribute: { findMany: jest.fn().mockResolvedValue([]) },
    media: { findMany: jest.fn().mockResolvedValue([]) },
    product: { findMany: jest.fn().mockResolvedValue([]) },
    productVariant: { findMany: jest.fn().mockResolvedValue([]) },
  };
}

function makeImportService(
  prisma: ReturnType<typeof makeImportPrisma>,
  database: unknown,
  flags: ClosureFlagsService | undefined,
) {
  const cache = { invalidateByPrefix: jest.fn().mockResolvedValue(undefined) };
  return new ImportService(
    prisma as never,
    {} as never,
    cache as never,
    undefined,
    undefined,
    undefined,
    undefined,
    database as never,
    flags,
  );
}

describe('ImportService preload selection', () => {
  it('default off: exact Prisma preload sequence, database untouched', async () => {
    const prisma = makeImportPrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const service = makeImportService(prisma, database, makeFlags({}));

    const result = await inTenant(() => service.importFromCsv(ORPHAN_CSV));

    expect(result.summary.errors).toBe(1);
    expect(result.errors[0].errorType).toBe('ORPHAN_VARIATIONS');
    expect(prisma.category.findMany).toHaveBeenCalledWith({ orderBy: { id: 'asc' } });
    expect(prisma.tag.findMany).toHaveBeenCalledWith({ orderBy: { id: 'asc' } });
    expect(prisma.brand.findMany).toHaveBeenCalledWith({ orderBy: { id: 'asc' } });
    expect(prisma.attribute.findMany).toHaveBeenCalledWith({
      orderBy: { id: 'asc' },
      include: { values: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } },
    });
    expect(prisma.media.findMany).toHaveBeenCalledWith({
      where: { sourceUrl: { not: null } },
      select: { sourceUrl: true, url: true },
      orderBy: { id: 'asc' },
    });
    expect(prisma.product.findMany).toHaveBeenCalledWith({
      select: { id: true, sku: true, slug: true, availabilityMode: true },
      orderBy: { id: 'asc' },
    });
    expect(prisma.productVariant.findMany).toHaveBeenCalledWith({
      select: { id: true, sku: true },
      orderBy: { id: 'asc' },
    });
    expect(prisma.category.aggregate).toHaveBeenCalledWith({
      _max: { sortOrder: true },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: one Drizzle preload tx, Prisma preload untouched, same result', async () => {
    const prisma = makeImportPrisma();
    const { database, withTenant } = makeDatabase((sql) =>
      sql.includes('max(c."sortOrder")') ? [{ maxSortOrder: null }] : [],
    );
    const service = makeImportService(prisma, database, enabledFlags());

    const result = await inTenant(() => service.importFromCsv(ORPHAN_CSV));

    expect(result.summary.errors).toBe(1);
    expect(result.errors[0].errorType).toBe('ORPHAN_VARIATIONS');
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(prisma.category.findMany).not.toHaveBeenCalled();
    expect(prisma.tag.findMany).not.toHaveBeenCalled();
    expect(prisma.brand.findMany).not.toHaveBeenCalled();
    expect(prisma.attribute.findMany).not.toHaveBeenCalled();
    expect(prisma.media.findMany).not.toHaveBeenCalled();
    expect(prisma.product.findMany).not.toHaveBeenCalled();
    expect(prisma.productVariant.findMany).not.toHaveBeenCalled();
    expect(prisma.category.aggregate).not.toHaveBeenCalled();
  });

  it('dry run reads nothing on either path', async () => {
    const prisma = makeImportPrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const service = makeImportService(prisma, database, enabledFlags());

    const result = await inTenant(() =>
      service.importFromCsv(ORPHAN_CSV, { dryRun: true }),
    );

    expect(result.summary.errors).toBe(0);
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.category.findMany).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makeImportPrisma();
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const service = makeImportService(prisma, database, enabledFlags());

    await expect(
      inTenant(() => service.importFromCsv(ORPHAN_CSV)),
    ).rejects.toBe(boom);
    expect(prisma.category.findMany).not.toHaveBeenCalled();
  });
});

const ORDER_STATUSES = [
  'Delivered',
  'Cancelled',
  'Returned',
  'Confirmed',
  'Shipping',
  'Hold',
  'Pending',
].map((name, i) => ({ id: `status-${i}`, name }));

function ordersCsv(count: number): string {
  const lines = ['order_id,order_number,status,billing_phone,line_item_1'];
  for (let i = 1; i <= count; i++) {
    lines.push(
      `${i},${i},pending,+8801000000000,name:Prod|sku:SKU-1|quantity:1|total:100|sub_total:100`,
    );
  }
  return lines.join('\n');
}

function makeOrderPrisma() {
  return {
    orderStatus: {
      findMany: jest.fn().mockResolvedValue(ORDER_STATUSES),
      create: jest.fn(),
    },
    product: { findMany: jest.fn().mockResolvedValue([]) },
    productVariant: { findMany: jest.fn().mockResolvedValue([]) },
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
    // Idempotency: every order already exists -> skipped, no writes.
    order: { findFirst: jest.fn().mockResolvedValue({ id: 'existing' }) },
    $transaction: jest.fn(),
  };
}

function makeOrderService(
  prisma: ReturnType<typeof makeOrderPrisma>,
  database: unknown,
  flags: ClosureFlagsService | undefined,
) {
  return new OrderImportService(
    prisma as never,
    {} as never,
    undefined,
    database as never,
    flags,
  );
}

describe('OrderImportService batch-preload selection', () => {
  it('default off: Prisma preload + ensureStatuses + idempotency, database untouched', async () => {
    const prisma = makeOrderPrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const service = makeOrderService(prisma, database, makeFlags({}));

    const result = await inTenant(() => service.importFromCsv(ordersCsv(1)));

    expect(result.summary.ordersSkipped).toBe(1);
    expect(prisma.orderStatus.findMany).toHaveBeenCalledWith({
      select: { id: true, name: true },
    });
    expect(prisma.product.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.productVariant.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.userProfile.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.order.findFirst).toHaveBeenCalledWith({
      where: { displayId: 'WC-1' },
      select: { id: true },
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle batch preload; ensureStatuses/idempotency/writes stay Prisma', async () => {
    const prisma = makeOrderPrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const service = makeOrderService(prisma, database, enabledFlags());

    const result = await inTenant(() => service.importFromCsv(ordersCsv(1)));

    expect(result.summary.ordersSkipped).toBe(1);
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.product.findMany).not.toHaveBeenCalled();
    expect(prisma.productVariant.findMany).not.toHaveBeenCalled();
    expect(prisma.userProfile.findMany).not.toHaveBeenCalled();
    // Pinned Prisma: status ensure + idempotency check.
    expect(prisma.orderStatus.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.order.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('flag evaluated once per operation across batches', async () => {
    const prisma = makeOrderPrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const flags = enabledFlags();
    const spy = jest.spyOn(flags, 'isClosureEnabled');
    const service = makeOrderService(prisma, database, flags);

    // 51 rows = 2 batches of 50.
    const result = await inTenant(() => service.importFromCsv(ordersCsv(51)));

    expect(result.summary.ordersSkipped).toBe(51);
    // packet28 ensure-statuses + packet29 order-create + preload reads,
    // each evaluated once per operation.
    expect(spy).toHaveBeenCalledTimes(3);
    expect(withTenant).toHaveBeenCalledTimes(2);
  });
});

describe('pinned Prisma surface (source)', () => {
  const read = (rel: string) =>
    fs.readFileSync(path.join(__dirname, rel), 'utf8');

  it('repository writes only ensureStatuses OrderStatus insert (packet28), no raw-unsafe', () => {
    const repo = read('../import-drizzle.repository.ts');
    expect(repo).toMatch(/INSERT INTO "OrderStatus"/);
    expect(repo).not.toMatch(/INSERT INTO "(?!OrderStatus)/);
    expect(repo).not.toMatch(/\b(UPDATE\s+"|DELETE FROM)\b/);
    expect(repo).not.toContain('$queryRawUnsafe');
    expect(repo).not.toContain('sql.raw');
    expect(repo).not.toContain('withPlatform');
    expect(repo).not.toContain('withSystemLookup');
  });

  it('job execution / stock / money / writes stay on the pinned Drizzle client in both services', () => {
    const product = read('../import.service.ts');
    for (const pinned of [
      'this.pinnedClient().systemSetting.findFirst',
      'this.pinnedClient().warehouse.findFirst',
      'this.pinnedClient().physicalInventory.findFirst',
      'this.pinnedClient().product.create',
      'this.pinnedClient().product.update',
      'this.pinnedClient().product.delete',
      'this.pinnedClient().productVariant.create',
      'this.pinnedClient().productVariant.update',
      'this.pinnedClient().category.create',
      'this.pinnedClient().tag.create',
      'this.pinnedClient().brand.upsert',
      'this.pinnedClient().attribute.create',
      'this.pinnedClient().attributeValue.create',
    ]) {
      expect(product).toContain(pinned);
    }
    const order = read('../order-import.service.ts');
    for (const pinned of [
      'this.pinnedClient().product.findMany',
      'this.pinnedClient().order.findFirst',
      'this.pinnedClient().$transaction',
      'tx.order.create',
      'tx.orderItem.createMany',
    ]) {
      expect(order).toContain(pinned);
    }
  });

  it('module imports DatabaseModule + ClosureFlagsModule', () => {
    const imports = Reflect.getMetadata('imports', ImportModule) as unknown[];
    expect(imports).toContain(DatabaseModule);
    expect(imports).toContain(ClosureFlagsModule);
  });
});
