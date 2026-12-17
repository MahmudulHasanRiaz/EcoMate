import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { StoresStockSyncDrizzleRepository } from '../stores-stock-sync-drizzle.repository';
import {
  STOCK_VERIFY,
  StockStatusSyncService,
} from '../sync/stock-status-sync.service';

/**
 * Golden twin-path, packet31-B (DEC-22, flag OFF in prod):
 * tenant A = StockStatusSyncService on Prisma (flag OFF),
 * tenant B = same service with proposed 'stores.stock-sync'
 * enabled. Provider/queue/run legs are identical fakes;
 * only the 20 direct Prisma legs differ.
 * Pinned divergences asserted explicitly: monotonic version
 * bump (8 parallel same-version -> exactly 1 advance, older
 * version never regresses), store settings subkey-only read
 * (secretNote never selected), deterministic notify order.
 *
 * Run: PACKET31B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet31b-stores-stock-sync.golden --runInBand
 */
const describeGolden =
  process.env.PACKET31B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `'2026-01-01T00:00:00Z'::timestamp`;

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
CREATE TYPE "AvailabilityMode" AS ENUM ('ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK','MANAGED_STOCK','INVENTORY_CONTROLLED');
CREATE TYPE "MappingOrigin" AS ENUM ('PUSH','IMPORT_CREATE','IMPORT_LINK');
CREATE TYPE "StoreAssignmentSource" AS ENUM ('MANUAL','RULE');
CREATE TYPE "MovementDirection" AS ENUM ('IN','OUT');
CREATE TYPE "ManagedStockMovementType" AS ENUM ('INITIAL','ORDER_DEDUCTION','MANUAL_ADD','MANUAL_REMOVE','ADJUSTMENT','RETURN','CANCEL_RELEASE','RESERVE','RELEASE','RETURN_HOLD','PURCHASE_RECEIVE');
CREATE TYPE "ReferenceEntity" AS ENUM ('ORDER','ORDER_ITEM','RETURN','MANUAL','ADJUSTMENT','IMPORT','PURCHASE');
CREATE TABLE "Store" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "kind" "StoreKind" NOT NULL, "name" TEXT NOT NULL, "logoUrl" TEXT,
  "domainNormalised" TEXT, "identityFingerprint" TEXT UNIQUE,
  "providerStoreId" TEXT, "status" "StoreStatus" NOT NULL DEFAULT 'PENDING',
  "healthState" "StoreHealthState" NOT NULL DEFAULT 'DISCONNECTED',
  "autoSyncEnabled" BOOLEAN NOT NULL DEFAULT true, "settings" JSONB DEFAULT '{}',
  "pluginVersion" TEXT, "capabilities" JSONB, "lastSyncAt" TIMESTAMP(3),
  "lastHealthCheckAt" TIMESTAMP(3), "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Product" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "type" TEXT NOT NULL DEFAULT 'simple',
  "description" TEXT, "shortDesc" TEXT, "basePrice" DECIMAL(10,2) NOT NULL,
  "salePrice" DECIMAL(10,2), "effectivePrice" DECIMAL(10,2) NOT NULL DEFAULT 0,
  "sku" TEXT, "stock" INT NOT NULL DEFAULT 0, "lowStockQty" INT,
  "weightGram" INT, "customizations" JSONB,
  "availabilityMode" "AvailabilityMode" NOT NULL DEFAULT 'MANAGED_STOCK',
  "standardCost" DECIMAL(10,2), "categoryId" TEXT, "tags" JSONB DEFAULT '[]',
  "images" JSONB DEFAULT '[]', "seoMeta" JSONB DEFAULT '{}',
  "isFeatured" BOOLEAN NOT NULL DEFAULT false,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "status" TEXT NOT NULL DEFAULT 'active',
  "manageStock" BOOLEAN NOT NULL DEFAULT false,
  "syncManagedStock" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "brandId" TEXT, "reservedStock" INT NOT NULL DEFAULT 0, "warehouseId" TEXT,
  "defaultBinLocationId" TEXT, "sizeChartId" TEXT, "videoUrl" TEXT,
  "detailRows" JSONB, "descriptionSections" JSONB, "reviews" JSONB,
  UNIQUE ("tenant_id", "slug"));
CREATE TABLE "ProductVariant" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT NOT NULL, "sku" TEXT NOT NULL,
  "sortOrder" INT NOT NULL DEFAULT 0, "price" DECIMAL(10,2),
  "salePrice" DECIMAL(10,2), "stock" INT NOT NULL DEFAULT 0,
  "standardCost" DECIMAL(10,2), "image" TEXT, "images" JSONB,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reservedStock" INT NOT NULL DEFAULT 0, "warehouseId" TEXT,
  "binLocationId" TEXT, UNIQUE ("tenant_id", "sku"));
CREATE TABLE "StoreProductMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "productId" TEXT NOT NULL, "externalId" TEXT NOT NULL,
  "externalUrl" TEXT, "origin" "MappingOrigin" NOT NULL DEFAULT 'PUSH',
  "lastEvaluatedVersion" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("storeId", "productId"), UNIQUE ("storeId", "externalId"));
CREATE TABLE "StoreVariantMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT NOT NULL,
  "externalId" TEXT NOT NULL, "origin" "MappingOrigin" NOT NULL DEFAULT 'PUSH',
  "lastEvaluatedVersion" TEXT, "externalImageId" TEXT, "imageSrcHash" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("storeId", "variantId"), UNIQUE ("storeId", "externalId"));
CREATE TABLE "ProductStoreAssignment" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "productId" TEXT NOT NULL,
  "source" "StoreAssignmentSource" NOT NULL DEFAULT 'MANUAL',
  "available" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("storeId", "productId"));
CREATE TABLE "ComboItem" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "comboId" TEXT NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT,
  "quantity" INT NOT NULL DEFAULT 1, "price" DECIMAL(10,2),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("comboId", "productId", "variantId"));
CREATE TABLE "PhysicalInventory" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT NOT NULL, "variantId" TEXT, "warehouseId" TEXT NOT NULL,
  "binLocationId" TEXT, "quantity" INT NOT NULL DEFAULT 0,
  "reservedQuantity" INT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "ManagedStockLedger" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT, "variantId" TEXT, "comboId" TEXT, "quantity" INT NOT NULL,
  "direction" "MovementDirection" NOT NULL,
  "type" "ManagedStockMovementType" NOT NULL,
  "stockBefore" INT, "stockAfter" INT, "reservedBefore" INT,
  "reservedAfter" INT, "referenceType" "ReferenceEntity", "referenceId" TEXT,
  "note" TEXT, "reason" TEXT, "performedById" TEXT,
  "performedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Store','Product','ProductVariant',
    'StoreProductMapping','StoreVariantMapping','ProductStoreAssignment',
    'ComboItem','PhysicalInventory','ManagedStockLedger'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEY = 'stores.stock-sync';
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEY }
      : {}) as NodeJS.ProcessEnv,
    registry: {
      [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
    } as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
let repo: StoresStockSyncDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const inA = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_A, slug: 'a' }, fn);
const inB = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_B, slug: 'b' }, fn);

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    const q = (sql: string, params: unknown[]) => tx.query(sql, params);
    await q(
      `INSERT INTO "Store" (tenant_id, id, kind, name, status, settings) VALUES ` +
        `($1,$2,'CUSTOM','Shop','CONNECTED',$3::jsonb),` +
        `($1,$4,'NATIVE','Own','CONNECTED','{}'),` +
        `($1,$5,'WOOCOMMERCE','Off','DISCONNECTED','{}')`,
      [
        tenantId,
        `store-${sfx}`,
        JSON.stringify({
          stockLowThreshold: 3,
          secretNote: 'SHOULD-NOT-SELECT',
        }),
        `native-${sfx}`,
        `off-${sfx}`,
      ],
    );
    await q(
      `INSERT INTO "Product" (tenant_id, id, name, slug, type, "basePrice", stock, "reservedStock", "availabilityMode", "updatedAt") VALUES ` +
        `($1,$2,'Tee','tee','simple',100,2,0,'MANAGED_STOCK',${TS}),` +
        `($1,$3,'Var','var','variable',100,0,0,'MANAGED_STOCK',${TS}),` +
        `($1,$4,'Inv','inv','simple',100,0,0,'INVENTORY_CONTROLLED',${TS}),` +
        `($1,$5,'Combo','combo','combo',100,0,0,'MANAGED_STOCK',${TS})`,
      [tenantId, `prod-${sfx}`, `vprod-${sfx}`, `iprod-${sfx}`, `cprod-${sfx}`],
    );
    await q(
      `INSERT INTO "ProductVariant" (tenant_id, id, "productId", sku, "sortOrder", stock, "reservedStock", "updatedAt") VALUES ` +
        `($1,$2,$3,'V-1',0,4,3,${TS}),($1,$4,$3,'V-2',1,9,0,${TS})`,
      [tenantId, `var-${sfx}`, `vprod-${sfx}`, `var2-${sfx}`],
    );
    await q(
      `INSERT INTO "StoreProductMapping" (tenant_id, id, "storeId", "productId", "externalId") VALUES ` +
        `($1,$2,$3,$4,'remote-1'),($1,$5,$3,$6,'remote-v'),($1,$7,$3,$8,'remote-i')`,
      [
        tenantId,
        `spm-${sfx}`,
        `store-${sfx}`,
        `prod-${sfx}`,
        `spmv-${sfx}`,
        `vprod-${sfx}`,
        `spmi-${sfx}`,
        `iprod-${sfx}`,
      ],
    );
    await q(
      `INSERT INTO "StoreVariantMapping" (tenant_id, id, "storeId", "productId", "variantId", "externalId") VALUES ($1,$2,$3,$4,$5,'remote-var-1')`,
      [tenantId, `svm-${sfx}`, `store-${sfx}`, `vprod-${sfx}`, `var-${sfx}`],
    );
    await q(
      `INSERT INTO "ProductStoreAssignment" (tenant_id, id, "storeId", "productId", available) VALUES ` +
        `($1,$2,$3,$4,true),($1,$5,$3,$6,true),($1,$7,$8,$4,true),($1,$9,$10,$4,true)`,
      [
        tenantId,
        `as1-${sfx}`,
        `store-${sfx}`,
        `prod-${sfx}`,
        `as2-${sfx}`,
        `vprod-${sfx}`,
        `as3-${sfx}`,
        `native-${sfx}`,
        `as4-${sfx}`,
        `off-${sfx}`,
      ],
    );
    // Exact Prisma skipCombo semantics: filtered by productId.
    await q(
      `INSERT INTO "ComboItem" (tenant_id, id, "comboId", "productId", "variantId") VALUES ($1,$2,$3,$3,$4)`,
      [tenantId, `ci-${sfx}`, `cprod-${sfx}`, `var-${sfx}`],
    );
    await q(
      `INSERT INTO "PhysicalInventory" (tenant_id, id, "productId", "variantId", "warehouseId", quantity, "reservedQuantity", "updatedAt") VALUES ` +
        `($1,$2,$3,NULL,'wh',10,3,'2026-01-03T00:00:00Z'::timestamp),` +
        `($1,$4,$3,NULL,'wh',5,1,'2026-01-02T00:00:00Z'::timestamp),` +
        `($1,$5,$6,$7,'wh',7,2,${TS})`,
      [
        tenantId,
        `pi1-${sfx}`,
        `iprod-${sfx}`,
        `pi2-${sfx}`,
        `pi3-${sfx}`,
        `vprod-${sfx}`,
        `var-${sfx}`,
      ],
    );
    await q(
      `INSERT INTO "ManagedStockLedger" (tenant_id, id, "productId", "variantId", quantity, direction, type, "performedAt") VALUES ` +
        `($1,$2,$3,NULL,2,'IN','INITIAL','2026-01-02T00:00:00Z'::timestamp),` +
        `($1,$4,$5,$6,1,'OUT','ORDER_DEDUCTION','2026-01-04T00:00:00Z'::timestamp)`,
      [
        tenantId,
        `led1-${sfx}`,
        `prod-${sfx}`,
        `led2-${sfx}`,
        `vprod-${sfx}`,
        `var-${sfx}`,
      ],
    );
  });
}

function makeService(on: boolean) {
  const remote = { qty: new Map<string, number>(), state: 'OUT_OF_STOCK' };
  const provider = {
    resolveCapabilities: async () => ({
      stockStatusFidelity: 'faithful',
      stockQuantity: true,
    }),
    readStockQuantity: async (_s: unknown, ref: { providerId: string }) =>
      remote.qty.get(ref.providerId) ?? 0,
    publishStockQuantity: async (
      _s: unknown,
      ref: { providerId: string },
      qty: number,
    ) => {
      remote.qty.set(ref.providerId, qty);
    },
    readVariantStockQuantity: async (
      _s: unknown,
      _p: unknown,
      ref: { providerId: string },
    ) => remote.qty.get(ref.providerId) ?? 0,
    publishVariantStockQuantity: async (
      _s: unknown,
      _p: unknown,
      ref: { providerId: string },
      qty: number,
    ) => {
      remote.qty.set(ref.providerId, qty);
    },
    readStockState: async () => remote.state,
    publishStockState: async (_s: unknown, _r: unknown, state: string) => {
      remote.state = state;
    },
  };
  const items: Record<string, unknown>[] = [];
  const enqueued: unknown[] = [];
  const runs = {
    begin: async () => ({ id: 'run-1' }),
    finish: async () => undefined,
    recordItem: async (_id: string, item: Record<string, unknown>) => {
      items.push(item);
    },
    recordAttempt: async () => undefined,
    upsertIssue: async () => undefined,
  };
  const queues = {
    replaceFinishedJob: async () => undefined,
    enqueue: async (...args: unknown[]) => {
      enqueued.push(args);
    },
  };
  const registry = { providerFor: () => provider };
  const svc = new StockStatusSyncService(
    prismaA,
    registry as never,
    runs as never,
    queues as never,
    {} as never,
    undefined,
    undefined,
    db as never,
    flags(on),
  );
  return { svc, remote, items, enqueued };
}

const strip = (v: unknown, sfx: string) =>
  JSON.parse(
    JSON.stringify(v).replace(new RegExp(`-${sfx}(?=["':])`, 'g'), '-X'),
  );

describeGolden('packet31-B stores stock-sync golden', () => {
  beforeAll(async () => {
    STOCK_VERIFY.delayMs = 0;
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet31b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet31b',
    };
    db = new DatabaseService({ config });
    repo = new StoresStockSyncDrizzleRepository(db);
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
  }, 120_000);

  afterAll(async () => {
    STOCK_VERIFY.delayMs = 2000;
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('twin: product quantity push + version bump zero-diff', async () => {
    const flow = async (on: boolean, sfx: string) => {
      const { svc, remote, items } = makeService(on);
      const res = await svc.evaluateProduct(
        `store-${sfx}`,
        `prod-${sfx}`,
        null,
        'run-1',
        { audit: false },
      );
      return { res, qty: remote.qty.get('remote-1'), items };
    };
    const a = await inA(() => flow(false, 'a'));
    const b = await inB(() => flow(true, 'b'));
    expect(b.res).toEqual(a.res);
    expect(b.qty).toBe(2);
    expect(strip(b.items, 'b')).toEqual(strip(a.items, 'a'));
    const mapA = await prismaA.storeProductMapping.findUnique({
      where: { storeId_productId: { storeId: 'store-a', productId: 'prod-a' } },
    });
    const mapB = await repo.productMapping(TENANT_B, 'store-b', 'prod-b');
    expect(mapB?.lastEvaluatedVersion).toBe(mapA.lastEvaluatedVersion);
    expect(mapB?.lastEvaluatedVersion).toBeTruthy();
  });

  it('twin: variant quantity push (parent mapping reads) zero-diff', async () => {
    const flow = async (on: boolean, sfx: string) => {
      const { svc, remote, items } = makeService(on);
      const res = await svc.evaluateProduct(
        `store-${sfx}`,
        `vprod-${sfx}`,
        `var-${sfx}`,
        'run-1',
        { audit: false },
      );
      return { res, qty: remote.qty.get('remote-var-1'), items };
    };
    const a = await inA(() => flow(false, 'a'));
    const b = await inB(() => flow(true, 'b'));
    expect(b.res).toEqual(a.res);
    expect(b.qty).toBe(1); // variant stock 4 - reserved 3, below threshold 3
    expect(strip(b.items, 'b')).toEqual(strip(a.items, 'a'));
  });

  it('twin: inventory-controlled desired + version + combo + notify', async () => {
    const flow = async (on: boolean, sfx: string) => {
      const { svc, items, enqueued } = makeService(on);
      const inv = await svc.evaluateProduct(
        `store-${sfx}`,
        `iprod-${sfx}`,
        null,
        'run-1',
        { audit: false },
      );
      const combo = await svc.evaluateProduct(
        `store-${sfx}`,
        `cprod-${sfx}`,
        null,
        'run-1',
        { audit: false },
      );
      await svc.notifyStockChanged(`prod-${sfx}`, null);
      return { inv, combo, items, enqueued };
    };
    const a = await inA(() => flow(false, 'a'));
    const b = await inB(() => flow(true, 'b'));
    expect(b.inv).toEqual(a.inv);
    expect(b.combo).toEqual(a.combo);
    expect(strip(b.items, 'b')).toEqual(strip(a.items, 'a'));
    // Notify fans out only to the connected non-NATIVE store.
    expect(b.enqueued).toHaveLength(1);
    expect(JSON.stringify(b.enqueued)).toContain('store-b');
    expect(JSON.stringify(b.enqueued)).not.toContain('native-b');
    // Exact physical arithmetic: (10-3)+(5-1)=11; variant row 7-2=5.
    expect(await repo.physicalQuantity(TENANT_B, 'iprod-b', null, false)).toBe(
      11,
    );
    expect(
      await repo.physicalQuantity(TENANT_B, 'vprod-b', 'var-b', false),
    ).toBe(5);
    expect(await repo.physicalQuantity(TENANT_B, 'vprod-b', null, true)).toBe(
      5,
    );
    expect(await repo.physicalQuantity(TENANT_B, 'vprod-b', null, false)).toBe(
      0,
    );
  });

  it('twin: sweep + audit paging reads', async () => {
    expect(await repo.sweepProductIds(TENANT_B, 'store-b')).toEqual([
      'prod-b',
      'vprod-b',
    ]);
    expect(
      await repo.auditAssignmentPage(TENANT_B, 'store-b', 'prod-b', 100),
    ).toEqual(['vprod-b']);
    const stores = await repo.auditStores(TENANT_B);
    expect(stores.map((s) => s.id)).toEqual(['store-b']);
    // Settings subkey only — secretNote never selected.
    expect(stores[0]?.settings).toEqual({ stockLowThreshold: 3 });
    const store = await repo.stockStore(TENANT_B, 'store-b');
    expect(JSON.stringify(store)).not.toContain('SHOULD-NOT-SELECT');
  });

  it('concurrency: monotonic bump exactly-once, never regresses', async () => {
    const version = '999999999999999:000000000000000';
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        repo.bumpProductVersion(TENANT_B, 'store-b', 'prod-b', version),
      ),
    );
    expect(results.filter((r) => r === 1)).toHaveLength(1);
    expect(results.filter((r) => r === 0)).toHaveLength(7);
    // Older version cannot regress; same version idempotent.
    expect(
      await repo.bumpProductVersion(
        TENANT_B,
        'store-b',
        'prod-b',
        '000000000000001:000000000000000',
      ),
    ).toBe(0);
    expect(
      await repo.bumpProductVersion(TENANT_B, 'store-b', 'prod-b', version),
    ).toBe(0);
    const map = await repo.productMapping(TENANT_B, 'store-b', 'prod-b');
    expect(map?.lastEvaluatedVersion).toBe(version);
  });

  it('isolation: cross-tenant reads empty, bump no-op', async () => {
    expect(await repo.stockStore(TENANT_B, 'store-a')).toBeNull();
    expect(await repo.productWithVariants(TENANT_B, 'prod-a')).toBeNull();
    expect(await repo.notifyStoreIds(TENANT_B, 'prod-a')).toEqual([]);
    expect(
      await repo.bumpProductVersion(TENANT_B, 'store-a', 'prod-a', 'z'),
    ).toBe(0);
    expect(await repo.physicalQuantity(TENANT_B, 'iprod-a', null, false)).toBe(
      0,
    );
  });
});
