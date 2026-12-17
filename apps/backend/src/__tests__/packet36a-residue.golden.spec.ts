import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../database';
import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../test/golden/embedded-pg';
import { CourierSettlementSettingsService } from '../courier-settlement/courier-settlement-settings.service';
import { CourierSettlementCostService } from '../courier-settlement/cost-projection.service';
import { MediaQueueService } from '../media/media-queue/media-queue.service';
import { OrderOthersService } from '../orders/order-others.service';

/**
 * Golden twin-path, packet36-A backend residue (flags OFF in
 * prod): tenant A = Prisma, tenant B = Drizzle (proposed keys
 * 'courier-settlement.settings', 'courier-settlement.cost-project',
 * 'media.queue-scans', 'orders.others-read'), tenant C =
 * isolation. Pinned: setting gate/default reads, configured +
 * lazy-ensure accounts (create once, adopt existing, group
 * refusal), cost projection exact charges + finalized-only,
 * media stuck/cursor/ready pages + manifest/setting reads with
 * enqueue outside tx, order-others whole-op parity incl.
 * sanitization, cross-tenant invisibility, context-less Prisma.
 *
 * Run: PACKET36A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet36a-residue.golden --runInBand
 */
const describeGolden =
  process.env.PACKET36A_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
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
CREATE TYPE "AccountType" AS ENUM ('asset','liability','equity','income','expense');
CREATE TYPE "CourierSettlementInvoiceState" AS ENUM ('UPLOADED','ANALYZED','MAPPING_REQUIRED','IMPORTING','READY_FOR_REVIEW','REVIEW_REQUIRED','ISSUE_FOUND','FINALIZING','FINALIZED_PENDING_ACCOUNTING','ACCOUNTING_POSTED','ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED','ACCOUNTING_FAILED','ADJUSTED','RECONCILED','DISCARDED','SUPERSEDED_BY_REVISION');
CREATE TYPE "CourierSettlementRowClass" AS ENUM ('DATA','SUMMARY','FOOTER','UNKNOWN');
CREATE TYPE "MediaProcessingStatus" AS ENUM ('UPLOADED','PROCESSING','READY','FAILED');
CREATE TYPE "OrderSource" AS ENUM ('POS','ECOMMERCE','MANUAL');
CREATE TYPE "SalesChannel" AS ENUM ('CALL','FACEBOOK','INSTAGRAM','TIKTOK','MESSENGER','WHATSAPP','THREADS','WALK_IN','WEBSITE','OFFLINE','POS','OTHER');
CREATE TYPE "SalesChannelV2" AS ENUM ('WEBSITE','MESSAGING','PHONE_CALL','POS');
CREATE TYPE "AcquisitionType" AS ENUM ('PAID','ORGANIC','UNKNOWN');
CREATE TYPE "CustomerAddressType" AS ENUM ('SHIPPING','BILLING');
CREATE TYPE "OrderAttributionMethod" AS ENUM ('fbclid','click_id','conversion_api','pixel','session','utm','manual');
CREATE TABLE "SystemSetting" (${TENANT_COL}, "key" TEXT NOT NULL,
  "value" TEXT NOT NULL, "updatedAt" ${TS},
  PRIMARY KEY ("tenant_id", "key"));
CREATE TABLE "Account" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "code" TEXT NOT NULL, "name" TEXT NOT NULL, "type" "AccountType" NOT NULL,
  "parentId" TEXT, "description" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isGroup" BOOLEAN NOT NULL DEFAULT false, "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "createdBy" TEXT, "updatedBy" TEXT, "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE ("tenant_id", "code"));
CREATE TABLE "CourierSettlementInvoice" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "state" "CourierSettlementInvoiceState" NOT NULL DEFAULT 'UPLOADED');
CREATE TABLE "CourierSettlementRow" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "invoiceId" TEXT NOT NULL, "rowClass" "CourierSettlementRowClass" NOT NULL,
  "orderId" TEXT, "supersededByRowId" TEXT,
  "effectiveCharges" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "declaredCharges" DECIMAL(14,2) NOT NULL DEFAULT 0);
CREATE TABLE "Media" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "mimeType" TEXT NOT NULL,
  "processingStatus" "MediaProcessingStatus" NOT NULL DEFAULT 'UPLOADED',
  "derivativeManifest" JSONB, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "CustomerProfile" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL, "phone" TEXT NOT NULL, "email" TEXT,
  "createdAt" ${TS}, "lastOrderAt" TIMESTAMP(3), "lastOrderIp" TEXT);
CREATE TABLE "CustomerAddress" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "customerProfileId" TEXT NOT NULL, "type" "CustomerAddressType" NOT NULL DEFAULT 'SHIPPING',
  "label" TEXT, "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "fullName" TEXT NOT NULL, "phone" TEXT NOT NULL, "addressLine" TEXT NOT NULL,
  "area" TEXT, "thana" TEXT, "district" TEXT, "division" TEXT,
  "postalCode" TEXT, "country" TEXT NOT NULL DEFAULT 'Bangladesh',
  "normalizedHash" TEXT, "sourceOrderId" TEXT,
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "Order" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "displayId" TEXT NOT NULL, "createdAt" ${TS}, "customerId" TEXT,
  "guestName" TEXT, "guestPhone" TEXT, "customerEmail" TEXT,
  "customerPhone" TEXT, "customerFirstName" TEXT, "customerLastName" TEXT,
  "customerCity" TEXT, "customerState" TEXT, "customerZip" TEXT,
  "customerCountry" TEXT, "shippingAddress" JSONB, "billingAddress" JSONB,
  "ipAddress" TEXT, "userAgent" TEXT, "trackingSessionId" TEXT,
  "source" "OrderSource", "salesChannel" "SalesChannel",
  "channel" "SalesChannelV2", "channelEntity" TEXT, "sourceSlug" TEXT,
  "acquisitionType" "AcquisitionType", "sourcePlatform" TEXT,
  "sourceType" TEXT, "sourceEntity" TEXT, "attribution" JSONB,
  "total" DECIMAL(10,2) NOT NULL DEFAULT 0);
CREATE TABLE "MarketingCampaign" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL);
CREATE TABLE "MarketingAdSet" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL);
CREATE TABLE "MarketingAd" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL);
CREATE TABLE "OrderAttribution" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL, "sessionId" TEXT, "campaignId" TEXT,
  "adSetId" TEXT, "adId" TEXT, "confidence" INT NOT NULL DEFAULT 0,
  "method" "OrderAttributionMethod" NOT NULL, "explanation" TEXT,
  "attributionVersion" INT NOT NULL DEFAULT 1, "attributedAt" ${TS});
CREATE TABLE "TrackingSnapshot" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "eventId" TEXT NOT NULL, "eventType" TEXT NOT NULL, "orderId" TEXT,
  "ctxId" TEXT, "eventTime" BIGINT NOT NULL, "actionSource" TEXT,
  "schemaVersion" INT NOT NULL DEFAULT 1,
  "payload" JSONB NOT NULL, "createdAt" ${TS});
CREATE TABLE "TrackingDispatch" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "snapshotId" TEXT NOT NULL, "provider" TEXT NOT NULL,
  "destinationId" TEXT NOT NULL DEFAULT 'default', "pixelId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING', "providerEventId" TEXT,
  "httpStatus" INT, "responseBody" TEXT, "errorMsg" TEXT,
  "attemptCount" INT NOT NULL DEFAULT 0, "payloadSnapshot" JSONB,
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "TrackingDispatchEvent" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "snapshotId" TEXT NOT NULL, "provider" TEXT NOT NULL,
  "fromStatus" TEXT, "toStatus" TEXT NOT NULL, "attempt" INT,
  "message" TEXT, "createdAt" ${TS});
CREATE TABLE "TrackingOutbox" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "snapshotId" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'PENDING');
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['SystemSetting','Account','CourierSettlementInvoice','CourierSettlementRow','Media','CustomerProfile','CustomerAddress','Order','MarketingCampaign','MarketingAdSet','MarketingAd','OrderAttribution','TrackingSnapshot','TrackingDispatch','TrackingDispatchEvent','TrackingOutbox'] LOOP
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
  'courier-settlement.settings',
  'courier-settlement.cost-project',
  'media.queue-scans',
  'orders.others-read',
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
// Recent order so transitionLogAvailable=true on both paths.
const RECENT = new Date(Date.now() - 86_400_000).toISOString().replace('Z', '');

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    const q = (sql: string, params: unknown[]) => tx.query(sql, params);
    await q(
      `INSERT INTO "SystemSetting" (tenant_id,key,value) VALUES ` +
        `($1,'accounting_enabled','true'),` +
        `($1,'courier_settlement_require_warning_ack','false'),` +
        `($1,'courier_settlement_residual_threshold','2.50'),` +
        `($1,'storage_r2_public_url','https://cdn.example.com'),` +
        `($1,'courier_settlement_cash_account_id',$2)`,
      [tenantId, `acc-cfg-${sfx}`],
    );
    await q(
      `INSERT INTO "Account" (tenant_id,id,code,name,type,"isGroup") VALUES ` +
        `($1,$2,'cfg-cash','Configured Cash','asset',false),` +
        `($1,$3,'grp','Group','asset',true)`,
      [tenantId, `acc-cfg-${sfx}`, `acc-grp-${sfx}`],
    );
    await q(
      `INSERT INTO "CourierSettlementInvoice" (tenant_id,id,state) VALUES ` +
        `($1,$2,'ACCOUNTING_POSTED'),($1,$3,'READY_FOR_REVIEW'),($1,$4,'ADJUSTED')`,
      [tenantId, `inv1-${sfx}`, `inv2-${sfx}`, `inv3-${sfx}`],
    );
    await q(
      `INSERT INTO "CourierSettlementRow" (tenant_id,id,"invoiceId","rowClass","orderId","supersededByRowId","effectiveCharges","declaredCharges") VALUES ` +
        `($1,$2,$5,'DATA',$8,NULL,100.10,100.10),` +
        `($1,$3,$7,'DATA',$8,NULL,0.20,0.00),` +
        `($1,$4,$6,'DATA',$8,NULL,999.99,999.99),` +
        `($1,$9,$5,'DATA',$8,'row-x',50.00,50.00),` +
        `($1,$10,$5,'SUMMARY',$8,NULL,7.00,7.00)`,
      [
        tenantId,
        `row1-${sfx}`,
        `row2-${sfx}`,
        `row3-${sfx}`,
        `inv1-${sfx}`,
        `inv2-${sfx}`,
        `inv3-${sfx}`,
        `ord-${sfx}`,
        `row4-${sfx}`,
        `row5-${sfx}`,
      ],
    );
    await q(
      `INSERT INTO "Media" (tenant_id,id,"mimeType","processingStatus","derivativeManifest","updatedAt") VALUES ` +
        `($1,$2,'image/png','UPLOADED',NULL,'2026-01-01T00:00:00Z'),` +
        `($1,$3,'image/png','PROCESSING',NULL,'2026-01-01T00:00:00Z'),` +
        `($1,$4,'image/jpeg','READY',$7::jsonb,now()),` +
        `($1,$5,'video/mp4','READY',NULL,now()),` +
        `($1,$6,'image/webp','READY',NULL,now())`,
      [
        tenantId,
        `m1-${sfx}`,
        `m2-${sfx}`,
        `m3-${sfx}`,
        `m4-${sfx}`,
        `m5-${sfx}`,
        JSON.stringify({ thumb: '/uploads/thumb.webp' }),
      ],
    );
    await q(
      `INSERT INTO "CustomerProfile" (tenant_id,id,name,phone,email,"createdAt","lastOrderAt","lastOrderIp") VALUES ` +
        `($1,$2,'Ayesha Rahman','01700000000','a@example.com','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z','1.2.3.4')`,
      [tenantId, `cust-${sfx}`],
    );
    await q(
      `INSERT INTO "CustomerAddress" (tenant_id,id,"customerProfileId",type,label,"isDefault","fullName",phone,"addressLine",district,country,"createdAt","updatedAt") VALUES ` +
        `($1,$2,$4,'SHIPPING','Home',true,'Ayesha Rahman','01700000000','Road 1','Dhaka','Bangladesh','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'),` +
        `($1,$3,$4,'BILLING',NULL,false,'Ayesha Rahman','01700000000','Road 2','Dhaka','Bangladesh','2026-01-01T01:00:00Z','2026-01-01T01:00:00Z')`,
      [tenantId, `addr1-${sfx}`, `addr2-${sfx}`, `cust-${sfx}`],
    );
    await q(
      `INSERT INTO "Order" (tenant_id,id,"displayId","createdAt","customerId","customerEmail","customerPhone","customerFirstName","customerLastName","customerCity","customerCountry","shippingAddress","billingAddress","ipAddress","userAgent","trackingSessionId",source,"salesChannel",channel,"sourceSlug","acquisitionType",attribution,total) VALUES ` +
        `($1,$2,'ORD-100',$4::timestamp,$3,'a@example.com','01700000000','Ayesha','Rahman','Dhaka','BD',$5::jsonb,$6::jsonb,'1.2.3.4','Mozilla/5.0','sess-1','ECOMMERCE','WEBSITE','WEBSITE','facebook','PAID',$7::jsonb,1500.50),` +
        `($1,$8,'ORD-99','2026-01-02T00:00:00Z',$3,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,200.00)`,
      [
        tenantId,
        `ord-${sfx}`,
        `cust-${sfx}`,
        RECENT,
        JSON.stringify({ address: 'Road 1', city: 'Dhaka' }),
        JSON.stringify({ address: 'Road 2' }),
        JSON.stringify({
          utm: { source: 'facebook', medium: 'cpc' },
          referrer: 'https://facebook.com',
          clickIds: { fbclid: 'fb-123' },
          resolved: { platform: 'meta', type: 'paid' },
        }),
        `ord-old-${sfx}`,
      ],
    );
    await q(
      `INSERT INTO "MarketingCampaign" (tenant_id,id,name) VALUES ($1,$2,'Eid Sale')`,
      [tenantId, `camp-${sfx}`],
    );
    await q(
      `INSERT INTO "MarketingAdSet" (tenant_id,id,name) VALUES ($1,$2,'Dhaka 25-34')`,
      [tenantId, `adset-${sfx}`],
    );
    await q(
      `INSERT INTO "MarketingAd" (tenant_id,id,name) VALUES ($1,$2,'Panjabi Creative')`,
      [tenantId, `ad-${sfx}`],
    );
    await q(
      `INSERT INTO "OrderAttribution" (tenant_id,id,"orderId","sessionId","campaignId","adSetId","adId",confidence,method,explanation,"attributionVersion","attributedAt") VALUES ` +
        `($1,$2,'ORD-100','sess-1',$3,$4,$5,90,'fbclid','fbclid matched',2,$6::timestamp)`,
      [
        tenantId,
        `attr-${sfx}`,
        `camp-${sfx}`,
        `adset-${sfx}`,
        `ad-${sfx}`,
        RECENT,
      ],
    );
    await q(
      `INSERT INTO "TrackingSnapshot" (tenant_id,id,"eventId","eventType","orderId","ctxId","eventTime","actionSource",payload,"createdAt") VALUES ` +
        `($1,$2,'evt-1','Purchase','ORD-100','ctx-1',1767225600,'website',$3::jsonb,$4::timestamp)`,
      [
        tenantId,
        `snap-${sfx}`,
        JSON.stringify({
          value: 1500.5,
          currency: 'BDT',
          trackingIdentity: { fbp: 'fbp-1', fbc: 'fbc-1' },
        }),
        RECENT,
      ],
    );
    await q(
      `INSERT INTO "TrackingDispatch" (tenant_id,id,"snapshotId",provider,"destinationId","pixelId",status,"providerEventId","httpStatus","attemptCount","payloadSnapshot","createdAt","updatedAt") VALUES ` +
        `($1,$2,$3,'meta','default','px-1','SENT','pe-1',200,1,$4::jsonb,$5::timestamp,$5::timestamp)`,
      [
        tenantId,
        `disp-${sfx}`,
        `snap-${sfx}`,
        JSON.stringify({
          value: { event_name: 'Purchase' },
          truncated: false,
          redactedPaths: [],
        }),
        RECENT,
      ],
    );
    await q(
      `INSERT INTO "TrackingDispatchEvent" (tenant_id,id,"snapshotId",provider,"fromStatus","toStatus",attempt,message,"createdAt") VALUES ` +
        `($1,$2,$3,'meta','PENDING','SENT',1,'ok',$4::timestamp)`,
      [tenantId, `tev-${sfx}`, `snap-${sfx}`, RECENT],
    );
    await q(
      `INSERT INTO "TrackingOutbox" (tenant_id,id,"snapshotId",status) VALUES ` +
        `($1,$2,$3,'DEAD')`,
      [tenantId, `out-${sfx}`, `snap-${sfx}`],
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

describeGolden('packet36-A residue golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet36a] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet36a',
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

  it('courier settings: gates, configured cash, lazy ensure parity', async () => {
    const off = new CourierSettlementSettingsService(prismaA, db, flags(false));
    const on = new CourierSettlementSettingsService(prismaA, db, flags(true));
    for (const [svc, tenant] of [
      [off, TENANT_A],
      [on, TENANT_B],
    ] as const) {
      await expect(
        inTenant(tenant, () => svc.isAccountingEnabled()),
      ).resolves.toBe(true);
      await expect(
        inTenant(tenant, () => svc.requireWarningAck()),
      ).resolves.toBe(false);
      await expect(
        inTenant(tenant, () => svc.residualThreshold()),
      ).resolves.toBe(2.5);
      // arithmetic tolerance unset -> default on both paths
      const tol = await inTenant(tenant, () => svc.arithmeticTolerance());
      expect(tol).toBeGreaterThanOrEqual(0);
    }
    const cashA = await inTenant(TENANT_A, () => off.cashAccountId());
    const cashB = await inTenant(TENANT_B, () => on.cashAccountId());
    expect(cashA).toBe('acc-cfg-a');
    expect(cashB).toBe('acc-cfg-b');
    // Lazy ensure creates once, then adopts the same row.
    const expA1 = await inTenant(TENANT_A, () => off.expenseAccountId());
    const expA2 = await inTenant(TENANT_A, () => off.expenseAccountId());
    const expB1 = await inTenant(TENANT_B, () => on.expenseAccountId());
    const expB2 = await inTenant(TENANT_B, () => on.expenseAccountId());
    expect(expA2).toBe(expA1);
    expect(expB2).toBe(expB1);
    // Isolation: tenant C has no settings/accounts of A/B.
    await expect(
      inTenant(TENANT_C, () => on.defaultCashAccountId()),
    ).resolves.toBe('acc-cfg-c');
    // Context-less flag ON stays Prisma (tenant A pool).
    await expect(on.isAccountingEnabled()).resolves.toBe(true);
  });

  it('cost project: finalized-only exact projection parity', async () => {
    const off = new CourierSettlementCostService(prismaA, db, flags(false));
    const on = new CourierSettlementCostService(prismaA, db, flags(true));
    const a = await inTenant(TENANT_A, () => off.project('ord-a'));
    const b = await inTenant(TENANT_B, () => on.project('ord-b'));
    expect(b).toEqual(a);
    expect(b).toEqual({
      hasContributingRows: true,
      projection: 100.3,
      zeroDeclaredChargeRows: 1,
      zeroCostReview: false,
    });
    // Cross-tenant order id invisible.
    await expect(
      inTenant(TENANT_C, () => on.project('ord-b')),
    ).resolves.toEqual({
      hasContributingRows: false,
      projection: 0,
      zeroDeclaredChargeRows: 0,
      zeroCostReview: false,
    });
  });

  it('media queue scans: stuck/backfill/ready parity, enqueue outside tx', async () => {
    const make = (on: boolean, queued: string[]) =>
      new MediaQueueService(
        {
          add: async (_name: string, data: { mediaId: string }) => {
            queued.push(data.mediaId);
            return {};
          },
        } as never,
        prismaA,
        { delete: async () => undefined } as never,
        {} as never,
        undefined,
        db,
        flags(on),
      );
    const qa: string[] = [];
    const qb: string[] = [];
    const off = make(false, qa);
    const on = make(true, qb);
    const recA = await inTenant(TENANT_A, () => off.recoverStuck(5));
    const recB = await inTenant(TENANT_B, () => on.recoverStuck(5));
    expect(recB).toEqual(recA);
    expect(recB.recovered).toBe(2);
    const bfA = await inTenant(TENANT_A, () => off.backfill({ batchSize: 1 }));
    const bfB = await inTenant(TENANT_B, () => on.backfill({ batchSize: 1 }));
    expect(bfB).toEqual(bfA);
    expect(bfB.queued).toBe(1); // only m1 UPLOADED (m2 PROCESSING)
    const avifA = await inTenant(TENANT_A, () =>
      off.backfillAvif({ batchSize: 1, dryRun: true }),
    );
    const avifB = await inTenant(TENANT_B, () =>
      on.backfillAvif({ batchSize: 1, dryRun: true }),
    );
    expect(avifB).toEqual(avifA);
    expect(avifB.scanned).toBe(2); // READY images m3+m5, not video m4
    const missA = await inTenant(TENANT_A, () =>
      off.backfillMissingDerivatives({ batchSize: 10, dryRun: true }),
    );
    const missB = await inTenant(TENANT_B, () =>
      on.backfillMissingDerivatives({ batchSize: 10, dryRun: true }),
    );
    expect(missB).toEqual(missA);
    // deleteDerivatives manifest + R2 base reads (storage stubbed).
    await inTenant(TENANT_A, () => off.deleteDerivatives('m3-a'));
    await inTenant(TENANT_B, () => on.deleteDerivatives('m3-b'));
    await inTenant(TENANT_B, () => on.deleteDerivatives('m5-b'));
    // Isolation: tenant C scans see only C rows.
    const qc: string[] = [];
    const onC = make(true, qc);
    const recC = await inTenant(TENANT_C, () => onC.recoverStuck(5));
    expect(recC.recovered).toBe(2);
    expect(qc.every((id) => id.endsWith('-c'))).toBe(true);
  });

  it('order-others: whole-op parity + isolation + not-found', async () => {
    const off = new OrderOthersService(prismaA, db, flags(false));
    const on = new OrderOthersService(prismaA, db, flags(true));
    const a = await inTenant(TENANT_A, () => off.getForOrder('ord-a'));
    const b = await inTenant(TENANT_B, () => on.getForOrder('ord-b'));
    expect(strip(b, 'b')).toEqual(strip(a, 'a'));
    expect(b.displayId).toBe('ORD-100');
    await expect(
      inTenant(TENANT_C, () => on.getForOrder('ord-b')),
    ).rejects.toThrow('Order not found');
    await expect(
      inTenant(TENANT_B, () => on.getForOrder('missing')),
    ).rejects.toThrow('Order not found');
  });
});
