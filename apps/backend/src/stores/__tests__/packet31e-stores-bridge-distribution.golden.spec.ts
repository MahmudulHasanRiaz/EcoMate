import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { StoresBridgeDistributionDrizzleRepository } from '../stores-bridge-distribution-drizzle.repository';
import { BridgeConfigPushService } from '../bridge-config-push.service';

/**
 * Golden twin-path, packet31-E (DEC-22, flags OFF in prod):
 * tenant A = Prisma (flag OFF), tenant B = Drizzle closures
 * enabled. Pinned: settings secret subkeys never selected,
 * exact Decimal->poisha payload equality, cross-tenant nulls.
 *
 * Run: PACKET31E_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet31e-stores-bridge-distribution.golden --runInBand
 */
const describeGolden =
  process.env.PACKET31E_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;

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
CREATE TABLE "Store" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "kind" "StoreKind" NOT NULL, "name" TEXT NOT NULL, "logoUrl" TEXT,
  "domainNormalised" TEXT, "identityFingerprint" TEXT UNIQUE,
  "providerStoreId" TEXT, "status" "StoreStatus" NOT NULL DEFAULT 'PENDING',
  "healthState" "StoreHealthState" NOT NULL DEFAULT 'DISCONNECTED',
  "autoSyncEnabled" BOOLEAN NOT NULL DEFAULT true, "settings" JSONB DEFAULT '{}',
  "pluginVersion" TEXT, "capabilities" JSONB, "lastSyncAt" TIMESTAMP(3),
  "lastHealthCheckAt" TIMESTAMP(3), "lastError" TEXT,
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Coupon" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "code" TEXT NOT NULL, "type" TEXT NOT NULL DEFAULT 'flat',
  "value" DECIMAL(10,2) NOT NULL, "minOrderValue" DECIMAL(10,2),
  "maxUses" INT, "usedCount" INT NOT NULL DEFAULT 0,
  "maxUsesPerCustomer" INT, "percentageCap" DECIMAL(5,2),
  "startsAt" TIMESTAMP(3), "expiresAt" TIMESTAMP(3),
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "SystemSetting" (${TENANT_COL}, "key" TEXT NOT NULL,
  "value" TEXT NOT NULL, "updatedAt" ${TS},
  PRIMARY KEY ("tenant_id", "key"));
CREATE TABLE "ShippingOption" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "amount" DECIMAL(10,2) NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INT NOT NULL DEFAULT 0, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "ShippingZoneGroup" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "label" TEXT, "type" TEXT NOT NULL, "amount" DECIMAL(10,2),
  "districts" JSONB NOT NULL, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "StoreOrderMapping" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "storeId" TEXT NOT NULL, "externalOrderId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL UNIQUE, "lastExternalStatus" TEXT,
  "externalUpdatedAt" TIMESTAMP(3), "lastPushedStatus" TEXT,
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Order" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "displayId" TEXT NOT NULL);
CREATE TABLE "Product" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY, "sku" TEXT);
CREATE TABLE "reviews" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "productId" TEXT NOT NULL, "customerName" TEXT NOT NULL, "rating" INT,
  "text" TEXT, "mobile" TEXT, "approved" BOOLEAN NOT NULL DEFAULT false,
  "created_at" ${TS});
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Store','Coupon','SystemSetting',
    'ShippingOption','ShippingZoneGroup','StoreOrderMapping','Order',
    'Product','reviews'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEYS = ['stores.bridge-config-push', 'stores.distribution-bulk'];
const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [k, { owner: 'drizzle-migration', description: 't', expiry: 't' }]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
let repo: StoresBridgeDistributionDrizzleRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const inA = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_A, slug: 'a' }, fn);
const inB = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_B, slug: 'b' }, fn);

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "Store" (tenant_id, id, kind, name, status, settings, "createdAt") VALUES ` +
        `($1,$2,'CUSTOM','Bridge','CONNECTED',$4::jsonb,'2026-01-01T00:00:00Z'),` +
        `($1,$3,'NATIVE','Native','CONNECTED','{}','2026-01-02T00:00:00Z')`,
      [
        tenantId,
        `store-${sfx}`,
        `native-${sfx}`,
        JSON.stringify({
          baseUrl: 'https://bridge.example',
          bridgeKey: 'SECRET-NEVER-SELECT',
          apiToken: 'SECRET-NEVER-SELECT',
        }),
      ],
    );
    await tx.query(
      `INSERT INTO "Coupon" (tenant_id,id,code,type,value,"minOrderValue","percentageCap","isActive","createdAt") VALUES ` +
        `($1,$2,'FLAT123','flat',123.45,500.00,NULL,true,'2026-01-03T00:00:00Z'),` +
        `($1,$3,'PCT10','percentage',10,0,99.99,false,'2026-01-04T00:00:00Z')`,
      [tenantId, `cpn1-${sfx}`, `cpn2-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "SystemSetting" (tenant_id,key,value) VALUES ` +
        `($1,'currency','BDT'),($1,'delivery_charge','60.50'),($1,'district_charges','{"Dhaka":70}')`,
      [tenantId],
    );
    await tx.query(
      `INSERT INTO "ShippingOption" (tenant_id,id,name,amount,"isActive","sortOrder") VALUES ` +
        `($1,$2,'Inside Dhaka',60.50,true,1),($1,$3,'Off',10,false,0)`,
      [tenantId, `ship-${sfx}`, `shipoff-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "ShippingZoneGroup" (tenant_id,id,type,amount,districts,"isActive") VALUES ` +
        `($1,$2,'custom_amount',80.25,'["Chattogram"]',true)`,
      [tenantId, `zone-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "Order" (tenant_id,id,"displayId") VALUES ($1,$2,'EM-1001')`,
      [tenantId, `ord-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "StoreOrderMapping" (tenant_id,id,"storeId","externalOrderId","orderId") VALUES ($1,$2,$3,'ext-1',$4)`,
      [tenantId, `som-${sfx}`, `store-${sfx}`, `ord-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "Product" (tenant_id,id,sku) VALUES ($1,$2,'SKU-1')`,
      [tenantId, `prod-${sfx}`],
    );
    await tx.query(
      `INSERT INTO "reviews" (tenant_id,id,"productId","customerName",rating,text,approved) VALUES ($1,$2,$3,'Karim',5,'Valo',true)`,
      [tenantId, `rev-${sfx}`, `prod-${sfx}`],
    );
  });
}

describeGolden('packet31-E stores bridge/distribution golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet31e] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet31e',
    };
    db = new DatabaseService({ config });
    repo = new StoresBridgeDistributionDrizzleRepository(db);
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
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('connectedCustomStores: isolation + secret subkeys stripped', async () => {
    const stores = await repo.connectedCustomStores(TENANT_B);
    expect(stores).toHaveLength(1);
    expect(stores[0].id).toBe('store-b');
    expect(stores[0].settings).toEqual({ baseUrl: 'https://bridge.example' });
    expect(JSON.stringify(stores)).not.toContain('SECRET-NEVER-SELECT');
  });

  it('config payload: Drizzle (B) byte-equal to Prisma (A), exact money', async () => {
    const captured: Record<string, unknown>[] = [];
    const registry = {
      providerFor: () => ({
        pushBridgeConfig: async (_s: unknown, payload: Record<string, unknown>) => {
          captured.push(payload);
          return { ok: true };
        },
      }),
    } as never;
    const off = new BridgeConfigPushService(prismaA, registry, undefined, db, flags(false));
    const on = new BridgeConfigPushService(prismaA, registry, undefined, db, flags(true));
    await inA(() => off.pushConfigToCustomStores());
    await inB(() => on.pushConfigToCustomStores());
    expect(captured).toHaveLength(2);
    const norm = (p: Record<string, unknown>) =>
      JSON.parse(JSON.stringify(p).replace(/-b"/g, '-a"'));
    expect(norm(captured[1])).toEqual(captured[0]);
    const coupons = captured[1].coupons as Record<string, unknown>[];
    expect(coupons.find((c) => c.code === 'FLAT123')?.value).toBe(12345);
    expect(coupons.find((c) => c.code === 'PCT10')?.max_discount).toBe(9999);
  });

  it('paymentVerdictInputs + cross-tenant null', async () => {
    const hit = await repo.paymentVerdictInputs(TENANT_B, 'ord-b');
    expect(hit.mapping?.externalOrderId).toBe('ext-1');
    expect(hit.store?.id).toBe('store-b');
    expect(hit.displayId).toBe('EM-1001');
    const cross = await repo.paymentVerdictInputs(TENANT_B, 'ord-a');
    expect(cross.mapping).toBeNull();
  });

  it('reviewPushInputs: SKU join + stores; cross-tenant null', async () => {
    const hit = await repo.reviewPushInputs(TENANT_B, 'rev-b');
    expect(hit.review?.productSku).toBe('SKU-1');
    expect(hit.stores.map((s) => s.id)).toEqual(['store-b']);
    const cross = await repo.reviewPushInputs(TENANT_B, 'rev-a');
    expect(cross.review).toBeNull();
    expect(cross.stores).toEqual([]);
  });

  it('distribution bulk inputs/list: existence, order, isolation', async () => {
    const inputs = await repo.distributionBulkInputs(TENANT_B, 'prod-b');
    expect(inputs.productExists).toBe(true);
    expect(inputs.stores.map((s) => s.id)).toEqual(['store-b', 'native-b']);
    const missing = await repo.distributionBulkInputs(TENANT_B, 'prod-a');
    expect(missing.productExists).toBe(false);
    const list = await repo.distributionStoreList(TENANT_B);
    expect(list.map((s) => s.kind)).toEqual(['CUSTOM', 'NATIVE']);
  });
});
