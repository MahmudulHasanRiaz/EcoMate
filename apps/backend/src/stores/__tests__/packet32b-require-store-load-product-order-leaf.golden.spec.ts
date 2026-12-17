import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { StoresProductSyncDrizzleRepository } from '../stores-product-sync-drizzle.repository';
import { StoresOrderSyncDrizzleRepository } from '../orders/stores-order-sync-drizzle.repository';
import { readEcoMateFields } from '../sync/field-matrix';

/**
 * Golden, packet32-B (DEC-22, flags OFF in prod): real
 * embedded PG, FORCE RLS + tenant guard trigger.
 * - requireStoreRow: non-secret scalars + settings subkeys;
 *   sentinel values planted in settings/identityFingerprint
 *   never appear in the returned shape; cross-tenant null.
 * - loadProductDeep: full deep-include shape (variants +
 *   attributeValues, brand, tags, sizeChart resolution
 *   legs), canonical decimal strings, readEcoMateFields
 *   equivalence, cross-tenant null.
 * - ingestPostCreateInTx leaf inside a caller tx standing
 *   in for orders.create: atomic commit of order+mapping+
 *   extras+snapshot; mapping collision rolls the order
 *   back (P2002, no orphan); bridge/attribution failures
 *   savepoint-isolated (BR-13); concurrent leaves exactly
 *   one winner.
 *
 * Run: PACKET32B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet32b-require-store-load-product-order-leaf.golden --runInBand
 */
const describeGolden =
  process.env.PACKET32B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;
const SENTINEL = 'SENTINEL-NEVER-SELECT';

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TYPE "StoreKind" AS ENUM ('NATIVE','WOOCOMMERCE','SHOPIFY','CUSTOM');
CREATE TYPE "StoreStatus" AS ENUM ('PENDING','CONNECTED','DISCONNECTED','AUTH_FAILED','ATTENTION_REQUIRED');
CREATE TYPE "StoreHealthState" AS ENUM ('HEALTHY','ATTENTION_REQUIRED','ERROR','DISCONNECTED');
CREATE TYPE "AvailabilityMode" AS ENUM ('MANAGED_STOCK','INVENTORY_CONTROLLED','ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK');
CREATE TABLE "Store" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "kind" "StoreKind" NOT NULL, "name" TEXT NOT NULL, "logoUrl" TEXT,
  "domainNormalised" TEXT, "identityFingerprint" TEXT UNIQUE,
  "providerStoreId" TEXT,
  "status" "StoreStatus" NOT NULL DEFAULT 'PENDING',
  "healthState" "StoreHealthState" NOT NULL DEFAULT 'DISCONNECTED',
  "autoSyncEnabled" BOOLEAN NOT NULL DEFAULT true, "settings" JSONB DEFAULT '{}',
  "pluginVersion" TEXT, "capabilities" JSONB,
  "lastSyncAt" TIMESTAMP(3), "lastHealthCheckAt" TIMESTAMP(3),
  "lastError" TEXT, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Brand" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "logo" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "SizeChart" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "description" TEXT, "image" TEXT,
  "tableData" JSONB DEFAULT '[]', "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Category" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "parentId" TEXT, "image" TEXT,
  "sortOrder" INT NOT NULL DEFAULT 0, "showInMenu" BOOLEAN NOT NULL DEFAULT true,
  "menuSortOrder" INT NOT NULL DEFAULT 0, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" ${TS}, "updatedAt" ${TS}, "sizeChartId" TEXT);
CREATE TABLE "Product" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "type" TEXT NOT NULL DEFAULT 'simple',
  "description" TEXT, "shortDesc" TEXT,
  "basePrice" DECIMAL(10,2) NOT NULL, "salePrice" DECIMAL(10,2),
  "effectivePrice" DECIMAL(10,2) NOT NULL DEFAULT 0, "sku" TEXT,
  "stock" INT NOT NULL DEFAULT 0, "lowStockQty" INT, "weightGram" INT,
  "customizations" JSONB,
  "availabilityMode" "AvailabilityMode" NOT NULL DEFAULT 'MANAGED_STOCK',
  "standardCost" DECIMAL(10,2), "categoryId" TEXT,
  "tags" JSONB DEFAULT '[]', "images" JSONB DEFAULT '[]',
  "seoMeta" JSONB DEFAULT '{}', "isFeatured" BOOLEAN NOT NULL DEFAULT false,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "status" TEXT NOT NULL DEFAULT 'active',
  "manageStock" BOOLEAN NOT NULL DEFAULT false,
  "syncManagedStock" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" ${TS}, "updatedAt" ${TS}, "brandId" TEXT,
  "reservedStock" INT NOT NULL DEFAULT 0, "warehouseId" TEXT,
  "defaultBinLocationId" TEXT, "sizeChartId" TEXT, "videoUrl" TEXT,
  "detailRows" JSONB, "descriptionSections" JSONB);
CREATE TABLE "ProductVariant" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT NOT NULL, "sku" TEXT NOT NULL,
  "sortOrder" INT NOT NULL DEFAULT 0,
  "price" DECIMAL(10,2), "salePrice" DECIMAL(10,2),
  "stock" INT NOT NULL DEFAULT 0, "standardCost" DECIMAL(10,2),
  "image" TEXT, "images" JSONB, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" ${TS}, "updatedAt" ${TS},
  "reservedStock" INT NOT NULL DEFAULT 0, "warehouseId" TEXT, "binLocationId" TEXT);
CREATE TABLE "ProductVariantAttributeValue" (${TENANT_COL},
  "id" TEXT NOT NULL PRIMARY KEY, "variantId" TEXT NOT NULL,
  "attributeValueId" TEXT NOT NULL, UNIQUE ("variantId", "attributeValueId"));
CREATE TABLE "ProductCategory" (${TENANT_COL}, "productId" TEXT NOT NULL,
  "categoryId" TEXT NOT NULL, PRIMARY KEY ("productId", "categoryId"));
CREATE TABLE "ProductTag" (${TENANT_COL}, "productId" TEXT NOT NULL,
  "tagId" TEXT NOT NULL, PRIMARY KEY ("productId", "tagId"));
CREATE TABLE "Order" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "total" DECIMAL(10,2) NOT NULL, "discount" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "discountType" TEXT, "paymentProof" JSONB,
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "StoreOrderMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "externalOrderId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL UNIQUE, "lastExternalStatus" TEXT,
  "externalUpdatedAt" TIMESTAMP(3), "lastPushedStatus" TEXT,
  "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("storeId", "externalOrderId"));
CREATE TABLE "TrackingSnapshot" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "eventId" TEXT NOT NULL UNIQUE, "eventType" TEXT NOT NULL,
  "orderId" TEXT, "eventTime" BIGINT NOT NULL, "actionSource" TEXT,
  "payload" JSONB NOT NULL, "createdAt" ${TS},
  UNIQUE ("tenant_id", "orderId", "eventType"));
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Store','Brand','SizeChart','Category','Product',
    'ProductVariant','ProductVariantAttributeValue','ProductCategory',
    'ProductTag','Order','StoreOrderMapping','TrackingSnapshot'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let productRepo: StoresProductSyncDrizzleRepository;
let orderRepo: StoresOrderSyncDrizzleRepository;

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "Store" (tenant_id, id, kind, name, status, "healthState", settings, "identityFingerprint", capabilities) ` +
        `VALUES ($1, $2, 'WOOCOMMERCE', 'Shop', 'CONNECTED', 'HEALTHY', $3::jsonb, $4, '{"products":true}'::jsonb)`,
      [
        tenantId,
        `store-${sfx}`,
        JSON.stringify({
          baseUrl: 'https://shop.example',
          shop: 'shop.example',
          apiSecret: SENTINEL,
          webhookSecret: SENTINEL,
        }),
        `${SENTINEL}-${sfx}`,
      ],
    );
    await tx.query(
      `INSERT INTO "Brand" (tenant_id, id, name, slug) VALUES ($1, $2, 'Brand', 'brand')`,
      [tenantId, `brand-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "SizeChart" (tenant_id, id, name, "tableData") VALUES ` +
        `($1, $2, 'Cat chart', '[{"size":"M","chest":40}]'::jsonb), ` +
        `($1, $3, 'Prod chart', '[{"size":"L"}]'::jsonb)`,
      [tenantId, `chart-cat-${sfx}`, `chart-prod-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "Category" (tenant_id, id, name, slug, "sizeChartId") VALUES ` +
        `($1, $2, 'Panjabi', 'panjabi', $3), ($1, $4, 'Plain', 'plain', NULL)`,
      [tenantId, `cat-${sfx}`, `chart-cat-${sfx}`, `cat2-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "Product" (tenant_id, id, name, slug, type, "basePrice", "salePrice", "effectivePrice", sku, stock, "categoryId", "brandId", images, "seoMeta") ` +
        `VALUES ($1, $2, 'Panjabi', 'panjabi', 'variable', 1250.50, 999.00, 999.00, 'SKU-1', 5, $3, $4, '["a.jpg","b.jpg"]'::jsonb, '{}'::jsonb)`,
      [tenantId, `prod-${sfx}`, `cat-${sfx}`, `brand-${sfx}`],
    );
    // Variants inserted out of sortOrder to prove deterministic order.
    await tx.query(
      `INSERT INTO "ProductVariant" (tenant_id, id, "productId", sku, "sortOrder", price, stock) VALUES ` +
        `($1, $2, $3, 'SKU-1-L', 1, 1300.00, 2), ($1, $4, $3, 'SKU-1-M', 0, 1250.50, 3)`,
      [tenantId, `var-l-${sfx}`, `prod-${sfx}`, `var-m-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "ProductVariantAttributeValue" (tenant_id, id, "variantId", "attributeValueId") VALUES ($1, $2, $3, 'val-m')`,
      [tenantId, `av-${sfx}`, `var-m-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "ProductCategory" (tenant_id, "productId", "categoryId") VALUES ($1, $2, $3), ($1, $2, $4)`,
      [tenantId, `prod-${sfx}`, `cat-${sfx}`, `cat2-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "ProductTag" (tenant_id, "productId", "tagId") VALUES ($1, $2, 'tag-1')`,
      [tenantId, `prod-${sfx}`],
    );
  });
}

describeGolden('packet32-B requireStore/loadProduct/order-leaf golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet32b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      poolMax: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet32b',
    };
    db = new DatabaseService({ config });
    productRepo = new StoresProductSyncDrizzleRepository(db);
    orderRepo = new StoresOrderSyncDrizzleRepository(db);
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('requireStoreRow: subkeys only, sentinel never surfaces, isolation', async () => {
    const store = await productRepo.requireStoreRow(TENANT_B, 'store-b');
    expect(store).toMatchObject({
      id: 'store-b',
      kind: 'WOOCOMMERCE',
      status: 'CONNECTED',
      healthState: 'HEALTHY',
      settings: { baseUrl: 'https://shop.example', shop: 'shop.example' },
    });
    expect(JSON.stringify(store)).not.toContain(SENTINEL);
    expect(store).not.toHaveProperty('identityFingerprint');
    await expect(
      productRepo.requireStoreRow(TENANT_B, 'store-a'),
    ).resolves.toBeNull();
  });

  it('loadProductDeep: deep shape + eco fields + isolation', async () => {
    const product = await productRepo.loadProductDeep(TENANT_B, 'prod-b');
    expect(product).toMatchObject({
      id: 'prod-b',
      basePrice: '1250.5',
      salePrice: '999',
      managedStockQuantity: 5,
      brand: { id: 'brand-b', name: 'Brand' },
      sizeChart: null,
      category: { sizeChart: { id: 'chart-cat-b' } },
    });
    const variants = product!.variants as Array<Record<string, unknown>>;
    expect(variants.map((v) => v.sku)).toEqual(['SKU-1-M', 'SKU-1-L']);
    expect(variants[0].price).toBe('1250.5');
    expect(variants[0].attributeValues).toEqual([
      expect.objectContaining({ attributeValueId: 'val-m' }),
    ]);
    expect(product!.productTags).toEqual([
      expect.objectContaining({ tagId: 'tag-1' }),
    ]);
    const pcs = product!.productCategories as Array<Record<string, unknown>>;
    expect(pcs).toHaveLength(2);
    expect(pcs.find((pc) => pc.categoryId === 'cat2-b')).toMatchObject({
      category: { sizeChart: null },
    });
    // Consumer equivalence: field-matrix reads the same values
    // it reads from the Prisma include (price hash input,
    // size_chart resolution via category leg).
    const eco = readEcoMateFields(product);
    expect(eco.price).toBe('1250.5');
    expect(eco.brand).toBe('brand-b');
    expect((eco.customFields as Record<string, unknown>).size_chart).toEqual([
      { size: 'M', chest: 40 },
    ]);
    await expect(
      productRepo.loadProductDeep(TENANT_B, 'prod-a'),
    ).resolves.toBeNull();
  });

  const leafInput = (orderId: string, externalOrderId: string) => ({
    orderId,
    storeId: 'store-b',
    externalOrderId,
    lastExternalStatus: 'processing',
    externalUpdatedAt: null,
    bridge: {
      discountTotal: '10.10',
      proofPatch: { gateway: 'bkash', source: 'external_store' },
    },
    attribution: {
      eventId: `attribution_intake_${orderId}`,
      eventTimeSeconds: 1700000000,
      payload: { source: 'external_store' },
    },
  });

  /** Caller tx standing in for the orders.create tx. */
  async function createWithLeaf(orderId: string, externalOrderId: string) {
    return db.withTenant(
      TENANT_B,
      async (tx) => {
        await tx.query(
          `INSERT INTO "Order" (tenant_id, id, total) VALUES ($1, $2, 100.00)`,
          [TENANT_B, orderId],
        );
        return orderRepo.ingestPostCreateInTx(
          tx,
          TENANT_B,
          leafInput(orderId, externalOrderId),
        );
      },
      { accessMode: 'read-write', operationClass: 'money' },
    );
  }

  async function orderRow(orderId: string) {
    const rows = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT id, total::text AS total, discount::text AS discount, "paymentProof" FROM "Order" WHERE tenant_id = $1 AND id = $2`,
        [TENANT_B, orderId],
      ),
    );
    return rows[0] ?? null;
  }

  it('leaf atomic commit: order + mapping + extras + snapshot together', async () => {
    const out = await createWithLeaf('ord-leaf-1', 'ext-leaf-1');
    expect(out).toMatchObject({
      appliedDiscount: '10.1',
      total: '89.90',
      bridgeError: null,
      attributionError: null,
    });
    expect(await orderRow('ord-leaf-1')).toMatchObject({
      total: '89.90',
      discount: '10.10',
      paymentProof: { gateway: 'bkash', source: 'external_store' },
    });
    const legs = await db.withTenant(TENANT_B, async (tx) => ({
      mapping: await tx.query(
        `SELECT "orderId" FROM "StoreOrderMapping" WHERE tenant_id = $1 AND "externalOrderId" = 'ext-leaf-1'`,
        [TENANT_B],
      ),
      snapshot: await tx.query(
        `SELECT "eventId" FROM "TrackingSnapshot" WHERE tenant_id = $1 AND "orderId" = 'ord-leaf-1'`,
        [TENANT_B],
      ),
    }));
    expect(legs.mapping).toEqual([{ orderId: 'ord-leaf-1' }]);
    expect(legs.snapshot).toHaveLength(1);
  });

  it('mapping collision rolls the order back (P2002, no orphan)', async () => {
    await expect(
      createWithLeaf('ord-leaf-2', 'ext-leaf-1'),
    ).rejects.toMatchObject({ code: 'P2002' });
    expect(await orderRow('ord-leaf-2')).toBeNull();
  });

  it('bridge + attribution PG failures savepoint-isolated (BR-13)', async () => {
    const out = await db.withTenant(
      TENANT_B,
      async (tx) => {
        await tx.query(
          `INSERT INTO "Order" (tenant_id, id, total) VALUES ($1, 'ord-leaf-3', 50.00)`,
          [TENANT_B],
        );
        return orderRepo.ingestPostCreateInTx(tx, TENANT_B, {
          ...leafInput('ord-leaf-3', 'ext-leaf-3'),
          // Invalid exact decimal -> bridge leg fails.
          bridge: { discountTotal: 'not-a-number', proofPatch: null },
          // Bigint overflow -> PG error inside attribution leg.
          attribution: {
            eventId: 'attribution_intake_ord-leaf-3',
            eventTimeSeconds: 1e30,
            payload: { source: 'external_store' },
          },
        });
      },
      { accessMode: 'read-write', operationClass: 'money' },
    );
    expect(out.bridgeError).toBeTruthy();
    expect(out.attributionError).toBeTruthy();
    // Order + mapping still committed.
    expect(await orderRow('ord-leaf-3')).toMatchObject({ total: '50.00' });
    const mapping = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT "orderId" FROM "StoreOrderMapping" WHERE tenant_id = $1 AND "externalOrderId" = 'ext-leaf-3'`,
        [TENANT_B],
      ),
    );
    expect(mapping).toEqual([{ orderId: 'ord-leaf-3' }]);
  });

  it('concurrent leaves: exactly one winner, loser order rolled back', async () => {
    const results = await Promise.allSettled([
      createWithLeaf('ord-race-1', 'ext-race'),
      createWithLeaf('ord-race-2', 'ext-race'),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'P2002',
    });
    const orders = await db.withTenant(TENANT_B, (tx) =>
      tx.query(
        `SELECT id FROM "Order" WHERE tenant_id = $1 AND id IN ('ord-race-1', 'ord-race-2')`,
        [TENANT_B],
      ),
    );
    expect(orders).toHaveLength(1);
  });
});
