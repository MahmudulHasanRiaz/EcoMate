import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../database';
import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../test/golden/embedded-pg';
import { ManagedStockLedgerService } from '../inventory/managed-stock-ledger.service';
import { MediaQueueProcessor } from '../media/media-queue/media-queue.processor';
import { OutboxRelayService } from '../tracking/outbox-relay.service';
import {
  loadLinkedReturnCandidates,
  loadReturnCandidatesForScannedOrder,
} from '../scanner/purposes/linked-return-candidates';
import { scannerDrizzleLinkedReturnCandidates } from '../scanner/purposes/linked-return-candidates-drizzle.repository';

/**
 * Golden twin-path, packet37-C backend residue-1 (flags OFF in
 * prod): tenant A = Prisma, tenant B = Drizzle (proposed keys
 * 'scanner.linked-return-candidates', 'inventory.managed-ledger',
 * 'media.queue-processor', 'tracking.outbox-relay'), tenant C =
 * isolation. Pinned: linked candidates incl. exchange-face
 * suppression + scan-alias, ledger find/record/restock probe,
 * media processor READY/FAILED/missing, outbox claim priority +
 * enqueue-failure release backoff, cross-tenant invisibility.
 *
 * Run: PACKET37C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet37c-residue.golden --runInBand
 */
const describeGolden =
  process.env.PACKET37C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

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
CREATE TYPE "AcquisitionType" AS ENUM ('PAID','ORGANIC','UNKNOWN');
CREATE TYPE "AvailabilityMode" AS ENUM ('ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK','MANAGED_STOCK','INVENTORY_CONTROLLED');
CREATE TYPE "CourierService" AS ENUM ('steadfast','pathao','redx','carrybee');
CREATE TYPE "ManagedStockMovementType" AS ENUM ('INITIAL','ORDER_DEDUCTION','MANUAL_ADD','MANUAL_REMOVE','ADJUSTMENT','RETURN','CANCEL_RELEASE','RESERVE','RELEASE','RETURN_HOLD','PURCHASE_RECEIVE');
CREATE TYPE "MarketingChannel" AS ENUM ('FACEBOOK','MESSENGER','INSTAGRAM','INSTAGRAM_INBOX','TIKTOK','TIKTOK_INBOX','WHATSAPP','THREADS','OTHER');
CREATE TYPE "MediaProcessingStatus" AS ENUM ('UPLOADED','PROCESSING','READY','FAILED');
CREATE TYPE "MovementDirection" AS ENUM ('IN','OUT');
CREATE TYPE "OrderKind" AS ENUM ('SALE','RETURN','EXCHANGE');
CREATE TYPE "OrderSource" AS ENUM ('POS','ECOMMERCE','MANUAL');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED','REFUNDED','PAYMENT_VERIFYING','VOID');
CREATE TYPE "ReferenceEntity" AS ENUM ('ORDER','ORDER_ITEM','RETURN','MANUAL','ADJUSTMENT','IMPORT','PURCHASE');
CREATE TYPE "ReturnSource" AS ENUM ('STAFF','COURIER','EXCHANGE');
CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED');
CREATE TYPE "ReturnType" AS ENUM ('FULL','PARTIAL','EXCHANGE');
CREATE TYPE "SalesChannel" AS ENUM ('CALL','FACEBOOK','INSTAGRAM','TIKTOK','MESSENGER','WHATSAPP','THREADS','WALK_IN','WEBSITE','OFFLINE','POS','OTHER');
CREATE TYPE "SalesChannelType" AS ENUM ('ONLINE','OFFLINE');
CREATE TYPE "SalesChannelV2" AS ENUM ('WEBSITE','MESSAGING','PHONE_CALL','POS');
CREATE TABLE "Return" (${TENANT_COL}, "id" TEXT PRIMARY KEY DEFAULT '', "orderId" TEXT NOT NULL DEFAULT '', "displayId" TEXT NOT NULL DEFAULT '', "type" "ReturnType" NOT NULL DEFAULT 'FULL', "status" "ReturnStatus" NOT NULL DEFAULT 'REQUESTED', "items" JSONB NOT NULL DEFAULT '{}'::jsonb, "reason" TEXT, "source" "ReturnSource" NOT NULL DEFAULT 'STAFF', "courier" TEXT, "createdBy" TEXT, "courierReturnId" TEXT, "courierStatus" TEXT, "stockReconciled" BOOLEAN NOT NULL DEFAULT false, "stockReconciledAt" TIMESTAMP(3), "receivedAt" TIMESTAMP(3), "receivedById" TEXT, "refundId" TEXT, "exchangeOrderId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Order" (${TENANT_COL}, "id" TEXT PRIMARY KEY DEFAULT '', "displayId" TEXT NOT NULL DEFAULT '', "kind" "OrderKind" NOT NULL DEFAULT 'SALE', "returnOfOrderId" TEXT, "exchangeOfOrderId" TEXT, "exchangeScope" TEXT, "returnedAt" TIMESTAMP(3), "firstDeliveredAt" TIMESTAMP(3), "revenueDate" TIMESTAMP(3), "revenueDateSource" TEXT, "stockRestored" BOOLEAN NOT NULL DEFAULT false, "customerId" TEXT, "statusId" TEXT NOT NULL DEFAULT '', "subtotal" DECIMAL(10,2) NOT NULL DEFAULT 0, "shippingCharge" DECIMAL(10,2) NOT NULL DEFAULT 0, "discount" DECIMAL(10,2) NOT NULL DEFAULT 0, "discountType" TEXT NOT NULL DEFAULT '', "autoDiscount" DECIMAL(10,2) NOT NULL DEFAULT 0, "autoDiscountBreakdown" JSONB DEFAULT '{}'::jsonb, "total" DECIMAL(10,2) NOT NULL DEFAULT 0, "shippingAddress" JSONB DEFAULT '{}'::jsonb, "billingAddress" JSONB DEFAULT '{}'::jsonb, "customerNotes" TEXT, "officeNotes" TEXT, "courierService" "CourierService", "courierConsignmentId" TEXT, "courierTrackingCode" TEXT, "courierStatus" TEXT, "assignedToId" TEXT, "assignedAt" TIMESTAMP(3), "timeline" JSONB DEFAULT '{}'::jsonb, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "guestName" TEXT, "guestPhone" TEXT, "secondaryPhone" TEXT, "customerEmail" TEXT, "customerPhone" TEXT, "customerFirstName" TEXT, "customerLastName" TEXT, "customerCity" TEXT, "customerState" TEXT, "customerZip" TEXT, "customerCountry" TEXT, "paymentOptionType" "PaymentOptionType", "source" "OrderSource", "salesChannel" "SalesChannel", "sourcePlatform" TEXT, "sourceType" TEXT, "sourceEntity" TEXT, "channel" "SalesChannelV2", "channelEntity" TEXT, "sourceSlug" TEXT, "acquisitionType" "AcquisitionType", "channelMappedAt" TIMESTAMP(3), "posSessionId" TEXT, "idempotencyKey" TEXT, "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'PAYMENT_PENDING', "paymentProof" JSONB DEFAULT '{}'::jsonb, "partialAmount" DECIMAL(10,2) DEFAULT 0, "viewToken" TEXT, "trackingSessionId" TEXT, "selectedShippingOptionId" TEXT, "shippingChargeOverridden" BOOLEAN NOT NULL DEFAULT false, "shippingCost" DECIMAL(10,2) DEFAULT 0, "shippingCostSource" TEXT, "trashedAt" TIMESTAMP(3), "exchangedCreditAmount" DECIMAL(10,2) DEFAULT 0, "settlementStatus" TEXT, "settlementDelta" DECIMAL(10,2) DEFAULT 0, "settlementSettledAt" TIMESTAMP(3), "ipAddress" TEXT, "userAgent" TEXT, "attribution" JSONB DEFAULT '{}'::jsonb, "salesChannelType" "SalesChannelType", "showroomId" TEXT, "marketingChannel" "MarketingChannel", "storeId" TEXT, "externalOrderId" TEXT, "ingestFlags" TEXT[] NOT NULL DEFAULT '{}', "storeMetadata" JSONB DEFAULT '{}'::jsonb);
CREATE TABLE "OrderStatus" (${TENANT_COL}, "id" TEXT PRIMARY KEY DEFAULT '', "name" TEXT NOT NULL DEFAULT '', "color" TEXT NOT NULL DEFAULT '', "nextStatuses" JSONB DEFAULT '{}'::jsonb, "isInitial" BOOLEAN NOT NULL DEFAULT false, "isFinal" BOOLEAN NOT NULL DEFAULT false, "sortOrder" INT NOT NULL DEFAULT 0, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "OrderItem" (${TENANT_COL}, "id" TEXT PRIMARY KEY DEFAULT '', "orderId" TEXT NOT NULL DEFAULT '', "productId" TEXT, "variantId" TEXT, "comboId" TEXT, "comboSelection" JSONB DEFAULT '{}'::jsonb, "customization" JSONB DEFAULT '{}'::jsonb, "addonAmount" DECIMAL(10,2) DEFAULT 0, "addonCostAmount" DECIMAL(10,2) DEFAULT 0, "quantity" INT NOT NULL DEFAULT 0, "price" DECIMAL(10,2) NOT NULL DEFAULT 0, "costSnapshot" DECIMAL(10,2) DEFAULT 0, "costType" TEXT, "isManual" BOOLEAN NOT NULL DEFAULT false, "manualName" TEXT, "skuSnapshot" TEXT, "managedStockReserved" BOOLEAN NOT NULL DEFAULT false, "managedStockDeducted" BOOLEAN NOT NULL DEFAULT false, "sourceWarehouseId" TEXT, "sourceOrderItemId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Product" (${TENANT_COL}, "id" TEXT PRIMARY KEY DEFAULT '', "name" TEXT NOT NULL DEFAULT '', "slug" TEXT NOT NULL DEFAULT '', "type" TEXT NOT NULL DEFAULT '', "description" TEXT, "shortDesc" TEXT, "basePrice" DECIMAL(10,2) NOT NULL DEFAULT 0, "salePrice" DECIMAL(10,2) DEFAULT 0, "effectivePrice" DECIMAL(10,2) NOT NULL DEFAULT 0, "sku" TEXT, "managedStockQuantity" INT NOT NULL DEFAULT 0, "lowStockQty" INT DEFAULT 0, "weightGram" INT DEFAULT 0, "customizations" JSONB DEFAULT '{}'::jsonb, "availabilityMode" "AvailabilityMode" NOT NULL DEFAULT 'ALWAYS_IN_STOCK', "standardCost" DECIMAL(10,2) DEFAULT 0, "categoryId" TEXT, "tags" JSONB DEFAULT '{}'::jsonb, "images" JSONB DEFAULT '{}'::jsonb, "seoMeta" JSONB DEFAULT '{}'::jsonb, "isFeatured" BOOLEAN NOT NULL DEFAULT false, "isActive" BOOLEAN NOT NULL DEFAULT false, "status" TEXT NOT NULL DEFAULT '', "manageStock" BOOLEAN NOT NULL DEFAULT false, "syncManagedStock" BOOLEAN NOT NULL DEFAULT false, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "brandId" TEXT, "reservedStock" INT NOT NULL DEFAULT 0, "warehouseId" TEXT, "defaultBinLocationId" TEXT, "sizeChartId" TEXT, "videoUrl" TEXT, "detailRows" JSONB DEFAULT '{}'::jsonb, "descriptionSections" JSONB DEFAULT '{}'::jsonb);
CREATE TABLE "ProductVariant" (${TENANT_COL}, "id" TEXT PRIMARY KEY DEFAULT '', "productId" TEXT NOT NULL DEFAULT '', "sku" TEXT NOT NULL DEFAULT '', "sortOrder" INT NOT NULL DEFAULT 0, "price" DECIMAL(10,2) DEFAULT 0, "salePrice" DECIMAL(10,2) DEFAULT 0, "managedStockQuantity" INT NOT NULL DEFAULT 0, "standardCost" DECIMAL(10,2) DEFAULT 0, "image" TEXT, "images" JSONB DEFAULT '{}'::jsonb, "isActive" BOOLEAN NOT NULL DEFAULT false, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "reservedStock" INT NOT NULL DEFAULT 0, "warehouseId" TEXT, "binLocationId" TEXT);
CREATE TABLE "ProductVariantAttributeValue" (${TENANT_COL}, "id" TEXT PRIMARY KEY DEFAULT '', "variantId" TEXT NOT NULL DEFAULT '', "attributeValueId" TEXT NOT NULL DEFAULT '');
CREATE TABLE "AttributeValue" (${TENANT_COL}, "id" TEXT PRIMARY KEY DEFAULT '', "value" TEXT NOT NULL DEFAULT '', "hexCode" TEXT, "image" TEXT, "attributeId" TEXT NOT NULL DEFAULT '', "sortOrder" INT NOT NULL DEFAULT 0);
CREATE TABLE "Attribute" (${TENANT_COL}, "id" TEXT PRIMARY KEY DEFAULT '', "name" TEXT NOT NULL DEFAULT '', "swatchFit" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "ManagedStockLedger" (${TENANT_COL}, "id" TEXT PRIMARY KEY DEFAULT '', "productId" TEXT, "variantId" TEXT, "comboId" TEXT, "quantity" INT NOT NULL DEFAULT 0, "direction" "MovementDirection" NOT NULL DEFAULT 'IN', "type" "ManagedStockMovementType" NOT NULL DEFAULT 'INITIAL', "stockBefore" INT DEFAULT 0, "stockAfter" INT DEFAULT 0, "reservedBefore" INT DEFAULT 0, "reservedAfter" INT DEFAULT 0, "referenceType" "ReferenceEntity", "referenceId" TEXT, "note" TEXT, "reason" TEXT, "performedById" TEXT, "performedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Media" (${TENANT_COL}, "id" TEXT PRIMARY KEY DEFAULT '', "filename" TEXT NOT NULL DEFAULT '', "url" TEXT NOT NULL DEFAULT '', "mimeType" TEXT NOT NULL DEFAULT '', "size" INT NOT NULL DEFAULT 0, "hash" TEXT, "alt" TEXT, "width" INT DEFAULT 0, "height" INT DEFAULT 0, "sourceUrl" TEXT, "uploadedBy" TEXT, "processingStatus" "MediaProcessingStatus" NOT NULL DEFAULT 'UPLOADED', "processingError" TEXT, "derivativeManifest" JSONB DEFAULT '{}'::jsonb, "blurUrl" TEXT, "folder" TEXT NOT NULL DEFAULT '', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "TrackingOutbox" (${TENANT_COL}, "id" TEXT PRIMARY KEY DEFAULT '', "snapshotId" TEXT NOT NULL DEFAULT '', "configSnapshot" JSONB NOT NULL DEFAULT '{}'::jsonb, "status" TEXT NOT NULL DEFAULT '', "attemptCount" INT NOT NULL DEFAULT 0, "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "priority" INT NOT NULL DEFAULT 0, "lockedAt" TIMESTAMP(3), "lockedBy" TEXT, "lastError" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "publishedAt" TIMESTAMP(3), "dispatchedAt" TIMESTAMP(3));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Return','Order','OrderStatus','OrderItem','Product','ProductVariant','ProductVariantAttributeValue','AttributeValue','Attribute','ManagedStockLedger','Media','TrackingOutbox'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEYS = [
  'scanner.linked-return-candidates',
  'inventory.managed-ledger',
  'media.queue-processor',
  'tracking.outbox-relay',
];
const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [
    k,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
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
      `INSERT INTO "OrderStatus" (tenant_id,id,name) VALUES ($1,$2,'Confirmed')`,
      [tenantId, `st-${sfx}`],
    );
    await q(
      `INSERT INTO "Product" (tenant_id,id,name,slug,sku,images) VALUES ` +
        `($1,$2,'Panjabi','panjabi','SKU-P',$3::jsonb)`,
      [tenantId, `prod-${sfx}`, JSON.stringify(['/img/p.webp'])],
    );
    await q(
      `INSERT INTO "ProductVariant" (tenant_id,id,"productId",sku,image,images) VALUES ` +
        `($1,$2,$3,'SKU-V','/img/v.webp','[]'::jsonb)`,
      [tenantId, `var-${sfx}`, `prod-${sfx}`],
    );
    await q(
      `INSERT INTO "Attribute" (tenant_id,id,name) VALUES ($1,$2,'Size')`,
      [tenantId, `attr-${sfx}`],
    );
    await q(
      `INSERT INTO "AttributeValue" (tenant_id,id,value,"hexCode","attributeId") VALUES ($1,$2,'XL',NULL,$3)`,
      [tenantId, `av-${sfx}`, `attr-${sfx}`],
    );
    await q(
      `INSERT INTO "ProductVariantAttributeValue" (tenant_id,id,"variantId","attributeValueId") VALUES ($1,$2,$3,$4)`,
      [tenantId, `pvav-${sfx}`, `var-${sfx}`, `av-${sfx}`],
    );
    await q(
      `INSERT INTO "Order" (tenant_id,id,"displayId","statusId","exchangeOfOrderId","createdAt") VALUES ` +
        `($1,$2,'ORD-100',$5,NULL,'2026-01-01T00:00:00Z'),` +
        `($1,$3,'EX-100',$5,$2,'2026-01-02T00:00:00Z'),` +
        `($1,$4,'EX-101',$5,$2,'2026-01-03T00:00:00Z')`,
      [tenantId, `ord-${sfx}`, `ex-${sfx}`, `ex2-${sfx}`, `st-${sfx}`],
    );
    await q(
      `INSERT INTO "OrderItem" (tenant_id,id,"orderId","productId","variantId",quantity,price,"createdAt") VALUES ` +
        `($1,$2,$5,$8,$9,2,1500.50,'2026-01-01T00:00:00Z'),` +
        `($1,$3,$6,$8,$9,1,1500.50,'2026-01-02T00:00:00Z'),` +
        `($1,$4,$7,$8,NULL,3,999.99,'2026-01-03T00:00:00Z')`,
      [
        tenantId,
        `oi1-${sfx}`,
        `oi2-${sfx}`,
        `oi3-${sfx}`,
        `ord-${sfx}`,
        `ex-${sfx}`,
        `ex2-${sfx}`,
        `prod-${sfx}`,
        `var-${sfx}`,
      ],
    );
    await q(
      `INSERT INTO "Return" (tenant_id,id,"orderId","displayId",type,status,items,source,"stockReconciled","exchangeOrderId","createdAt","updatedAt") VALUES ` +
        `($1,$2,$4,'RTN-100','EXCHANGE','REQUESTED',$6::jsonb,'EXCHANGE',false,$5,'2026-01-04T00:00:00Z','2026-01-04T00:00:00Z'),` +
        `($1,$3,$4,'RTN-99','FULL','CLOSED','[]'::jsonb,'STAFF',true,NULL,'2026-01-05T00:00:00Z','2026-01-05T00:00:00Z')`,
      [
        tenantId,
        `ret-${sfx}`,
        `ret2-${sfx}`,
        `ord-${sfx}`,
        `ex-${sfx}`,
        JSON.stringify([
          { productId: `prod-${sfx}`, variantId: `var-${sfx}`, quantity: 2 },
        ]),
      ],
    );
    await q(
      `INSERT INTO "ManagedStockLedger" (tenant_id,id,"productId","variantId",quantity,direction,type,"stockBefore","stockAfter","referenceType","referenceId",note,"performedAt") VALUES ` +
        `($1,$2,$4,$5,2,'IN','RETURN',10,12,'ORDER',$6,'restock','2026-01-06T00:00:00Z'),` +
        `($1,$3,$4,NULL,1,'OUT','ORDER_DEDUCTION',12,11,'ORDER',$6,NULL,'2026-01-07T00:00:00Z')`,
      [
        tenantId,
        `led1-${sfx}`,
        `led2-${sfx}`,
        `prod-${sfx}`,
        `var-${sfx}`,
        `ord-${sfx}`,
      ],
    );
    await q(
      `INSERT INTO "Media" (tenant_id,id,filename,url,"mimeType",size,"processingStatus") VALUES ` +
        `($1,$2,'v.mp4','/v.mp4','video/mp4',10,'UPLOADED'),` +
        `($1,$3,'i.png','/i.png','image/png',10,'UPLOADED')`,
      [tenantId, `mv-${sfx}`, `mi-${sfx}`],
    );
    await q(
      `INSERT INTO "TrackingOutbox" (tenant_id,id,"snapshotId",status,"attemptCount","nextAttemptAt",priority) VALUES ` +
        `($1,$2,$4,'PENDING',0,'2026-01-01T00:00:00Z',1),` +
        `($1,$3,$5,'PENDING',2,'2026-01-01T00:00:00Z',9)`,
      [tenantId, `out1-${sfx}`, `out2-${sfx}`, `snap1-${sfx}`, `snap2-${sfx}`],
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

describeGolden('packet37-C residue golden', () => {
  jest.setTimeout(120_000);
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet37c] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet37c',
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

  it('scanner linked candidates + scan-alias parity + isolation', async () => {
    const dualB = await inTenant(TENANT_B, async () =>
      scannerDrizzleLinkedReturnCandidates(db, flags(true)),
    );
    const a = await inTenant(TENANT_A, () =>
      loadLinkedReturnCandidates(prismaA, 'ord-a'),
    );
    const b = await inTenant(TENANT_B, () =>
      loadLinkedReturnCandidates(prismaA, 'ord-b', dualB),
    );
    expect(strip(b, 'b')).toEqual(strip(a, 'a'));
    // Exchange leg face suppressed; lone exchange surfaces.
    expect(b.map((c) => `${c.kind}:${c.displayId}`)).toEqual([
      'return:RTN-100',
      'exchange:EX-101',
    ]);
    const scanA = await inTenant(TENANT_A, () =>
      loadReturnCandidatesForScannedOrder(prismaA, 'ex-a'),
    );
    const scanB = await inTenant(TENANT_B, () =>
      loadReturnCandidatesForScannedOrder(prismaA, 'ex-b', dualB),
    );
    expect(strip(scanB, 'b')).toEqual(strip(scanA, 'a'));
    expect(scanB.candidates.map((c) => c.displayId)).toEqual(['RTN-100']);
    const dualC = await inTenant(TENANT_C, async () =>
      scannerDrizzleLinkedReturnCandidates(db, flags(true)),
    );
    const iso = await inTenant(TENANT_C, () =>
      loadLinkedReturnCandidates(prismaA, 'ord-b', dualC),
    );
    expect(iso).toEqual([]);
  });

  it('managed ledger find/record/restock parity', async () => {
    const off = new ManagedStockLedgerService(prismaA, db, flags(false));
    const on = new ManagedStockLedgerService(prismaA, db, flags(true));
    const findA = await inTenant(TENANT_A, () => off.find({ page: 1, perPage: 10 }));
    const findB = await inTenant(TENANT_B, () => on.find({ page: 1, perPage: 10 }));
    expect(strip(findB, 'b')).toEqual(strip(findA, 'a'));
    expect(findB.meta.total).toBe(2);
    await expect(inTenant(TENANT_A, () => off.hasExistingRestock('ord-a'))).resolves.toBe(true);
    await expect(inTenant(TENANT_B, () => on.hasExistingRestock('ord-b'))).resolves.toBe(true);
    await expect(inTenant(TENANT_B, () => on.hasExistingRestock('ord-a'))).resolves.toBe(false);
    const recA: any = await inTenant(TENANT_A, () =>
      off.record({
        productId: 'prod-a',
        quantity: -3,
        direction: 'IN' as never,
        type: 'MANUAL_ADD' as never,
        referenceType: 'MANUAL' as never,
        referenceId: 'ref-1',
      }),
    );
    const recB: any = await inTenant(TENANT_B, () =>
      on.record({
        productId: 'prod-b',
        quantity: -3,
        direction: 'IN' as never,
        type: 'MANUAL_ADD' as never,
        referenceType: 'MANUAL' as never,
        referenceId: 'ref-1',
      }),
    );
    const clean = (r: any, sfx: string) => {
      const { id: _id, performedAt: _at, ...rest } = r;
      return strip(rest, sfx);
    };
    expect(clean(recB, 'b')).toEqual(clean(recA, 'a'));
    expect(recB.quantity).toBe(3);
  });

  it('media processor READY/FAILED/missing parity', async () => {
    const storage = {
      readMediaOriginal: async () => {
        throw new Error('storage boom');
      },
    } as never;
    const make = (on: boolean) =>
      new MediaQueueProcessor(
        prismaA,
        storage,
        {} as never,
        undefined,
        db,
        flags(on),
      );
    const off = make(false);
    const on = make(true);
    const job = (mediaId: string, tenantId: string) =>
      ({ name: 'process', data: { mediaId, tenantId } }) as never;
    await off.process(job('mv-a', TENANT_A));
    await on.process(job('mv-b', TENANT_B));
    await expect(off.process(job('mi-a', TENANT_A))).rejects.toThrow('storage boom');
    await expect(on.process(job('mi-b', TENANT_B))).rejects.toThrow('storage boom');
    await on.process(job('missing', TENANT_B)); // skip, no throw
    const rows = async (tenantId: string, sfx: string) =>
      db.withTenant(tenantId, async (tx) =>
        tx.query(
          `SELECT id, "processingStatus"::text AS s, "processingError" AS e ` +
            `FROM "Media" WHERE tenant_id = $1 ORDER BY id ASC`,
          [tenantId],
        ),
      );
    const ra = await rows(TENANT_A, 'a');
    const rb = await rows(TENANT_B, 'b');
    expect(strip(rb, 'b')).toEqual(strip(ra, 'a'));
    expect(rb).toEqual([
      { id: 'mi-b', s: 'FAILED', e: 'storage boom' },
      { id: 'mv-b', s: 'READY', e: null },
    ]);
  });

  it('outbox relay claim priority + release backoff parity', async () => {
    const make = (on: boolean, tenantId: string, added: string[]) =>
      new OutboxRelayService(
        prismaA,
        {
          add: async (_n: string, data: { outboxId: string }) => {
            added.push(data.outboxId);
            if (data.outboxId.includes('out2')) throw new Error('redis down');
            return {};
          },
        } as never,
        { get: async () => 'true' } as never,
        { list: () => [{ id: tenantId, slug: 't', status: 'ACTIVE' }] } as never,
        db,
        flags(on),
      );
    const addedA: string[] = [];
    const addedB: string[] = [];
    const nA = await make(false, TENANT_A, addedA).poll(10, 'relay-1');
    const nB = await make(true, TENANT_B, addedB).poll(10, 'relay-1');
    expect(nB).toBe(nA);
    expect(nB).toBe(1);
    expect(addedB.map((x) => x.replace('-b', '-x')).sort()).toEqual(
      addedA.map((x) => x.replace('-a', '-x')).sort(),
    );
    const rows = async (tenantId: string) =>
      db.withTenant(tenantId, async (tx) =>
        tx.query(
          `SELECT id, status, "attemptCount", "lockedBy", ` +
            `("nextAttemptAt" > now()) AS future ` +
            `FROM "TrackingOutbox" WHERE tenant_id = $1 ORDER BY id ASC`,
          [tenantId],
        ),
      );
    const ra = await rows(TENANT_A);
    const rb = await rows(TENANT_B);
    expect(strip(rb, 'b')).toEqual(strip(ra, 'a'));
    // out2 (priority 9) enqueue failed -> released PENDING attempt 2->3 future
    expect(rb[1]).toMatchObject({
      id: 'out2-b',
      status: 'PENDING',
      attemptCount: 3,
      lockedBy: null,
      future: true,
    });
    expect(rb[0]).toMatchObject({ status: 'CLAIMED', lockedBy: 'relay-1' });
  });
});
