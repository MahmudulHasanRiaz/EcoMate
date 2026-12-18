/**
 * Golden equivalence, platform P11-B non-secret residue legs:
 * pricing resolve/fetch-count + convertFromFeature legs,
 * retention sweep read legs, ad-dispatch enqueue/due/lead/
 * outcome, external-stores syncReport + forceUnbind pre-read,
 * email/sms guard/warn/duplicate/meter/spendable/count legs.
 * Real embedded PostgreSQL, real production context mints.
 * Secret-bearing values are seeded and asserted absent.
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
} from '../../src/database';
import { bootGoldenDb } from './embedded-pg';
import {
  convertExistingAddOnRow,
  convertFeatureAttachRow,
  convertFeatureRowFlipRow,
  convertFeatureScanRow,
  emailsSentInWindowRow,
  resolveSubscriptionPricingRow,
  runPricingMoney,
  runPricingMoneyOperatorRead,
  runPricingMoneySystem,
} from '../../src/pricing/pricing.money.drizzle';
import {
  retentionCandidatesRow,
  retentionFreshAssetRow,
} from '../../src/retention/retention.drizzle';
import {
  AdDispatchNoOp,
  dispatchLeadRow,
  dispatchOutcomeRow,
  dueDispatchRows,
  enqueueDispatchRow,
} from '../../src/ad-dispatch/ad-dispatch.writes.drizzle';
import {
  forceUnbindPreReadRow,
  syncReportBindingRow,
} from '../../src/external-stores/external-stores.drizzle';
import {
  countSendsInWindowRow,
  duplicateSendRow,
  recordSaasSendRow,
  relayGuardRow,
  spendableBalanceRow,
  warnTenantRow,
} from '../../src/email-balance/email-balance.money.drizzle';
import {
  smsDuplicateSendRow,
  smsRecordSaasSendRow,
  smsRelayGuardRow,
  smsWarnTenantRow,
} from '../../src/sms-balance/sms-balance.money.drizzle';

const OP = '11111111-1111-4111-8111-111111111111';
const T1 = '22222222-2222-4222-8222-222222222222';
const T2 = '33333333-3333-4333-8333-333333333333';
const PLAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PLAN2 = 'abababab-abab-4aba-8aba-abababababab';
const PV1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PV2 = 'bcbcbcbc-bcbc-4bcb-8bcb-bcbcbcbcbcbc';
const SUB1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SUB2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ADDON = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const LEAD = '99999999-9999-4999-8999-999999999999';
const ASSET_REF = 'a1111111-1111-4111-8111-111111111111';
const ASSET_FREE = 'a2222222-2222-4222-8222-222222222222';
const ASSET_NEW = 'a3333333-3333-4333-8333-333333333333';
const OLD = '2026-01-01T00:00:00.000';
const NOW = new Date('2026-12-17T12:00:00.000Z');

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','DELETED');
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','EXPIRED');
CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY','YEARLY','CUSTOM','ONE_TIME');
CREATE TYPE "PurchaseType" AS ENUM ('SETUP_FEE','LIMIT_INCREASE','RATE_TIER','FEATURE_UNLOCK');
CREATE TYPE "PurchaseStatus" AS ENUM ('PENDING','PAID','APPLIED','CANCELLED');
CREATE TYPE "FeatureKind" AS ENUM ('INITIAL','ADD_ON');
CREATE TYPE "EmailLedgerKind" AS ENUM ('GRANT','SEND','EXPIRE','ADJUSTMENT');
CREATE TYPE "SmsLedgerKind" AS ENUM ('GRANT','SEND','EXPIRE','ADJUSTMENT');
CREATE TYPE "StoreProvider" AS ENUM ('WOOCOMMERCE','SHOPIFY','CUSTOM');
CREATE TYPE "BindingStatus" AS ENUM ('PENDING','ACTIVE','DISCONNECTED','BLOCKED');
CREATE TABLE "PlatformUser" (
  id TEXT PRIMARY KEY, email TEXT NOT NULL, "passwordHash" TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'SUPERADMIN', "avatarKey" TEXT);
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
  "ownerEmail" TEXT NOT NULL,
  status "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
  "planVersionId" TEXT, "mediaRetentionDays" INTEGER,
  "currentPeriodEnd" TIMESTAMP(3), "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "AuditLog" (
  id TEXT PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"(id) ON DELETE SET NULL,
  "tenantId" TEXT REFERENCES "Tenant"(id) ON DELETE SET NULL,
  action TEXT NOT NULL, entity TEXT NOT NULL, "entityId" TEXT,
  before JSONB, after JSONB, ip TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Plan" (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "PlanVersion" (
  id TEXT PRIMARY KEY, "planId" TEXT NOT NULL REFERENCES "Plan"(id),
  version INTEGER NOT NULL, price DECIMAL(12,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
  interval "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, "trialDays" INTEGER NOT NULL DEFAULT 14,
  features TEXT[] NOT NULL DEFAULT '{}',
  limits JSONB NOT NULL DEFAULT '{}', pricing JSONB NOT NULL DEFAULT '{}',
  "graceDays" INTEGER NOT NULL DEFAULT 7,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("planId", version));
CREATE TABLE "Subscription" (
  id TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL UNIQUE REFERENCES "Tenant"(id),
  "planVersionId" TEXT NOT NULL REFERENCES "PlanVersion"(id),
  status "SubscriptionStatus" NOT NULL DEFAULT 'ACTIVE',
  "currentPeriodStart" TIMESTAMP(3) NOT NULL,
  "currentPeriodEnd" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "AddOn" (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  description TEXT, price DECIMAL(12,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
  interval "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, features TEXT[] NOT NULL DEFAULT '{}',
  limits JSONB NOT NULL DEFAULT '{}',
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isPublic" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, metering JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "SubscriptionAddOn" (
  id TEXT PRIMARY KEY,
  "subscriptionId" TEXT NOT NULL REFERENCES "Subscription"(id),
  "addOnId" TEXT NOT NULL REFERENCES "AddOn"(id),
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "endedAt" TIMESTAMP(3), "trialGranted" BOOLEAN NOT NULL DEFAULT false,
  quantity INTEGER NOT NULL DEFAULT 1, "confirmedAt" TIMESTAMP(3),
  UNIQUE ("subscriptionId", "addOnId"));
CREATE TABLE "Feature" (
  key TEXT PRIMARY KEY, name TEXT NOT NULL,
  kind "FeatureKind" NOT NULL DEFAULT 'INITIAL', "addOnId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "TenantPricingOverride" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, key TEXT NOT NULL,
  value DECIMAL(12,4) NOT NULL, UNIQUE ("tenantId", key));
CREATE TABLE "TenantPurchase" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  type "PurchaseType" NOT NULL, status "PurchaseStatus" NOT NULL,
  "feeKey" TEXT NOT NULL, effect JSONB, "appliedAt" TIMESTAMP(3));
CREATE TABLE "EmailBalanceLot" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "emailsRemaining" INTEGER NOT NULL, "expiresAt" TIMESTAMP(3));
CREATE TABLE "EmailBalanceLedger" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  kind "EmailLedgerKind" NOT NULL, reference TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "SmsBalanceLedger" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  kind "SmsLedgerKind" NOT NULL, reference TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "UsageDaily" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, date DATE NOT NULL,
  metric TEXT NOT NULL, value DECIMAL(18,4) NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("tenantId", date, metric));
CREATE TABLE "PlatformSetting" (
  key TEXT PRIMARY KEY, value JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "MediaAsset" (
  id TEXT PRIMARY KEY, "objectKey" TEXT NOT NULL UNIQUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "LandingContent" (
  id TEXT PRIMARY KEY, value JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  "isActive" BOOLEAN NOT NULL DEFAULT true);
CREATE TABLE "CaseStudy" (
  id TEXT PRIMARY KEY, "isPublished" BOOLEAN NOT NULL DEFAULT false,
  "thumbnailUrl" TEXT, "thumbnailVideoUrl" TEXT,
  "featuredImageUrl" TEXT, "videoUrl" TEXT,
  videos JSONB NOT NULL DEFAULT '[]',
  "galleryImages" JSONB NOT NULL DEFAULT '[]');
CREATE TABLE "BlogPost" (
  id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'draft',
  "deletedAt" TIMESTAMP(3), "thumbnailUrl" TEXT,
  "thumbnailVideoUrl" TEXT, "featuredImageUrl" TEXT, "videoUrl" TEXT,
  videos JSONB NOT NULL DEFAULT '[]',
  "galleryImages" JSONB NOT NULL DEFAULT '[]',
  "galleryUrls" TEXT[] NOT NULL DEFAULT '{}',
  "contentEn" TEXT NOT NULL DEFAULT '');
CREATE TABLE "ClientReview" (
  id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'draft',
  "thumbnailUrl" TEXT, "thumbnailVideoUrl" TEXT, "logoUrl" TEXT,
  videos JSONB NOT NULL DEFAULT '[]',
  "galleryImages" JSONB NOT NULL DEFAULT '[]');
CREATE TABLE "Lead" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, contact TEXT NOT NULL,
  "contactType" TEXT NOT NULL, fbp TEXT, fbc TEXT, "eventId" TEXT,
  ttclid TEXT, "tiktokEventId" TEXT, ip TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL);
CREATE TABLE "AdDispatch" (
  id TEXT PRIMARY KEY, "leadId" TEXT NOT NULL REFERENCES "Lead"(id),
  platform TEXT NOT NULL, "eventName" TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0, "lastError" TEXT,
  "nextRetryAt" TIMESTAMP(3), "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("leadId", platform, "eventName"));
CREATE TABLE "TenantExternalStoreBinding" (
  "storeId" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  provider "StoreProvider" NOT NULL, "providerStoreId" TEXT,
  "domainNormalised" TEXT, "identityFingerprint" TEXT NOT NULL UNIQUE,
  status "BindingStatus" NOT NULL DEFAULT 'PENDING',
  "lastSyncAt" TIMESTAMP(3), "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE (provider, "domainNormalised"));
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden;
let owner;
let db;
const deps = () => ({ platformDb: db, closureFlags: undefined });
const sys = (purpose, opClass, job, fn, audit) =>
  db.withPlatform(
    mintSystemContext({ job, purpose, operationClass: opClass }),
    fn,
    audit ? { audit } : undefined,
  );
const auditCount = async (action) => {
  const result = await owner.query(
    'SELECT count(*)::int AS n FROM "AuditLog" WHERE action = $1',
    [action],
  );
  return result.rows[0].n;
};

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p11b-residue] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "PlatformUser" (id,email,"passwordHash","avatarKey")
     VALUES ($1,'op@example.com','SECRET-PW-HASH',$2)`,
    [OP, `avatars/${ASSET_REF}`],
  );
  await owner.query(
    `INSERT INTO "Tenant" (id,name,slug,"ownerEmail",status,"updatedAt") VALUES
     ($1,'Acme','acme','owner@acme.example','ACTIVE',$3),
     ($2,'Beta','beta','owner@beta.example','SUSPENDED',$3)`,
    [T1, T2, OLD],
  );
  await owner.query(
    `INSERT INTO "Plan" (id,slug,name,"isActive","updatedAt") VALUES
     ($1,'growth','Growth',true,$3),($2,'scale','Scale',true,$3)`,
    [PLAN, PLAN2, OLD],
  );
  await owner.query(
    `INSERT INTO "PlanVersion"
       (id,"planId",version,price,features,limits,"updatedAt") VALUES
     ($1,$3,2,2499.00,ARRAY['inbox','reports'],'{"orders":1000}',$5),
     ($2,$4,1,4999.00,ARRAY['reports'],'{}',$5),
     ('b3333333-3333-4333-8333-333333333333',$3,1,1999.00,ARRAY['legacy'],'{}',$5)`,
    [PV1, PV2, PLAN, PLAN2, OLD],
  );
  await owner.query(
    `INSERT INTO "Subscription"
       (id,"tenantId","planVersionId",status,"currentPeriodStart","currentPeriodEnd","updatedAt")
     VALUES ($1,$3,$5,'ACTIVE',$7,$7,$7),($2,$4,$6,'TRIAL',$7,$7,$7)`,
    [SUB1, SUB2, T1, T2, PV1, PV2, OLD],
  );
  await owner.query(
    `INSERT INTO "AddOn" (id,slug,name,price,features,"updatedAt")
     VALUES ($1,'pos','POS',500.00,ARRAY['pos'],$2)`,
    [ADDON, OLD],
  );
  await owner.query(
    `INSERT INTO "SubscriptionAddOn"
       (id,"subscriptionId","addOnId","startedAt","trialGranted",quantity)
     VALUES ('sa1',$1,$2,$3,false,2)`,
    [SUB1, ADDON, OLD],
  );
  await owner.query(
    `INSERT INTO "Feature" (key,name,"updatedAt")
     VALUES ('inbox','Inbox',$1),('reports','Reports',$1)`,
    [OLD],
  );
  await owner.query(
    `INSERT INTO "EmailBalanceLot" (id,"tenantId","emailsRemaining","expiresAt")
     VALUES ('lot1',$1,40,NULL),('lot2',$1,10,'2026-01-01T00:00:00.000'),
            ('lot3',$1,5,'2027-01-01T00:00:00.000')`,
    [T1],
  );
  await owner.query(
    `INSERT INTO "EmailBalanceLedger" (id,"tenantId",kind,reference,"createdAt")
     VALUES ('el1',$1,'SEND','ref-1','2026-12-10T00:00:00.000'),
            ('el2',$1,'SEND','ref-2','2026-12-11T00:00:00.000'),
            ('el3',$1,'GRANT',NULL,'2026-12-11T00:00:00.000')`,
    [T1],
  );
  await owner.query(
    `INSERT INTO "SmsBalanceLedger" (id,"tenantId",kind,reference)
     VALUES ('sl1',$1,'SEND','sms-ref-1')`,
    [T1],
  );
  await owner.query(
    `INSERT INTO "PlatformSetting" (key,value,"updatedAt") VALUES
     ('saas_smtp','{"password":"SECRET-SMTP"}'::jsonb,$1),
     ('branding','{"logo":"/public/media/${ASSET_REF}"}'::jsonb,$1)`,
    [OLD],
  );
  await owner.query(
    `INSERT INTO "MediaAsset" (id,"objectKey","createdAt","updatedAt") VALUES
     ($1,'k1',$4,$4),($2,'k2',$4,$4),($3,'k3','2026-12-01T00:00:00.000',$4)`,
    [ASSET_REF, ASSET_FREE, ASSET_NEW, OLD],
  );
  await owner.query(
    `INSERT INTO "Lead" (id,name,contact,"contactType",fbp,"createdAt","updatedAt")
     VALUES ($1,'Lead One','lead@example.com','email','fbp.1',$2,$2)`,
    [LEAD, OLD],
  );
  await owner.query(
    `INSERT INTO "TenantExternalStoreBinding"
       ("storeId","tenantId",provider,"domainNormalised","identityFingerprint",status,"updatedAt")
     VALUES ('store-1',$1,'SHOPIFY','acme.myshopify.com','fp-secret-1','ACTIVE',$2)`,
    [T1, OLD],
  );
  db = new PlatformDatabaseService({
    config: {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-platform-golden-p11b-residue',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('pricing resolve + fetch count legs', () => {
  it('resolve shapes add-ons with quantity; unknown subscription null', async () => {
    const resolved = await runPricingMoneySystem(
      deps(),
      'pricing-resolve-subscription',
      null,
      (tx) =>
        resolveSubscriptionPricingRow(
          tx,
          SUB1,
          { id: PV1, price: '2499.00', pricing: {}, features: ['inbox'] },
          NOW,
        ),
    );
    expect(resolved.addOns).toEqual([
      expect.objectContaining({ name: 'POS x 2', baseFee: 1000 }),
    ]);
    const missing = await runPricingMoneySystem(
      deps(),
      'pricing-resolve-subscription',
      null,
      (tx) =>
        resolveSubscriptionPricingRow(
          tx,
          'nope',
          { id: PV1, pricing: {} },
          NOW,
        ),
    );
    expect(missing).toBeNull();
    // Sentinel read leg wrote no audit row.
    expect(await auditCount('pricing.read-leg')).toBe(0);
  });

  it('emails-sent count respects window + kind', async () => {
    const count = await runPricingMoneySystem(
      deps(),
      'pricing-fetch-period-usage',
      null,
      (tx) =>
        emailsSentInWindowRow(
          tx,
          T1,
          new Date('2026-12-01T00:00:00.000Z'),
          new Date('2027-01-01T00:00:00.000Z'),
        ),
    );
    expect(count).toBe(2);
  });
});

describe('convertFromFeature legs', () => {
  it('scan finds latest-version plans + tenants; dry-run audits nothing', async () => {
    const scan = await runPricingMoneyOperatorRead(
      deps(),
      { id: OP, role: 'SUPERADMIN' },
      (tx) => convertFeatureScanRow(tx, 'inbox'),
    );
    expect(scan.feature).toEqual({ key: 'inbox', name: 'Inbox' });
    expect(scan.affectedPlans).toHaveLength(1);
    expect(scan.affectedPlans[0].latest.id).toBe(PV1);
    expect(scan.affectedPlans[0].latest.price).toBe('2499.00');
    expect(scan.tenants).toEqual([
      expect.objectContaining({ tenantId: T1, subscriptionId: SUB1 }),
    ]);
    const missing = await runPricingMoneyOperatorRead(
      deps(),
      { id: OP, role: 'SUPERADMIN' },
      (tx) => convertFeatureScanRow(tx, 'nope'),
    );
    expect(missing.feature).toBeNull();
  });

  it('attach leg creates + grandfather-attaches atomically; flip leg links feature', async () => {
    const leg = await runPricingMoney(
      deps(),
      'pricing.money',
      { id: OP, role: 'SUPERADMIN' },
      (r) => ({
        action: 'addon.convert-from-feature.attach',
        entity: 'AddOn',
        entityId: r.addOnId,
        after: { attached: r.attached },
      }),
      async (tx) => {
        expect(await convertExistingAddOnRow(tx, 'inbox')).toBeNull();
        return convertFeatureAttachRow(tx, {
          slug: 'inbox',
          name: 'Inbox',
          description: 'Converted',
          price: 299.5,
          interval: 'MONTHLY',
          intervalDays: null,
          featureKey: 'inbox',
          subscriptionIds: [SUB1, SUB2],
          now: NOW,
        });
      },
    );
    expect(leg.attached).toBe(2);
    // Re-attach upsert resets endedAt, no duplicate row.
    await owner.query(
      'UPDATE "SubscriptionAddOn" SET "endedAt" = $1 WHERE "addOnId" = $2',
      [OLD, leg.addOnId],
    );
    const again = await runPricingMoney(
      deps(),
      'pricing.money',
      { id: OP, role: 'SUPERADMIN' },
      { action: 'test.reattach', entity: 'AddOn', entityId: leg.addOnId },
      (tx) =>
        convertFeatureAttachRow(tx, {
          slug: 'inbox-2',
          name: 'Inbox 2',
          description: 'x',
          price: 1,
          interval: 'MONTHLY',
          intervalDays: null,
          featureKey: 'inbox',
          subscriptionIds: [SUB1],
          now: NOW,
        }),
    );
    expect(again.addOnId).not.toBe(leg.addOnId);
    const count = await owner.query(
      'SELECT count(*)::int AS n FROM "SubscriptionAddOn" WHERE "subscriptionId" = $1',
      [SUB1],
    );
    expect(count.rows[0].n).toBe(3);
    const flipped = await runPricingMoney(
      deps(),
      'pricing.money',
      { id: OP, role: 'SUPERADMIN' },
      {
        action: 'addon.convert-from-feature',
        entity: 'AddOn',
        entityId: leg.addOnId,
      },
      (tx) => convertFeatureRowFlipRow(tx, 'inbox', leg.addOnId),
    );
    expect(flipped).toBe(true);
    const feature = await owner.query(
      'SELECT kind, "addOnId" FROM "Feature" WHERE key = $1',
      ['inbox'],
    );
    expect(feature.rows[0]).toEqual({
      kind: 'ADD_ON',
      addOnId: leg.addOnId,
    });
    expect(await auditCount('addon.convert-from-feature.attach')).toBe(1);
  });
});

describe('retention sweep read legs', () => {
  it('candidates carry SQL-side referenced flag; fresh re-read works', async () => {
    const candidates = await sys(
      'retention.read',
      'read',
      'media-retention-sweep',
      (tx) =>
        retentionCandidatesRow(tx, new Date('2026-06-01T00:00:00.000Z')),
    );
    expect(candidates.map((c) => [c.id, c.referenced])).toEqual([
      [ASSET_REF, true],
      [ASSET_FREE, false],
    ]);
    const fresh = await sys(
      'retention.read',
      'read',
      'media-retention-sweep',
      (tx) => retentionFreshAssetRow(tx, ASSET_FREE),
    );
    expect(fresh.createdAt).toEqual(new Date('2026-01-01T00:00:00.000Z'));
    const gone = await sys(
      'retention.read',
      'read',
      'media-retention-sweep',
      (tx) => retentionFreshAssetRow(tx, 'nope'),
    );
    expect(gone).toBeNull();
  });
});

describe('ad-dispatch legs', () => {
  const writeLeg = (fn, audit) =>
    sys('ad-dispatch.write', 'write', 'ad-dispatch', fn, audit);

  it('enqueue is exactly-once; re-fire sentinel writes no audit', async () => {
    const enqueue = () =>
      writeLeg(
        async (tx) => {
          const result = await enqueueDispatchRow(
            tx,
            LEAD,
            'meta',
            'Lead',
          );
          if (!result.created) throw new AdDispatchNoOp(result.dispatch);
          return result.dispatch;
        },
        (d) => ({
          action: 'ad-dispatch.enqueue',
          entity: 'AdDispatch',
          entityId: d.id,
        }),
      ).catch((err) => {
        if (err instanceof AdDispatchNoOp) return err.result;
        throw err;
      });
    const first = await enqueue();
    const second = await enqueue();
    expect(second.id).toBe(first.id);
    expect(await auditCount('ad-dispatch.enqueue')).toBe(1);
    const due = await writeLeg(
      async (tx) => {
        const rows = await dueDispatchRows(tx, NOW, 100);
        throw new AdDispatchNoOp(rows);
      },
      { action: 'ad-dispatch.read-leg', entity: 'AdDispatch', entityId: null },
    ).catch((err) => err.result);
    expect(due.map((r) => r.id)).toEqual([first.id]);
    const lead = await writeLeg(
      async (tx) => {
        const row = await dispatchLeadRow(tx, LEAD);
        throw new AdDispatchNoOp(row);
      },
      { action: 'ad-dispatch.read-leg', entity: 'AdDispatch', entityId: null },
    ).catch((err) => err.result);
    expect(lead).toMatchObject({ contact: 'lead@example.com', fbp: 'fbp.1' });
    expect(await auditCount('ad-dispatch.read-leg')).toBe(0);
  });

  it('outcome CAS applies once; stale attempts lose', async () => {
    const found = await owner.query('SELECT id FROM "AdDispatch"');
    const id = found.rows[0].id;
    const applied = await writeLeg(
      (tx) =>
        dispatchOutcomeRow(tx, {
          id,
          expectedAttempts: 0,
          status: 'pending',
          attempts: 1,
          lastError: 'boom',
          nextRetryAt: NOW,
          sentAt: null,
          now: NOW,
        }),
      { action: 'ad-dispatch.attempt', entity: 'AdDispatch', entityId: id },
    );
    expect(applied).toBe(true);
    const stale = await writeLeg(
      (tx) =>
        dispatchOutcomeRow(tx, {
          id,
          expectedAttempts: 0,
          status: 'sent',
          attempts: 1,
          lastError: null,
          nextRetryAt: null,
          sentAt: NOW,
          now: NOW,
        }),
      { action: 'ad-dispatch.attempt', entity: 'AdDispatch', entityId: id },
    );
    expect(stale).toBe(false);
    const row = await owner.query(
      'SELECT status, attempts, "lastError" FROM "AdDispatch" WHERE id = $1',
      [id],
    );
    expect(row.rows[0]).toEqual({
      status: 'pending',
      attempts: 1,
      lastError: 'boom',
    });
  });
});

describe('external-stores legs', () => {
  it('syncReport updates + clears lastError only when supplied', async () => {
    const updated = await sys(
      'external-stores.write',
      'write',
      'internal-external-stores',
      (tx) =>
        syncReportBindingRow(tx, 'store-1', NOW, 'sync failed'),
      {
        action: 'external_store.sync_report',
        entity: 'TenantExternalStoreBinding',
        entityId: 'store-1',
        tenantId: T1,
      },
    );
    expect(updated).toMatchObject({ storeId: 'store-1', lastError: 'sync failed' });
    const kept = await sys(
      'external-stores.write',
      'write',
      'internal-external-stores',
      (tx) => syncReportBindingRow(tx, 'store-1', NOW, undefined),
      {
        action: 'external_store.sync_report',
        entity: 'TenantExternalStoreBinding',
        entityId: 'store-1',
        tenantId: T1,
      },
    );
    expect(kept.lastError).toBe('sync failed');
    const missing = await sys(
      'external-stores.write',
      'write',
      'internal-external-stores',
      (tx) => syncReportBindingRow(tx, 'nope', NOW, null),
      {
        action: 'external_store.sync_report',
        entity: 'TenantExternalStoreBinding',
        entityId: 'nope',
      },
    );
    expect(missing).toBeNull();
  });

  it('forceUnbind pre-read never selects fingerprint', async () => {
    const preRead = await db.withPlatform(
      mintOperatorContext({
        operatorId: OP,
        role: 'SUPERADMIN',
        purpose: 'external-stores.read',
        operationClass: 'read',
      }),
      (tx) => forceUnbindPreReadRow(tx, T1, 'store-1'),
    );
    expect(preRead.binding).toEqual({
      tenantId: T1,
      provider: 'SHOPIFY',
      domainNormalised: 'acme.myshopify.com',
      status: 'ACTIVE',
    });
    expect(preRead.tenantSlug).toBe('acme');
    expect(JSON.stringify(preRead)).not.toContain('fp-secret-1');
  });
});

describe('email/sms balance legs', () => {
  const read = (purpose, fn) =>
    sys(purpose, 'read', 'internal-balance', fn);

  it('guard reads existence only, never the secret value', async () => {
    const email = await read('email-balance.read', (tx) =>
      relayGuardRow(tx, T1, 'saas_smtp'),
    );
    expect(email).toEqual({
      tenant: { id: T1, name: 'Acme', status: 'ACTIVE' },
      settingExists: true,
    });
    const sms = await read('sms-balance.read', (tx) =>
      smsRelayGuardRow(tx, T2, 'saas_sms'),
    );
    expect(sms.tenant.status).toBe('SUSPENDED');
    expect(sms.settingExists).toBe(false);
    expect(JSON.stringify([email, sms])).not.toContain('SECRET-SMTP');
  });

  it('warn/duplicate/spendable/count legs', async () => {
    expect(
      await read('email-balance.read', (tx) => warnTenantRow(tx, T1)),
    ).toEqual({ name: 'Acme', ownerEmail: 'owner@acme.example' });
    expect(
      await read('sms-balance.read', (tx) => smsWarnTenantRow(tx, 'nope')),
    ).toBeNull();
    expect(
      await read('email-balance.read', (tx) =>
        duplicateSendRow(tx, T1, 'ref-1'),
      ),
    ).toBe(true);
    expect(
      await read('sms-balance.read', (tx) =>
        smsDuplicateSendRow(tx, T1, 'other'),
      ),
    ).toBe(false);
    expect(
      await read('email-balance.read', (tx) =>
        spendableBalanceRow(tx, T1, NOW),
      ),
    ).toBe(45);
    expect(
      await read('email-balance.read', (tx) =>
        countSendsInWindowRow(
          tx,
          T1,
          new Date('2026-12-01T00:00:00.000Z'),
          new Date('2027-01-01T00:00:00.000Z'),
        ),
      ),
    ).toBe(2);
  });

  it('meter upserts increment exactly and audit in-tx', async () => {
    const date = new Date('2026-12-17T00:00:00.000Z');
    const first = await sys(
      'email-balance.money',
      'money',
      'email-record-saas-send',
      (tx) =>
        recordSaasSendRow(tx, {
          tenantId: T1,
          date,
          metric: 'emails_sent_saas',
          increment: 1,
          now: NOW,
        }),
      {
        tenantId: T1,
        action: 'email.balance.meter',
        entity: 'UsageDaily',
        entityId: T1,
      },
    );
    expect(first).toBe('1.0000');
    const second = await sys(
      'sms-balance.money',
      'money',
      'sms-record-saas-send',
      (tx) =>
        smsRecordSaasSendRow(tx, {
          tenantId: T1,
          date,
          metric: 'sms_sent_saas',
          increment: 3,
          now: NOW,
        }),
      {
        tenantId: T1,
        action: 'sms.balance.meter',
        entity: 'UsageDaily',
        entityId: T1,
      },
    );
    expect(second).toBe('3.0000');
    const third = await sys(
      'email-balance.money',
      'money',
      'email-record-saas-send',
      (tx) =>
        recordSaasSendRow(tx, {
          tenantId: T1,
          date,
          metric: 'emails_sent_saas',
          increment: 1,
          now: NOW,
        }),
      {
        tenantId: T1,
        action: 'email.balance.meter',
        entity: 'UsageDaily',
        entityId: T1,
      },
    );
    expect(third).toBe('2.0000');
    expect(await auditCount('email.balance.meter')).toBe(2);
  });
});
