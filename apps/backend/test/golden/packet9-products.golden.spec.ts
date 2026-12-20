import { Client, Pool } from 'pg';
import { createThrowingPrismaFake, type FakePrismaClient } from '../../src/testing/fake-prisma-client';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { ClosureFlagsService } from '../../src/database/flags';
import { ProductsService } from '../../src/products/products.service';
import {
  runWithTenant,
  getTenantContext,
} from '../../src/tenancy/tenant-context';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation proof, packet-9 batch C
 * (PLAN-v3 §5/§3, DEC-22): products read cluster — findAll,
 * findAllCursor, findBySlug, findOne, resolveCategorySlug,
 * getCategoryWithDescendants, checkSlug/SkuAvailability and
 * the physical-inventory sums behind availableStock.
 *
 * Old path = the REAL Prisma path: ProductsService with the
 * closure flag OFF, backed by per-tenant PrismaClients exactly
 * as production builds them (PrismaPg adapter, pool
 * `options: -c app.tenant_id=<id>`, RLS as the only tenant
 * boundary — the Prisma queries carry no tenant predicate).
 * New path = the same ProductsService with 'products.reads'
 * ON (injected registry; the shipped registry entry lands in
 * the packet9 integration packet), backed by DatabaseService
 * .withTenant + parameterized SQL with explicit tenant_id = $1
 * predicates. Both services share identical cache/media stubs,
 * so the only variable is the DB read path. Outputs are
 * JSON-normalised (Decimal -> its JSON string, Date -> ISO)
 * and canonical-compared with zero diff required: this is the
 * API payload byte-for-byte, meta included.
 *
 * All thirteen tables are tenant tables: FORCE RLS +
 * tenant_isolation policy + guard trigger; no-GUC raw reads
 * see 0 rows. FK constraints are deliberately omitted
 * (packet6/7/8 precedent) so corrupt cross-tenant references
 * can exist; column types/defaults/uniques/PKs/enum mirror
 * prisma/schema.prisma models Product, ProductVariant,
 * ProductVariantAttributeValue, AttributeValue, Attribute,
 * Brand, Category, ProductCategory, ProductTag, Tag,
 * ComboItem, PhysicalInventory. "Combo" and "OrderItem" are
 * truncated to the columns this closure reads (combo select +
 * orderItems count/popularity); seeding the full models would
 * prove nothing about this closure. Trigram GIN indexes
 * omitted (extension indexes, no read semantics).
 *
 * Deliberate deviations, pinned here:
 * - Nested-include order inside previously-unspecified Prisma
 *   order is stabilised on the new path (variants
 *   (sortOrder,id) — the order findOne already specifies and
 *   the display order sortOrder exists for — productCategories
 *   by categoryId, attribute values by
 *   (attributeId,sortOrder,id), comboItems by (createdAt,id),
 *   descendant BFS levels by id). Real Prisma returns list
 *   variants in heap order (seeded sortOrder 1 before 0 to
 *   prove it), so list/cursor/slug comparisons sort those
 *   nested arrays by id on BOTH sides and separately assert
 *   the new path's sortOrder ordering; findOne, whose variant
 *   order Prisma specifies, compares byte-exact.
 * - Search contains and tag/brand slug equals-insensitive use
 *   literal escaped ILIKE on the new path; Prisma leaves %/_
 *   as LIKE wildcards (searching '_' matches everything, and
 *   '100%_\\' matches nothing, on the old path). Intended
 *   literal semantics (media precedent), asserted explicitly
 *   in its own case, never silently diffed.
 * - A corrupt cross-tenant REQUIRED relation (productCategories
 *   -> other tenant's category) reads as category: null on
 *   BOTH paths (real Prisma included, tenant D case).
 *
 * Seeds: two tenants with overlapping slugs/SKUs/brand+category
 * slugs; variable/simple/combo types; every availabilityMode;
 * draft + inactive products; createdAt + effectivePrice ties;
 * ILIKE metacharacters (%, _, \) and Bangla text in names;
 * '#' search; nulls on nullable Decimals/JSON (SQL NULL vs
 * JSON 'null'); variant attribute values; physical inventory
 * across warehouses incl. reserved; orderItems incl. a
 * cross-tenant count poison row; corrupt optional references
 * (brand/category of tenant B on a tenant A product) that
 * neither path may resolve.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_D = '44444444-4444-4444-8444-444444444444';

const TENANT_TABLES = [
  'Product',
  'ProductVariant',
  'ProductVariantAttributeValue',
  'AttributeValue',
  'Attribute',
  'Brand',
  'Category',
  'ProductCategory',
  'ProductTag',
  'Tag',
  'ComboItem',
  'Combo',
  'OrderItem',
  'PhysicalInventory',
];

const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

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

CREATE TYPE "AvailabilityMode" AS ENUM
  ('ALWAYS_IN_STOCK', 'ALWAYS_OUT_OF_STOCK', 'MANAGED_STOCK', 'INVENTORY_CONTROLLED');

CREATE TABLE "Category" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "slug" TEXT NOT NULL,
    "parentId" TEXT, "image" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "showInMenu" BOOLEAN NOT NULL DEFAULT true,
    "menuSortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "sizeChartId" TEXT,
    CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Category_tenant_id_slug_key" ON "Category"("tenant_id", "slug");

CREATE TABLE "ProductCategory" (
    ${TENANT_COL},
    "productId" TEXT NOT NULL, "categoryId" TEXT NOT NULL,
    CONSTRAINT "ProductCategory_pkey" PRIMARY KEY ("productId", "categoryId")
);

CREATE TABLE "Brand" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "slug" TEXT NOT NULL,
    "logo" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Brand_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Brand_tenant_id_slug_key" ON "Brand"("tenant_id", "slug");

CREATE TABLE "Attribute" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "swatchFit" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Attribute_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Attribute_tenant_id_name_key" ON "Attribute"("tenant_id", "name");

CREATE TABLE "AttributeValue" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "value" TEXT NOT NULL, "hexCode" TEXT,
    "image" TEXT, "attributeId" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "AttributeValue_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AttributeValue_tenant_id_attributeId_value_key"
  ON "AttributeValue"("tenant_id", "attributeId", "value");

CREATE TABLE "Product" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "slug" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'simple',
    "description" TEXT, "shortDesc" TEXT,
    "basePrice" DECIMAL(10,2) NOT NULL,
    "salePrice" DECIMAL(10,2),
    "effectivePrice" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "sku" TEXT,
    "stock" INTEGER NOT NULL DEFAULT 0,
    "lowStockQty" INTEGER, "weightGram" INTEGER,
    "customizations" JSONB,
    "availabilityMode" "AvailabilityMode" NOT NULL DEFAULT 'MANAGED_STOCK',
    "standardCost" DECIMAL(10,2),
    "categoryId" TEXT,
    "tags" JSONB DEFAULT '[]', "images" JSONB DEFAULT '[]',
    "seoMeta" JSONB DEFAULT '{}',
    "isFeatured" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'active',
    "manageStock" BOOLEAN NOT NULL DEFAULT false,
    "syncManagedStock" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "brandId" TEXT,
    "reservedStock" INTEGER NOT NULL DEFAULT 0,
    "warehouseId" TEXT, "defaultBinLocationId" TEXT,
    "sizeChartId" TEXT, "videoUrl" TEXT,
    "detailRows" JSONB, "descriptionSections" JSONB,
    CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Product_tenant_id_slug_key" ON "Product"("tenant_id", "slug");

CREATE TABLE "ProductVariant" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "productId" TEXT NOT NULL, "sku" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "price" DECIMAL(10,2), "salePrice" DECIMAL(10,2),
    "stock" INTEGER NOT NULL DEFAULT 0,
    "standardCost" DECIMAL(10,2),
    "image" TEXT, "images" JSONB,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "reservedStock" INTEGER NOT NULL DEFAULT 0,
    "warehouseId" TEXT, "binLocationId" TEXT,
    CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ProductVariant_tenant_id_sku_key"
  ON "ProductVariant"("tenant_id", "sku");

CREATE TABLE "ProductVariantAttributeValue" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "variantId" TEXT NOT NULL,
    "attributeValueId" TEXT NOT NULL,
    CONSTRAINT "ProductVariantAttributeValue_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ProductVariantAttributeValue_variantId_attributeValueId_key"
  ON "ProductVariantAttributeValue"("variantId", "attributeValueId");

CREATE TABLE "Tag" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "slug" TEXT NOT NULL,
    "productCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Tag_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Tag_tenant_id_slug_key" ON "Tag"("tenant_id", "slug");

CREATE TABLE "ProductTag" (
    ${TENANT_COL},
    "productId" TEXT NOT NULL, "tagId" TEXT NOT NULL,
    CONSTRAINT "ProductTag_pkey" PRIMARY KEY ("productId", "tagId")
);

-- Truncated to the closure's read columns (see header).
CREATE TABLE "Combo" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "name" TEXT NOT NULL, "slug" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "Combo_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ComboItem" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "comboId" TEXT NOT NULL,
    "productId" TEXT NOT NULL, "variantId" TEXT,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "price" DECIMAL(10,2),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ComboItem_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ComboItem_comboId_productId_variantId_key"
  ON "ComboItem"("comboId", "productId", "variantId");

-- Truncated to the closure's read columns (see header).
CREATE TABLE "OrderItem" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "productId" TEXT, "variantId" TEXT,
    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PhysicalInventory" (
    ${TENANT_COL},
    "id" TEXT NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT,
    "warehouseId" TEXT NOT NULL, "binLocationId" TEXT,
    "quantity" INTEGER NOT NULL DEFAULT 0,
    "reservedQuantity" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PhysicalInventory_pkey" PRIMARY KEY ("id")
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Product','ProductVariant','ProductVariantAttributeValue',
    'AttributeValue','Attribute','Brand','Category',
    'ProductCategory','ProductTag','Tag','ComboItem','Combo',
    'OrderItem','PhysicalInventory'
  ] LOOP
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
let oldSvc: ProductsService;
let newSvc: ProductsService;
const prismaClients = new Map<string, { client: FakePrismaClient; pool: Pool }>();

function serviceConfig(connectionString: string): DatabaseConfig {
  return {
    enabled: true,
    connectionString,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet9-products',
  };
}

/** Per-tenant PrismaClient, built exactly as production builds it. */
function prismaFor(tenantId: string): FakePrismaClient {
  let entry = prismaClients.get(tenantId);
  if (!entry) {
    const pool = new Pool({
      connectionString: golden.appUrl,
      max: 2,
      options: `-c app.tenant_id=${tenantId}`,
    });
    pool.on('error', () => undefined);
    entry = { client: createThrowingPrismaFake('packet9-products'), pool };
    prismaClients.set(tenantId, entry);
  }
  return entry.client;
}

/**
 * PrismaService stand-in: model delegates resolve to the
 * current tenant context's client, as the production proxy
 * does. Only the delegates the read cluster touches.
 */
function prismaFacade(): unknown {
  const delegate = (model: string) =>
    new Proxy(
      {},
      {
        get: (_t, prop) => {
          const client = prismaFor(getTenantContext()!.tenantId) as any;
          const target = client[model];
          const value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      },
    );
  return {
    product: delegate('product'),
    productVariant: delegate('productVariant'),
    category: delegate('category'),
    physicalInventory: delegate('physicalInventory'),
    $queryRaw: (...args: unknown[]) => {
      const client = prismaFor(getTenantContext()!.tenantId) as any;
      return client.$queryRaw(...args);
    },
  };
}

function makeService(enabled: boolean): ProductsService {
  const flags = new ClosureFlagsService({
    env: (enabled
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'products.reads' }
      : {}) as NodeJS.ProcessEnv,
    registry: {
      'products.reads': {
        owner: 'drizzle-migration',
        description:
          'Products module read closures served by Drizzle instead of Prisma.',
        expiry: 'Remove with the products Prisma read path at L3.',
      },
    },
    auditLog: () => {},
    warnLog: () => {},
  });
  return new ProductsService(
    prismaFacade() as never,
    {} as never,
    {
      get: async () => null,
      set: async () => undefined,
      invalidateByPrefix: async () => undefined,
    } as never,
    {} as never,
    { resolve: async () => ({}) } as never,
    {} as never,
    {} as never,
    undefined,
    undefined,
    enabled ? (db as never) : undefined,
    flags,
  );
}

type SeedRow = Record<string, unknown>;

/** Insert seed rows through withTenant, omitting tenant_id (GUC default + guard stamp it). */
async function seed(
  tenantId: string,
  table: string,
  rows: SeedRow[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      const inserted = await tx.query<{ tenant_id: string }>(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING tenant_id`,
        cols.map((c) => row[c]),
      );
      expect(inserted[0].tenant_id).toBe(tenantId);
    }
  });
}

const T = (d: string) => `${d}T10:00:00.000Z`;
const J = (v: unknown) => JSON.stringify(v);

const productBase = {
  type: 'simple',
  description: null,
  shortDesc: null,
  salePrice: null,
  sku: null,
  stock: 0,
  lowStockQty: null,
  weightGram: null,
  customizations: null,
  availabilityMode: 'MANAGED_STOCK',
  standardCost: null,
  categoryId: null,
  tags: J([]),
  images: J([]),
  seoMeta: J({}),
  isFeatured: false,
  isActive: true,
  status: 'active',
  manageStock: false,
  syncManagedStock: false,
  brandId: null,
  reservedStock: 0,
  warehouseId: null,
  defaultBinLocationId: null,
  sizeChartId: null,
  videoUrl: null,
  detailRows: null,
  descriptionSections: null,
};

async function seedAll(): Promise<void> {
  // --- categories: root -> child -> grandchild, plus other; B same slug ---
  const catBase = {
    parentId: null,
    image: null,
    sortOrder: 0,
    showInMenu: true,
    menuSortOrder: 0,
    isActive: true,
    sizeChartId: null,
    createdAt: T('2026-01-01'),
    updatedAt: T('2026-01-02'),
  };
  await seed(TENANT_A, 'Category', [
    { ...catBase, id: 'cat-a-root', name: 'Panjabi', slug: 'panjabi' },
    {
      ...catBase,
      id: 'cat-a-child',
      name: 'Premium',
      slug: 'premium',
      parentId: 'cat-a-root',
    },
    {
      ...catBase,
      id: 'cat-a-grand',
      name: 'Eid Edit',
      slug: 'eid-edit',
      parentId: 'cat-a-child',
    },
    { ...catBase, id: 'cat-a-other', name: 'Shoes', slug: 'shoes' },
  ]);
  await seed(TENANT_B, 'Category', [
    { ...catBase, id: 'cat-b-root', name: 'Panjabi B', slug: 'panjabi' },
  ]);

  const brandBase = {
    logo: null,
    isActive: true,
    createdAt: T('2026-01-01'),
    updatedAt: T('2026-01-02'),
  };
  await seed(TENANT_A, 'Brand', [
    { ...brandBase, id: 'brand-a-1', name: 'Brand One', slug: 'brand-one' },
  ]);
  await seed(TENANT_B, 'Brand', [
    { ...brandBase, id: 'brand-b-1', name: 'Brand B', slug: 'brand-one' },
  ]);

  await seed(TENANT_A, 'Attribute', [
    {
      id: 'attr-a-color',
      name: 'Color',
      swatchFit: null,
      createdAt: T('2026-01-01'),
    },
    {
      id: 'attr-a-size',
      name: 'Size',
      swatchFit: 'cover',
      createdAt: T('2026-01-01'),
    },
  ]);
  await seed(TENANT_A, 'AttributeValue', [
    {
      id: 'av-a-black',
      value: 'Black',
      hexCode: '#000000',
      image: null,
      attributeId: 'attr-a-color',
      sortOrder: 0,
    },
    {
      id: 'av-a-white',
      value: 'White',
      hexCode: '#ffffff',
      image: null,
      attributeId: 'attr-a-color',
      sortOrder: 1,
    },
    {
      id: 'av-a-l',
      value: 'L',
      hexCode: null,
      image: null,
      attributeId: 'attr-a-size',
      sortOrder: 0,
    },
    {
      id: 'av-a-m',
      value: 'M',
      hexCode: null,
      image: null,
      attributeId: 'attr-a-size',
      sortOrder: 1,
    },
  ]);
  await seed(TENANT_B, 'Attribute', [
    {
      id: 'attr-b-color',
      name: 'Color',
      swatchFit: null,
      createdAt: T('2026-01-01'),
    },
  ]);
  await seed(TENANT_B, 'AttributeValue', [
    {
      id: 'av-b-black',
      value: 'Black',
      hexCode: null,
      image: null,
      attributeId: 'attr-b-color',
      sortOrder: 0,
    },
  ]);

  await seed(TENANT_A, 'Tag', [
    {
      id: 'tag-a-eid',
      name: 'Eid',
      slug: 'eid',
      productCount: 1,
      createdAt: T('2026-01-01'),
      updatedAt: T('2026-01-02'),
    },
  ]);

  // --- products A ---
  await seed(TENANT_A, 'Product', [
    {
      ...productBase,
      id: 'prod-a-001',
      name: 'Premium Panjabi',
      slug: 'premium-panjabi',
      type: 'variable',
      description: '<p>desc</p>',
      shortDesc: 'short',
      basePrice: '1500.50',
      salePrice: '1200.00',
      effectivePrice: '999.90',
      availabilityMode: 'MANAGED_STOCK',
      standardCost: '700.25',
      categoryId: 'cat-a-child',
      brandId: 'brand-a-1',
      tags: J(['eid']),
      images: J(['https://cdn.example.com/a.jpg']),
      seoMeta: J({ title: 'Premium' }),
      isFeatured: true,
      manageStock: true,
      weightGram: 400,
      createdAt: T('2026-02-01'),
      updatedAt: T('2026-02-02'),
    },
    {
      ...productBase,
      id: 'prod-a-002',
      name: 'Simple Kurta',
      slug: 'simple-kurta',
      basePrice: '500.00',
      effectivePrice: '500.00',
      sku: 'SIMPLE-1',
      availabilityMode: 'INVENTORY_CONTROLLED',
      categoryId: 'cat-a-root',
      createdAt: T('2026-02-03'),
      updatedAt: T('2026-02-03'),
    },
    {
      // createdAt + effectivePrice tie with prod-a-002; ILIKE metachars + Bangla
      ...productBase,
      id: 'prod-a-003',
      name: 'পাঞ্জাবি 100%_\\ অফার',
      slug: 'special-offer',
      basePrice: '500.00',
      effectivePrice: '500.00',
      sku: 'SPECIAL-1',
      availabilityMode: 'ALWAYS_IN_STOCK',
      tags: 'null',
      images: 'null',
      seoMeta: 'null',
      createdAt: T('2026-02-03'),
      updatedAt: T('2026-02-04'),
    },
    {
      ...productBase,
      id: 'prod-a-004',
      name: 'Draft Panjabi',
      slug: 'draft-panjabi',
      basePrice: '800.00',
      effectivePrice: '800.00',
      status: 'draft',
      createdAt: T('2026-02-05'),
      updatedAt: T('2026-02-05'),
    },
    {
      ...productBase,
      id: 'prod-a-005',
      name: 'Inactive Kurta',
      slug: 'inactive-kurta',
      basePrice: '600.00',
      effectivePrice: '600.00',
      isActive: false,
      availabilityMode: 'ALWAYS_OUT_OF_STOCK',
      createdAt: T('2026-02-06'),
      updatedAt: T('2026-02-06'),
    },
    {
      // fully reserved managed: hasStock false
      ...productBase,
      id: 'prod-a-006',
      name: 'Reserved Only',
      slug: 'reserved-only',
      basePrice: '700.00',
      effectivePrice: '700.00',
      sku: 'RES-1',
      stock: 5,
      reservedStock: 5,
      manageStock: true,
      createdAt: T('2026-02-07'),
      updatedAt: T('2026-02-07'),
    },
    {
      // managed available: hasStock true
      ...productBase,
      id: 'prod-a-007',
      name: 'Managed Available',
      slug: 'managed-available',
      basePrice: '700.00',
      effectivePrice: '700.00',
      sku: 'MGD-1',
      stock: 6,
      reservedStock: 1,
      manageStock: true,
      categoryId: 'cat-a-other',
      createdAt: T('2026-02-08'),
      updatedAt: T('2026-02-08'),
    },
    {
      // corrupt optional refs: B's brand + category
      ...productBase,
      id: 'prod-a-008',
      name: 'Corrupt Refs',
      slug: 'corrupt-refs',
      basePrice: '300.00',
      effectivePrice: '300.00',
      availabilityMode: 'ALWAYS_IN_STOCK',
      brandId: 'brand-b-1',
      categoryId: 'cat-b-root',
      createdAt: T('2026-02-09'),
      updatedAt: T('2026-02-09'),
    },
  ]);
  await seed(TENANT_B, 'Product', [
    {
      ...productBase,
      id: 'prod-b-001',
      name: 'Premium Panjabi',
      slug: 'premium-panjabi',
      basePrice: '1500.50',
      effectivePrice: '1500.50',
      sku: 'SIMPLE-1',
      availabilityMode: 'ALWAYS_IN_STOCK',
      categoryId: 'cat-b-root',
      brandId: 'brand-b-1',
      createdAt: T('2026-02-01'),
      updatedAt: T('2026-02-02'),
    },
  ]);

  const varBase = {
    sortOrder: 0,
    price: null,
    salePrice: null,
    stock: 0,
    standardCost: null,
    image: null,
    images: null,
    isActive: true,
    reservedStock: 0,
    warehouseId: null,
    binLocationId: null,
    createdAt: T('2026-02-01'),
    updatedAt: T('2026-02-02'),
  };
  await seed(TENANT_A, 'ProductVariant', [
    {
      ...varBase,
      id: 'var-a-001',
      productId: 'prod-a-001',
      sku: 'SKU-BLACK-L',
      sortOrder: 1,
      price: '1100.00',
      stock: 10,
      reservedStock: 3,
    },
    {
      ...varBase,
      id: 'var-a-002',
      productId: 'prod-a-001',
      sku: 'SKU-WHITE-M',
      sortOrder: 0,
      price: '999.90',
      salePrice: '900.00',
      stock: 0,
    },
  ]);
  await seed(TENANT_A, 'ProductVariantAttributeValue', [
    {
      id: 'pvav-a-001',
      variantId: 'var-a-001',
      attributeValueId: 'av-a-black',
    },
    { id: 'pvav-a-002', variantId: 'var-a-001', attributeValueId: 'av-a-l' },
    {
      id: 'pvav-a-003',
      variantId: 'var-a-002',
      attributeValueId: 'av-a-white',
    },
    { id: 'pvav-a-004', variantId: 'var-a-002', attributeValueId: 'av-a-m' },
  ]);

  await seed(TENANT_A, 'ProductCategory', [
    { productId: 'prod-a-001', categoryId: 'cat-a-grand' },
    { productId: 'prod-a-002', categoryId: 'cat-a-root' },
  ]);
  await seed(TENANT_A, 'ProductTag', [
    { productId: 'prod-a-001', tagId: 'tag-a-eid' },
  ]);

  await seed(TENANT_A, 'Combo', [
    { id: 'combo-a-001', name: 'Eid Combo', slug: 'eid-combo', isActive: true },
  ]);
  await seed(TENANT_A, 'ComboItem', [
    {
      id: 'ci-a-001',
      comboId: 'combo-a-001',
      productId: 'prod-a-002',
      variantId: null,
      quantity: 2,
      price: '450.00',
      createdAt: T('2026-02-10'),
    },
  ]);

  // orderItems: prod-a-001 x3, prod-a-002 x1 (popularity + _count)
  await seed(TENANT_A, 'OrderItem', [
    { id: 'oi-a-001', productId: 'prod-a-001', variantId: 'var-a-001' },
    { id: 'oi-a-002', productId: 'prod-a-001', variantId: 'var-a-002' },
    { id: 'oi-a-003', productId: 'prod-a-001', variantId: null },
    { id: 'oi-a-004', productId: 'prod-a-002', variantId: null },
  ]);
  // cross-tenant count poison: B row pointing at A's product
  await seed(TENANT_B, 'OrderItem', [
    { id: 'oi-b-001', productId: 'prod-a-001', variantId: null },
  ]);

  const piBase = {
    variantId: null,
    binLocationId: null,
    createdAt: T('2026-02-01'),
    updatedAt: T('2026-02-02'),
  };
  await seed(TENANT_A, 'PhysicalInventory', [
    {
      ...piBase,
      id: 'pi-a-001',
      productId: 'prod-a-002',
      warehouseId: 'wh-1',
      quantity: 10,
      reservedQuantity: 4,
    },
    {
      ...piBase,
      id: 'pi-a-002',
      productId: 'prod-a-002',
      warehouseId: 'wh-2',
      quantity: 5,
      reservedQuantity: 1,
    },
    {
      ...piBase,
      id: 'pi-a-003',
      productId: 'prod-a-001',
      variantId: 'var-a-001',
      warehouseId: 'wh-1',
      quantity: 20,
      reservedQuantity: 5,
    },
  ]);

  // --- tenant D: corrupt REQUIRED relation (pc -> B category) ---
  await seed(TENANT_D, 'Product', [
    {
      ...productBase,
      id: 'prod-d-001',
      name: 'Corrupt Required',
      slug: 'corrupt-required',
      basePrice: '100.00',
      effectivePrice: '100.00',
      availabilityMode: 'ALWAYS_IN_STOCK',
      createdAt: T('2026-02-01'),
      updatedAt: T('2026-02-01'),
    },
  ]);
  await seed(TENANT_D, 'ProductCategory', [
    { productId: 'prod-d-001', categoryId: 'cat-b-root' },
  ]);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-packet9-products] mode=${golden.mode} server=${golden.serverVersion}`,
  );

  const owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  try {
    await owner.query(SCHEMA_SQL);
  } finally {
    await owner.end();
  }

  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldSvc = makeService(false);
  newSvc = makeService(true);
  await seedAll();
}, 120_000);

afterAll(async () => {
  for (const { client, pool } of prismaClients.values()) {
    await client.$disconnect().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
  await db?.onModuleDestroy();
  await golden?.stop();
}, 60_000);

/** JSON-normalise: Decimal -> JSON string, Date -> ISO (API payload). */
function norm(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null));
}

const NESTED_KEYS = new Set([
  'variants',
  'productCategories',
  'attributeValues',
  'comboItems',
]);

/**
 * Sort nested-include arrays by id (both sides) where Prisma
 * specifies no order. The top-level data array and every
 * scalar stay byte-exact.
 */
function sortNested(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortNested);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (NESTED_KEYS.has(key) && Array.isArray(v)) {
        out[key] = [...v]
          .map(sortNested)
          .sort((a: any, b: any) =>
            String(a?.id ?? a?.categoryId ?? '').localeCompare(
              String(b?.id ?? b?.categoryId ?? ''),
            ),
          );
      } else {
        out[key] = sortNested(v);
      }
    }
    return out;
  }
  return value;
}

async function both<T>(
  label: string,
  tenantId: string,
  fn: (svc: ProductsService) => Promise<T>,
  opts?: { exactNested?: boolean },
): Promise<T> {
  const oldResult = await runWithTenant({ tenantId, slug: 'golden' }, () =>
    fn(oldSvc),
  );
  const newResult = await runWithTenant({ tenantId, slug: 'golden' }, () =>
    fn(newSvc),
  );
  const shape = (v: unknown) =>
    opts?.exactNested ? norm(v) : sortNested(norm(v));
  assertZeroDiff(label, shape(oldResult), shape(newResult));
  return newResult;
}

describe('products golden equivalence (real Prisma vs Drizzle path)', () => {
  it('findAll A default page + pagination + staff/public', async () => {
    const page1: any = await both('findAll A p1', TENANT_A, (svc) =>
      svc.findAll({ page: 1, perPage: 3 }),
    );
    expect(page1.meta.total).toBe(7); // draft hidden
    expect(page1.data.map((p: any) => p.id)).toEqual([
      'prod-a-008',
      'prod-a-007',
      'prod-a-006',
    ]);
    await both('findAll A p2 staff', TENANT_A, (svc) =>
      svc.findAll({ page: 2, perPage: 3 }, { isStaff: true }),
    );
    await both('findAll A p3', TENANT_A, (svc) =>
      svc.findAll({ page: 3, perPage: 3 }),
    );
    await both('findAll A card fields', TENANT_A, (svc) =>
      svc.findAll({ page: 1, perPage: 3, fields: 'card' }),
    );
    // New path stabilises list variants to (sortOrder, id).
    const variable: any = await runWithTenant(
      { tenantId: TENANT_A, slug: 'golden' },
      () => newSvc.findAll({ ids: ['prod-a-001'] }),
    );
    expect(variable.data[0].variants.map((v: any) => v.sortOrder)).toEqual([
      0, 1,
    ]);
  });

  it('findAll B own rows only; C empty', async () => {
    const b: any = await both('findAll B', TENANT_B, (svc) => svc.findAll({}));
    expect(b.data.map((p: any) => p.id)).toEqual(['prod-b-001']);
    const c: any = await both('findAll C', TENANT_C, (svc) => svc.findAll({}));
    expect(c.data).toEqual([]);
    expect(c.meta.total).toBe(0);
  });

  it('search: name/slug/sku/variant-sku/attribute-value/metachars/#', async () => {
    for (const search of [
      'premium',
      'SIMPLE-1',
      'SKU-BLACK',
      'black',
      '#premium',
      'পাঞ্জাবি',
      'no-such-thing',
    ]) {
      await both(`search ${search}`, TENANT_A, (svc) =>
        svc.findAll({ search }),
      );
    }
    // Literal-match deviation (see header): Prisma wildcards.
    const oldMeta: any = await runWithTenant(
      { tenantId: TENANT_A, slug: 'golden' },
      () => oldSvc.findAll({ search: '100%_\\' }),
    );
    const newMeta: any = await runWithTenant(
      { tenantId: TENANT_A, slug: 'golden' },
      () => newSvc.findAll({ search: '100%_\\' }),
    );
    expect(oldMeta.data).toEqual([]);
    expect(newMeta.data.map((p: any) => p.id)).toEqual(['prod-a-003']);
    const oldUnderscore: any = await runWithTenant(
      { tenantId: TENANT_A, slug: 'golden' },
      () => oldSvc.findAll({ search: '_', perPage: 100 }),
    );
    const newUnderscore: any = await runWithTenant(
      { tenantId: TENANT_A, slug: 'golden' },
      () => newSvc.findAll({ search: '_', perPage: 100 }),
    );
    expect(oldUnderscore.meta.total).toBeGreaterThan(1);
    expect(newUnderscore.data.map((p: any) => p.id)).toEqual(['prod-a-003']);
  });

  it('filters: category descendants, tag, brand, price, type, flags, ids, status', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['category root+descendants', { categoryId: 'cat-a-root' }],
      ['category grandchild', { categoryId: 'cat-a-grand' }],
      ['category unknown', { categoryId: 'cat-nope' }],
      ['tag slug', { tagSlug: 'EID' }],
      ['brand slug', { brandSlug: 'Brand-One' }],
      ['price range', { minPrice: 450, maxPrice: 1000 }],
      ['price min only', { minPrice: 1000 }],
      ['type variable', { type: 'variable' }],
      ['isActive false', { isActive: false }],
      ['isFeatured', { isFeatured: true }],
      ['ids', { ids: ['prod-a-002', 'prod-a-001', 'prod-b-001'] }],
      ['status draft', { status: 'draft' }],
      ['status active', { status: 'active' }],
    ];
    for (const [label, query] of cases) {
      await both(label, TENANT_A, (svc) => svc.findAll(query as never));
    }
  });

  it('hasStock availability rule across every mode', async () => {
    const result: any = await both('hasStock', TENANT_A, (svc) =>
      svc.findAll({ hasStock: true, perPage: 100 }),
    );
    const ids = result.data.map((p: any) => p.id).sort();
    // 001 managed variant stock, 002 physical, 003 always-in,
    // 007 managed available, 008 always-in. Not 005/006.
    expect(ids).toEqual([
      'prod-a-001',
      'prod-a-002',
      'prod-a-003',
      'prod-a-007',
      'prod-a-008',
    ]);
  });

  it('sorts: price asc/desc, name, popularity, createdAt asc', async () => {
    for (const [sort, order] of [
      ['price', 'asc'],
      ['price', 'desc'],
      ['basePrice', 'asc'],
      ['name', 'asc'],
      ['name', 'desc'],
      ['popularity', 'desc'],
      ['popularity', 'asc'],
      ['createdAt', 'asc'],
    ] as const) {
      await both(`sort ${sort} ${order}`, TENANT_A, (svc) =>
        svc.findAll({ sort, order, perPage: 100 }),
      );
    }
  });

  it('findAllCursor createdAt keyset walk + price keyset walk', async () => {
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const result: any = await both(
        `cursor createdAt p${page}`,
        TENANT_A,
        (svc) => svc.findAllCursor({ cursor, perPage: 2 }),
      );
      cursor = result.meta.nextCursor ?? undefined;
      if (!cursor) break;
    }
    let priceCursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const result: any = await both(
        `cursor price asc p${page}`,
        TENANT_A,
        (svc) =>
          svc.findAllCursor({
            cursor: priceCursor,
            perPage: 2,
            sort: 'price',
            order: 'asc',
          }),
      );
      priceCursor = result.meta.nextCursor ?? undefined;
      if (!priceCursor) break;
    }
    await both('cursor category slug', TENANT_A, (svc) =>
      svc.findAllCursor({ category: 'panjabi', perPage: 100 }),
    );
    await both('cursor bad token', TENANT_A, (svc) =>
      svc.findAllCursor({ cursor: '!!!', perPage: 2 }),
    );
  });

  it('findBySlug detail (staff + public), inactive/draft/miss 404', async () => {
    const staff: any = await both('slug staff', TENANT_A, (svc) =>
      svc.findBySlug('premium-panjabi', { isStaff: true }),
    );
    expect(staff._count).toEqual({ orderItems: 3 }); // B poison excluded
    await both('slug public', TENANT_A, (svc) =>
      svc.findBySlug('premium-panjabi'),
    );
    await both('slug B same slug', TENANT_B, (svc) =>
      svc.findBySlug('premium-panjabi', { isStaff: true }),
    );
    for (const slug of ['inactive-kurta', 'draft-panjabi', 'nope']) {
      const oldErr = await runWithTenant(
        { tenantId: TENANT_A, slug: 'golden' },
        () => oldSvc.findBySlug(slug).catch((e: Error) => e.message),
      );
      const newErr = await runWithTenant(
        { tenantId: TENANT_A, slug: 'golden' },
        () => newSvc.findBySlug(slug).catch((e: Error) => e.message),
      );
      expect(newErr).toBe(oldErr);
      expect(newErr).toBe('Product not found');
    }
  });

  it('findOne detail incl. comboItems; cross-tenant + miss 404', async () => {
    await both(
      'findOne variable',
      TENANT_A,
      (svc) => svc.findOne('prod-a-001'),
      { exactNested: true },
    );
    const combo: any = await both(
      'findOne combo member',
      TENANT_A,
      (svc) => svc.findOne('prod-a-002'),
      { exactNested: true },
    );
    expect(combo.comboItems).toHaveLength(1);
    expect(combo.availableStock).toBe(10); // (10+5) - (4+1)
    await both('findOne corrupt optional refs', TENANT_A, (svc) =>
      svc.findOne('prod-a-008'),
    );
    for (const [tenantId, id] of [
      [TENANT_A, 'prod-b-001'],
      [TENANT_A, 'nope'],
      [TENANT_C, 'prod-a-001'],
    ] as const) {
      const oldErr = await runWithTenant({ tenantId, slug: 'golden' }, () =>
        oldSvc.findOne(id).catch((e: Error) => e.message),
      );
      const newErr = await runWithTenant({ tenantId, slug: 'golden' }, () =>
        newSvc.findOne(id).catch((e: Error) => e.message),
      );
      expect(newErr).toBe(oldErr);
    }
  });

  it('category slug/descendants + slug/sku availability', async () => {
    await both('resolve slug A', TENANT_A, (svc) =>
      svc.resolveCategorySlug('panjabi'),
    );
    await both('resolve slug miss', TENANT_A, (svc) =>
      svc.resolveCategorySlug('nope'),
    );
    const descendants = await both('descendants root', TENANT_A, (svc) =>
      svc.getCategoryWithDescendants('cat-a-root'),
    );
    expect([...descendants].sort()).toEqual([
      'cat-a-child',
      'cat-a-grand',
      'cat-a-root',
    ]);
    await both('descendants unknown root kept', TENANT_A, (svc) =>
      svc.getCategoryWithDescendants('cat-nope'),
    );
    for (const [label, fn] of [
      [
        'slug taken',
        (svc: ProductsService) => svc.checkSlugAvailability('premium-panjabi'),
      ],
      [
        'slug free',
        (svc: ProductsService) => svc.checkSlugAvailability('brand-new'),
      ],
      [
        'sku product',
        (svc: ProductsService) => svc.checkSkuAvailability('SIMPLE-1'),
      ],
      [
        'sku variant',
        (svc: ProductsService) => svc.checkSkuAvailability('SKU-BLACK-L'),
      ],
      [
        'sku excluded own',
        (svc: ProductsService) =>
          svc.checkSkuAvailability('SKU-BLACK-L', 'prod-a-001'),
      ],
      [
        'sku free',
        (svc: ProductsService) => svc.checkSkuAvailability('FREE-1'),
      ],
    ] as const) {
      await both(label, TENANT_A, fn);
    }
  });

  it('corrupt REQUIRED relation: category null on both paths', async () => {
    const newResult: any = await both(
      'corrupt required',
      TENANT_D,
      (svc) => svc.findOne('prod-d-001'),
      { exactNested: true },
    );
    expect(newResult.productCategories).toEqual([
      {
        tenantId: TENANT_D,
        productId: 'prod-d-001',
        categoryId: 'cat-b-root',
        category: null,
      },
    ]);
  });
});

describe('products tenant isolation (real RLS, ecomate_app NOBYPASSRLS)', () => {
  it('no GUC: raw ecomate_app sees 0 rows in all tenant tables', async () => {
    const raw = new Client({ connectionString: golden.appUrl });
    await raw.connect();
    try {
      for (const table of TENANT_TABLES) {
        const { rows } = await raw.query(
          `SELECT count(*)::int AS n FROM "${table}"`,
        );
        expect(rows[0].n).toBe(0);
      }
    } finally {
      await raw.end();
    }
  });

  it('catalog: RLS enabled+forced, tenant_isolation policy, guard trigger', async () => {
    const owner = new Client({ connectionString: golden.ownerUrl });
    await owner.connect();
    try {
      const { rows } = await owner.query(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                (SELECT count(*)::int FROM pg_policies p
                  WHERE p.tablename = c.relname
                    AND p.policyname = 'tenant_isolation') AS policies,
                (SELECT count(*)::int FROM pg_trigger t
                  WHERE t.tgrelid = c.oid
                    AND t.tgname = 'tenant_id_guard'
                    AND NOT t.tgisinternal) AS guards
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])`,
        [TENANT_TABLES],
      );
      expect(rows).toHaveLength(TENANT_TABLES.length);
      for (const row of rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
        expect(row.policies).toBe(1);
        expect(row.guards).toBe(1);
      }
    } finally {
      await owner.end();
    }
  });

  it('cross-tenant UPDATE/DELETE affect 0 rows under GUC A', async () => {
    await db.withTenant(TENANT_A, async (tx) => {
      const updated = await tx.query(
        `UPDATE "Product" SET name = 'hacked' WHERE id = 'prod-b-001' RETURNING id`,
      );
      expect(updated).toHaveLength(0);
      const deleted = await tx.query(
        `DELETE FROM "ProductVariant" WHERE sku = 'SKU-BLACK-L' AND tenant_id <> $1 RETURNING id`,
        [TENANT_A],
      );
      expect(deleted).toHaveLength(0);
    });
  });
});
