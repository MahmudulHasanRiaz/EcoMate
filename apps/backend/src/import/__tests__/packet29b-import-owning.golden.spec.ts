import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { ImportService } from '../import.service';
import { OrderImportService } from '../order-import.service';

/**
 * Golden embedded-PG, packet29-B import owning closures
 * ('import.product-group' + 'import.order-create', flag OFF in
 * prod): service-level whole-tx proof on real PostgreSQL + FORCE
 * RLS. Preload/ensureStatuses legs are faked empty (separate
 * closures); every write under test is real SQL.
 *  - 8 parallel product imports (create mode): exactly 1 product,
 *    2 variants, 1 category/tag/brand/attribute; parent price
 *    filled exact 100.01; losers skip.
 *  - parallel update-mode re-imports: still 1/2 rows, price exact.
 *  - 8 parallel order imports: exactly 1 order + 1 item, exact
 *    money; losers skipped via displayId claim.
 *  - cross-tenant: same SKU/displayId succeed independently;
 *    no-tenant GUC sees 0 rows.
 * Run: PACKET29B_GOLDEN=1 npx jest packet29b-import-owning.golden --runInBand
 */
const describeGolden =
  process.env.PACKET29B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

const TABLES = [
  'Category',
  'Tag',
  'Brand',
  'Attribute',
  'AttributeValue',
  'Product',
  'ProductVariant',
  'ProductCategory',
  'ProductTag',
  'ProductVariantAttributeValue',
  'Order',
  'OrderItem',
  'SystemSetting',
  'Warehouse',
];
const rls = (t: string) => `
ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "${t}"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "${t}"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "${t}" TO ecomate_app;`;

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
CREATE TYPE "AvailabilityMode" AS ENUM ('ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK','MANAGED_STOCK','INVENTORY_CONTROLLED');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED','REFUNDED');
CREATE TABLE "Category" (tenant_id uuid NOT NULL, id text PRIMARY KEY, name text NOT NULL, slug text NOT NULL, "parentId" text, image text, "sortOrder" int NOT NULL DEFAULT 0, "showInMenu" boolean NOT NULL DEFAULT true, "menuSortOrder" int NOT NULL DEFAULT 0, "isActive" boolean NOT NULL DEFAULT true, "createdAt" timestamp(3) NOT NULL, "updatedAt" timestamp(3) NOT NULL, "sizeChartId" text, UNIQUE (tenant_id, slug));
CREATE TABLE "Tag" (tenant_id uuid NOT NULL, id text PRIMARY KEY, name text NOT NULL, slug text NOT NULL, "productCount" int NOT NULL DEFAULT 0, "createdAt" timestamp(3) NOT NULL, "updatedAt" timestamp(3) NOT NULL, UNIQUE (tenant_id, slug), UNIQUE (tenant_id, name));
CREATE TABLE "Brand" (tenant_id uuid NOT NULL, id text PRIMARY KEY, name text NOT NULL, slug text NOT NULL, logo text, "isActive" boolean NOT NULL DEFAULT true, "createdAt" timestamp(3) NOT NULL, "updatedAt" timestamp(3) NOT NULL, UNIQUE (tenant_id, slug));
CREATE TABLE "Attribute" (tenant_id uuid NOT NULL, id text PRIMARY KEY, name text NOT NULL, "swatchFit" text, "createdAt" timestamp(3) NOT NULL, UNIQUE (tenant_id, name));
CREATE TABLE "AttributeValue" (tenant_id uuid NOT NULL, id text PRIMARY KEY, value text NOT NULL, "hexCode" text, image text, "attributeId" text NOT NULL REFERENCES "Attribute"(id) ON DELETE CASCADE, "sortOrder" int NOT NULL DEFAULT 0, UNIQUE (tenant_id, "attributeId", value));
CREATE TABLE "Product" (tenant_id uuid NOT NULL, id text PRIMARY KEY, name text NOT NULL, slug text NOT NULL, sku text, type text NOT NULL DEFAULT 'simple', description text, "shortDesc" text, "basePrice" numeric(10,2) NOT NULL, "salePrice" numeric(10,2), "effectivePrice" numeric(10,2) NOT NULL DEFAULT 0, stock int NOT NULL DEFAULT 0, "categoryId" text, "brandId" text, tags jsonb NOT NULL DEFAULT '[]', images jsonb NOT NULL DEFAULT '[]', "seoMeta" jsonb NOT NULL DEFAULT '{}', "isFeatured" boolean NOT NULL DEFAULT false, "isActive" boolean NOT NULL DEFAULT true, status text NOT NULL DEFAULT 'active', "manageStock" boolean NOT NULL DEFAULT false, "availabilityMode" "AvailabilityMode" NOT NULL DEFAULT 'MANAGED_STOCK', "createdAt" timestamp(3) NOT NULL, "updatedAt" timestamp(3) NOT NULL, UNIQUE (tenant_id, slug));
CREATE TABLE "ProductVariant" (tenant_id uuid NOT NULL, id text PRIMARY KEY, "productId" text NOT NULL REFERENCES "Product"(id) ON DELETE CASCADE, sku text NOT NULL, "sortOrder" int NOT NULL DEFAULT 0, price numeric(10,2), "salePrice" numeric(10,2), stock int NOT NULL DEFAULT 0, image text, images jsonb, "isActive" boolean NOT NULL DEFAULT true, "createdAt" timestamp(3) NOT NULL, "updatedAt" timestamp(3) NOT NULL, UNIQUE (tenant_id, sku));
CREATE TABLE "ProductCategory" (tenant_id uuid NOT NULL, "productId" text NOT NULL REFERENCES "Product"(id) ON DELETE CASCADE, "categoryId" text NOT NULL REFERENCES "Category"(id) ON DELETE CASCADE, PRIMARY KEY ("productId","categoryId"));
CREATE TABLE "ProductTag" (tenant_id uuid NOT NULL, "productId" text NOT NULL REFERENCES "Product"(id) ON DELETE CASCADE, "tagId" text NOT NULL REFERENCES "Tag"(id) ON DELETE CASCADE, PRIMARY KEY ("productId","tagId"));
CREATE TABLE "ProductVariantAttributeValue" (tenant_id uuid NOT NULL, id text PRIMARY KEY, "variantId" text NOT NULL REFERENCES "ProductVariant"(id) ON DELETE CASCADE, "attributeValueId" text NOT NULL REFERENCES "AttributeValue"(id) ON DELETE CASCADE, UNIQUE ("variantId","attributeValueId"));
CREATE TABLE "Order" (tenant_id uuid NOT NULL, id text PRIMARY KEY, "displayId" text NOT NULL, "customerId" text, "statusId" text NOT NULL, subtotal numeric(10,2) NOT NULL, "shippingCharge" numeric(10,2) NOT NULL DEFAULT 0, discount numeric(10,2) NOT NULL DEFAULT 0, "discountType" text NOT NULL DEFAULT 'flat', total numeric(10,2) NOT NULL, "shippingAddress" jsonb, "customerNotes" text, "guestName" text, "guestPhone" text, "customerEmail" text, "customerPhone" text, "customerFirstName" text, "customerLastName" text, "customerCity" text, "customerState" text, "customerZip" text, "customerCountry" text, "paymentOptionType" "PaymentOptionType", "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'PAYMENT_PENDING', "viewToken" text UNIQUE, timeline jsonb, "firstDeliveredAt" timestamp(3), "revenueDate" timestamp(3), "revenueDateSource" text, "createdAt" timestamp(3) NOT NULL, "updatedAt" timestamp(3) NOT NULL, UNIQUE (tenant_id, "displayId"));
CREATE TABLE "OrderItem" (tenant_id uuid NOT NULL, id text PRIMARY KEY, "orderId" text NOT NULL REFERENCES "Order"(id) ON DELETE CASCADE, "productId" text, "variantId" text, quantity int NOT NULL DEFAULT 1, price numeric(10,2) NOT NULL, "createdAt" timestamp(3) NOT NULL);
CREATE TABLE "SystemSetting" (tenant_id uuid NOT NULL, key text NOT NULL, value text NOT NULL, "updatedAt" timestamp(3) NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, key));
CREATE TABLE "Warehouse" (tenant_id uuid NOT NULL, id text PRIMARY KEY, name text NOT NULL, slug text NOT NULL, type text NOT NULL DEFAULT 'main', "isActive" boolean NOT NULL DEFAULT true, "createdAt" timestamp(3) NOT NULL, "updatedAt" timestamp(3) NOT NULL);
${TABLES.map(rls).join('\n')}
`;

const REGISTERED = {
  'import.reads': { owner: 't', description: 't', expiry: 't' },
  'import.ensure-statuses': { owner: 't', description: 't', expiry: 't' },
  'import.product-group': { owner: 't', description: 't', expiry: 't' },
  'import.order-create': { owner: 't', description: 't', expiry: 't' },
};
const makeFlags = () =>
  new ClosureFlagsService({
    env: {
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'import.product-group,import.order-create',
    } as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });

const empty = jest.fn(async () => []);
function productPrisma() {
  return {
    category: {
      findMany: empty,
      aggregate: jest.fn(async () => ({ _max: { sortOrder: null } })),
    },
    tag: { findMany: empty },
    brand: { findMany: empty },
    attribute: { findMany: empty },
    media: { findMany: empty },
    product: { findMany: empty },
    productVariant: { findMany: empty },
  };
}
const productCsv = (v1Price: string) =>
  [
    'ID,Type,SKU,Name,Published,Regular price,Stock,Categories,Tags,Brands,Attribute 1 name,Attribute 1 value(s),Parent',
    '1,variable,P1,Shirt,1,,0,Clothing,Cotton,Acme,Color,"Red, Blue",',
    `2,variation,V1,Shirt Red,1,${v1Price},5,,,,Color,Red,id:1`,
    '3,variation,V2,Shirt Blue,1,200,3,,,,Color,Blue,id:1',
  ].join('\n');
const orderCsv = [
  'order_id,order_number,order_date,status,shipping_total,discount_total,fee_total,order_total,order_subtotal,payment_method,billing_first_name,billing_phone,line_item_1',
  '9001,9001,2026-12-01T10:00:00,processing,60,0,0,261.01,201.01,cod,Guest,,name:Shirt|sku:V1|quantity:2|total:201.01',
].join('\n');

describeGolden('packet29-B import owning golden', () => {
  let golden: GoldenDb;
  let db: DatabaseService;
  let importService: ImportService;
  let orderService: OrderImportService;

  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet29b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet29b',
    };
    db = new DatabaseService({ config });
    const media = {
      ingestFromUrl: jest.fn(async (url: string) => ({ url })),
      syncEntityImages: jest.fn(
        async (_k: string, _id: string, urls: string[]) => urls,
      ),
    };
    importService = new ImportService(
      productPrisma() as never,
      media as never,
      { invalidateByPrefix: jest.fn(async () => undefined) } as never,
      undefined,
      { syncEffectivePrice: jest.fn(async () => null) } as never,
      undefined,
      undefined,
      db,
      makeFlags(),
    );
    const orderPrisma = {
      orderStatus: {
        findMany: jest.fn(async () => [
          { id: 'st-pending', name: 'Pending' },
          { id: 'st-confirmed', name: 'Confirmed' },
          { id: 'st-delivered', name: 'Delivered' },
          { id: 'st-cancelled', name: 'Cancelled' },
          { id: 'st-returned', name: 'Returned' },
          { id: 'st-hold', name: 'Hold' },
          { id: 'st-shipping', name: 'Shipping' },
        ]),
        create: jest.fn(async () => {
          throw new Error('prisma status create must not run');
        }),
      },
      product: { findMany: empty },
      productVariant: { findMany: empty },
      userProfile: { findMany: empty },
      order: {
        findFirst: jest.fn(async () => {
          throw new Error('prisma order check must not run');
        }),
      },
      $transaction: jest.fn(async () => {
        throw new Error('prisma tx must not run');
      }),
    };
    orderService = new OrderImportService(
      orderPrisma as never,
      {
        findOrCreateCustomer: jest.fn(async () => ({ id: 'cust-1' })),
      } as never,
      undefined,
      db,
      makeFlags(),
    );
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
    runWithTenant({ tenantId, slug: 't' }, fn);
  const count = async (tenantId: string, table: string) =>
    db.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT count(*)::text AS c FROM "${table}" WHERE tenant_id = $1`,
        [tenantId],
      );
      return Number(rows[0].c);
    });

  it('8 parallel product imports: exactly one group lands', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        inTenant(TENANT_A, () =>
          importService.importFromCsv(productCsv('100.005'), {
            mode: 'create',
          }),
        ),
      ),
    );
    const created = results.reduce((n, r) => n + r.summary.productsCreated, 0);
    expect(created).toBe(1);
    expect(await count(TENANT_A, 'Product')).toBe(1);
    expect(await count(TENANT_A, 'ProductVariant')).toBe(2);
    expect(await count(TENANT_A, 'Category')).toBe(1);
    expect(await count(TENANT_A, 'Tag')).toBe(1);
    expect(await count(TENANT_A, 'Brand')).toBe(1);
    expect(await count(TENANT_A, 'Attribute')).toBe(1);
    expect(await count(TENANT_A, 'AttributeValue')).toBe(2);
    expect(await count(TENANT_A, 'ProductVariantAttributeValue')).toBe(2);
    await db.withTenant(TENANT_A, async (tx) => {
      const p = await tx.query(
        `SELECT "basePrice"::text AS "basePrice", type FROM "Product" WHERE tenant_id = $1 AND sku = 'P1'`,
        [TENANT_A],
      );
      expect(p).toEqual([{ basePrice: '100.01', type: 'variable' }]);
      const v = await tx.query(
        `SELECT price::text AS price, stock FROM "ProductVariant" WHERE tenant_id = $1 AND sku = 'V1'`,
        [TENANT_A],
      );
      expect(v).toEqual([{ price: '100.01', stock: 5 }]);
    });
  });

  it('parallel update re-imports: no duplicates, exact price', async () => {
    await Promise.all(
      Array.from({ length: 4 }, () =>
        inTenant(TENANT_A, () =>
          importService.importFromCsv(productCsv('150.255'), {
            mode: 'update',
          }),
        ),
      ),
    );
    expect(await count(TENANT_A, 'Product')).toBe(1);
    expect(await count(TENANT_A, 'ProductVariant')).toBe(2);
    await db.withTenant(TENANT_A, async (tx) => {
      const v = await tx.query(
        `SELECT price::text AS price FROM "ProductVariant" WHERE tenant_id = $1 AND sku = 'V1'`,
        [TENANT_A],
      );
      expect(v[0].price).toBe('150.26');
    });
  });

  it('8 parallel order imports: exactly one order + item, exact money', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        inTenant(TENANT_A, () => orderService.importFromCsv(orderCsv)),
      ),
    );
    expect(results.reduce((n, r) => n + r.summary.ordersImported, 0)).toBe(1);
    expect(results.reduce((n, r) => n + r.summary.ordersSkipped, 0)).toBe(7);
    expect(await count(TENANT_A, 'Order')).toBe(1);
    expect(await count(TENANT_A, 'OrderItem')).toBe(1);
    await db.withTenant(TENANT_A, async (tx) => {
      const o = await tx.query(
        `SELECT total::text AS total, subtotal::text AS subtotal, "paymentStatus"::text AS ps FROM "Order" WHERE tenant_id = $1 AND "displayId" = 'WC-9001'`,
        [TENANT_A],
      );
      expect(o).toEqual([
        { total: '261.01', subtotal: '201.01', ps: 'UNPAID' },
      ]);
      const item = await tx.query(
        `SELECT quantity, price::text AS price FROM "OrderItem" WHERE tenant_id = $1`,
        [TENANT_A],
      );
      expect(item).toEqual([{ quantity: 2, price: '100.51' }]);
    });
  });

  it('cross-tenant same SKU/displayId independent; no-tenant sees 0', async () => {
    const p = await inTenant(TENANT_B, () =>
      importService.importFromCsv(productCsv('100.005'), { mode: 'create' }),
    );
    expect(p.summary.productsCreated).toBe(1);
    const o = await inTenant(TENANT_B, () =>
      orderService.importFromCsv(orderCsv),
    );
    expect(o.summary.ordersImported).toBe(1);
    expect(await count(TENANT_B, 'Product')).toBe(1);
    expect(await count(TENANT_A, 'Product')).toBe(1);

    const app = new Client({ connectionString: golden.appUrl });
    try {
      await app.connect();
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.tenant_id', '', true)`);
      const rows = await app.query(`SELECT count(*)::text AS c FROM "Product"`);
      expect(rows.rows[0].c).toBe('0');
      await app.query('ROLLBACK');
    } finally {
      await app.end().catch(() => undefined);
    }
  });
});
