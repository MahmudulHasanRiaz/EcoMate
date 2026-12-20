/**
 * Golden equivalence, platform P10-A provisioning legs
 * (tenants.provisioning closure — see provisioning.drizzle.ts).
 * Real embedded PostgreSQL, no mocks: legs run inside
 * PlatformDatabaseService.withPlatform as platform_app under the
 * registered system-only `provisioning.write` purpose with the
 * audit descriptors ProvisioningService passes, proving
 * tenant+domain+subscription create + slug-race re-read +
 * host-conflict rollback, exactly-once job create under
 * concurrency, step/completion stamps, final-status whole-op
 * (trial / PAYMENT_PENDING / ACTIVE period copy), primary-domain
 * activation, purchase/trial add-on attach idempotency, gated
 * no-audit on raced/no-write legs, D1 audit-in-tx fail-closed,
 * and verificationToken never selected.
 */
process.env.TZ = "UTC";

import { Client } from "pg";
import {
  PlatformDatabaseService,
  mintSystemContext,
  type DatabaseConfig,
  type PlatformPurpose,
} from "../../src/database";
import { bootGoldenDb, type GoldenDb } from "./embedded-pg";
import {
  activatePrimaryDomain,
  applyFinalTenantStatus,
  attachPurchaseModulesRow,
  attachTrialAddOnsRow,
  completeProvisioningJob,
  createProvisioningJobRow,
  createTenantRowSql,
  provisioningJobById,
  provisioningJobForSignup,
  provisioningJobWithTenant,
  stampProvisioningJobStep,
  tenantBySlugWithDomains,
  type CreateTenantRowInput,
} from "../../src/provisioning/provisioning.drizzle";

const NOW = new Date("2026-12-17T12:00:00.000Z");
const DAY = 86_400_000;
const PV = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const ADDON1 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const ADDON2 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc2";
const SIGNUP = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','DELETED');
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','EXPIRED');
CREATE TYPE "ProvisioningStatus" AS ENUM ('PENDING','RUNNING','SUCCEEDED','FAILED');
CREATE TYPE "TenantDomainType" AS ENUM ('SUBDOMAIN','CUSTOM');
CREATE TYPE "TenantDomainRole" AS ENUM ('STANDARD','REDIRECT');
CREATE TYPE "TenantDomainStatus" AS ENUM ('PENDING','VERIFIED','ACTIVE','FAILED','DISABLED');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL UNIQUE,
  "passwordHash" TEXT NOT NULL, "role" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE'
);
CREATE TABLE "Tenant" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "status" "TenantStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "ownerEmail" TEXT NOT NULL, "ownerPhone" TEXT,
  "mediaRetentionDays" INTEGER, "planVersionId" TEXT,
  "trialEndsAt" TIMESTAMP(3), "currentPeriodStart" TIMESTAMP(3),
  "currentPeriodEnd" TIMESTAMP(3), "graceEndsAt" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "TenantDomain" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id") ON DELETE CASCADE,
  "host" TEXT NOT NULL UNIQUE,
  "type" "TenantDomainType" NOT NULL DEFAULT 'SUBDOMAIN',
  "baseDomain" TEXT, "isPrimary" BOOLEAN NOT NULL DEFAULT false,
  "role" "TenantDomainRole" NOT NULL DEFAULT 'STANDARD',
  "isApex" BOOLEAN NOT NULL DEFAULT false,
  "makePrimaryOnVerify" BOOLEAN NOT NULL DEFAULT false,
  "verificationToken" TEXT,
  "status" "TenantDomainStatus" NOT NULL DEFAULT 'PENDING',
  "tlsStatus" TEXT, "verifiedAt" TIMESTAMP(3), "lastCheckedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Subscription" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL UNIQUE REFERENCES "Tenant"("id") ON DELETE CASCADE,
  "planVersionId" TEXT NOT NULL,
  "status" "SubscriptionStatus" NOT NULL DEFAULT 'TRIAL',
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "currentPeriodStart" TIMESTAMP(3) NOT NULL,
  "currentPeriodEnd" TIMESTAMP(3) NOT NULL,
  "trialEndsAt" TIMESTAMP(3),
  "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
  "canceledAt" TIMESTAMP(3), "endedAt" TIMESTAMP(3),
  "pendingPlanVersionId" TEXT, "pendingPlanEffectiveAt" TIMESTAMP(3),
  "entitlementsSnapshot" JSONB NOT NULL DEFAULT '{}',
  "freePeriodsRemaining" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AddOn" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "isActive" BOOLEAN NOT NULL DEFAULT true
);
CREATE TABLE "SubscriptionAddOn" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "subscriptionId" TEXT NOT NULL REFERENCES "Subscription"("id") ON DELETE CASCADE,
  "addOnId" TEXT NOT NULL REFERENCES "AddOn"("id"),
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "endedAt" TIMESTAMP(3), "trialGranted" BOOLEAN NOT NULL DEFAULT false,
  "quantity" INTEGER NOT NULL DEFAULT 1, "confirmedAt" TIMESTAMP(3),
  UNIQUE ("subscriptionId", "addOnId")
);
CREATE TABLE "ProvisioningJob" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id") ON DELETE CASCADE,
  "signupId" TEXT UNIQUE,
  "status" "ProvisioningStatus" NOT NULL DEFAULT 'PENDING',
  "step" TEXT NOT NULL DEFAULT 'queued', "error" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"("id") ON DELETE SET NULL,
  "tenantId" TEXT REFERENCES "Tenant"("id") ON DELETE SET NULL,
  "action" TEXT NOT NULL, "entity" TEXT NOT NULL, "entityId" TEXT,
  "before" JSONB, "after" JSONB, "ip" TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, INSERT, UPDATE ON "Tenant", "TenantDomain", "Subscription",
  "SubscriptionAddOn", "ProvisioningJob" TO platform_app;
GRANT SELECT ON "AddOn" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden: GoldenDb;
let db: PlatformDatabaseService;
let owner: Client;

const ctx = (operationClass: "read" | "write") =>
  mintSystemContext({
    job: "provisioning",
    purpose: "provisioning.write" as PlatformPurpose,
    operationClass,
  });

class NoWrite extends Error {}
const write = <T>(
  fn: (tx: any) => Promise<T>,
  audit: (r: T) => any,
) => db.withPlatform(ctx("write"), fn, { audit });
const read = <T>(fn: (tx: any) => Promise<T>) =>
  db.withPlatform(ctx("read"), fn);

async function auditCount(action: string): Promise<number> {
  const r = await owner.query(
    'SELECT count(*)::int AS n FROM "AuditLog" WHERE action = $1',
    [action],
  );
  return r.rows[0].n;
}

function tenantInput(slug: string, intent: "trial" | "purchase"): CreateTenantRowInput {
  const trialEndsAt = intent === "trial" ? new Date(NOW.getTime() + 14 * DAY) : null;
  return {
    slug,
    name: slug,
    ownerEmail: `${slug}@example.com`,
    ownerPhone: null,
    host: `${slug}.example.com`,
    baseDomain: "example.com",
    planVersionId: PV,
    trialEndsAt,
    currentPeriodStart: NOW,
    currentPeriodEnd: trialEndsAt ?? NOW,
    subscription: {
      planVersionId: PV,
      status: intent === "trial" ? "TRIAL" : "PAYMENT_PENDING",
      currentPeriodStart: NOW,
      currentPeriodEnd: trialEndsAt ?? NOW,
      trialEndsAt,
      freePeriodsRemaining: intent === "purchase" ? 11 : 0,
      entitlementsSnapshot: { planName: "P", features: ["a"] },
    },
    now: NOW,
  };
}

const createTenant = (slug: string, intent: "trial" | "purchase") =>
  write(
    async (tx) => {
      const created = await createTenantRowSql(tx, tenantInput(slug, intent));
      if (created.raced) throw new NoWrite();
      return created.tenant;
    },
    (tenant: any) => ({
      action: "provisioning.tenant_create",
      entity: "Tenant",
      entityId: tenant.id,
      tenantId: tenant.id,
      after: { slug: tenant.slug, status: tenant.status },
    }),
  ).catch((err) => {
    if (err instanceof NoWrite) return null;
    throw err;
  });

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-p10a-provisioning] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    'INSERT INTO "AddOn" (id, slug, name, "isActive") VALUES ($1,$2,$3,true),($4,$5,$6,false)',
    [ADDON1, "inbox-x", "Inbox", ADDON2, "pos-x", "POS"],
  );
  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: "ecomate-platform-golden-p10a-provisioning",
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe("P10-A provisioning legs", () => {
  let tenantId: string;
  let jobId: string;

  it("createTenantRowSql: tenant+domain+subscription one tx, audit, token null", async () => {
    const tenant: any = await createTenant("acme", "trial");
    tenantId = tenant.id;
    expect(tenant.status).toBe("PROVISIONING");
    expect(tenant.domains).toHaveLength(1);
    expect(tenant.domains[0].host).toBe("acme.example.com");
    expect(tenant.domains[0].verificationToken).toBeNull();
    expect(tenant.subscription.status).toBe("TRIAL");
    expect(await auditCount("provisioning.tenant_create")).toBe(1);
    const sub = await owner.query(
      'SELECT "entitlementsSnapshot" AS snap, "freePeriodsRemaining" AS free FROM "Subscription" WHERE "tenantId" = $1',
      [tenantId],
    );
    expect(sub.rows[0].snap).toEqual({ planName: "P", features: ["a"] });
    expect(sub.rows[0].free).toBe(0);
  });

  it("slug race: second create re-reads winner, no rows, no audit gain", async () => {
    const again = await createTenant("acme", "trial");
    expect(again).toBeNull(); // service NoWrite path returns winner row
    const direct = await read((tx) => tenantBySlugWithDomains(tx, "acme"));
    expect(direct?.id).toBe(tenantId);
    expect(await auditCount("provisioning.tenant_create")).toBe(1);
    const counts = await owner.query(
      'SELECT (SELECT count(*)::int FROM "Tenant") AS t, (SELECT count(*)::int FROM "TenantDomain") AS d, (SELECT count(*)::int FROM "Subscription") AS s',
    );
    expect(counts.rows[0]).toEqual({ t: 1, d: 1, s: 1 });
  });

  it("concurrent same-slug create: exactly one winner", async () => {
    const results = await Promise.all([
      createTenant("beta", "purchase"),
      createTenant("beta", "purchase"),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const rows = await owner.query(
      'SELECT count(*)::int AS n FROM "Tenant" WHERE slug = $1',
      ["beta"],
    );
    expect(rows.rows[0].n).toBe(1);
  });

  it("host owned by another tenant: P2002 shape, whole tx rolled back", async () => {
    const input = tenantInput("gamma", "trial");
    input.host = "acme.example.com";
    await expect(
      write(
        (tx) => createTenantRowSql(tx, input),
        () => ({
          action: "provisioning.tenant_create",
          entity: "Tenant",
          entityId: null,
        }),
      ),
    ).rejects.toMatchObject({ code: "P2002" });
    const rows = await owner.query(
      'SELECT count(*)::int AS n FROM "Tenant" WHERE slug = $1',
      ["gamma"],
    );
    expect(rows.rows[0].n).toBe(0);
  });

  it("job create exactly-once under concurrency; reads hold shape", async () => {
    const mk = () =>
      write(
        async (tx) => {
          const created = await createProvisioningJobRow(tx, {
            tenantId,
            signupId: SIGNUP,
            now: NOW,
          });
          if (created.raced) throw new NoWrite();
          return created.job;
        },
        (job: any) => ({
          action: "provisioning.job_create",
          entity: "ProvisioningJob",
          entityId: job.id,
          tenantId: job.tenantId,
          after: { status: job.status, step: job.step },
        }),
      ).catch((err) => (err instanceof NoWrite ? null : Promise.reject(err)));
    const results = await Promise.all([mk(), mk()]);
    const winners = results.filter(Boolean) as any[];
    expect(winners).toHaveLength(1);
    jobId = winners[0].id;
    expect(winners[0].tenant.slug).toBe("acme");
    expect(await auditCount("provisioning.job_create")).toBe(1);
    const bySignup = await read((tx) => provisioningJobForSignup(tx, SIGNUP));
    expect(bySignup?.id).toBe(jobId);
    const withTenant = await read((tx) => provisioningJobWithTenant(tx, jobId));
    expect(withTenant?.tenant.id).toBe(tenantId);
    const byId = await read((tx) => provisioningJobById(tx, jobId));
    expect(byId?.step).toBe("tenant_created");
  });

  it("stamps + completion mirror Prisma grain; missing job P2025", async () => {
    const stamp = (step: string) =>
      write(
        (tx) => stampProvisioningJobStep(tx, jobId, step, NOW),
        (r: any) => ({
          action: "provisioning.step",
          entity: "ProvisioningJob",
          entityId: jobId,
          tenantId,
          after: { step: r.step },
        }),
      );
    expect((await stamp("seeded")).step).toBe("seeded");
    expect((await stamp("preparing")).step).toBe("preparing");
    const done = await write(
      (tx) => completeProvisioningJob(tx, jobId, "completed", NOW),
      (r: any) => ({
        action: "provisioning.completed",
        entity: "ProvisioningJob",
        entityId: jobId,
        tenantId,
        after: { status: r.status, step: r.step },
      }),
    );
    expect(done.status).toBe("SUCCEEDED");
    await expect(
      write(
        (tx) =>
          stampProvisioningJobStep(
            tx,
            "99999999-9999-4999-8999-999999999999",
            "seeded",
            NOW,
          ),
        () => ({
          action: "provisioning.step",
          entity: "ProvisioningJob",
          entityId: null,
        }),
      ),
    ).rejects.toMatchObject({ code: "P2025" });
  });

  it("final status: trial -> TRIAL (status only)", async () => {
    const r = await write(
      (tx) =>
        applyFinalTenantStatus(tx, { tenantId, intent: "trial", now: NOW }),
      (res: any) => ({
        action: "provisioning.final_status",
        entity: "Tenant",
        entityId: tenantId,
        tenantId,
        before: { status: res.beforeStatus },
        after: { status: res.status },
      }),
    );
    expect(r).toEqual({ status: "TRIAL", beforeStatus: "PROVISIONING" });
  });

  it("final status: purchase unpaid -> PAYMENT_PENDING; settled -> ACTIVE + period", async () => {
    const beta = await read((tx) => tenantBySlugWithDomains(tx, "beta"));
    const betaId = beta!.id;
    const apply = () =>
      write(
        (tx) =>
          applyFinalTenantStatus(tx, {
            tenantId: betaId,
            intent: "purchase",
            now: NOW,
          }),
        (res: any) => ({
          action: "provisioning.final_status",
          entity: "Tenant",
          entityId: betaId,
          tenantId: betaId,
          before: { status: res.beforeStatus },
          after: { status: res.status },
        }),
      );
    expect((await apply()).status).toBe("PAYMENT_PENDING");
    const start = new Date(NOW.getTime() + DAY);
    const end = new Date(NOW.getTime() + 31 * DAY);
    await owner.query(
      'UPDATE "Subscription" SET status = \'ACTIVE\', "currentPeriodStart" = $2, "currentPeriodEnd" = $3 WHERE "tenantId" = $1',
      [betaId, start.toISOString().replace(/Z$/, ""), end.toISOString().replace(/Z$/, "")],
    );
    await owner.query(
      'UPDATE "Tenant" SET "graceEndsAt" = $2 WHERE id = $1',
      [betaId, start.toISOString().replace(/Z$/, "")],
    );
    expect((await apply()).status).toBe("ACTIVE");
    const row = await owner.query(
      'SELECT "graceEndsAt" AS grace, ("currentPeriodStart" AT TIME ZONE \'UTC\') AS ps, ("currentPeriodEnd" AT TIME ZONE \'UTC\') AS pe FROM "Tenant" WHERE id = $1',
      [betaId],
    );
    expect(row.rows[0].grace).toBeNull();
    expect(new Date(row.rows[0].ps).getTime()).toBe(start.getTime());
    expect(new Date(row.rows[0].pe).getTime()).toBe(end.getTime());
  });

  it("activatePrimaryDomain flips only primary, count returned", async () => {
    const r = await write(
      (tx) => activatePrimaryDomain(tx, tenantId, NOW),
      (res: any) => ({
        action: "provisioning.domain_active",
        entity: "TenantDomain",
        entityId: null,
        tenantId,
        after: { activated: res.activated },
      }),
    );
    expect(r.activated).toBe(1);
    const row = await owner.query(
      'SELECT status FROM "TenantDomain" WHERE "tenantId" = $1',
      [tenantId],
    );
    expect(row.rows[0].status).toBe("ACTIVE");
  });

  it("attachPurchaseModules: upsert refreshes quantity, clears endedAt", async () => {
    const beta = await read((tx) => tenantBySlugWithDomains(tx, "beta"));
    const attach = (quantity: number) =>
      write(
        (tx) =>
          attachPurchaseModulesRow(tx, {
            tenantId: beta!.id,
            modules: [{ addOnId: ADDON1, quantity }],
            now: NOW,
          }),
        (res: any) => ({
          action: "provisioning.attach_purchase_modules",
          entity: "Subscription",
          entityId: res.subscriptionId,
          tenantId: beta!.id,
          after: { attached: res.attached },
        }),
      );
    await attach(2);
    await owner.query(
      'UPDATE "SubscriptionAddOn" SET "endedAt" = $1',
      [NOW.toISOString().replace(/Z$/, "")],
    );
    await attach(5);
    const rows = await owner.query(
      'SELECT quantity, "endedAt" AS ended, "trialGranted" AS tg, "confirmedAt" IS NOT NULL AS confirmed FROM "SubscriptionAddOn"',
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toEqual({
      quantity: 5,
      ended: null,
      tg: false,
      confirmed: true,
    });
    await expect(
      write(
        (tx) =>
          attachPurchaseModulesRow(tx, {
            tenantId: "99999999-9999-4999-8999-999999999999",
            modules: [{ addOnId: ADDON1, quantity: 1 }],
            now: NOW,
          }),
        () => ({
          action: "provisioning.attach_purchase_modules",
          entity: "Subscription",
          entityId: null,
        }),
      ),
    ).rejects.toThrow("Purchase tenant has no subscription");
  });

  it("attachTrialAddOns: inserts active listed only, repeat is no-write", async () => {
    const attach = () =>
      write(
        async (tx) => {
          const result = await attachTrialAddOnsRow(tx, {
            tenantId,
            slugs: ["inbox-x", "pos-x", "missing"],
            now: NOW,
          });
          if (result.inserted === 0) throw new NoWrite();
          return result;
        },
        (res: any) => ({
          action: "provisioning.attach_trial_addons",
          entity: "Subscription",
          entityId: null,
          tenantId,
          after: { inserted: res.inserted },
        }),
      ).catch((err) => (err instanceof NoWrite ? { inserted: 0 } : Promise.reject(err)));
    expect((await attach()).inserted).toBe(1); // pos-x inactive, missing unknown
    expect((await attach()).inserted).toBe(0);
    expect(await auditCount("provisioning.attach_trial_addons")).toBe(1);
    const rows = await owner.query(
      'SELECT "trialGranted" AS tg, quantity, "confirmedAt" AS confirmed FROM "SubscriptionAddOn" sa JOIN "Subscription" s ON s.id = sa."subscriptionId" WHERE s."tenantId" = $1',
      [tenantId],
    );
    expect(rows.rows).toEqual([{ tg: true, quantity: 1, confirmed: null }]);
  });

  it("D1: audit failure rolls the stamp back", async () => {
    const before = await read((tx) => provisioningJobById(tx, jobId));
    await expect(
      write(
        (tx) => stampProvisioningJobStep(tx, jobId, "seeded", NOW),
        () => ({
          action: "provisioning.step",
          entity: "ProvisioningJob",
          entityId: jobId,
          tenantId: "99999999-9999-4999-8999-999999999999", // FK fails
          after: { step: "seeded" },
        }),
      ),
    ).rejects.toThrow();
    const after = await read((tx) => provisioningJobById(tx, jobId));
    expect(after?.step).toBe(before?.step);
  });

  it("stored verificationToken is never selected (shape null)", async () => {
    await owner.query(
      'UPDATE "TenantDomain" SET "verificationToken" = $1 WHERE "tenantId" = $2',
      ["dns-SECRET", tenantId],
    );
    const tenant = await read((tx) => tenantBySlugWithDomains(tx, "acme"));
    expect(tenant?.domains[0].verificationToken).toBeNull();
    expect(JSON.stringify(tenant)).not.toContain("dns-SECRET");
  });
});
