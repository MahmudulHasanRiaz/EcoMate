import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { AttributesDrizzleRepository } from '../../src/attributes/attributes-drizzle.repository';
import { BrandsDrizzleRepository } from '../../src/brands/brands-drizzle.repository';
import { CategoriesDrizzleRepository } from '../../src/categories/categories-drizzle.repository';
import { ReviewsDrizzleRepository } from '../../src/reviews/reviews-drizzle.repository';
import { SuppliersDrizzleRepository } from '../../src/suppliers/suppliers-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet17-D (DEC-22):
 * dual-path WRITE closures categories.writes / brands.writes /
 * attributes.writes / suppliers.writes (CRUD only — createPayment
 * money pinned Prisma, unit-spec territory) / reviews.writes.
 * Flags OFF; repositories exercised directly. Old path: REAL
 * PrismaClient per tenant (adapter-pg, tenant GUC via pool
 * options, RLS alone, exact service data/include shapes; Product
 * existence leg uses select:{id} — the full Product model is out
 * of scope for this closure).
 *
 * Equivalence: Prisma create in A vs repository create in B,
 * normalized zero-diff; repository writes read back via Prisma.
 * Isolation: same slug/name both tenants, cross-tenant
 * update/delete/approve, cross-tenant count traps. Rollback:
 * failed writes byte-identical, duplicate-values create rolls the
 * attribute back, withTenant throw rolls back, concurrent
 * duplicate creates converge on one row.
 *
 * Schema mirrors prisma/schema.prisma + baseline for touched
 * tables; Product/Purchase/SupplierPayment/SizeChart carry only
 * FK/count columns. RLS FORCE + policy + guard mirror 0002.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TABLES = [
  'Category',
  'SizeChart',
  'Brand',
  'Attribute',
  'AttributeValue',
  'Supplier',
  'Purchase',
  'SupplierPayment',
  'Product',
  'reviews',
];
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN
    RAISE EXCEPTION 'tenant context missing';
  END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE "SizeChart" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  CONSTRAINT "SizeChart_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Category" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "parentId" TEXT, "image" TEXT,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "showInMenu" BOOLEAN NOT NULL DEFAULT true,
  "menuSortOrder" INTEGER NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  "sizeChartId" TEXT,
  CONSTRAINT "Category_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Category_parentId_fkey" FOREIGN KEY ("parentId")
    REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "Category_sizeChartId_fkey" FOREIGN KEY ("sizeChartId")
    REFERENCES "SizeChart"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "Category_tenant_id_slug_key"
  ON "Category"("tenant_id", "slug");

CREATE TABLE "Brand" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "logo" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  CONSTRAINT "Brand_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Brand_tenant_id_slug_key"
  ON "Brand"("tenant_id", "slug");

CREATE TABLE "Attribute" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "swatchFit" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Attribute_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Attribute_tenant_id_name_key"
  ON "Attribute"("tenant_id", "name");
CREATE TABLE "AttributeValue" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "value" TEXT NOT NULL,
  "hexCode" TEXT, "image" TEXT, "attributeId" TEXT NOT NULL,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "AttributeValue_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AttributeValue_attributeId_fkey"
    FOREIGN KEY ("attributeId") REFERENCES "Attribute"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AttributeValue_tenant_id_attributeId_value_key"
  ON "AttributeValue"("tenant_id", "attributeId", "value");

CREATE TABLE "Supplier" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "contactPerson" TEXT, "email" TEXT,
  "phone" TEXT, "address" TEXT, "city" TEXT,
  "country" TEXT NOT NULL DEFAULT 'Bangladesh', "taxId" TEXT,
  "paymentTerms" TEXT, "notes" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true, ${STAMPS},
  "totalPurchases" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "totalPaid" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "balance" DECIMAL(14,2) NOT NULL DEFAULT 0,
  CONSTRAINT "Supplier_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Supplier_tenant_id_slug_key"
  ON "Supplier"("tenant_id", "slug");
CREATE TABLE "Purchase" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "supplierId" TEXT NOT NULL,
  CONSTRAINT "Purchase_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Purchase_supplierId_fkey" FOREIGN KEY ("supplierId")
    REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE TABLE "SupplierPayment" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "supplierId" TEXT NOT NULL,
  CONSTRAINT "SupplierPayment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SupplierPayment_supplierId_fkey"
    FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "Product" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "brandId" TEXT,
  CONSTRAINT "Product_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Product_brandId_fkey" FOREIGN KEY ("brandId")
    REFERENCES "Brand"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE TABLE "reviews" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "productId" TEXT NOT NULL,
  "customerName" TEXT NOT NULL, "rating" INTEGER, "text" TEXT,
  "mobile" TEXT, "approved" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "reviews_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "reviews_productId_fkey" FOREIGN KEY ("productId")
    REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Category','SizeChart','Brand','Attribute',
    'AttributeValue','Supplier','Purchase','SupplierPayment',
    'Product','reviews'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('DROP TRIGGER IF EXISTS tenant_id_guard ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let categories: CategoriesDrizzleRepository;
let brands: BrandsDrizzleRepository;
let attributes: AttributesDrizzleRepository;
let suppliers: SuppliersDrizzleRepository;
let reviews: ReviewsDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];
const W = '2026-02-01 10:00:00';

async function seed(
  tenantId: string,
  table: string,
  rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) ` +
          `RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

function normalized(row: Record<string, unknown>): Record<string, unknown> {
  const { tenantId: _t, id: _i, createdAt, updatedAt, ...rest } = row;
  if (createdAt && updatedAt) {
    expect((createdAt as Date).getTime()).toBe((updatedAt as Date).getTime());
  }
  return rest;
}
const codeOf = (err: unknown) => (err as { code?: string })?.code;

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet17d] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(SCHEMA_SQL);
  } finally {
    await owner.end().catch(() => undefined);
  }
  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet17d',
  };
  db = new DatabaseService({ config });
  categories = new CategoriesDrizzleRepository(db);
  brands = new BrandsDrizzleRepository(db);
  attributes = new AttributesDrizzleRepository(db);
  suppliers = new SuppliersDrizzleRepository(db);
  reviews = new ReviewsDrizzleRepository(db);

  const cat = (id: string, parentId: string | null) => ({
    id,
    name: id,
    slug: id,
    parentId,
    image: null,
    sortOrder: 0,
    showInMenu: true,
    menuSortOrder: 0,
    isActive: true,
    createdAt: W,
    updatedAt: W,
    sizeChartId: null,
  });
  await seed(TENANT_A, 'Category', [
    { ...cat('root-a', null), slug: 'root' },
    { ...cat('child-a', 'root-a'), slug: 'child' },
    { ...cat('leaf-a', 'child-a'), slug: 'leaf' },
  ]);
  await seed(TENANT_B, 'Category', [{ ...cat('root-b', null), slug: 'root' }]);

  const brand = (id: string) => ({
    id,
    name: 'Acme',
    slug: 'acme',
    logo: null,
    isActive: true,
    createdAt: W,
    updatedAt: W,
  });
  await seed(TENANT_A, 'Brand', [brand('brand-a')]);
  await seed(TENANT_B, 'Brand', [brand('brand-b')]);
  await seed(TENANT_A, 'Product', [
    { id: 'prod-a-1', brandId: 'brand-a' },
    { id: 'prod-a-2', brandId: null },
  ]);
  await seed(TENANT_B, 'Product', [{ id: 'prod-b-1', brandId: null }]);

  await seed(TENANT_A, 'Attribute', [
    { id: 'attr-a', name: 'Color', swatchFit: null, createdAt: W },
  ]);
  await seed(TENANT_B, 'Attribute', [
    { id: 'attr-b', name: 'Color', swatchFit: null, createdAt: W },
  ]);
  await seed(TENANT_A, 'AttributeValue', [
    {
      id: 'val-a',
      value: 'Red',
      hexCode: '#EF4444',
      image: null,
      attributeId: 'attr-a',
      sortOrder: 0,
    },
  ]);

  const supplier = (id: string, slug: string, balance: string) => ({
    id,
    name: id,
    slug,
    contactPerson: null,
    email: null,
    phone: null,
    address: null,
    city: null,
    country: 'Bangladesh',
    taxId: null,
    paymentTerms: null,
    notes: null,
    isActive: true,
    createdAt: W,
    updatedAt: W,
    totalPurchases: '1000.00',
    totalPaid: '500.00',
    balance,
  });
  await seed(TENANT_A, 'Supplier', [
    supplier('sup-a-1', 'dhaka-textiles', '500.00'),
    supplier('sup-a-2', 'with-purchase', '0.00'),
    supplier('sup-a-3', 'with-payment', '0.00'),
  ]);
  await seed(TENANT_B, 'Supplier', [
    supplier('sup-b-1', 'dhaka-textiles', '500.00'),
  ]);
  await seed(TENANT_A, 'Purchase', [{ id: 'pur-a-1', supplierId: 'sup-a-2' }]);
  await seed(TENANT_A, 'SupplierPayment', [
    { id: 'pay-a-1', supplierId: 'sup-a-3' },
  ]);
  await seed(TENANT_A, 'reviews', [
    {
      id: 'rev-a-1',
      productId: 'prod-a-1',
      customerName: 'Karim',
      rating: 5,
      text: 'ভালো',
      mobile: '+8801712345678',
      approved: false,
      created_at: W,
    },
  ]);

  const mkPrisma = (tenantId: string) => {
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${tenantId}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    return new PrismaClient({ adapter: new PrismaPg(pool) });
  };
  prismaA = mkPrisma(TENANT_A);
  prismaB = mkPrisma(TENANT_B);
}, 120_000);

afterAll(async () => {
  await prismaA?.$disconnect().catch(() => undefined);
  await prismaB?.$disconnect().catch(() => undefined);
  for (const pool of pools) await pool.end().catch(() => undefined);
  await db?.onModuleDestroy();
  await golden?.stop();
});

describe('packet17d golden posture', () => {
  it('RLS forced + policy on all tables; no-GUC raw read sees 0', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const policies = await client.query(
        `SELECT tablename FROM pg_policies
         WHERE policyname = 'tenant_isolation' AND tablename = ANY($1::text[])`,
        [TABLES],
      );
      expect(policies.rows).toHaveLength(TABLES.length);
      const forced = await client.query(
        `SELECT relname FROM pg_class
         WHERE relforcerowsecurity AND relname = ANY($1::text[])`,
        [TABLES],
      );
      expect(forced.rows).toHaveLength(TABLES.length);
      const none = await client.query(
        `SELECT count(*)::text AS n FROM "Category"`,
      );
      expect(none.rows[0].n).toBe('0');
    } finally {
      await client.end();
    }
  });
});

describe('packet17d categories.writes golden', () => {
  it('create equivalence Prisma A vs repo B + read-back zero-diff', async () => {
    const data = { name: 'Panjabi', slug: 'panjabi', sortOrder: 3 };
    const oldRow = await prismaA.category.create({
      data: { ...data, parentId: 'root-a' },
    });
    const newRow = await categories.create(TENANT_B, {
      ...data,
      parentId: 'root-b',
    });
    const { parentId: _pa, ...oldRest } = normalized(oldRow);
    const { parentId: _pb, ...newRest } = normalized(newRow);
    assertZeroDiff('category create', oldRest, newRest);
    expect(Object.keys(newRow)).toEqual(Object.keys(oldRow));
    assertZeroDiff(
      'category create read-back',
      await prismaB.category.findFirst({ where: { id: newRow.id } }),
      newRow,
    );
  });

  it('duplicate slug Conflict; missing + cross-tenant parent NotFound; sizeChart FK P2003', async () => {
    await expect(
      categories.create(TENANT_A, { name: 'Root 2', slug: 'root' }),
    ).rejects.toThrow('Slug already exists');
    await expect(
      categories.create(TENANT_A, { name: 'X', slug: 'x1', parentId: 'nope' }),
    ).rejects.toThrow('Parent category not found');
    await expect(
      categories.create(TENANT_A, {
        name: 'X',
        slug: 'x2',
        parentId: 'root-b',
      }),
    ).rejects.toThrow('Parent category not found');
    const err = await categories
      .create(TENANT_A, { name: 'X', slug: 'x3', sizeChartId: 'missing-chart' })
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2003');
  });

  it('update slug/parent guards + circular + cross-tenant P2025 + rollback intact', async () => {
    const before = await prismaA.category.findFirst({
      where: { id: 'child-a' },
    });
    await expect(
      categories.update(TENANT_A, 'child-a', { slug: 'root' }),
    ).rejects.toThrow('Slug already exists');
    await expect(
      categories.update(TENANT_A, 'child-a', { parentId: 'child-a' }),
    ).rejects.toThrow('Category cannot be its own parent');
    await expect(
      categories.update(TENANT_A, 'root-a', { parentId: 'leaf-a' }),
    ).rejects.toThrow('Circular parent reference detected');
    const err = await categories
      .update(TENANT_A, 'root-b', { name: 'Hijack' })
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2025');
    assertZeroDiff(
      'category failed updates unchanged',
      await prismaA.category.findFirst({ where: { id: 'child-a' } }),
      before,
    );
    const updated = await categories.update(TENANT_A, 'child-a', {
      name: 'Child Renamed',
      parentId: null,
    });
    assertZeroDiff(
      'category update read-back',
      await prismaA.category.findFirst({ where: { id: 'child-a' } }),
      updated,
    );
    expect(updated.updatedAt.getTime()).toBeGreaterThan(
      new Date('2026-02-01T10:00:00Z').getTime(),
    );
  });

  it('remove orphans children with updatedAt bump; cross-tenant P2025', async () => {
    await categories.update(TENANT_A, 'child-a', { parentId: 'root-a' });
    const err = await categories
      .remove(TENANT_B, 'root-a')
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2025');
    await categories.remove(TENANT_A, 'child-a');
    const leaf = await prismaA.category.findFirst({ where: { id: 'leaf-a' } });
    expect(leaf.parentId).toBeNull();
    expect(leaf.updatedAt.getTime()).toBeGreaterThan(
      new Date('2026-02-01T10:00:00Z').getTime(),
    );
    expect(
      await prismaA.category.findFirst({ where: { id: 'child-a' } }),
    ).toBeNull();
  });

  it('concurrent duplicate creates: one row, one Conflict/P2002', async () => {
    const input = { name: 'Race', slug: 'race-cat' };
    const results = await Promise.allSettled([
      categories.create(TENANT_A, input),
      categories.create(TENANT_A, input),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      await prismaA.category.findMany({ where: { slug: 'race-cat' } }),
    ).toHaveLength(1);
  });
});

describe('packet17d brands.writes golden', () => {
  it('create equivalence + read-back; duplicate slug Conflict', async () => {
    const oldRow = await prismaA.brand.create({
      data: { name: 'Beta', slug: 'beta' },
    });
    const newRow = await brands.create(TENANT_B, {
      name: 'Beta',
      slug: 'beta',
    });
    assertZeroDiff('brand create', normalized(oldRow), normalized(newRow));
    assertZeroDiff(
      'brand create read-back',
      await prismaB.brand.findFirst({ where: { id: newRow.id } }),
      newRow,
    );
    await expect(
      brands.create(TENANT_A, { name: 'Acme 2', slug: 'acme' }),
    ).rejects.toThrow('Brand with this slug already exists');
  });

  it('update with _count read-back; slug conflict; cross-tenant P2025; rollback intact', async () => {
    const updated = await brands.update(TENANT_A, 'brand-a', {
      name: 'Acme Ltd',
    });
    expect(updated._count).toEqual({ products: 1 });
    const { _count: _c, ...rest } = updated;
    assertZeroDiff(
      'brand update read-back',
      await prismaA.brand.findFirst({ where: { id: 'brand-a' } }),
      rest,
    );
    await expect(
      brands.update(TENANT_A, 'brand-a', { slug: 'beta' }),
    ).rejects.toThrow('Brand with this slug already exists');
    const err = await brands
      .update(TENANT_A, 'brand-b', { name: 'Hijack' })
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2025');
    assertZeroDiff(
      'brand failed update unchanged',
      await prismaA.brand.findFirst({ where: { id: 'brand-a' } }),
      rest,
    );
  });

  it('remove guard with products; clean delete returns row', async () => {
    await expect(brands.remove(TENANT_A, 'brand-a')).rejects.toThrow(
      'Cannot delete brand "Acme Ltd": 1 product(s) are associated with it',
    );
    const deleted = await brands.remove(TENANT_B, 'brand-b');
    expect(deleted.slug).toBe('acme');
    expect(
      await prismaB.brand.findFirst({ where: { id: 'brand-b' } }),
    ).toBeNull();
    // A brand untouched by B delete (isolation).
    expect(
      await prismaA.brand.findFirst({ where: { id: 'brand-a' } }),
    ).not.toBeNull();
  });
});

describe('packet17d attributes.writes golden', () => {
  it('create with values equivalence (sorted) + read-back', async () => {
    const values = [
      { value: 'M', hexCode: '#111111', sortOrder: 0 },
      { value: 'L', hexCode: '#222222', sortOrder: 1 },
    ];
    const oldRow = await prismaA.attribute.create({
      data: { name: 'Size', values: { createMany: { data: values } } },
      include: { values: true },
    });
    const newRow = await attributes.create(TENANT_B, 'Size', values);
    const strip = (r: typeof oldRow) => ({
      name: r.name,
      swatchFit: r.swatchFit,
      values: r.values
        .map((v: Record<string, unknown>) => ({
          value: v.value,
          hexCode: v.hexCode,
          image: v.image,
          sortOrder: v.sortOrder,
        }))
        .sort((a: { value: string }, b: { value: string }) =>
          a.value.localeCompare(b.value),
        ),
    });
    assertZeroDiff('attribute create', strip(oldRow), strip(newRow));
    expect(newRow.values.map((v) => v.value)).toEqual(['M', 'L']);
  });

  it('duplicate name Conflict; duplicate values roll attribute back (P2002)', async () => {
    await expect(attributes.create(TENANT_A, 'Color', [])).rejects.toThrow(
      'Attribute already exists',
    );
    const err = await attributes
      .create(TENANT_A, 'Fabric', [
        { value: 'Cotton', hexCode: '#fff', sortOrder: 0 },
        { value: 'Cotton', hexCode: '#000', sortOrder: 1 },
      ])
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2002');
    expect(
      await prismaA.attribute.findFirst({ where: { name: 'Fabric' } }),
    ).toBeNull();
  });

  it('update error order, addValue/updateValue, remove cascades, P2025 raw', async () => {
    await expect(
      attributes.update(TENANT_A, 'nope', { swatchFit: 'bogus' }),
    ).rejects.toThrow('Attribute not found');
    await expect(
      attributes.update(TENANT_A, 'attr-a', { swatchFit: 'bogus' }),
    ).rejects.toThrow('swatchFit must be cover or contain');
    const updated = await attributes.update(TENANT_A, 'attr-a', {
      swatchFit: 'cover',
    });
    assertZeroDiff(
      'attribute update read-back',
      await prismaA.attribute.findFirst({ where: { id: 'attr-a' } }),
      updated,
    );
    await expect(
      attributes.addValue(TENANT_A, 'attr-a', {
        value: 'Red',
        hexCode: '#EF4444',
        image: null,
        sortOrder: 0,
      }),
    ).rejects.toThrow('Value already exists for this attribute');
    const added = await attributes.addValue(TENANT_A, 'attr-a', {
      value: 'Blue',
      hexCode: '#3B82F6',
      image: null,
      sortOrder: 1,
    });
    const changed = await attributes.updateValue(TENANT_A, added.id, {
      hexCode: '#00f',
    });
    expect(changed.hexCode).toBe('#00f');
    await attributes.removeValue(TENANT_A, added.id);
    const err = await attributes
      .remove(TENANT_A, 'attr-b')
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2025');
    await attributes.remove(TENANT_A, 'attr-a');
    expect(
      await prismaA.attributeValue.findFirst({ where: { id: 'val-a' } }),
    ).toBeNull();
  });
});

describe('packet17d suppliers.writes golden', () => {
  it('create equivalence, money defaults zero, read-back zero-diff', async () => {
    const oldRow = await prismaA.supplier.create({
      data: { name: 'Gamma', slug: 'gamma' },
    });
    const newRow = await suppliers.create(TENANT_B, {
      name: 'Gamma',
      slug: 'gamma',
    });
    assertZeroDiff('supplier create', normalized(oldRow), normalized(newRow));
    expect(newRow.balance.toString()).toBe('0');
    assertZeroDiff(
      'supplier create read-back',
      await prismaB.supplier.findFirst({ where: { id: newRow.id } }),
      newRow,
    );
    await expect(
      suppliers.create(TENANT_A, { name: 'X', slug: 'dhaka-textiles' }),
    ).rejects.toThrow('Supplier with this slug already exists');
  });

  it('update never touches money columns; cross-tenant P2025', async () => {
    const updated = await suppliers.update(TENANT_A, 'sup-a-1', {
      city: 'Chattogram',
    });
    expect(updated.balance.toString()).toBe('500');
    expect(updated.totalPaid.toString()).toBe('500');
    assertZeroDiff(
      'supplier update read-back',
      await prismaA.supplier.findFirst({ where: { id: 'sup-a-1' } }),
      updated,
    );
    const err = await suppliers
      .update(TENANT_A, 'sup-b-1', { city: 'Hijack' })
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2025');
  });

  it('remove: purchase guard, payment FK P2003, clean delete', async () => {
    await expect(suppliers.remove(TENANT_A, 'sup-a-2')).rejects.toThrow(
      'Cannot delete supplier with 1 associated purchase(s)',
    );
    const err = await suppliers
      .remove(TENANT_A, 'sup-a-3')
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2003');
    expect(
      await prismaA.supplier.findFirst({ where: { id: 'sup-a-3' } }),
    ).not.toBeNull();
    const deleted = await suppliers.remove(TENANT_B, 'sup-b-1');
    expect(deleted.slug).toBe('dhaka-textiles');
  });
});

describe('packet17d reviews.writes golden', () => {
  it('create equivalence + read-back; duplicate + missing product', async () => {
    const input = {
      productId: 'prod-a-1',
      customerName: 'Rahim',
      rating: 4,
      text: 'ভালো মান',
      mobile: '+8801812345678',
    };
    const oldRow = await prismaA.review.create({
      data: { ...input, approved: false },
    });
    const newRow = await reviews.create(
      TENANT_B,
      { ...input, productId: 'prod-b-1' },
      'Rahim',
    );
    const { productId: _pa, ...oldRest } = normalized(oldRow);
    const { productId: _pb, ...newRest } = normalized(newRow);
    assertZeroDiff('review create', oldRest, newRest);
    assertZeroDiff(
      'review create read-back',
      await prismaB.review.findFirst({ where: { id: newRow.id } }),
      newRow,
    );
    await expect(reviews.create(TENANT_A, input, 'Rahim')).rejects.toThrow(
      'You have already reviewed this product',
    );
    await expect(
      reviews.create(TENANT_A, {
        ...input,
        productId: 'prod-b-1',
        mobile: '+8801912345678',
      }),
    ).rejects.toThrow('Product not found');
  });

  it('approve + remove; cross-tenant approve NotFound, exists isolation', async () => {
    await expect(reviews.approve(TENANT_B, 'rev-a-1')).rejects.toThrow(
      'Review not found',
    );
    expect(await reviews.exists(TENANT_B, 'rev-a-1')).toBe(false);
    expect(await reviews.exists(TENANT_A, 'rev-a-1')).toBe(true);
    const approved = await reviews.approve(TENANT_A, 'rev-a-1');
    expect(approved.approved).toBe(true);
    assertZeroDiff(
      'review approve read-back',
      await prismaA.review.findFirst({ where: { id: 'rev-a-1' } }),
      approved,
    );
    const removed = await reviews.remove(TENANT_A, 'rev-a-1');
    expect(removed.id).toBe('rev-a-1');
    const err = await reviews
      .remove(TENANT_A, 'rev-a-1')
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('P2025');
  });

  it('withTenant throw rolls the insert back', async () => {
    await expect(
      db.withTenant(TENANT_A, async (tx) => {
        await tx.query(
          `INSERT INTO "Brand" AS b (tenant_id, id, name, slug, logo, ` +
            `"isActive", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, ` +
            `NULL, true, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`,
          [TENANT_A, 'brand-rollback', 'Rollback', 'rollback'],
        );
        throw new Error('rollback please');
      }),
    ).rejects.toThrow('rollback please');
    expect(
      await prismaA.brand.findFirst({ where: { id: 'brand-rollback' } }),
    ).toBeNull();
  });
});
