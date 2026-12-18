import { ImportDrizzleRepository } from '../../src/import/import-drizzle.repository';
import { assertZeroDiff } from './canonical';
import {
  bootPacket10,
  expectRlsPosture,
  TENANT_A,
  TENANT_B,
  W,
  type Packet10Db,
} from './packet10-harness';

/**
 * Golden equivalence + isolation, packet13-A import preload reads
 * ('import.reads'): preloadProductImport (8 Prisma sites) and
 * preloadOrderBatch (3 sites) on real embedded PG. New path =
 * repository on DatabaseService.withTenant (tenant_id = $1 + RLS,
 * read-only). Old-shape = parameterized SQL with the tenant GUC
 * only, no tenant predicate — what Prisma executes under RLS alone
 * (its preload queries carry no tenant filter). Zero diff required;
 * ordering pinned where the repository stabilises Prisma's
 * unspecified order (id ASC; attribute values sortOrder/id).
 *
 * Seeds: two tenants with overlapping slugs/SKUs/phones/sourceUrls,
 * Bangla text, NULL product SKU, NULL media sourceUrl, duplicate
 * sourceUrl, tie-heavy attribute-value sortOrder, an attribute
 * with no values, corrupt cross-tenant attribute-value links both
 * ways, and a literal-% SKU proving insensitive-`in` is equality,
 * not LIKE. A third, empty tenant proves aggregate-null/empty
 * shapes. No Decimal column is selected by this closure.
 * Job execution, stock (warehouse/setting/physical inventory),
 * ensureStatuses, idempotency and all writes stay Prisma — pinned
 * in src/import/__tests__/import.drizzle-reads.spec.ts, not here.
 */

const TABLES = [
  'Category',
  'Tag',
  'Brand',
  'Attribute',
  'AttributeValue',
  'Media',
  'Product',
  'ProductVariant',
  'User',
];

const TENANT_C = '33333333-3333-4333-8333-333333333333';

let h: Packet10Db;
let repo: ImportDrizzleRepository;

async function seedAll(): Promise<void> {
  const cat = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    slug: id,
    parentId: null,
    image: null,
    sortOrder: 0,
    showInMenu: true,
    menuSortOrder: 0,
    isActive: true,
    createdAt: W('2026-02-01'),
    updatedAt: W('2026-02-02'),
    sizeChartId: null,
    ...extra,
  });
  await h.seed(TENANT_A, 'Category', [
    cat('cat-a2', {
      name: 'শিশু',
      slug: 'kids',
      parentId: 'cat-a1',
      sortOrder: 7,
    }),
    cat('cat-a1', { name: 'পাঞ্জাবি', slug: 'panjabi', sortOrder: 3 }),
  ]);
  await h.seed(TENANT_B, 'Category', [
    cat('cat-b1', { name: 'B পাঞ্জাবি', slug: 'panjabi', sortOrder: 99 }),
  ]);

  const tag = (id: string, slug: string) => ({
    id,
    name: slug,
    slug,
    productCount: 1,
    createdAt: W('2026-02-01'),
    updatedAt: W('2026-02-02'),
  });
  await h.seed(TENANT_A, 'Tag', [tag('tag-a1', 'cotton')]);
  await h.seed(TENANT_B, 'Tag', [tag('tag-b1', 'cotton')]);

  const brand = (id: string, slug: string) => ({
    id,
    name: slug,
    slug,
    logo: null,
    isActive: true,
    createdAt: W('2026-02-01'),
    updatedAt: W('2026-02-02'),
  });
  await h.seed(TENANT_A, 'Brand', [brand('brand-a1', 'acme')]);
  await h.seed(TENANT_B, 'Brand', [brand('brand-b1', 'acme')]);

  await h.seed(TENANT_A, 'Attribute', [
    {
      id: 'attr-a1',
      name: 'Size',
      swatchFit: null,
      createdAt: W('2026-02-01'),
    },
    {
      id: 'attr-a2',
      name: 'Empty',
      swatchFit: null,
      createdAt: W('2026-02-01'),
    },
  ]);
  await h.seed(TENANT_B, 'Attribute', [
    {
      id: 'attr-b1',
      name: 'Size',
      swatchFit: null,
      createdAt: W('2026-02-01'),
    },
  ]);
  const av = (
    id: string,
    attributeId: string,
    value: string,
    sortOrder: number,
  ) => ({ id, value, hexCode: null, image: null, attributeId, sortOrder });
  await h.seed(TENANT_A, 'AttributeValue', [
    av('av-a2', 'attr-a1', 'L', 0),
    av('av-a1', 'attr-a1', 'M', 0),
    av('av-a3', 'attr-a1', 'S', 1),
    // Corrupt: A value pointing at B's attribute — never attaches.
    av('av-corrupt-a', 'attr-b1', 'XXL', 0),
  ]);
  await h.seed(TENANT_B, 'AttributeValue', [
    av('av-b1', 'attr-b1', 'M', 0),
    // Corrupt: B value pointing at A's attribute — invisible to A.
    av('av-corrupt-b', 'attr-a1', 'XXXL', 0),
  ]);

  await h.seed(TENANT_A, 'Media', [
    { id: 'm-a1', sourceUrl: 'https://x.test/shared.jpg', url: '/a1.jpg' },
    { id: 'm-a2', sourceUrl: 'https://x.test/shared.jpg', url: '/a2.jpg' },
    { id: 'm-a3', sourceUrl: null, url: '/a3.jpg' },
  ]);
  await h.seed(TENANT_B, 'Media', [
    { id: 'm-b1', sourceUrl: 'https://x.test/shared.jpg', url: '/b1.jpg' },
  ]);

  await h.seed(TENANT_A, 'Product', [
    {
      id: 'prod-a1',
      name: 'পাঞ্জাবি Classic',
      slug: 'panjabi-classic',
      sku: 'SKU-1',
      availabilityMode: 'MANAGED_STOCK',
    },
    {
      id: 'prod-a2',
      name: 'No Sku',
      slug: 'no-sku',
      sku: null,
      availabilityMode: 'INVENTORY_CONTROLLED',
    },
    {
      id: 'prod-a3',
      name: 'Percent',
      slug: 'percent',
      sku: 'A%B',
      availabilityMode: 'ALWAYS_IN_STOCK',
    },
    {
      id: 'prod-a4',
      name: 'Wildcard Trap',
      slug: 'wildcard-trap',
      sku: 'AXB',
      availabilityMode: 'ALWAYS_OUT_OF_STOCK',
    },
  ]);
  await h.seed(TENANT_B, 'Product', [
    {
      id: 'prod-b1',
      name: 'পাঞ্জাবি Classic',
      slug: 'panjabi-classic',
      sku: 'SKU-1',
      availabilityMode: 'MANAGED_STOCK',
    },
  ]);

  await h.seed(TENANT_A, 'ProductVariant', [
    { id: 'var-a1', productId: 'prod-a1', sku: 'SKU-1-M' },
  ]);
  await h.seed(TENANT_B, 'ProductVariant', [
    { id: 'var-b1', productId: 'prod-b1', sku: 'SKU-1-M' },
  ]);

  await h.seed(TENANT_A, 'User', [
    {
      id: 'user-a1',
      phoneNumber: '+8801000000000',
      betterAuthUserId: 'auth-a1',
    },
    { id: 'user-a2', phoneNumber: '+8801999999999', betterAuthUserId: null },
  ]);
  await h.seed(TENANT_B, 'User', [
    {
      id: 'user-b1',
      phoneNumber: '+8801000000000',
      betterAuthUserId: 'auth-b1',
    },
  ]);
}

beforeAll(async () => {
  h = await bootPacket10('packet13a-import-schema.sql', 'packet13a-import');
  repo = new ImportDrizzleRepository(h.db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await h?.stop();
});

describe('packet13-A import preload reads golden', () => {
  it('RLS posture: FORCE + policy on all tables, no-GUC read sees 0', async () => {
    await expectRlsPosture(h, TABLES, 'Category');
  });

  it('preloadProductImport zero-diff vs old-shape (RLS only)', async () => {
    const preload = await repo.preloadProductImport(TENANT_A);

    assertZeroDiff(
      'categories',
      await h.oldQuery(
        TENANT_A,
        `SELECT tenant_id AS "tenantId", id, name, slug, "parentId", image,
                "sortOrder", "showInMenu", "menuSortOrder", "isActive",
                ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
                ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt",
                "sizeChartId"
         FROM "Category" ORDER BY id ASC`,
        [],
      ),
      preload.categories,
    );
    assertZeroDiff(
      'tags',
      await h.oldQuery(
        TENANT_A,
        `SELECT tenant_id AS "tenantId", id, name, slug, "productCount",
                ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
                ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
         FROM "Tag" ORDER BY id ASC`,
        [],
      ),
      preload.tags,
    );
    assertZeroDiff(
      'brands',
      await h.oldQuery(
        TENANT_A,
        `SELECT tenant_id AS "tenantId", id, name, slug, logo, "isActive",
                ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
                ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
         FROM "Brand" ORDER BY id ASC`,
        [],
      ),
      preload.brands,
    );

    const oldAttrs = await h.oldQuery(
      TENANT_A,
      `SELECT tenant_id AS "tenantId", id, name, "swatchFit",
              ("createdAt" AT TIME ZONE 'UTC') AS "createdAt"
       FROM "Attribute" ORDER BY id ASC`,
      [],
    );
    const oldValues = await h.oldQuery(
      TENANT_A,
      `SELECT tenant_id AS "tenantId", id, value, "hexCode", image,
              "attributeId", "sortOrder"
       FROM "AttributeValue" WHERE "attributeId" = ANY($1::text[])
       ORDER BY "sortOrder" ASC, id ASC`,
      [oldAttrs.map((a) => a.id)],
    );
    assertZeroDiff(
      'attributes+values',
      oldAttrs.map((a) => ({
        ...a,
        values: oldValues.filter((v) => v.attributeId === a.id),
      })),
      preload.attributes,
    );
    // Corrupt cross-tenant values never attach, empty attr is [].
    expect(preload.attributes[0].values.map((v) => v.id)).toEqual([
      'av-a1',
      'av-a2',
      'av-a3',
    ]);
    expect(preload.attributes[1].values).toEqual([]);

    assertZeroDiff(
      'mediaItems',
      await h.oldQuery(
        TENANT_A,
        `SELECT "sourceUrl", url FROM "Media"
         WHERE "sourceUrl" IS NOT NULL ORDER BY id ASC`,
        [],
      ),
      preload.mediaItems,
    );
    expect(preload.mediaItems).toHaveLength(2);

    assertZeroDiff(
      'dbProducts',
      await h.oldQuery(
        TENANT_A,
        `SELECT id, sku, slug, "availabilityMode"::text AS "availabilityMode"
         FROM "Product" ORDER BY id ASC`,
        [],
      ),
      preload.dbProducts,
    );
    assertZeroDiff(
      'dbVariants',
      await h.oldQuery(
        TENANT_A,
        'SELECT id, sku FROM "ProductVariant" ORDER BY id ASC',
        [],
      ),
      preload.dbVariants,
    );

    const oldAgg = await h.oldQuery(
      TENANT_A,
      'SELECT max("sortOrder") AS "maxSortOrder" FROM "Category"',
      [],
    );
    assertZeroDiff(
      'maxSortOrderResult',
      { _max: { sortOrder: oldAgg[0].maxSortOrder } },
      preload.maxSortOrderResult,
    );
    expect(preload.maxSortOrderResult).toEqual({ _max: { sortOrder: 7 } });
  });

  it('preloadProductImport isolation: B sees only B, empty tenant empty+null', async () => {
    const b = await repo.preloadProductImport(TENANT_B);
    expect(b.categories.map((c) => c.id)).toEqual(['cat-b1']);
    expect(b.maxSortOrderResult).toEqual({ _max: { sortOrder: 99 } });
    expect(b.attributes[0].values.map((v) => v.id)).toEqual(['av-b1']);
    expect(b.mediaItems).toEqual([
      { sourceUrl: 'https://x.test/shared.jpg', url: '/b1.jpg' },
    ]);
    expect(b.dbProducts.map((p) => p.id)).toEqual(['prod-b1']);

    const empty = await repo.preloadProductImport(TENANT_C);
    expect(empty).toEqual({
      categories: [],
      tags: [],
      brands: [],
      attributes: [],
      mediaItems: [],
      dbProducts: [],
      dbVariants: [],
      maxSortOrderResult: { _max: { sortOrder: null } },
    });
  });

  it('preloadOrderBatch zero-diff: insensitive sku/name OR, variants, phones', async () => {
    const skuList = ['sku-1', 'a%b'];
    const nameList = ['no sku'];
    const phoneList = ['+8801000000000'];
    const preload = await repo.preloadOrderBatch(
      TENANT_A,
      skuList,
      nameList,
      phoneList,
    );

    assertZeroDiff(
      'order dbProducts',
      await h.oldQuery(
        TENANT_A,
        `SELECT id, name, sku FROM "Product"
         WHERE lower(sku) = ANY($1::text[]) OR lower(name) = ANY($2::text[])
         ORDER BY id ASC`,
        [skuList, nameList],
      ),
      preload.dbProducts,
    );
    // Literal %: A%B matches, AXB (wildcard trap) does not; NULL-sku
    // product matches by name arm only.
    expect(preload.dbProducts.map((p) => p.id)).toEqual([
      'prod-a1',
      'prod-a2',
      'prod-a3',
    ]);

    assertZeroDiff(
      'order dbVariants',
      await h.oldQuery(
        TENANT_A,
        `SELECT id, "productId", sku FROM "ProductVariant"
         WHERE lower(sku) = ANY($1::text[]) ORDER BY id ASC`,
        [['sku-1-m']],
      ),
      await repo
        .preloadOrderBatch(TENANT_A, ['sku-1-m'], [], [])
        .then((p) => p.dbVariants),
    );
    expect(preload.dbVariants).toEqual([]);

    assertZeroDiff(
      'order dbCustomers',
      await h.oldQuery(
        TENANT_A,
        `SELECT id, "phoneNumber", "betterAuthUserId" FROM "User"
         WHERE "phoneNumber" = ANY($1::text[]) ORDER BY id ASC`,
        [phoneList],
      ),
      preload.dbCustomers,
    );
    expect(preload.dbCustomers.map((c) => c.id)).toEqual(['user-a1']);
  });

  it('preloadOrderBatch isolation + empty lists', async () => {
    const b = await repo.preloadOrderBatch(
      TENANT_B,
      ['sku-1'],
      ['no sku'],
      ['+8801000000000'],
    );
    expect(b.dbProducts.map((p) => p.id)).toEqual(['prod-b1']);
    expect(b.dbCustomers.map((c) => c.id)).toEqual(['user-b1']);

    await expect(repo.preloadOrderBatch(TENANT_A, [], [], [])).resolves.toEqual(
      { dbProducts: [], dbVariants: [], dbCustomers: [] },
    );
    const nameOnly = await repo.preloadOrderBatch(TENANT_A, [], ['NO SKU'], []);
    expect(nameOnly.dbProducts.map((p) => p.id)).toEqual(['prod-a2']);
    expect(nameOnly.dbVariants).toEqual([]);
    expect(nameOnly.dbCustomers).toEqual([]);
  });

  it('concurrent tenant mix: parallel preloads never cross', async () => {
    const [a, b] = await Promise.all([
      repo.preloadProductImport(TENANT_A),
      repo.preloadProductImport(TENANT_B),
      repo.preloadOrderBatch(TENANT_A, ['sku-1'], [], []),
      repo.preloadOrderBatch(TENANT_B, ['sku-1'], [], []),
    ]);
    expect(a.categories.every((c) => c.tenantId === TENANT_A)).toBe(true);
    expect(b.categories.every((c) => c.tenantId === TENANT_B)).toBe(true);
    expect(a.dbProducts.map((p) => p.id)).not.toContain('prod-b1');
    expect(b.dbProducts.map((p) => p.id)).toEqual(['prod-b1']);
  });
});
