// Pin TZ before Date/pg parsing (golden precedent).
process.env.TZ = 'UTC';

import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type DatabaseConfig,
  type PlatformPurpose,
} from '../../src/database';
import {
  createPlanVersion,
  createPlanWithVersion,
} from '../../src/plans/plans.drizzle';
import { deletePlatformUser } from '../../src/users/users.writes.drizzle';
import {
  ExpireGateEmpty,
  expirePendingBindings,
} from '../../src/external-stores/external-stores.drizzle';
import {
  claimProvisioningJob,
  failProvisioningJob,
  hasStaleProvisioningJob,
  resetProvisioningJobForRetry,
  sweepStaleProvisioningJobs,
} from '../../src/tenants/tenants.provisioning.drizzle';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence, platform P6-D remaining-modules harder writes:
 * plans create/addVersion (plans.writes), users.remove
 * (users.writes), external-stores PENDING expiry gated sweep
 * (external-stores.writes), provisioning sweep/claim/fail/retry
 * wiring of the P6-B prepared functions (tenants.provisioning).
 * Real embedded PostgreSQL, exact audit descriptors the services
 * pass, D1 audit-in-tx, gate-empty = no audit row.
 *
 * 'provisioning.write' is not registered yet (shared registry is
 * coordinator-owned), so provisioning closures mint the registered
 * system purpose 'jobs.write' as a STAND-IN. Switch at registration.
 */
const OP = '11111111-1111-4111-8111-111111111111';
const DISABLED_USER = '22222222-2222-4222-8222-222222222222';
const ACTIVE_USER = '33333333-3333-4333-8333-333333333333';
const TENANT = '44444444-4444-4444-8444-444444444444';
const JOB = '55555555-5555-4555-8555-555555555555';
const JOB2 = '66666666-6666-4666-8666-666666666666';
const OLD = '2026-12-01T00:00:00.000';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "PlatformUserRole" AS ENUM ('SUPERADMIN','BILLING','SUPPORT','READONLY');
CREATE TYPE "PlatformUserStatus" AS ENUM ('ACTIVE','DISABLED');
CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY','YEARLY','CUSTOM','ONE_TIME');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL UNIQUE,
  "passwordHash" TEXT NOT NULL, "name" TEXT NOT NULL,
  "role" "PlatformUserRole" NOT NULL DEFAULT 'READONLY',
  "status" "PlatformUserStatus" NOT NULL DEFAULT 'ACTIVE',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "Tenant" ("id" TEXT NOT NULL PRIMARY KEY);
CREATE TABLE "Plan" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "description" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isPublic" BOOLEAN NOT NULL DEFAULT true,
  "isFree" BOOLEAN NOT NULL DEFAULT false,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, "badge" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "PlanVersion" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "planId" TEXT NOT NULL REFERENCES "Plan"("id") ON DELETE CASCADE,
  "version" INTEGER NOT NULL, "price" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "interval" "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, "trialDays" INTEGER NOT NULL DEFAULT 14,
  "features" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "limits" JSONB NOT NULL DEFAULT '{}', "pricing" JSONB NOT NULL DEFAULT '{}',
  "graceDays" INTEGER NOT NULL DEFAULT 7,
  "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "archivedAt" TIMESTAMP(3), "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlanVersion_planId_version_key" UNIQUE ("planId", "version")
);
CREATE TABLE "TenantExternalStoreBinding" (
  "storeId" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id") ON DELETE CASCADE,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "ProvisioningJob" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL, "signupId" TEXT,
  "status" TEXT NOT NULL, "step" TEXT NOT NULL, "error" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "TenantDomain" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "isPrimary" BOOLEAN NOT NULL DEFAULT false, "status" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"("id") ON DELETE SET NULL,
  "tenantId" TEXT REFERENCES "Tenant"("id") ON DELETE SET NULL,
  "action" TEXT NOT NULL, "entity" TEXT NOT NULL, "entityId" TEXT,
  "before" JSONB, "after" JSONB, "ip" TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "PlatformUser", "Plan", "PlanVersion",
  "TenantExternalStoreBinding", "ProvisioningJob", "TenantDomain" TO platform_app;
GRANT SELECT ON "Tenant" TO platform_app;
GRANT INSERT, SELECT ON "AuditLog" TO platform_app;
`;

let golden: GoldenDb;
let owner: Client;
let db: PlatformDatabaseService;

const plansCtx = () =>
  mintOperatorContext({
    operatorId: OP,
    role: 'BILLING',
    purpose: 'plans.write',
    operationClass: 'write',
  });
const usersCtx = () =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose: 'users.write',
    operationClass: 'write',
  });
const systemCtx = (purpose: string, op: 'read' | 'write' = 'write') =>
  mintSystemContext({
    job: 'p6d-golden',
    purpose: purpose as PlatformPurpose,
    operationClass: op,
  });

async function auditCount(action: string): Promise<number> {
  const r = await owner.query(
    'SELECT count(*)::int AS n FROM "AuditLog" WHERE action = $1',
    [action],
  );
  return r.rows[0].n;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "PlatformUser" (id,email,"passwordHash",name,role,status) VALUES
     ($1,'op@example.com','hash','Ops','SUPERADMIN','ACTIVE'),
     ($2,'gone@example.com','hash','Gone','SUPPORT','DISABLED'),
     ($3,'live@example.com','hash','Live','SUPPORT','ACTIVE')`,
    [OP, DISABLED_USER, ACTIVE_USER],
  );
  await owner.query('INSERT INTO "Tenant" VALUES ($1)', [TENANT]);
  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-platform-golden-p6d',
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('plans create + addVersion', () => {
  it('plan+version1 one tx, exact price text, json/array round-trip, audit in-tx', async () => {
    const plan: any = await db.withPlatform(
      plansCtx(),
      (tx) =>
        createPlanWithVersion(tx, {
          slug: 'growth-p6d',
          name: 'Growth',
          isPublic: true,
          isFree: false,
          sortOrder: 2,
          version: {
            version: 1,
            price: 2499.005,
            currency: 'BDT',
            interval: 'MONTHLY',
            trialDays: 14,
            features: ['storefront', 'pos'],
            limits: { orders: 1000 },
            pricing: { pricingVersion: 1, baseFee: { amount: 2499.01 } },
            graceDays: 7,
          },
        }),
      {
        audit: (p: any) => ({
          action: 'plan.create',
          entity: 'Plan',
          entityId: p.id,
          after: { slug: p.slug, name: p.name, version: 1 },
        }),
      },
    );
    expect(plan.slug).toBe('growth-p6d');
    expect(plan.versions).toHaveLength(1);
    // HALF_UP once at 2dp from decimal text: 2499.005 -> 2499.01,
    // returned in Prisma Decimal JSON form (trailing zeros trimmed).
    expect(plan.versions[0].price).toBe('2499.01');
    expect(plan.versions[0].features).toEqual(['storefront', 'pos']);
    expect(plan.versions[0].limits).toEqual({ orders: 1000 });
    expect(plan.versions[0].isDefault).toBe(false);
    expect(await auditCount('plan.create')).toBe(1);

    const v2: any = await db.withPlatform(
      plansCtx(),
      (tx) =>
        createPlanVersion(tx, plan.id, {
          version: 2,
          price: 2999,
          currency: 'BDT',
          interval: 'YEARLY',
          intervalDays: null,
          trialDays: 14,
          features: [],
          limits: {},
          pricing: { pricingVersion: 1 },
          graceDays: 7,
          effectiveFrom: new Date('2027-01-01T00:00:00.000Z'),
        }),
      {
        audit: (c: any) => ({
          action: 'plan.version.create',
          entity: 'PlanVersion',
          entityId: c.id,
          after: { planId: plan.id, version: 2 },
        }),
      },
    );
    expect(v2.price).toBe('2999');
    expect(v2.effectiveFrom.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(await auditCount('plan.version.create')).toBe(1);

    // Slug race: 23505, whole tx rolls back (no second audit row).
    await expect(
      db.withPlatform(
        plansCtx(),
        (tx) =>
          createPlanWithVersion(tx, {
            slug: 'growth-p6d',
            name: 'Dupe',
            isPublic: true,
            isFree: false,
            sortOrder: 0,
            version: {
              version: 1,
              price: 1,
              currency: 'BDT',
              interval: 'MONTHLY',
              trialDays: 0,
              features: [],
              limits: {},
              pricing: {},
              graceDays: 0,
            },
          }),
        {
          audit: (p: any) => ({
            action: 'plan.create',
            entity: 'Plan',
            entityId: p.id,
          }),
        },
      ),
    ).rejects.toMatchObject({ code: '23505' });
    expect(await auditCount('plan.create')).toBe(1);
  });
});

describe('users.remove conditional delete', () => {
  it('disabled deletes + audit; active 409; self 400; missing 404', async () => {
    await expect(
      db.withPlatform(usersCtx(), (tx) =>
        deletePlatformUser(tx, { id: ACTIVE_USER, actorId: OP }),
      { audit: () => ({ action: 'users.delete', entity: 'PlatformUser', entityId: ACTIVE_USER }) },
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      db.withPlatform(usersCtx(), (tx) =>
        deletePlatformUser(tx, { id: OP, actorId: OP }),
      { audit: () => ({ action: 'users.delete', entity: 'PlatformUser', entityId: OP }) },
      ),
    ).rejects.toMatchObject({ status: 400 });
    const result = await db.withPlatform(
      usersCtx(),
      (tx) => deletePlatformUser(tx, { id: DISABLED_USER, actorId: OP }),
      {
        audit: (r) => ({
          action: 'users.delete',
          entity: 'PlatformUser',
          entityId: DISABLED_USER,
          before: r.before,
        }),
      },
    );
    expect(result.before).toEqual({
      email: 'gone@example.com',
      name: 'Gone',
      role: 'SUPPORT',
    });
    expect(await auditCount('users.delete')).toBe(1);
    await expect(
      db.withPlatform(usersCtx(), (tx) =>
        deletePlatformUser(tx, { id: DISABLED_USER, actorId: OP }),
      { audit: () => ({ action: 'users.delete', entity: 'PlatformUser', entityId: DISABLED_USER }) },
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(await auditCount('users.delete')).toBe(1);
  });
});

describe('external-stores pending expiry gated sweep', () => {
  it('gate-empty rolls back, no audit; stale row deletes + one audit', async () => {
    const cutoff = new Date('2026-12-02T00:00:00.000Z');
    await expect(
      db.withPlatform(
        systemCtx('external-stores.write'),
        (tx) => expirePendingBindings(tx, cutoff),
        {
          audit: (r) => ({
            action: 'external_store.pending_expire',
            entity: 'TenantExternalStoreBinding',
            entityId: null,
            after: { expired: r.expired },
          }),
        },
      ),
    ).rejects.toBeInstanceOf(ExpireGateEmpty);
    expect(await auditCount('external_store.pending_expire')).toBe(0);

    await owner.query(
      `INSERT INTO "TenantExternalStoreBinding" ("storeId","tenantId",status,"createdAt","updatedAt")
       VALUES ('store-old',$1,'PENDING',$2,$2),('store-live',$1,'ACTIVE',$2,$2)`,
      [TENANT, OLD],
    );
    const result = await db.withPlatform(
      systemCtx('external-stores.write'),
      (tx) => expirePendingBindings(tx, cutoff),
      {
        audit: (r) => ({
          action: 'external_store.pending_expire',
          entity: 'TenantExternalStoreBinding',
          entityId: null,
          after: { expired: r.expired },
        }),
      },
    );
    expect(result.expired).toBe(1);
    expect(await auditCount('external_store.pending_expire')).toBe(1);
    const left = await owner.query(
      'SELECT "storeId" FROM "TenantExternalStoreBinding"',
    );
    expect(left.rows.map((r: any) => r.storeId)).toEqual(['store-live']);
  });
});

describe('provisioning steps (P6-B prepared, P6-D wired)', () => {
  it('sweep gate, claim exactly once, fail, retry reset', async () => {
    await owner.query(
      `INSERT INTO "ProvisioningJob" (id,"tenantId",status,step,attempts,"createdAt","updatedAt")
       VALUES ($1,$3,'RUNNING','seeding',1,$4,$4),($2,$3,'PENDING','tenant_created',0,$4,$4)`,
      [JOB, JOB2, TENANT, OLD],
    );
    await owner.query(
      `INSERT INTO "TenantDomain" (id,"tenantId","isPrimary",status,"createdAt","updatedAt")
       VALUES ('dom-1',$1,true,'ACTIVE',$2,$2)`,
      [TENANT, OLD],
    );
    const cutoff = new Date('2026-12-02T00:00:00.000Z');
    const stale = await db.withPlatform(
      systemCtx('provisioning.write', 'read'), // stand-in; provisioning.write registers ['read','write']
      (tx) => hasStaleProvisioningJob(tx, cutoff),
    );
    expect(stale).toBe(true);
    const swept = await db.withPlatform(
      systemCtx('provisioning.write'),
      (tx) => sweepStaleProvisioningJobs(tx, cutoff, new Date()),
      {
        audit: (r) => ({
          action: 'provisioning.sweep_stale',
          entity: 'ProvisioningJob',
          entityId: null,
          after: { failed: r.failed },
        }),
      },
    );
    expect(swept.failed).toBe(1);

    const reset = await db.withPlatform(
      systemCtx('provisioning.write'),
      (tx) => resetProvisioningJobForRetry(tx, JOB, TENANT, new Date()),
      {
        audit: (r: any) => ({
          action: 'provisioning.retry_reset',
          entity: 'ProvisioningJob',
          entityId: JOB,
          tenantId: TENANT,
          after: { domainsReset: r.domainsReset },
        }),
      },
    );
    expect(reset?.job.status).toBe('PENDING');
    expect(reset?.domainsReset).toBe(1);

    const claim1 = await db.withPlatform(
      systemCtx('provisioning.write'),
      (tx) => claimProvisioningJob(tx, JOB, new Date()),
      {
        audit: (r) => ({
          action: 'provisioning.claim',
          entity: 'ProvisioningJob',
          entityId: JOB,
          tenantId: TENANT,
          after: { attempts: r.job?.attempts },
        }),
      },
    );
    expect(claim1.claimed).toBe(true);
    expect(claim1.job?.attempts).toBe(2);
    const claim2 = await db.withPlatform(
      systemCtx('provisioning.write'),
      (tx) => claimProvisioningJob(tx, JOB, new Date()),
      {
        audit: () => ({
          action: 'provisioning.claim',
          entity: 'ProvisioningJob',
          entityId: JOB,
          tenantId: TENANT,
        }),
      },
    );
    expect(claim2.claimed).toBe(false);

    const failed = await db.withPlatform(
      systemCtx('provisioning.write'),
      (tx) => failProvisioningJob(tx, JOB, 'boom', new Date()),
      {
        audit: (r) => ({
          action: 'provisioning.fail',
          entity: 'ProvisioningJob',
          entityId: JOB,
          tenantId: TENANT,
          after: { step: r.step },
        }),
      },
    );
    expect(failed.status).toBe('FAILED');
    expect(await auditCount('provisioning.sweep_stale')).toBe(1);
    expect(await auditCount('provisioning.retry_reset')).toBe(1);
    expect(await auditCount('provisioning.fail')).toBe(1);
  });
});
