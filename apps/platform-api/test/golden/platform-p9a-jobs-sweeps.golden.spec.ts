/**
 * Golden equivalence, platform P9-A jobs sweeps
 * (jobs.reads + jobs.sweeps closures — see
 * jobs.reads.drizzle.ts / jobs.sweeps.drizzle.ts headers).
 * Real embedded PostgreSQL, no mocks: row closures run inside
 * PlatformDatabaseService.withPlatform as platform_app with
 * the audit descriptors BillingJobsService passes, proving
 * scan shapes/filters (system tenant excluded, DELETED kept
 * for the service skip, pending plan join), decision reads
 * (reminder dedupe, invoice guards incl. mid-cycle metadata
 * exclusion, filed coupon, metered add-on count, exact
 * mid-cycle credit), transition pair + pending-plan apply,
 * conditional free-period decrement exactly-once under
 * concurrency, reminder claim exactly-once under concurrency
 * with sentinel rollback (no audit on duplicate), and D1
 * audit-in-tx fail-closed.
 *
 * Reads mint the registered `jobs.read` purpose (system
 * identity, operationClass read, roles []); writes mint the
 * registered `jobs.write`. Pinned legs (tenants.updateStatus, coupon
 * redemption, applyPaidDeposit, delegated module jobs) are
 * NOT exercised here.
 */
process.env.TZ = "UTC";

import { Client } from "pg";
import {
  PlatformDatabaseService,
  mintSystemContext,
  type PlatformAuditDescriptor,
  type PlatformTx,
} from "../../src/database";
import { bootGoldenDb } from "./embedded-pg";
import {
  ceilingSubscriptions,
  cancelDueSubscriptions,
  existingFixedInvoice,
  existingMeteredInvoice,
  existingTrialInvoice,
  expiredTrialSubscriptions,
  expiringEmailLots,
  filedCouponCode,
  heldLimitSubscription,
  meteredAddOnCount,
  midCycleCredit,
  openInvoicesForReminders,
  operatorEmails,
  reminderExists,
  renewalSubscriptions,
  staleSuspendedTenants,
  tenantsPastGrace,
  tlsDomains,
  trialEndingSubscriptions,
} from "../../src/jobs/jobs.reads.drizzle";
import {
  JobsSweepConflictError,
  ReminderAlreadyClaimedError,
  applyPendingPlan,
  applySubscriptionTenantTransition,
  claimReminder,
  rollSubscriptionPeriod,
} from "../../src/jobs/jobs.sweeps.drizzle";

const READ_PURPOSE = "jobs.read" as const;
const T = (n: number) =>
  `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const S = (n: number) =>
  `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;
const PLAN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const PV1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const PV2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const ADDON = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const NOW = new Date("2026-12-17T12:00:00.000Z");
const DAY = 86_400_000;

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','DELETED');
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','EXPIRED');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TYPE "PlanChangeRequestStatus" AS ENUM ('PENDING','APPLIED','REJECTED');
CREATE TYPE "PlatformUserRole" AS ENUM ('SUPERADMIN','BILLING','SUPPORT','READONLY');
CREATE TYPE "PlatformUserStatus" AS ENUM ('ACTIVE','DISABLED');
CREATE TYPE "TenantDomainType" AS ENUM ('SUBDOMAIN','CUSTOM');
CREATE TYPE "TenantDomainStatus" AS ENUM ('PENDING','VERIFIED','ACTIVE','FAILED','DISABLED');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL UNIQUE,
  "passwordHash" TEXT NOT NULL, "role" "PlatformUserRole" NOT NULL,
  "status" "PlatformUserStatus" NOT NULL DEFAULT 'ACTIVE'
);
CREATE TABLE "Plan" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "isFree" BOOLEAN NOT NULL DEFAULT false
);
CREATE TABLE "PlanVersion" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "planId" TEXT NOT NULL REFERENCES "Plan"("id"),
  "version" INTEGER NOT NULL, "price" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "interval" TEXT NOT NULL DEFAULT 'MONTHLY', "intervalDays" INTEGER,
  "trialDays" INTEGER NOT NULL DEFAULT 14,
  "features" TEXT[] NOT NULL DEFAULT '{}',
  "limits" JSONB NOT NULL DEFAULT '{}',
  "pricing" JSONB NOT NULL DEFAULT '{}',
  "graceDays" INTEGER NOT NULL DEFAULT 7,
  "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "archivedAt" TIMESTAMP(3), "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Tenant" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "status" "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "ownerEmail" TEXT NOT NULL, "planVersionId" TEXT,
  "trialEndsAt" TIMESTAMP(3), "graceEndsAt" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Subscription" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL UNIQUE REFERENCES "Tenant"("id"),
  "planVersionId" TEXT NOT NULL REFERENCES "PlanVersion"("id"),
  "status" "SubscriptionStatus" NOT NULL DEFAULT 'TRIAL',
  "currentPeriodStart" TIMESTAMP(3) NOT NULL,
  "currentPeriodEnd" TIMESTAMP(3) NOT NULL,
  "trialEndsAt" TIMESTAMP(3),
  "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
  "canceledAt" TIMESTAMP(3), "endedAt" TIMESTAMP(3),
  "pendingPlanVersionId" TEXT REFERENCES "PlanVersion"("id"),
  "pendingPlanEffectiveAt" TIMESTAMP(3),
  "entitlementsSnapshot" JSONB NOT NULL DEFAULT '{}',
  "freePeriodsRemaining" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Invoice" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "subscriptionId" TEXT REFERENCES "Subscription"("id"),
  "number" TEXT NOT NULL UNIQUE,
  "status" "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
  "subtotal" DECIMAL(12,2) NOT NULL, "total" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "dueAt" TIMESTAMP(3) NOT NULL,
  "periodStart" TIMESTAMP(3), "periodEnd" TIMESTAMP(3),
  "kind" "InvoiceKind" NOT NULL DEFAULT 'MANUAL',
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "InvoiceReminder" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "kind" TEXT NOT NULL, "referenceId" TEXT NOT NULL,
  "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("tenantId", "kind", "referenceId")
);
CREATE TABLE "PlanChangeRequest" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "status" "PlanChangeRequestStatus" NOT NULL DEFAULT 'PENDING',
  "couponCode" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "AddOn" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "metering" JSONB
);
CREATE TABLE "SubscriptionAddOn" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "subscriptionId" TEXT NOT NULL REFERENCES "Subscription"("id"),
  "addOnId" TEXT NOT NULL REFERENCES "AddOn"("id"),
  "endedAt" TIMESTAMP(3)
);
CREATE TABLE "TenantDomain" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "host" TEXT NOT NULL UNIQUE,
  "type" "TenantDomainType" NOT NULL DEFAULT 'SUBDOMAIN',
  "verificationToken" TEXT,
  "status" "TenantDomainStatus" NOT NULL DEFAULT 'PENDING',
  "tlsStatus" TEXT
);
CREATE TABLE "EmailBalanceLot" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "emailsRemaining" INTEGER NOT NULL, "expiresAt" TIMESTAMP(3)
);
CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "actorType" "AuditActorType" NOT NULL, "actorId" TEXT,
  "tenantId" TEXT REFERENCES "Tenant"("id") ON DELETE SET NULL,
  "action" TEXT NOT NULL, "entity" TEXT NOT NULL, "entityId" TEXT,
  "before" JSONB, "after" JSONB, "ip" TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden: Awaited<ReturnType<typeof bootGoldenDb>>;
let owner: Client;
let db: PlatformDatabaseService;

const read = <T,>(job: string, fn: (tx: PlatformTx) => Promise<T>) =>
  db.withPlatform(
    mintSystemContext({ job, purpose: READ_PURPOSE, operationClass: "read" }),
    fn,
  );

const sweep = <T,>(
  job: string,
  audit: PlatformAuditDescriptor,
  fn: (tx: PlatformTx) => Promise<T>,
) =>
  db.withPlatform(
    mintSystemContext({ job, purpose: "jobs.write", operationClass: "write" }),
    fn,
    { audit },
  );

async function seedTenant(
  n: number,
  opts: { status?: string; isSystem?: boolean; graceEndsAt?: Date; suspendedAt?: Date } = {},
) {
  await owner.query(
    `INSERT INTO "Tenant" (id,slug,name,status,"isSystem","ownerEmail","planVersionId","graceEndsAt","suspendedAt","updatedAt")
     VALUES ($1,$2,$3,$4::"TenantStatus",$5,$6,$7,$8,$9,$10)`,
    [
      T(n), `t${n}`, `Tenant ${n}`, opts.status ?? "ACTIVE",
      opts.isSystem ?? false, `owner${n}@example.com`, PV1,
      opts.graceEndsAt ?? null, opts.suspendedAt ?? null,
      NOW.toISOString().replace(/Z$/, ""),
    ],
  );
}

async function seedSub(
  n: number,
  opts: {
    status?: string;
    trialEndsAt?: Date | null;
    periodStart?: Date;
    periodEnd?: Date;
    free?: number;
    cancelAtPeriodEnd?: boolean;
    pending?: boolean;
  } = {},
) {
  const wall = (d: Date) => d.toISOString().replace(/Z$/, "");
  await owner.query(
    `INSERT INTO "Subscription" (id,"tenantId","planVersionId",status,"currentPeriodStart","currentPeriodEnd","trialEndsAt","cancelAtPeriodEnd","pendingPlanVersionId","pendingPlanEffectiveAt","freePeriodsRemaining","updatedAt")
     VALUES ($1,$2,$3,$4::"SubscriptionStatus",$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      S(n), T(n), PV1, opts.status ?? "ACTIVE",
      wall(opts.periodStart ?? new Date(NOW.getTime() - 20 * DAY)),
      wall(opts.periodEnd ?? new Date(NOW.getTime() + 10 * DAY)),
      opts.trialEndsAt ? wall(opts.trialEndsAt) : null,
      opts.cancelAtPeriodEnd ?? false,
      opts.pending ? PV2 : null,
      opts.pending ? wall(new Date(NOW.getTime() + 5 * DAY)) : null,
      opts.free ?? 0,
      wall(NOW),
    ],
  );
}

async function audits(action: string) {
  const r = await owner.query(
    'SELECT * FROM "AuditLog" WHERE action=$1 ORDER BY "createdAt" ASC',
    [action],
  );
  return r.rows;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p9a-jobs-sweeps] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "Plan" (id,slug,name) VALUES ($1,'growth','Growth')`,
    [PLAN],
  );
  await owner.query(
    `INSERT INTO "PlanVersion" (id,"planId",version,price,features,pricing,"updatedAt") VALUES
     ($1,$3,1,999.00,'{admin_products}','{"metering":{"metric":"orders"}}'::jsonb,$4),
     ($2,$3,2,2499.00,'{admin_products,admin_pos}','{}'::jsonb,$4)`,
    [PV1, PV2, PLAN, NOW.toISOString().replace(/Z$/, "")],
  );
  await owner.query(
    `INSERT INTO "AddOn" (id,slug,name,metering) VALUES ($1,'inbox','Inbox','{"metric":"seats"}'::jsonb)`,
    [ADDON],
  );
  await owner.query(
    `INSERT INTO "PlatformUser" (id,email,"passwordHash",role,status) VALUES
     ('11111111-1111-4111-8111-111111111111','ops@example.com','hash','SUPERADMIN','ACTIVE'),
     ('11111111-1111-4111-8111-111111111112','off@example.com','hash','SUPERADMIN','DISABLED'),
     ('11111111-1111-4111-8111-111111111113','bill@example.com','hash','BILLING','ACTIVE')`,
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
      applicationName: "ecomate-platform-golden-p9a-jobs-sweeps",
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe("scans", () => {
  it("trial-ending + expired scans exclude system tenant, carry plan", async () => {
    await seedTenant(1, { status: "TRIAL" });
    await seedSub(1, { status: "TRIAL", trialEndsAt: new Date(NOW.getTime() + DAY) });
    await seedTenant(2, { status: "TRIAL", isSystem: true });
    await seedSub(2, { status: "TRIAL", trialEndsAt: new Date(NOW.getTime() + DAY) });
    await seedTenant(3, { status: "TRIAL" });
    await seedSub(3, { status: "TRIAL", trialEndsAt: new Date(NOW.getTime() - DAY), free: 2 });

    const ending = await read("billing-trial-expiry", (tx) =>
      trialEndingSubscriptions(tx, NOW, new Date(NOW.getTime() + 3 * DAY), 500),
    );
    expect(ending.map((r) => r.id)).toEqual([S(1)]);
    expect(ending[0].planVersion.plan.name).toBe("Growth");
    expect(ending[0].planVersion.price).toBe("999.00");
    expect(ending[0].tenant.ownerEmail).toBe("owner1@example.com");

    const expired = await read("billing-trial-expiry", (tx) =>
      expiredTrialSubscriptions(tx, NOW, 500),
    );
    expect(expired.map((r) => r.id)).toEqual([S(3)]);
    expect(expired[0].freePeriodsRemaining).toBe(2);
  });

  it("renewal scan joins pending version; ceiling/grace/cancel scans filter", async () => {
    await seedTenant(4);
    await seedSub(4, { pending: true });
    await seedTenant(5, { status: "PAST_DUE", graceEndsAt: new Date(NOW.getTime() - DAY) });
    await seedTenant(6, { status: "SUSPENDED", suspendedAt: new Date(NOW.getTime() - 40 * DAY) });
    await seedTenant(7);
    await seedSub(7, {
      cancelAtPeriodEnd: true,
      periodEnd: new Date(NOW.getTime() - DAY),
    });

    const renewal = await read("billing-renewal-invoices", (tx) =>
      renewalSubscriptions(tx, new Date(NOW.getTime() + 30 * DAY), 500),
    );
    const row4 = renewal.find((r) => r.id === S(4));
    expect(row4?.pendingPlanVersion?.id).toBe(PV2);
    expect(row4?.pendingPlanVersion?.features).toContain("admin_pos");
    expect(row4?.tenant.slug).toBe("t4");

    const ceiling = await read("billing-ceiling-check", (tx) =>
      ceilingSubscriptions(tx, 500),
    );
    expect(ceiling.some((r) => r.tenantId === T(4))).toBe(true);

    const pastGrace = await read("billing-grace-suspend", (tx) =>
      tenantsPastGrace(tx, NOW, 500),
    );
    expect(pastGrace).toEqual([{ id: T(5), slug: "t5" }]);
    const stale = await read("billing-grace-suspend", (tx) =>
      staleSuspendedTenants(tx, new Date(NOW.getTime() - 30 * DAY), 500),
    );
    expect(stale).toEqual([{ id: T(6) }]);

    const due = await read("billing-cancel-at-period-end", (tx) =>
      cancelDueSubscriptions(tx, NOW, 500),
    );
    expect(due.map((r) => r.id)).toEqual([S(7)]);
  });

  it("reminder invoice scan + held lookup + operators + tls + email lots", async () => {
    await owner.query(
      `INSERT INTO "Invoice" (id,"tenantId","subscriptionId",number,status,subtotal,total,"dueAt","periodStart","periodEnd",kind,"updatedAt")
       VALUES ('inv-r1',$1,$2,'INV-1','OPEN',100,115,$3,$4,$5,'SUBSCRIPTION',$6)`,
      [
        T(4), S(4),
        new Date(NOW.getTime() + DAY).toISOString().replace(/Z$/, ""),
        new Date(NOW.getTime() - 20 * DAY).toISOString().replace(/Z$/, ""),
        new Date(NOW.getTime() + 10 * DAY).toISOString().replace(/Z$/, ""),
        NOW.toISOString().replace(/Z$/, ""),
      ],
    );
    const open = await read("billing-reminders", (tx) =>
      openInvoicesForReminders(tx, new Date(NOW.getTime() + 30 * DAY), 500),
    );
    expect(open.map((r) => r.number)).toContain("INV-1");
    expect(open[0].total).toBe("115.00");

    const held = await read("billing-held-limit-snapshots", (tx) =>
      heldLimitSubscription(tx, T(4)),
    );
    expect(held?.currentPeriodEnd.toISOString()).toBe(
      new Date(NOW.getTime() + 10 * DAY).toISOString(),
    );

    const ops = await read("billing-ops-alert", (tx) => operatorEmails(tx));
    expect(ops).toEqual([{ email: "ops@example.com" }]);

    await owner.query(
      `INSERT INTO "TenantDomain" (id,"tenantId",host,type,"verificationToken",status,"tlsStatus") VALUES
       ('dom-1',$1,'shop.example.com','CUSTOM','secret-token','ACTIVE','PENDING'),
       ('dom-2',$1,'x.ecomate.bd','SUBDOMAIN',NULL,'ACTIVE','ACTIVE')`,
      [T(4)],
    );
    const domains = await read("tls-health", (tx) => tlsDomains(tx));
    expect(domains).toEqual([
      { id: "dom-1", host: "shop.example.com", tlsStatus: "PENDING" },
    ]);

    await owner.query(
      `INSERT INTO "EmailBalanceLot" (id,"tenantId","emailsRemaining","expiresAt") VALUES
       ('lot-1',$1,50,$2),('lot-2',$1,0,$2),('lot-3',$1,10,NULL)`,
      [T(4), new Date(NOW.getTime() + 2 * DAY).toISOString().replace(/Z$/, "")],
    );
    const lots = await read("email-balance-expiry", (tx) =>
      expiringEmailLots(tx, NOW, new Date(NOW.getTime() + 7 * DAY), 500),
    );
    expect(lots.map((r) => r.id)).toEqual(["lot-1"]);
    expect(lots[0].tenant.ownerEmail).toBe("owner4@example.com");
  });
});

describe("decision reads", () => {
  it("invoice guards + filed coupon + metered count + exact mid-cycle", async () => {
    const wall = (d: Date) => d.toISOString().replace(/Z$/, "");
    const periodStart = new Date(NOW.getTime() - 20 * DAY);
    await owner.query(
      `INSERT INTO "Invoice" (id,"tenantId","subscriptionId",number,status,subtotal,total,"dueAt","periodStart","periodEnd",kind,metadata,"createdAt","updatedAt") VALUES
       ('inv-mid1',$1,$2,'INV-M1','PAID',100.10,115,$3,$4,$5,'METERED','{"midCycle":true}'::jsonb,$6,$6),
       ('inv-mid2',$1,$2,'INV-M2','OPEN',200.20,230,$3,$4,$5,'METERED','{"midCycle":true}'::jsonb,$6,$6),
       ('inv-void',$1,$2,'INV-V','VOID',999,999,$3,$4,$5,'METERED','{"midCycle":true}'::jsonb,$6,$6)`,
      [T(4), S(4), wall(NOW), wall(periodStart), wall(NOW), wall(NOW)],
    );
    const credit = await read("billing-renewal-invoices", (tx) =>
      midCycleCredit(tx, S(4), periodStart),
    );
    expect(credit).toBe(300.3);

    // Mid-cycle partials do not satisfy the final-invoice guard.
    const metered = await read("billing-renewal-invoices", (tx) =>
      existingMeteredInvoice(tx, S(4), periodStart),
    );
    expect(metered).toBeNull();
    await owner.query(
      `INSERT INTO "Invoice" (id,"tenantId","subscriptionId",number,status,subtotal,total,"dueAt","periodStart","periodEnd",kind,metadata,"updatedAt")
       VALUES ('inv-final',$1,$2,'INV-F','PAID',500,575,$3,$4,$5,'METERED','{}'::jsonb,$3)`,
      [T(4), S(4), wall(NOW), wall(periodStart), wall(NOW)],
    );
    const final = await read("billing-renewal-invoices", (tx) =>
      existingMeteredInvoice(tx, S(4), periodStart),
    );
    expect(final).toEqual({ id: "inv-final", status: "PAID" });

    const fixed = await read("billing-renewal-invoices", (tx) =>
      existingFixedInvoice(tx, S(4), periodStart),
    );
    expect(fixed?.id).toBe("inv-r1");
    const trial = await read("billing-trial-expiry", (tx) =>
      existingTrialInvoice(tx, S(4), new Date(NOW.getTime() - DAY)),
    );
    expect(trial?.id).toBe("inv-r1");

    await owner.query(
      `INSERT INTO "PlanChangeRequest" (id,"tenantId",status,"couponCode","createdAt") VALUES
       ('pcr-1',$1,'APPLIED','OLD10',$2),('pcr-2',$1,'APPLIED','NEW20',$3),('pcr-3',$1,'PENDING','NOPE',$3)`,
      [T(4), wall(new Date(NOW.getTime() - DAY)), wall(NOW)],
    );
    const coupon = await read("billing-trial-expiry", (tx) =>
      filedCouponCode(tx, T(4)),
    );
    expect(coupon).toBe("NEW20");

    await owner.query(
      `INSERT INTO "SubscriptionAddOn" (id,"subscriptionId","addOnId","endedAt") VALUES
       ('sa-1',$1,$2,NULL),('sa-2',$1,$2,$3)`,
      [S(4), ADDON, wall(NOW)],
    );
    const count = await read("billing-renewal-invoices", (tx) =>
      meteredAddOnCount(tx, S(4)),
    );
    expect(count).toBe(1);
  });
});

describe("sweep writes", () => {
  it("transition pair commits with SYSTEM D1 audit in-tx", async () => {
    await sweep(
      "billing-trial-expiry",
      {
        tenantId: T(3),
        action: "billing.job.trial-expired",
        entity: "Subscription",
        entityId: S(3),
        after: { graceEndsAt: NOW.toISOString() },
      },
      (tx) =>
        applySubscriptionTenantTransition(tx, {
          subscriptionId: S(3),
          tenantId: T(3),
          subscription: { status: "PAST_DUE" },
          tenant: { status: "PAST_DUE", graceEndsAt: NOW },
          now: NOW,
        }),
    );
    const sub = await owner.query(
      'SELECT status FROM "Subscription" WHERE id=$1',
      [S(3)],
    );
    expect(sub.rows[0].status).toBe("PAST_DUE");
    const rows = await audits("billing.job.trial-expired");
    expect(rows).toHaveLength(1);
    expect(rows[0].actorType).toBe("SYSTEM");
    expect(rows[0].actorId).toBeNull();
  });

  it("pending plan apply switches both rows + snapshot", async () => {
    await sweep(
      "billing-renewal-invoices",
      {
        tenantId: T(4),
        action: "tenant.plan.change",
        entity: "Tenant",
        entityId: T(4),
        before: { planVersionId: PV1 },
        after: { planVersionId: PV2, source: "pending-plan-change" },
      },
      (tx) =>
        applyPendingPlan(tx, {
          subscriptionId: S(4),
          tenantId: T(4),
          pendingPlanVersionId: PV2,
          entitlementsSnapshot: {
            features: ["admin_products", "admin_pos"],
            limits: {},
            changedAt: NOW.toISOString(),
          },
          now: NOW,
        }),
    );
    const sub = await owner.query(
      'SELECT "planVersionId","pendingPlanVersionId","entitlementsSnapshot" FROM "Subscription" WHERE id=$1',
      [S(4)],
    );
    expect(sub.rows[0].planVersionId).toBe(PV2);
    expect(sub.rows[0].pendingPlanVersionId).toBeNull();
    expect(sub.rows[0].entitlementsSnapshot.features).toContain("admin_pos");
    const tenant = await owner.query(
      'SELECT "planVersionId" FROM "Tenant" WHERE id=$1',
      [T(4)],
    );
    expect(tenant.rows[0].planVersionId).toBe(PV2);
  });

  it("concurrent free-period rolls decrement exactly once", async () => {
    await seedTenant(8);
    await seedSub(8, { free: 1 });
    const roll = () =>
      sweep(
        "billing-renewal-invoices",
        {
          tenantId: T(8),
          action: "billing.job.period-rolled",
          entity: "Subscription",
          entityId: S(8),
          after: { reason: "metered-free-period" },
        },
        (tx) =>
          rollSubscriptionPeriod(tx, {
            subscriptionId: S(8),
            currentPeriodStart: NOW,
            currentPeriodEnd: new Date(NOW.getTime() + 30 * DAY),
            decrementFreePeriods: true,
            now: NOW,
          }),
      );
    const settled = await Promise.allSettled([roll(), roll()]);
    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      JobsSweepConflictError,
    );
    const sub = await owner.query(
      'SELECT "freePeriodsRemaining" FROM "Subscription" WHERE id=$1',
      [S(8)],
    );
    expect(sub.rows[0].freePeriodsRemaining).toBe(0);
    expect(await audits("billing.job.period-rolled")).toHaveLength(1);
  });

  it("concurrent reminder claims: one row, one audit, loser sentinel", async () => {
    const claim = () =>
      sweep(
        "billing-reminders",
        {
          tenantId: T(4),
          action: "billing.job.reminder",
          entity: "InvoiceReminder",
          entityId: null,
          after: { kind: "OVERDUE", referenceId: "inv-r1" },
        },
        async (tx) => {
          const claimed = await claimReminder(tx, {
            tenantId: T(4),
            kind: "OVERDUE",
            referenceId: "inv-r1",
            now: NOW,
          });
          if (!claimed) throw new ReminderAlreadyClaimedError();
          return true;
        },
      );
    const settled = await Promise.allSettled([claim(), claim()]);
    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.filter((r) => r.status === "rejected");
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      ReminderAlreadyClaimedError,
    );
    const rows = await owner.query(
      'SELECT count(*)::int AS c FROM "InvoiceReminder" WHERE "tenantId"=$1 AND kind=$2',
      [T(4), "OVERDUE"],
    );
    expect(rows.rows[0].c).toBe(1);
    expect(await audits("billing.job.reminder")).toHaveLength(1);
    const exists = await read("billing-reminders", (tx) =>
      reminderExists(tx, T(4), "OVERDUE", "inv-r1"),
    );
    expect(exists).toBe(true);
  });

  it("D1 fail-closed: audit failure rolls back the transition", async () => {
    await seedTenant(9);
    await seedSub(9, {});
    // tenantId FK in the audit descriptor points at a missing
    // tenant, so the in-tx audit insert fails and the whole
    // transition must roll back.
    await expect(
      sweep(
        "billing-cancel-at-period-end",
        {
          tenantId: T(99),
          action: "billing.job.cancelled-at-period-end",
          entity: "Subscription",
          entityId: S(9),
          after: { endedAt: NOW.toISOString() },
        },
        (tx) =>
          applySubscriptionTenantTransition(tx, {
            subscriptionId: S(9),
            tenantId: T(9),
            subscription: { status: "CANCELLED" },
            tenant: { status: "CANCELLED" },
            now: NOW,
          }),
      ),
    ).rejects.toThrow();
    const sub = await owner.query(
      'SELECT status FROM "Subscription" WHERE id=$1',
      [S(9)],
    );
    expect(sub.rows[0].status).toBe("ACTIVE");
  });
});
