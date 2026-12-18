import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../database';
import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../test/golden/embedded-pg';
import { MarketingAllocationService } from '../marketing/marketing-allocation.service';
import { CourierWebhookConsumerService } from '../courier-manager/courier-webhook-consumer.service';
import { CourierWebhookConsumerDrizzleRepository } from '../courier-manager/courier-webhook-consumer-drizzle.repository';
import { sweepProductIds } from '../stores/sync/sync.processors';
import { storesDrizzleSyncProcessorReads } from '../stores/sync/sync-processor-reads-drizzle.repository';

/**
 * Golden twin-path, packet38-B backend residue-1 (flags OFF in
 * prod): tenant A = Prisma, tenant B = Drizzle (proposed keys
 * 'marketing.allocation', 'stores.sync-processor-reads',
 * 'courier-manager.webhook-consumer'), tenant C = isolation.
 * Pinned: allocation product_value + equal rerun upsert/replace,
 * funded-spend weighted rate exact, trashed-order exclusion,
 * runCampaignSpendAllocations + rebuildFromInsights, sweep/fanOut/
 * gate reads, courier claim ordering guard + stale reclaim +
 * PROCESSED outcome + retention sweep, cross-tenant invisibility.
 *
 * Run: PACKET38B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet38b-residue.golden --runInBand
 */
const describeGolden =
  process.env.PACKET38B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';

const SCHEMA_SQL = `
CREATE TYPE "AcquisitionType" AS ENUM ('PAID','ORGANIC','UNKNOWN');
CREATE TYPE "CourierService" AS ENUM ('steadfast','pathao','redx','carrybee');
CREATE TYPE "MarketingAllocationMethod" AS ENUM ('equal','product_value','quantity');
CREATE TYPE "MarketingChannel" AS ENUM ('FACEBOOK','MESSENGER','INSTAGRAM','INSTAGRAM_INBOX','TIKTOK','TIKTOK_INBOX','WHATSAPP','THREADS','OTHER');
CREATE TYPE "OrderAttributionMethod" AS ENUM ('fbclid','click_id','conversion_api','pixel','session','utm','manual');
CREATE TYPE "OrderKind" AS ENUM ('SALE','RETURN','EXCHANGE');
CREATE TYPE "OrderSource" AS ENUM ('POS','ECOMMERCE','MANUAL');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED','REFUNDED','PAYMENT_VERIFYING','VOID');
CREATE TYPE "SalesChannel" AS ENUM ('CALL','FACEBOOK','INSTAGRAM','TIKTOK','MESSENGER','WHATSAPP','THREADS','WALK_IN','WEBSITE','OFFLINE','POS','OTHER');
CREATE TYPE "SalesChannelType" AS ENUM ('ONLINE','OFFLINE');
CREATE TYPE "SalesChannelV2" AS ENUM ('WEBSITE','MESSAGING','PHONE_CALL','POS');
CREATE TYPE "StoreAssignmentSource" AS ENUM ('MANUAL','RULE');
CREATE TYPE "StoreHealthState" AS ENUM ('HEALTHY','ATTENTION_REQUIRED','ERROR','DISCONNECTED');
CREATE TYPE "StoreKind" AS ENUM ('NATIVE','WOOCOMMERCE','SHOPIFY','CUSTOM');
CREATE TYPE "StoreStatus" AS ENUM ('PENDING','CONNECTED','DISCONNECTED','AUTH_FAILED','ATTENTION_REQUIRED');
CREATE TABLE "SystemSetting" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "key" TEXT NOT NULL DEFAULT '', "value" TEXT NOT NULL DEFAULT '', "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Order" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL DEFAULT '' PRIMARY KEY, "displayId" TEXT NOT NULL DEFAULT '', "kind" "OrderKind" NOT NULL DEFAULT 'SALE', "returnOfOrderId" TEXT, "exchangeOfOrderId" TEXT, "exchangeScope" TEXT, "returnedAt" TIMESTAMP(3), "firstDeliveredAt" TIMESTAMP(3), "revenueDate" TIMESTAMP(3), "revenueDateSource" TEXT, "stockRestored" BOOLEAN NOT NULL DEFAULT false, "customerId" TEXT, "statusId" TEXT NOT NULL DEFAULT '', "subtotal" DECIMAL(10,2) NOT NULL DEFAULT 0, "shippingCharge" DECIMAL(10,2) NOT NULL DEFAULT 0, "discount" DECIMAL(10,2) NOT NULL DEFAULT 0, "discountType" TEXT NOT NULL DEFAULT '', "autoDiscount" DECIMAL(10,2) NOT NULL DEFAULT 0, "autoDiscountBreakdown" JSONB, "total" DECIMAL(10,2) NOT NULL DEFAULT 0, "shippingAddress" JSONB, "billingAddress" JSONB, "customerNotes" TEXT, "officeNotes" TEXT, "courierService" "CourierService", "courierConsignmentId" TEXT, "courierTrackingCode" TEXT, "courierStatus" TEXT, "assignedToId" TEXT, "assignedAt" TIMESTAMP(3), "timeline" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "guestName" TEXT, "guestPhone" TEXT, "secondaryPhone" TEXT, "customerEmail" TEXT, "customerPhone" TEXT, "customerFirstName" TEXT, "customerLastName" TEXT, "customerCity" TEXT, "customerState" TEXT, "customerZip" TEXT, "customerCountry" TEXT, "paymentOptionType" "PaymentOptionType", "source" "OrderSource", "salesChannel" "SalesChannel", "sourcePlatform" TEXT, "sourceType" TEXT, "sourceEntity" TEXT, "channel" "SalesChannelV2", "channelEntity" TEXT, "sourceSlug" TEXT, "acquisitionType" "AcquisitionType", "channelMappedAt" TIMESTAMP(3), "posSessionId" TEXT, "idempotencyKey" TEXT, "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'PAYMENT_PENDING', "paymentProof" JSONB, "partialAmount" DECIMAL(10,2), "viewToken" TEXT, "trackingSessionId" TEXT, "selectedShippingOptionId" TEXT, "shippingChargeOverridden" BOOLEAN NOT NULL DEFAULT false, "shippingCost" DECIMAL(10,2), "shippingCostSource" TEXT, "trashedAt" TIMESTAMP(3), "exchangedCreditAmount" DECIMAL(10,2), "settlementStatus" TEXT, "settlementDelta" DECIMAL(10,2), "settlementSettledAt" TIMESTAMP(3), "ipAddress" TEXT, "userAgent" TEXT, "attribution" JSONB, "salesChannelType" "SalesChannelType", "showroomId" TEXT, "marketingChannel" "MarketingChannel", "storeId" TEXT, "externalOrderId" TEXT, "ingestFlags" TEXT[] NOT NULL DEFAULT '{}', "storeMetadata" JSONB);
CREATE TABLE "OrderItem" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL DEFAULT '' PRIMARY KEY, "orderId" TEXT NOT NULL DEFAULT '', "productId" TEXT, "variantId" TEXT, "comboId" TEXT, "comboSelection" JSONB, "customization" JSONB, "addonAmount" DECIMAL(10,2), "addonCostAmount" DECIMAL(10,2), "quantity" INT NOT NULL DEFAULT 0, "price" DECIMAL(10,2) NOT NULL DEFAULT 0, "costSnapshot" DECIMAL(10,2), "costType" TEXT, "isManual" BOOLEAN NOT NULL DEFAULT false, "manualName" TEXT, "skuSnapshot" TEXT, "managedStockReserved" BOOLEAN NOT NULL DEFAULT false, "managedStockDeducted" BOOLEAN NOT NULL DEFAULT false, "sourceWarehouseId" TEXT, "sourceOrderItemId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "OrderAttribution" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL DEFAULT '' PRIMARY KEY, "orderId" TEXT NOT NULL DEFAULT '', "sessionId" TEXT, "campaignId" TEXT, "adSetId" TEXT, "adId" TEXT, "confidence" INT NOT NULL DEFAULT 0, "method" "OrderAttributionMethod" NOT NULL DEFAULT 'fbclid', "explanation" TEXT, "attributionVersion" INT NOT NULL DEFAULT 0, "attributedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "MarketingCampaign" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL DEFAULT '' PRIMARY KEY, "adAccountId" TEXT NOT NULL DEFAULT '', "providerCampaignId" TEXT NOT NULL DEFAULT '', "name" TEXT NOT NULL DEFAULT '', "objective" TEXT, "buyingType" TEXT, "status" TEXT NOT NULL DEFAULT '', "effectiveStatus" TEXT, "dailyBudget" DECIMAL(14,2), "lifetimeBudget" DECIMAL(14,2), "createdTime" TIMESTAMP(3), "updatedTime" TIMESTAMP(3), "startTime" TIMESTAMP(3), "stopTime" TIMESTAMP(3), "isArchived" BOOLEAN NOT NULL DEFAULT false, "deletedFromProvider" BOOLEAN NOT NULL DEFAULT false, "lastSyncedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "AdAccount" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL DEFAULT '' PRIMARY KEY, "connectionId" TEXT NOT NULL DEFAULT '', "businessId" TEXT, "providerAccountId" TEXT NOT NULL DEFAULT '', "name" TEXT NOT NULL DEFAULT '', "currency" TEXT NOT NULL DEFAULT '', "timezone" TEXT, "status" TEXT NOT NULL DEFAULT '', "isActive" BOOLEAN NOT NULL DEFAULT false, "defaultPaymentAccountId" TEXT, "lastSyncAt" TIMESTAMP(3), "lastError" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "MarketingConsumption" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL DEFAULT '' PRIMARY KEY, "ledgerId" TEXT NOT NULL DEFAULT '', "campaignId" TEXT, "orderId" TEXT, "consumedAmount" DECIMAL(14,4) NOT NULL DEFAULT 0, "effectiveRate" DECIMAL(14,4) NOT NULL DEFAULT 0, "calculatedCost" DECIMAL(14,2) NOT NULL DEFAULT 0, "spendDate" DATE, "source" TEXT NOT NULL DEFAULT '', "allocatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "MarketingCostAllocation" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL DEFAULT '' PRIMARY KEY, "orderId" TEXT NOT NULL DEFAULT '', "attributionId" TEXT, "campaignId" TEXT NOT NULL DEFAULT '', "allocatedSpend" DECIMAL(14,4) NOT NULL DEFAULT 0, "allocatedCurrency" TEXT NOT NULL DEFAULT '', "allocatedRate" DECIMAL(14,4) NOT NULL DEFAULT 0, "allocatedCost" DECIMAL(14,2) NOT NULL DEFAULT 0, "allocationMethod" "MarketingAllocationMethod" NOT NULL DEFAULT 'equal', "calculatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "ProductMarketingCost" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL DEFAULT '' PRIMARY KEY, "orderItemId" TEXT NOT NULL DEFAULT '', "allocationId" TEXT NOT NULL DEFAULT '', "marketingCost" DECIMAL(14,2) NOT NULL DEFAULT 0, "allocationRatio" DECIMAL(14,6) NOT NULL DEFAULT 0, "calculatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "MarketingCampaignInsight" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL DEFAULT '' PRIMARY KEY, "campaignId" TEXT NOT NULL DEFAULT '', "date" DATE NOT NULL DEFAULT CURRENT_TIMESTAMP, "impressions" INT NOT NULL DEFAULT 0, "reach" INT NOT NULL DEFAULT 0, "clicks" INT NOT NULL DEFAULT 0, "cpc" DECIMAL(14,4), "cpm" DECIMAL(14,4), "ctr" DECIMAL(14,4), "spend" DECIMAL(14,4) NOT NULL DEFAULT 0, "purchases" INT NOT NULL DEFAULT 0, "purchaseValue" DECIMAL(14,4), "roas" DECIMAL(14,4), "frequency" DECIMAL(14,4), "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Store" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL DEFAULT '' PRIMARY KEY, "kind" "StoreKind" NOT NULL DEFAULT 'NATIVE', "name" TEXT NOT NULL DEFAULT '', "logoUrl" TEXT, "domainNormalised" TEXT, "identityFingerprint" TEXT, "providerStoreId" TEXT, "status" "StoreStatus" NOT NULL DEFAULT 'PENDING', "healthState" "StoreHealthState" NOT NULL DEFAULT 'HEALTHY', "autoSyncEnabled" BOOLEAN NOT NULL DEFAULT false, "settings" JSONB, "pluginVersion" TEXT, "capabilities" JSONB, "lastSyncAt" TIMESTAMP(3), "lastHealthCheckAt" TIMESTAMP(3), "lastError" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "ProductStoreAssignment" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL DEFAULT '' PRIMARY KEY, "storeId" TEXT NOT NULL DEFAULT '', "productId" TEXT NOT NULL DEFAULT '', "source" "StoreAssignmentSource" NOT NULL DEFAULT 'MANUAL', "available" BOOLEAN NOT NULL DEFAULT false, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "CourierWebhookEvent" ("tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL DEFAULT '' PRIMARY KEY, "courier" TEXT NOT NULL DEFAULT '', "status" TEXT NOT NULL DEFAULT '', "dedupeKey" TEXT, "rawBody" TEXT NOT NULL DEFAULT '', "payload" JSONB NOT NULL DEFAULT '{}'::jsonb, "authResult" TEXT NOT NULL DEFAULT '', "credentialSetId" TEXT, "correlationId" TEXT NOT NULL DEFAULT '', "sourceIp" TEXT, "consignmentId" TEXT, "invoice" TEXT, "notificationType" TEXT, "attemptId" TEXT, "attempts" INT NOT NULL DEFAULT 0, "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lockedAt" TIMESTAMP(3), "lockedBy" TEXT, "lastError" TEXT, "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "processedAt" TIMESTAMP(3));
CREATE UNIQUE INDEX alloc_order_campaign ON "MarketingCostAllocation" ("orderId","campaignId");
CREATE UNIQUE INDEX pmc_item_alloc ON "ProductMarketingCost" ("orderItemId","allocationId");
CREATE UNIQUE INDEX psa_store_product ON "ProductStoreAssignment" ("storeId","productId");

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['SystemSetting','Order','OrderItem','OrderAttribution','MarketingCampaign','AdAccount','MarketingConsumption','MarketingCostAllocation','ProductMarketingCost','MarketingCampaignInsight','Store','ProductStoreAssignment','CourierWebhookEvent'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;
const SCHEMA_HEAD = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
`;

const KEYS = [
  'marketing.allocation',
  'stores.sync-processor-reads',
  'courier-manager.webhook-consumer',
];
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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    const q = (sql: string, params: unknown[]) => tx.query(sql, params);
    await q(
      `INSERT INTO "AdAccount" (tenant_id,id,"connectionId",name,currency) VALUES ($1,$2,'conn','Main','BDT')`,
      [tenantId, `aa-${sfx}`],
    );
    await q(
      `INSERT INTO "MarketingCampaign" (tenant_id,id,"adAccountId","providerCampaignId",name) VALUES ($1,$2,$3,'pc1','Camp')`,
      [tenantId, `camp-${sfx}`, `aa-${sfx}`],
    );
    await q(
      `INSERT INTO "Order" (tenant_id,id,"displayId","statusId",total,"createdAt","trashedAt") VALUES ` +
        `($1,$2,'ORD-1','st',3000.00,'2026-01-01T10:00:00Z',NULL),` +
        `($1,$3,'ORD-2','st',1000.00,'2026-01-01T11:00:00Z',NULL),` +
        `($1,$4,'ORD-3','st',5000.00,'2026-01-01T12:00:00Z','2026-01-02T00:00:00Z')`,
      [tenantId, `ord1-${sfx}`, `ord2-${sfx}`, `ord3-${sfx}`],
    );
    await q(
      `INSERT INTO "OrderItem" (tenant_id,id,"orderId",quantity,price) VALUES ` +
        `($1,$2,$5,2,1000.00),($1,$3,$5,1,1000.00),($1,$4,$6,1,1000.00)`,
      [tenantId, `oi1-${sfx}`, `oi2-${sfx}`, `oi3-${sfx}`, `ord1-${sfx}`, `ord2-${sfx}`],
    );
    await q(
      `INSERT INTO "OrderAttribution" (tenant_id,id,"orderId","campaignId",method) VALUES ` +
        `($1,$2,$5,$7,'utm'),($1,$3,$6,$7,'utm'),($1,$4,$8,$7,'utm')`,
      [
        tenantId, `at1-${sfx}`, `at2-${sfx}`, `at3-${sfx}`,
        `ord1-${sfx}`, `ord2-${sfx}`, `camp-${sfx}`, `ord3-${sfx}`,
      ],
    );
    await q(
      `INSERT INTO "MarketingConsumption" (tenant_id,id,"ledgerId","campaignId","consumedAmount","effectiveRate","calculatedCost","spendDate",source) VALUES ` +
        `($1,$2,'led',$4,80.0000,120.0000,9600.00,'2026-01-01','spend_sync'),` +
        `($1,$3,'led',$4,20.0000,130.0000,2600.00,'2026-01-01','spend_sync')`,
      [tenantId, `mc1-${sfx}`, `mc2-${sfx}`, `camp-${sfx}`],
    );
    await q(
      `INSERT INTO "MarketingCampaignInsight" (tenant_id,id,"campaignId",date,spend) VALUES ($1,$2,$3,'2026-01-01',100.0000)`,
      [tenantId, `ins-${sfx}`, `camp-${sfx}`],
    );
    await q(
      `INSERT INTO "Store" (tenant_id,id,kind,name,status,"autoSyncEnabled",settings) VALUES ` +
        `($1,$2,'SHOPIFY','Shop','CONNECTED',true,'{}'::jsonb),` +
        `($1,$3,'NATIVE','Native','CONNECTED',true,'{}'::jsonb),` +
        `($1,$4,'WOOCOMMERCE','Woo','DISCONNECTED',false,'{"syncScope":{"orders":false}}'::jsonb)`,
      [tenantId, `store1-${sfx}`, `store2-${sfx}`, `store3-${sfx}`],
);
    await q(
      `INSERT INTO "ProductStoreAssignment" (tenant_id,id,"storeId","productId") VALUES ` +
        `($1,$2,$4,$5),($1,$3,$4,$6)`,
      [tenantId, `psa1-${sfx}`, `psa2-${sfx}`, `store1-${sfx}`, `prod1-${sfx}`, `prod2-${sfx}`],
    );
    await q(
      `INSERT INTO "CourierWebhookEvent" (tenant_id,id,courier,status,"rawBody",payload,"authResult","correlationId","consignmentId","nextAttemptAt","lockedAt","lockedBy",attempts,"receivedAt","processedAt") VALUES ` +
        `($1,$2,'steadfast','PENDING','{}','{}'::jsonb,'MATCHED','c1','cons1','2026-01-01T00:00:00Z',NULL,NULL,0,'2026-01-01T00:00:00Z',NULL),` +
        `($1,$3,'steadfast','PENDING','{}','{}'::jsonb,'MATCHED','c2','cons1','2026-01-01T00:00:00Z',NULL,NULL,0,'2026-01-01T00:01:00Z',NULL),` +
        `($1,$4,'pathao','PROCESSING','{}','{}'::jsonb,'MATCHED','c3','cons2','2026-01-01T00:00:00Z',now() - interval '10 minutes','dead',1,'2026-01-01T00:02:00Z',NULL),` +
        `($1,$5,'pathao','PROCESSED','{}','{}'::jsonb,'MATCHED','c4','cons3','2026-01-01T00:00:00Z',NULL,NULL,1,'2025-01-01T00:00:00Z','2025-01-02T00:00:00Z')`,
      [tenantId, `ev1-${sfx}`, `ev2-${sfx}`, `ev3-${sfx}`, `ev4-${sfx}`],
    );
  });
}

const strip = (v: unknown, sfx: string): unknown =>
  JSON.parse(
    JSON.stringify(v, (_k, val) =>
      typeof val === 'bigint' ? val.toString() : val,
    )
      .split(`-${sfx}`)
      .join('-x')
      .split(TENANT_A)
      .join('TENANT')
      .split(TENANT_B)
      .join('TENANT'),
  );

describeGolden('packet38-B residue golden', () => {
  jest.setTimeout(120_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet38b] mode=${golden.mode} server=${golden.serverVersion}`);
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_HEAD + SCHEMA_SQL);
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
      applicationName: 'ecomate-golden-packet38b',
    };
    db = new DatabaseService({ config });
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
    await seed(TENANT_C, 'c');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  const allocRows = async (tenantId: string) =>
    db.withTenant(tenantId, async (tx) => ({
      alloc: await tx.query(
        `SELECT "orderId","attributionId","campaignId","allocatedSpend"::text AS s,` +
          `"allocatedCurrency" AS cur,"allocatedRate"::text AS r,` +
          `"allocatedCost"::text AS c,"allocationMethod"::text AS m ` +
          `FROM "MarketingCostAllocation" WHERE tenant_id = $1 ORDER BY "orderId" ASC`,
        [tenantId],
      ),
      pmc: await tx.query(
        `SELECT "orderItemId","marketingCost"::text AS c,"allocationRatio"::text AS r ` +
          `FROM "ProductMarketingCost" WHERE tenant_id = $1 ORDER BY "orderItemId" ASC`,
        [tenantId],
      ),
    }));

  it('allocation product_value parity + trashed exclusion + isolation', async () => {
    const off = new MarketingAllocationService(prismaA, db, flags(false));
    const on = new MarketingAllocationService(prismaA, db, flags(true));
    const entry = (sfx: string) => ({
      campaignId: `camp-${sfx}`,
      date: new Date('2026-01-01T00:00:00Z'),
      spend: 999,
    });
    const a = await inTenant(TENANT_A, () => off.allocateCampaignDate(entry('a')));
    const b = await inTenant(TENANT_B, () => on.allocateCampaignDate(entry('b')));
    expect(b).toEqual(a);
    expect(b).toEqual({ allocated: 100, orders: 2 });
    const ra = await allocRows(TENANT_A);
    const rb = await allocRows(TENANT_B);
    expect(strip(rb, 'b')).toEqual(strip(ra, 'a'));
    // funded 100, weighted rate (80*120+20*130)/100 = 122; shares 75/25
    expect(rb.alloc).toEqual([
      expect.objectContaining({ s: '75.0000', cur: 'BDT', r: '122.0000', c: '9150.00', m: 'product_value' }),
      expect.objectContaining({ s: '25.0000', c: '3050.00' }),
    ]);
    const iso = await inTenant(TENANT_C, () =>
      on.allocateCampaignDate({ campaignId: 'camp-b', date: entry('b').date, spend: 10 }),
    );
    expect(iso).toEqual({ allocated: 0, orders: 0 });
  });

  it('allocation equal-mode rerun upsert/replace + run/rebuild parity', async () => {
    const off = new MarketingAllocationService(prismaA, db, flags(false));
    const on = new MarketingAllocationService(prismaA, db, flags(true));
    for (const [tenantId, sfx] of [[TENANT_A, 'a'], [TENANT_B, 'b']] as const) {
      await db.withTenant(tenantId, async (tx) =>
        tx.query(
          `INSERT INTO "SystemSetting" (tenant_id,key,value) VALUES ($1,'marketing_allocation_mode','equal')`,
          [tenantId],
        ),
      );
      void sfx;
    }
    const a = await inTenant(TENANT_A, () => off.runCampaignSpendAllocations());
    const b = await inTenant(TENANT_B, () => on.runCampaignSpendAllocations());
    expect(b).toEqual(a);
    const ra = await allocRows(TENANT_A);
    const rb = await allocRows(TENANT_B);
    expect(strip(rb, 'b')).toEqual(strip(ra, 'a'));
    expect(rb.alloc.map((r: any) => r.s)).toEqual(['50.0000', '50.0000']);
    expect(rb.pmc).toHaveLength(3); // replaced, not duplicated
    const a2 = await inTenant(TENANT_A, () => off.rebuildFromInsights());
    const b2 = await inTenant(TENANT_B, () => on.rebuildFromInsights());
    expect(b2).toEqual(a2);
    expect(strip(await allocRows(TENANT_B), 'b')).toEqual(
      strip(await allocRows(TENANT_A), 'a'),
    );
  });

  it('stores processor reads parity', async () => {
    const idsA = await inTenant(TENANT_A, () =>
      sweepProductIds(prismaA, undefined, 'store1-a', 10),
    );
    const dualB = await inTenant(TENANT_B, async () =>
      storesDrizzleSyncProcessorReads(db, flags(true)),
    );
    const idsB = await sweepProductIds(prismaA, undefined, 'store1-b', 10, dualB);
    expect(idsB.map((x) => x.replace('-b', '-x')).sort()).toEqual(
      idsA.map((x) => x.replace('-a', '-x')).sort(),
    );
    const fanB = await dualB!.repository.fanOutStores(TENANT_B);
    expect(fanB.map((s) => s.id.replace('-b', '-x')).sort()).toEqual([
      'store1-x',
      'store2-x',
    ]);
    const gateB = await dualB!.repository.orderSyncGateStore(TENANT_B, 'store3-b');
    expect(gateB).toEqual({
      autoSyncEnabled: false,
      settings: { syncScope: { orders: false } },
    });
    const gateIso = await dualB!.repository.orderSyncGateStore(TENANT_B, 'store1-a');
    expect(gateIso).toBeNull();
  });

  it('courier consumer claim guard + stale reclaim + outcome + sweep parity', async () => {
    const make = (on: boolean) =>
      new CourierWebhookConsumerService(
        prismaA,
        {
          handleSteadfast: async () => ({}),
          handlePathao: async () => ({}),
        } as never,
        { completeAttempt: async () => undefined } as never,
        undefined,
        db,
        flags(on),
      );
    const nA = await inTenant(TENANT_A, () => make(false).pollTenant(10));
    const nB = await inTenant(TENANT_B, () => make(true).pollTenant(10));
    expect(nB).toBe(nA);
    const rows = async (tenantId: string) =>
      db.withTenant(tenantId, async (tx) =>
        tx.query(
          `SELECT id,status,attempts,"lockedBy" IS NOT NULL AS locked ` +
            `FROM "CourierWebhookEvent" WHERE tenant_id = $1 ORDER BY id ASC`,
          [tenantId],
        ),
      );
    const ra = await rows(TENANT_A);
    const rb = await rows(TENANT_B);
    expect(strip(rb, 'b')).toEqual(strip(ra, 'a'));
    // ev1 processed; ev2 blocked by ordering guard at claim time and
    // the short batch ends the drain (existing semantics, both
    // paths); ev3 stale-reclaimed processed; ev4 untouched.
    expect(rb.map((r: any) => r.status)).toEqual([
      'PROCESSED', 'PENDING', 'PROCESSED', 'PROCESSED',
    ]);
    const repo = new CourierWebhookConsumerDrizzleRepository(db);
    const sweptB = await repo.sweepProcessed(TENANT_B, new Date());
    const sweptA = await prismaA.courierWebhookEvent.deleteMany({
      where: { status: 'PROCESSED', processedAt: { lt: new Date() } },
    });
    expect(sweptB).toBe(sweptA.count);
    expect(sweptB).toBe(3);
  });
});
