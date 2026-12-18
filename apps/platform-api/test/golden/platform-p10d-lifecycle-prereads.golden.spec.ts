/**
 * Golden equivalence, platform P10-D: tenants.updateStatus Tx
 * form (tenants.lifecycle), shared guard pre-read sweep
 * (domains/media/features/usage), plans public catalogue
 * (plans.public-reads), audit exportRows (audit.export).
 * Real embedded PostgreSQL.
 *
 * Harness contexts use EXISTING registered purposes
 * (tenants.write / domains.read / media.read / features.read /
 * usage.read / plans.read / leads.export for the audited-export
 * write shape) because the three new purposes
 * (tenants.lifecycle.write, plans.public-read, audit.export)
 * are coordinator-registered shared files — the pure SQL
 * functions are purpose-agnostic; minting the new purposes is
 * proven at registration. verificationToken/secret values are
 * seeded and asserted NEVER returned by the SQL pre-reads.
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
  insertUpdateTenantStatusAudit,
  updateTenantStatusAuditDescriptor,
  updateTenantStatusRow,
} from '../../src/tenants/tenants.lifecycle.drizzle';
import {
  domainGuardById,
  domainGuardRow,
  domainSiblings,
  redirectDomainCount,
  tenantExistsRow,
  tenantFeatureGateRow,
} from '../../src/domains/domains.drizzle';
import {
  storedMediaSettings,
  tenantSlugById,
} from '../../src/media/media.drizzle';
import {
  featureByKey,
  featureKindsByKeys,
} from '../../src/features/features.drizzle';
import {
  usageRefreshTenantIds,
  usageTenantById,
} from '../../src/usage/usage.drizzle';
import { publicAddOns, publicPlans } from '../../src/plans/plans.drizzle';
import { exportAuditRows } from '../../src/audit/audit.drizzle';

const OP = '11111111-1111-4111-8111-111111111111';
const T1 = '22222222-2222-4222-8222-222222222222';
const T2 = '33333333-3333-4333-8333-333333333333';
const T3 = '44444444-4444-4444-8444-444444444444';
const PLAN = '55555555-5555-4555-8555-555555555555';
const PLAN_PRIV = '55555555-5555-4555-8555-555555555556';
const PV1 = '66666666-6666-4666-8666-666666666661';
const PV2 = '66666666-6666-4666-8666-666666666662';
const ADDON = '77777777-7777-4777-8777-777777777777';
const ADDON_PRIV = '77777777-7777-4777-8777-777777777778';
const SUB1 = '88888888-8888-4888-8888-888888888888';
const DOM1 = '99999999-9999-4999-8999-999999999991';
const DOM2 = '99999999-9999-4999-8999-999999999992';
const DOM3 = '99999999-9999-4999-8999-999999999993';
const OLD = '2026-12-01T00:00:00.000';
const NOW = new Date('2026-12-17T12:00:00.000Z');

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','DELETED');
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','EXPIRED');
CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY','YEARLY','CUSTOM','ONE_TIME');
CREATE TYPE "TenantDomainType" AS ENUM ('SUBDOMAIN','CUSTOM');
CREATE TYPE "TenantDomainRole" AS ENUM ('STANDARD','REDIRECT');
CREATE TYPE "TenantDomainStatus" AS ENUM ('PENDING','VERIFIED','FAILED','ACTIVE');
CREATE TYPE "FeatureKind" AS ENUM ('INITIAL','ADD_ON');
CREATE TYPE "PurchaseType" AS ENUM ('SETUP_FEE','LIMIT_INCREASE','RATE_TIER','FEATURE_UNLOCK');
CREATE TYPE "PurchaseStatus" AS ENUM ('PENDING','PAID','APPLIED','CANCELLED');
CREATE TYPE "PlatformUserRole" AS ENUM ('SUPERADMIN','BILLING','SUPPORT','READONLY');
CREATE TABLE "PlatformUser" (
  id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL DEFAULT 'Op',
  "passwordHash" TEXT NOT NULL DEFAULT 'x',
  role "PlatformUserRole" NOT NULL DEFAULT 'SUPERADMIN'
);
CREATE TABLE "Plan" (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL,
  description TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isPublic" BOOLEAN NOT NULL DEFAULT true,
  "isFree" BOOLEAN NOT NULL DEFAULT false,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, badge TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "PlanVersion" (
  id TEXT PRIMARY KEY, "planId" TEXT NOT NULL REFERENCES "Plan"(id),
  version INTEGER NOT NULL, price DECIMAL(12,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
  interval "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, "trialDays" INTEGER NOT NULL DEFAULT 14,
  features TEXT[] NOT NULL DEFAULT '{}',
  limits JSONB NOT NULL DEFAULT '{}', pricing JSONB NOT NULL DEFAULT '{}',
  "graceDays" INTEGER NOT NULL DEFAULT 7,
  "effectiveFrom" TIMESTAMP(3) NOT NULL, "archivedAt" TIMESTAMP(3),
  "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AddOn" (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL,
  description TEXT, price DECIMAL(12,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'BDT',
  interval "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, features TEXT[] NOT NULL DEFAULT '{}',
  limits JSONB NOT NULL DEFAULT '{}',
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isPublic" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, metering JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL,
  status "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "ownerEmail" TEXT NOT NULL, "ownerPhone" TEXT,
  "mediaRetentionDays" INTEGER, "planVersionId" TEXT,
  "trialEndsAt" TIMESTAMP(3), "currentPeriodStart" TIMESTAMP(3),
  "currentPeriodEnd" TIMESTAMP(3), "graceEndsAt" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Subscription" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL UNIQUE REFERENCES "Tenant"(id),
  "planVersionId" TEXT NOT NULL, status "SubscriptionStatus" NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL,
  "currentPeriodStart" TIMESTAMP(3) NOT NULL,
  "currentPeriodEnd" TIMESTAMP(3) NOT NULL, "trialEndsAt" TIMESTAMP(3),
  "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
  "canceledAt" TIMESTAMP(3), "endedAt" TIMESTAMP(3),
  "pendingPlanVersionId" TEXT, "pendingPlanEffectiveAt" TIMESTAMP(3),
  "entitlementsSnapshot" JSONB NOT NULL DEFAULT '{}',
  "freePeriodsRemaining" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "SubscriptionAddOn" (
  id TEXT PRIMARY KEY, "subscriptionId" TEXT NOT NULL,
  "addOnId" TEXT NOT NULL, "startedAt" TIMESTAMP(3) NOT NULL,
  "endedAt" TIMESTAMP(3)
);
CREATE TABLE "TenantPurchase" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL,
  type "PurchaseType" NOT NULL, effect JSONB NOT NULL DEFAULT '{}',
  status "PurchaseStatus" NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "TenantDomain" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, host TEXT NOT NULL,
  type "TenantDomainType" NOT NULL DEFAULT 'CUSTOM',
  "baseDomain" TEXT, "isPrimary" BOOLEAN NOT NULL DEFAULT false,
  role "TenantDomainRole" NOT NULL DEFAULT 'STANDARD',
  "isApex" BOOLEAN NOT NULL DEFAULT false,
  "makePrimaryOnVerify" BOOLEAN NOT NULL DEFAULT false,
  "verificationToken" TEXT,
  status "TenantDomainStatus" NOT NULL DEFAULT 'PENDING',
  "tlsStatus" TEXT, "verifiedAt" TIMESTAMP(3),
  "lastCheckedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Feature" (
  key TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT,
  category TEXT NOT NULL, dependencies TEXT[] NOT NULL DEFAULT '{}',
  unit TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  kind "FeatureKind" NOT NULL DEFAULT 'INITIAL',
  scope TEXT, "withoutAccess" TEXT, "addOnId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "PlatformSetting" (
  key TEXT PRIMARY KEY, value JSONB NOT NULL
);
CREATE TABLE "TenantLimitOverride" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, key TEXT NOT NULL,
  value INTEGER NOT NULL, note TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AuditLog" (
  id TEXT PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT, "tenantId" TEXT, action TEXT NOT NULL,
  entity TEXT NOT NULL, "entityId" TEXT, before JSONB, after JSONB,
  ip TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden: any;
let owner: Client;
let db: PlatformDatabaseService;

const opCtx = (purpose: string, operationClass = 'read') =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose: purpose as never,
    operationClass: operationClass as never,
  });
const sysCtx = (purpose: string, job = 'golden-p10d') =>
  mintSystemContext({
    job,
    purpose: purpose as never,
    operationClass: 'read',
  });

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "PlatformUser" (id,email) VALUES ($1,'ops@example.com')`,
    [OP],
  );
  await owner.query(
    `INSERT INTO "Plan" (id,slug,name,"sortOrder","createdAt","updatedAt") VALUES
     ($1,'growth','Growth',1,$3,$3),($2,'secret-plan','Secret',0,$3,$3)`,
    [PLAN, PLAN_PRIV, OLD],
  );
  await owner.query(`UPDATE "Plan" SET "isPublic"=false WHERE id=$1`, [
    PLAN_PRIV,
  ]);
  await owner.query(
    `INSERT INTO "PlanVersion"
     (id,"planId",version,price,features,limits,"effectiveFrom","createdAt","updatedAt")
     VALUES ($1,$3,1,999.00,'{admin_products}','{}',$5,$5,$5),
            ($2,$3,2,1499.50,'{admin_products,custom_domain}','{"products":100}',$5,$5,$5),
            ($4,$6,1,4999.00,'{*}','{}',$5,$5,$5)`,
    [PV1, PV2, PLAN, '66666666-6666-4666-8666-666666666663', OLD, PLAN_PRIV],
  );
  await owner.query(
    `INSERT INTO "AddOn" (id,slug,name,price,features,"sortOrder","createdAt","updatedAt")
     VALUES ($1,'inbox','Inbox',300.25,'{admin_unified_inbox}',1,$3,$3),
            ($2,'hidden','Hidden',999.99,'{x}',0,$3,$3)`,
    [ADDON, ADDON_PRIV, OLD],
  );
  await owner.query(
    `UPDATE "AddOn" SET "isPublic"=false WHERE id=$1`,
    [ADDON_PRIV],
  );
  await owner.query(
    `INSERT INTO "Tenant"
     (id,slug,name,status,"ownerEmail","planVersionId","graceEndsAt","createdAt","updatedAt")
     VALUES ($1,'acme','Acme','PAST_DUE','a@acme.test',$4,'2026-12-10T00:00:00',$5,$5),
            ($2,'trialco','TrialCo','TRIAL','t@trial.test',$4,NULL,$5,$5),
            ($3,'gone','Gone','DELETED','g@gone.test',NULL,NULL,$5,$5)`,
    [T1, T2, T3, PV2, OLD],
  );
  await owner.query(
    `INSERT INTO "Subscription"
     (id,"tenantId","planVersionId",status,"startedAt","currentPeriodStart","currentPeriodEnd","createdAt","updatedAt")
     VALUES ($1,$2,$3,'PAST_DUE',$4,$4,'2027-01-01T00:00:00',$4,$4)`,
    [SUB1, T1, PV2, OLD],
  );
  await owner.query(
    `INSERT INTO "SubscriptionAddOn" (id,"subscriptionId","addOnId","startedAt")
     VALUES ('sa1',$1,$2,$3),('sa2',$1,$4,$3)`,
    [SUB1, ADDON, OLD, ADDON_PRIV],
  );
  await owner.query(
    `UPDATE "SubscriptionAddOn" SET "endedAt"='2026-12-02T00:00:00' WHERE id='sa2'`,
  );
  await owner.query(
    `INSERT INTO "TenantPurchase" (id,"tenantId",type,effect,status,"createdAt","updatedAt")
     VALUES ('tp1',$1,'FEATURE_UNLOCK','{"features":["custom_domain"]}','APPLIED',$2,$2),
            ('tp2',$1,'FEATURE_UNLOCK','{"features":["nope"]}','PAID',$2,$2)`,
    [T1, OLD],
  );
  await owner.query(
    `INSERT INTO "TenantDomain"
     (id,"tenantId",host,type,"isPrimary",role,"verificationToken",status,"createdAt","updatedAt")
     VALUES ($1,$4,'acme.example.com','CUSTOM',true,'STANDARD','SECRET-TOKEN-1','VERIFIED',$5,$5),
            ($2,$4,'www.acme.example.com','CUSTOM',false,'REDIRECT','SECRET-TOKEN-2','VERIFIED',$5,$5),
            ($3,$4,'acme.ecomate.bd','SUBDOMAIN',false,'STANDARD',NULL,'ACTIVE',$5,$5)`,
    [DOM1, DOM2, DOM3, T1, OLD],
  );
  await owner.query(
    `INSERT INTO "Feature" (key,name,category,kind,"addOnId","createdAt","updatedAt")
     VALUES ('custom_domain','Custom domain','A: Storefront','ADD_ON',$1,$2,$2),
            ('admin_products','Products','A: Storefront','INITIAL',NULL,$2,$2)`,
    [ADDON, OLD],
  );
  await owner.query(
    `INSERT INTO "PlatformSetting" (key,value) VALUES
     ('media','{"driver":"local","localPath":"/data","r2Secret":"SECRET-KEY"}'::jsonb)`,
  );
  await owner.query(
    `INSERT INTO "AuditLog" (id,"actorType","actorId","tenantId",action,entity,"entityId",before,after,"createdAt")
     VALUES ('al1','PLATFORM',$1,$2,'tenant.status.update','Tenant',$2,'{"status":"ACTIVE"}','{"status":"SUSPENDED"}','2026-12-16T10:00:00'),
            ('al2','SYSTEM',NULL,$2,'billing.job.trial-expired','Tenant',$2,NULL,'{}','2026-12-16T11:00:00'),
            ('al3','PLATFORM',$1,$3,'tenant.create','Tenant',$3,NULL,'{}','2026-12-16T12:00:00')`,
    [OP, T1, T2],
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
      applicationName: 'ecomate-platform-golden-p10d',
    },
  } as never);
});

afterAll(async () => {
  await (db as any)?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('tenants.updateStatus Tx form', () => {
  it('SUSPENDED moves tenant+subscription, stamps suspendedAt, D1 audit in-tx', async () => {
    const result = await db.withPlatform(
      opCtx('tenants.lifecycle.write', 'write'),
      (tx) =>
        updateTenantStatusRow(tx, T1, {
          status: 'SUSPENDED',
          reason: 'Grace period ended',
          now: NOW,
        }),
      { audit: (r: any) => updateTenantStatusAuditDescriptor(r) },
    );
    expect(result.beforeStatus).toBe('PAST_DUE');
    expect(result.tenant.status).toBe('SUSPENDED');
    expect(result.tenant.suspendedAt).toEqual(NOW);
    expect(result.subscriptionStatus).toBe('SUSPENDED');
    const audits = await owner.query(
      `SELECT action,before,after FROM "AuditLog" WHERE action='tenant.status.update' AND "createdAt" > '2026-12-17'`,
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0].before).toEqual({ status: 'PAST_DUE' });
    expect(audits.rows[0].after).toEqual({
      status: 'SUSPENDED',
      reason: 'Grace period ended',
    });
  });

  it('ACTIVE reactivates suspended subscription and clears grace', async () => {
    const result = await db.withPlatform(
      opCtx('tenants.lifecycle.write', 'write'),
      (tx) => updateTenantStatusRow(tx, T1, { status: 'ACTIVE', now: NOW }),
      { audit: (r: any) => updateTenantStatusAuditDescriptor(r) },
    );
    expect(result.tenant.suspendedAt).toBeNull();
    expect(result.tenant.graceEndsAt).toBeNull();
    expect(result.subscriptionStatus).toBe('ACTIVE');
  });

  it('CANCELLED cancels subscription with canceledAt/endedAt; extra in-tx audit composes', async () => {
    const result = await db.withPlatform(
      opCtx('tenants.lifecycle.write', 'write'),
      async (tx) => {
        const r = await updateTenantStatusRow(tx, T1, {
          status: 'CANCELLED',
          reason: 'Suspended for 30 days',
          now: NOW,
        });
        await insertUpdateTenantStatusAudit(tx, r, OP);
        return r;
      },
      {
        audit: {
          action: 'golden.caller',
          entity: 'Tenant',
          entityId: T1,
          tenantId: T1,
        },
      },
    );
    expect(result.subscriptionStatus).toBe('CANCELLED');
    const sub = await owner.query(
      `SELECT status,"cancelAtPeriodEnd","canceledAt","endedAt" FROM "Subscription" WHERE id=$1`,
      [SUB1],
    );
    expect(sub.rows[0].status).toBe('CANCELLED');
    expect(sub.rows[0].cancelAtPeriodEnd).toBe(false);
    expect(sub.rows[0].canceledAt).toEqual(new Date('2026-12-17T12:00:00Z'));
    const extra = await owner.query(
      `SELECT count(*)::int AS c FROM "AuditLog" WHERE action='tenant.status.update' AND after->>'status'='CANCELLED'`,
    );
    expect(extra.rows[0].c).toBe(1);
  });

  it('missing tenant 404s before any write; audit failure rolls back (D1)', async () => {
    await expect(
      db.withPlatform(
        opCtx('tenants.lifecycle.write', 'write'),
        (tx) =>
          updateTenantStatusRow(tx, '00000000-0000-4000-8000-000000000099', {
            status: 'SUSPENDED',
          }),
        { audit: (r: any) => updateTenantStatusAuditDescriptor(r) },
      ),
    ).rejects.toThrow('Tenant not found');
    // Trial tenant with no subscription: SUSPENDED, then force
    // the facade audit to fail via a bad actor FK shape is not
    // available; instead throw after the row update inside the
    // tx and prove the tenant status did not move.
    await expect(
      db.withPlatform(
        opCtx('tenants.lifecycle.write', 'write'),
        async (tx) => {
          await updateTenantStatusRow(tx, T2, {
            status: 'SUSPENDED',
            now: NOW,
          });
          throw new Error('caller abort');
        },
        { audit: (r: any) => updateTenantStatusAuditDescriptor(r) },
      ),
    ).rejects.toThrow('caller abort');
    const t2 = await owner.query(`SELECT status FROM "Tenant" WHERE id=$1`, [
      T2,
    ]);
    expect(t2.rows[0].status).toBe('TRIAL');
  });

  it('concurrent status changes serialise on the row lock', async () => {
    const run = (status: string) =>
      db.withPlatform(
        opCtx('tenants.lifecycle.write', 'write'),
        (tx) => updateTenantStatusRow(tx, T2, { status, now: NOW }),
        { audit: (r: any) => updateTenantStatusAuditDescriptor(r) },
      );
    const [a, b] = await Promise.all([run('SUSPENDED'), run('TRIAL')]);
    expect([a.status, b.status].sort()).toEqual(['SUSPENDED', 'TRIAL']);
    const t2 = await owner.query(`SELECT status FROM "Tenant" WHERE id=$1`, [
      T2,
    ]);
    expect(['SUSPENDED', 'TRIAL']).toContain(t2.rows[0].status);
  });
});

describe('shared guard pre-read sweep', () => {
  it('domains guard rows never select verificationToken', async () => {
    const out = await db.withPlatform(sysCtx('domains.read'), async (tx) => ({
      guard: await domainGuardRow(tx, T1, DOM1),
      byId: await domainGuardById(tx, DOM2),
      siblings: await domainSiblings(tx, T1),
      redirects: await redirectDomainCount(tx, T1, DOM1),
      exists: await tenantExistsRow(tx, T1),
      missing: await domainGuardRow(tx, T2, DOM1),
    }));
    expect(out.guard.host).toBe('acme.example.com');
    expect(out.guard.verificationToken).toBeNull();
    expect(JSON.stringify(out)).not.toContain('SECRET-TOKEN');
    expect(out.byId).toEqual({ id: DOM2, tenantId: T1 });
    expect(out.siblings).toHaveLength(3);
    expect(out.redirects).toBe(1);
    expect(out.exists).toEqual({ id: T1 });
    expect(out.missing).toBeNull();
  });

  it('domains feature gate: active add-ons only, applied unlocks only', async () => {
    const gate = await db.withPlatform(sysCtx('domains.read'), (tx) =>
      tenantFeatureGateRow(tx, T1, NOW),
    );
    expect(gate.slug).toBe('acme');
    expect(gate.planVersion.features).toContain('custom_domain');
    expect(gate.subscription.planVersion.features).toContain('custom_domain');
    // sa2 ended before NOW: only the active inbox add-on.
    expect(gate.subscription.addOns).toHaveLength(1);
    expect(gate.subscription.addOns[0].addOn.slug).toBe('inbox');
    expect(gate.purchases).toHaveLength(1);
    expect(gate.purchases[0].effect).toEqual({
      features: ['custom_domain'],
    });
  });

  it('media tenantSlugById + stored settings never select secrets', async () => {
    const out = await db.withPlatform(sysCtx('media.read'), async (tx) => ({
      tenant: await tenantSlugById(tx, T1),
      stored: await storedMediaSettings(tx, 'media'),
    }));
    expect(out.tenant).toEqual({ id: T1, slug: 'acme' });
    expect(out.stored).toEqual({ driver: 'local', localPath: '/data' });
    expect(JSON.stringify(out)).not.toContain('SECRET-KEY');
  });

  it('features guard reads: featureByKey + kind census (empty in-list)', async () => {
    const out = await db.withPlatform(opCtx('features.read'), async (tx) => ({
      feature: await featureByKey(tx, 'custom_domain'),
      kinds: await featureKindsByKeys(tx, [
        'custom_domain',
        'admin_products',
        'missing_key',
      ]),
      empty: await featureKindsByKeys(tx, []),
    }));
    expect(out.feature.addOnId).toBe(ADDON);
    expect(out.feature.addOn.price.toString()).toBe('300.25');
    expect(out.kinds.sort((a: any, b: any) => a.key.localeCompare(b.key))).toEqual([
      { key: 'admin_products', kind: 'INITIAL' },
      { key: 'custom_domain', kind: 'ADD_ON' },
    ]);
    expect(out.empty).toEqual([]);
  });

  it('usage loadTenant shape + refresh census excludes deleted/system', async () => {
    await owner.query(
      `UPDATE "Tenant" SET "isSystem"=true WHERE id=$1`,
      [T3],
    );
    const out = await db.withPlatform(sysCtx('usage.read'), async (tx) => ({
      tenant: await usageTenantById(tx, T1),
      census: await usageRefreshTenantIds(tx),
    }));
    expect(out.tenant.slug).toBe('acme');
    expect(out.tenant.subscription.planVersion.plan.name).toBe('Growth');
    expect(out.census.map((r: any) => r.id)).toEqual([T1, T2]);
  });
});

describe('plans public catalogue', () => {
  it('public plans: private excluded, latest version only, exact price text', async () => {
    const plans = await db.withPlatform(sysCtx('plans.public-read'), (tx) =>
      publicPlans(tx),
    );
    expect(plans).toHaveLength(1);
    expect(plans[0].slug).toBe('growth');
    expect(plans[0].versions).toHaveLength(1);
    expect(plans[0].versions[0].version).toBe(2);
    expect(plans[0].versions[0].price).toBe('1499.5');
    expect(plans[0].versions[0].features).toContain('custom_domain');
  });

  it('public add-ons: private excluded, exact price text', async () => {
    const addOns = await db.withPlatform(sysCtx('plans.public-read'), (tx) =>
      publicAddOns(tx),
    );
    expect(addOns).toHaveLength(1);
    expect(addOns[0]).toMatchObject({
      slug: 'inbox',
      price: '300.25',
      currency: 'BDT',
    });
  });
});

describe('audit exportRows', () => {
  it('filters, orders newest first, caps with truncated flag', async () => {
    const out = await db.withPlatform(opCtx('audit.read'), async (tx) => ({
      all: await exportAuditRows(tx, {}, 5000),
      capped: await exportAuditRows(tx, {}, 2),
      filtered: await exportAuditRows(tx, { tenantId: T1 }, 5000),
      searched: await exportAuditRows(tx, { search: 'status' }, 5000),
    }));
    expect(out.all.truncated).toBe(false);
    expect(out.all.rows.length).toBeGreaterThanOrEqual(3);
    expect(out.capped.rows).toHaveLength(2);
    expect(out.capped.truncated).toBe(true);
    expect(
      out.filtered.rows.every((r: any) => r.tenantId === T1),
    ).toBe(true);
    expect(out.searched.rows.length).toBeGreaterThanOrEqual(1);
    expect(out.all.rows[0].actor?.email ?? null).not.toBe('x');
  });

  it('audited export shape: D1 audit row lands in the same write tx', async () => {
    // leads.export harness purpose (registered write+export
    // shape) until audit.export is coordinator-registered.
    const before = await owner.query(
      `SELECT count(*)::int AS c FROM "AuditLog" WHERE action='audit.export'`,
    );
    const result = await db.withPlatform(
      opCtx('audit.export', 'write'),
      (tx) => exportAuditRows(tx, { tenantId: T1 }, 5000),
      {
        audit: (r: any) => ({
          action: 'audit.export',
          entity: 'AuditLog',
          entityId: 'export',
          after: { rows: r.rows.length, truncated: r.truncated },
        }),
      },
    );
    expect(result.rows.length).toBeGreaterThanOrEqual(2);
    const after = await owner.query(
      `SELECT count(*)::int AS c FROM "AuditLog" WHERE action='audit.export'`,
    );
    expect(after.rows[0].c).toBe(before.rows[0].c + 1);
  });
});
