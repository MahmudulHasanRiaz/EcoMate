/**
 * Golden equivalence, platform P9-B tenants changePlan Tx form
 * (tenants.money closure — see tenants.money.drizzle.ts
 * header). Real embedded PostgreSQL, no mocks: changePlanRow runs
 * inside PlatformDatabaseService.withPlatform as platform_app with
 * the exact audit descriptor TenantsService passes, proving
 * immediate upgrade (proration credit + invoice + open-credit
 * apply), 100% coupon zero-total PAID + redemption, trial switch
 * with add-on selection (two audit rows), next_period scheduling,
 * metered close-out (prepared / unprepared-conflict / stale-
 * snapshot-conflict), open-credit split, lock snapshot conflict,
 * D1 audit-in-tx rollback, and validation order/messages.
 *
 * Mints the registered 'tenants.money' purpose (roles
 * SUPERADMIN/BILLING, operationClass money).
 */
process.env.TZ = "UTC";

import { randomUUID } from "node:crypto";
import { Client } from "pg";
import {
  PlatformDatabaseService,
  mintOperatorContext,
} from "../../src/database";
import { bootGoldenDb } from "./embedded-pg";
import {
  changePlanAuditDescriptor,
  changePlanCouponDiscountText,
  changePlanRow,
  prorationCreditText,
  type ChangePlanRowParams,
  type ChangePlanRowResult,
} from "../../src/tenants/tenants.money.drizzle";

const MONEY_PURPOSE = "tenants.money" as const;
const OP = "11111111-1111-4111-8111-111111111111";
const T = (n: number) =>
  `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const S = (n: number) =>
  `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;
const PLAN_BASIC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const PLAN_PRO = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const PLAN_METERED = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
const V_BASIC = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1"; // 999
const V_PRO = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2"; // 2499
const V_ARCHIVED = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3";
const V_METERED = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4"; // 0 + metering
const V_FREE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb5"; // 0
const ADDON1 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const ADDON2 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc2";
const COUPON100 = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
const NOW = new Date("2026-12-16T00:00:00.000Z");
const PERIOD_START = "2026-12-01T00:00:00.000";
const PERIOD_END = "2027-01-01T00:00:00.000"; // 31 days, 16 unused

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','PAST_DUE','SUSPENDED','CANCELLED','DELETED','PAYMENT_PENDING');
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL','ACTIVE','PAST_DUE','SUSPENDED','CANCELLED');
CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY','YEARLY','CUSTOM','ONE_TIME');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL, "role" TEXT NOT NULL
);
CREATE TABLE "Plan" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL
);
CREATE TABLE "PlanVersion" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "planId" TEXT NOT NULL REFERENCES "Plan"("id"),
  "version" INTEGER NOT NULL, "price" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "interval" "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, "features" TEXT[] NOT NULL DEFAULT '{}',
  "limits" JSONB NOT NULL DEFAULT '{}',
  "pricing" JSONB NOT NULL DEFAULT '{}',
  "archivedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Tenant" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "status" "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "ownerEmail" TEXT NOT NULL, "ownerPhone" TEXT,
  "mediaRetentionDays" INTEGER, "planVersionId" TEXT,
  "trialEndsAt" TIMESTAMP(3), "currentPeriodStart" TIMESTAMP(3),
  "currentPeriodEnd" TIMESTAMP(3), "graceEndsAt" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Subscription" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL UNIQUE REFERENCES "Tenant"("id"),
  "planVersionId" TEXT NOT NULL REFERENCES "PlanVersion"("id"),
  "status" "SubscriptionStatus" NOT NULL DEFAULT 'ACTIVE',
  "currentPeriodStart" TIMESTAMP(3) NOT NULL,
  "currentPeriodEnd" TIMESTAMP(3) NOT NULL,
  "trialEndsAt" TIMESTAMP(3),
  "pendingPlanVersionId" TEXT, "pendingPlanEffectiveAt" TIMESTAMP(3),
  "entitlementsSnapshot" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AddOn" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "price" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT'
);
CREATE TABLE "SubscriptionAddOn" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "subscriptionId" TEXT NOT NULL REFERENCES "Subscription"("id"),
  "addOnId" TEXT NOT NULL REFERENCES "AddOn"("id"),
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "endedAt" TIMESTAMP(3), "trialGranted" BOOLEAN NOT NULL DEFAULT false,
  "quantity" INTEGER NOT NULL DEFAULT 1, "confirmedAt" TIMESTAMP(3),
  UNIQUE ("subscriptionId", "addOnId")
);
CREATE TABLE "Invoice" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "subscriptionId" TEXT, "number" TEXT NOT NULL UNIQUE,
  "status" "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
  "subtotal" DECIMAL(12,2) NOT NULL, "discount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "tax" DECIMAL(12,2) NOT NULL DEFAULT 0, "total" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT', "dueAt" TIMESTAMP(3) NOT NULL,
  "paidAt" TIMESTAMP(3), "periodStart" TIMESTAMP(3), "periodEnd" TIMESTAMP(3),
  "notes" TEXT, "kind" "InvoiceKind" NOT NULL DEFAULT 'MANUAL',
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "InvoiceLine" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "invoiceId" TEXT NOT NULL REFERENCES "Invoice"("id"),
  "description" TEXT NOT NULL, "quantity" INTEGER NOT NULL DEFAULT 1,
  "unitPrice" DECIMAL(12,2) NOT NULL, "amount" DECIMAL(12,2) NOT NULL
);
CREATE TABLE "CreditNote" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "amount" DECIMAL(12,2) NOT NULL, "currency" TEXT NOT NULL DEFAULT 'BDT',
  "reason" TEXT NOT NULL, "appliedInvoiceId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "Payment" (
  "id" TEXT NOT NULL PRIMARY KEY, "invoiceId" TEXT NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL
);
CREATE TABLE "Coupon" (
  "id" TEXT NOT NULL PRIMARY KEY, "code" TEXT NOT NULL UNIQUE,
  "type" TEXT NOT NULL, "value" DECIMAL(12,2) NOT NULL,
  "duration" TEXT NOT NULL DEFAULT 'ONCE', "durationMonths" INTEGER,
  "planIds" TEXT[] NOT NULL DEFAULT '{}',
  "maxRedemptions" INTEGER, "redeemedCount" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3), "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "CouponRedemption" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "couponId" TEXT NOT NULL REFERENCES "Coupon"("id"),
  "tenantId" TEXT NOT NULL, "invoiceId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("couponId", "tenantId")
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
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden: Awaited<ReturnType<typeof bootGoldenDb>>;
let owner: Client;
let db: PlatformDatabaseService;

const run = (
  tenantId: string,
  params: Partial<ChangePlanRowParams> & { planVersionId: string },
) =>
  db.withPlatform(
    mintOperatorContext({
      operatorId: OP,
      role: "BILLING" as never,
      purpose: MONEY_PURPOSE,
      operationClass: "money",
    }),
    (tx) =>
      changePlanRow(
        tx,
        tenantId,
        {
          couponsAvailable: true,
          tax: { ratePercent: 0, inclusive: false },
          closeOut: null,
          now: NOW,
          ...params,
        },
        { id: OP, role: "BILLING" },
      ),
    { audit: (r: ChangePlanRowResult) => changePlanAuditDescriptor(r) },
  );

async function seed(
  n: number,
  opts: {
    version?: string;
    status?: string;
    withSub?: boolean;
    tenantVersion?: string | null;
  } = {},
) {
  const version = opts.version ?? V_BASIC;
  await owner.query(
    'INSERT INTO "Tenant" (id,slug,name,"ownerEmail","planVersionId","updatedAt") VALUES ($1,$2,$3,$4,$5,$6)',
    [
      T(n),
      `t${n}`,
      `T${n}`,
      `t${n}@example.com`,
      opts.tenantVersion === undefined ? version : opts.tenantVersion,
      PERIOD_START,
    ],
  );
  if (opts.withSub !== false) {
    await owner.query(
      'INSERT INTO "Subscription" (id,"tenantId","planVersionId",status,"currentPeriodStart","currentPeriodEnd","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$5)',
      [S(n), T(n), version, opts.status ?? "ACTIVE", PERIOD_START, PERIOD_END],
    );
  }
}
const q = async (sql: string, params: unknown[] = []) =>
  (await owner.query(sql, params as never[])).rows;

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p9b-tenants-change-plan] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" VALUES ($1,$2,$3,$4)', [
    OP,
    "op@example.com",
    "hash",
    "BILLING",
  ]);
  await owner.query(
    `INSERT INTO "Plan" (id,slug,name) VALUES
     ($1,'basic','Basic'),($2,'pro','Pro'),($3,'metered','Metered')`,
    [PLAN_BASIC, PLAN_PRO, PLAN_METERED],
  );
  const metering = JSON.stringify({
    pricingVersion: 1,
    baseFee: { amount: 0, currency: "BDT" },
    billingCycle: "MONTHLY",
    metering: {
      metric: "orders_per_month",
      included: 0,
      ratePerUnit: 10,
      minimumMonthly: 500,
    },
  });
  await owner.query(
    `INSERT INTO "PlanVersion" (id,"planId",version,price,features,limits,pricing,"archivedAt","updatedAt") VALUES
     ($1,$6,1,999.00,'{a}','{}','{}',NULL,$9),
     ($2,$7,1,2499.00,'{a,b}','{"orders":100}','{}',NULL,$9),
     ($3,$7,0,1999.00,'{}','{}','{}',$9,$9),
     ($4,$8,1,0,'{}','{}',$10::jsonb,NULL,$9),
     ($5,$6,2,0,'{}','{}','{}',NULL,$9)`,
    [
      V_BASIC, V_PRO, V_ARCHIVED, V_METERED, V_FREE,
      PLAN_BASIC, PLAN_PRO, PLAN_METERED, PERIOD_START, metering,
    ],
  );
  await owner.query(
    `INSERT INTO "Coupon" (id,code,type,value,"updatedAt") VALUES
     ($1,'OWN100','PERCENT',100,$2)`,
    [COUPON100, PERIOD_START],
  );
  await owner.query(
    `INSERT INTO "AddOn" (id,slug,name,price) VALUES
     ($1,'sms','SMS',199.00),($2,'pos','POS',299.00)`,
    [ADDON1, ADDON2],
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
      applicationName: "ecomate-platform-golden-p9b-tenants-change-plan",
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe("exact money (unit)", () => {
  it("proration rounds once HALF_UP; float chain diverges (pinned)", () => {
    const floatRound2 = (v: number) =>
      Math.round((v + Number.EPSILON) * 100) / 100;
    // 4.27 x 1/2 = 2.135 exact -> 2.14; float gives 2.13.
    expect(floatRound2(4.27 * (1 / 2))).toBe(2.13);
    expect(prorationCreditText("4.27", 1, 2)).toBe("2.14");
    expect(prorationCreditText("999.00", 16, 31)).toBe("515.61");
    expect(
      changePlanCouponDiscountText({ type: "PERCENT", value: "50.00" }, "4.27"),
    ).toBe("2.14");
  });
});

describe("immediate changePlan", () => {
  it("upgrade: proration credit applies to new invoice, switch + audit in one tx", async () => {
    await seed(1);
    const r = await run(T(1), { planVersionId: V_PRO });
    expect(r.prorationCredit).toBe(515.61);
    expect(r.tenant.planVersionId).toBe(V_PRO);
    expect(r.invoice?.status).toBe("OPEN");
    expect(r.invoice?.total).toBe(2499);
    expect(r.invoice?.creditAmount).toBe(515.61);
    expect(r.invoice?.remaining).toBe(1983.39);
    expect(r.invoice?.kind).toBe("SUBSCRIPTION");
    expect(r.usageInvoice).toBeNull();
    const sub = (await q('SELECT * FROM "Subscription" WHERE id=$1', [S(1)]))[0];
    expect(sub.planVersionId).toBe(V_PRO);
    expect(sub.currentPeriodStart.toISOString()).toBe(NOW.toISOString());
    expect(sub.currentPeriodEnd.toISOString()).toBe("2027-01-16T00:00:00.000Z");
    expect(sub.entitlementsSnapshot.features).toEqual(["a", "b"]);
    const notes = await q(
      'SELECT * FROM "CreditNote" WHERE "tenantId"=$1',
      [T(1)],
    );
    expect(notes).toHaveLength(1);
    expect(notes[0].amount).toBe("515.61");
    expect(notes[0].appliedInvoiceId).toBe(r.invoice?.id);
    expect(notes[0].reason).toBe("Proration credit — plan change from Basic to Pro");
    const audits = await q(
      'SELECT * FROM "AuditLog" WHERE action=$1 AND "entityId"=$2',
      ["tenant.plan.change", T(1)],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(OP);
    expect(audits[0].after.prorationCredit).toBe(515.61);
    expect(audits[0].after.invoiceId).toBe(r.invoice?.id);
  });

  it("100% coupon: zero-total PAID invoice, redemption recorded, credit stays open", async () => {
    await seed(2);
    const r = await run(T(2), { planVersionId: V_PRO, couponCode: "own100" });
    expect(r.invoice?.total).toBe(0);
    expect(r.invoice?.status).toBe("PAID");
    expect(r.invoice?.discount?.toString()).toBe("2499");
    expect(r.invoice?.metadata).toEqual({ couponCode: "OWN100" });
    const red = await q(
      'SELECT * FROM "CouponRedemption" WHERE "tenantId"=$1',
      [T(2)],
    );
    expect(red).toHaveLength(1);
    expect(red[0].invoiceId).toBe(r.invoice?.id);
    const coupon = (await q('SELECT * FROM "Coupon" WHERE id=$1', [COUPON100]))[0];
    expect(coupon.redeemedCount).toBe(1);
    const notes = await q('SELECT * FROM "CreditNote" WHERE "tenantId"=$1', [T(2)]);
    expect(notes[0].appliedInvoiceId).toBeNull();
  });

  it("already-redeemed coupon conflicts and rolls the whole change back", async () => {
    await seed(3);
    await owner.query(
      'INSERT INTO "CouponRedemption" (id,"couponId","tenantId") VALUES ($1,$2,$3)',
      [randomUUID(), COUPON100, T(3)],
    );
    await expect(
      run(T(3), { planVersionId: V_PRO, couponCode: "OWN100" }),
    ).rejects.toThrow("already redeemed");
    const tenant = (await q('SELECT * FROM "Tenant" WHERE id=$1', [T(3)]))[0];
    expect(tenant.planVersionId).toBe(V_BASIC);
    expect(await q('SELECT * FROM "Invoice" WHERE "tenantId"=$1', [T(3)])).toHaveLength(0);
    expect(await q('SELECT * FROM "CreditNote" WHERE "tenantId"=$1', [T(3)])).toHaveLength(0);
  });

  it("open credit larger than invoice splits, excess survives, invoice PAID", async () => {
    await seed(4, { version: V_FREE });
    await owner.query(
      'INSERT INTO "CreditNote" (id,"tenantId",amount,reason,"createdAt") VALUES ($1,$2,3000,$3,$4)',
      [randomUUID(), T(4), "prepaid", PERIOD_START],
    );
    const r = await run(T(4), { planVersionId: V_PRO });
    expect(r.prorationCredit).toBe(0);
    expect(r.invoice?.status).toBe("PAID");
    expect(r.invoice?.remaining).toBe(0);
    const open = await q(
      'SELECT * FROM "CreditNote" WHERE "tenantId"=$1 AND "appliedInvoiceId" IS NULL',
      [T(4)],
    );
    expect(open).toHaveLength(1);
    expect(open[0].amount).toBe("501.00");
    expect(open[0].reason).toContain("Credit remainder from invoice");
  });

  it("trial switch + add-on selection: no invoice, confirm/drop, two audit rows", async () => {
    await seed(5, { status: "TRIAL" });
    for (const addOnId of [ADDON1, ADDON2]) {
      await owner.query(
        'INSERT INTO "SubscriptionAddOn" (id,"subscriptionId","addOnId","trialGranted") VALUES ($1,$2,$3,true)',
        [randomUUID(), S(5), addOnId],
      );
    }
    const r = await run(T(5), { planVersionId: V_PRO, keepAddOnIds: [ADDON1] });
    expect(r.invoice).toBeNull();
    expect(r.prorationCredit).toBe(0);
    expect(r.keptAddOns).toEqual([
      { id: ADDON1, name: "SMS", price: 199, currency: "BDT" },
    ]);
    expect(r.droppedAddOnIds).toEqual([ADDON2]);
    const rows = await q(
      'SELECT * FROM "SubscriptionAddOn" WHERE "subscriptionId"=$1 ORDER BY "addOnId"',
      [S(5)],
    );
    expect(rows[0].confirmedAt).not.toBeNull();
    expect(rows[0].endedAt).toBeNull();
    expect(rows[1].endedAt).not.toBeNull();
    const sub = (await q('SELECT * FROM "Subscription" WHERE id=$1', [S(5)]))[0];
    expect(sub.planVersionId).toBe(V_PRO);
    expect(sub.status).toBe("TRIAL");
    expect(sub.currentPeriodEnd.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    const audits = await q(
      'SELECT action FROM "AuditLog" WHERE "tenantId"=$1 ORDER BY "createdAt", action',
      [T(5)],
    );
    expect(audits.map((a) => a.action).sort()).toEqual([
      "tenant.addon.trial-selection",
      "tenant.plan.change",
    ]);
  });

  it("no subscription: tenant version switches only", async () => {
    await seed(6, { withSub: false, tenantVersion: V_BASIC });
    const r = await run(T(6), { planVersionId: V_PRO });
    expect(r.tenant.planVersionId).toBe(V_PRO);
    expect(r.invoice).toBeNull();
    expect(r.subscriptionId).toBeNull();
  });
});

describe("next_period", () => {
  it("schedules pending change + selection, tenant untouched, scheduled audit", async () => {
    await seed(7, { status: "TRIAL" });
    await owner.query(
      'INSERT INTO "SubscriptionAddOn" (id,"subscriptionId","addOnId","trialGranted") VALUES ($1,$2,$3,true)',
      [randomUUID(), S(7), ADDON2],
    );
    const r = await run(T(7), {
      planVersionId: V_PRO,
      effectiveAt: "next_period",
      keepAddOnIds: [],
    });
    expect(r.tenant.planVersionId).toBe(V_BASIC);
    expect(r.pendingPlanVersionId).toBe(V_PRO);
    expect(r.pendingPlanEffectiveAt?.toISOString()).toBe(
      "2027-01-01T00:00:00.000Z",
    );
    expect(r.droppedAddOnIds).toEqual([ADDON2]);
    const sub = (await q('SELECT * FROM "Subscription" WHERE id=$1', [S(7)]))[0];
    expect(sub.pendingPlanVersionId).toBe(V_PRO);
    expect(await q('SELECT * FROM "Invoice" WHERE "tenantId"=$1', [T(7)])).toHaveLength(0);
    const audits = await q(
      'SELECT * FROM "AuditLog" WHERE "tenantId"=$1',
      [T(7)],
    );
    expect(audits.map((a) => a.action).sort()).toEqual([
      "tenant.addon.trial-selection",
      "tenant.plan.change.scheduled",
    ]);
  });

  it("validation: coupon+next_period, no subscription, cancelled, archived, 404s", async () => {
    await seed(8);
    await expect(
      run(T(8), {
        planVersionId: V_PRO,
        effectiveAt: "next_period",
        couponCode: "OWN100",
      }),
    ).rejects.toThrow("must apply immediately");
    await seed(9, { withSub: false, tenantVersion: null });
    await expect(
      run(T(9), { planVersionId: V_PRO, effectiveAt: "next_period" }),
    ).rejects.toThrow("no subscription to schedule");
    await seed(10, { status: "CANCELLED" });
    await expect(
      run(T(10), { planVersionId: V_PRO, effectiveAt: "next_period" }),
    ).rejects.toThrow("subscription is cancelled");
    await expect(run(T(8), { planVersionId: V_ARCHIVED })).rejects.toThrow(
      "plan version is archived",
    );
    await expect(run(T(99), { planVersionId: V_PRO })).rejects.toThrow(
      "Tenant not found",
    );
    await expect(
      run(T(8), { planVersionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9" }),
    ).rejects.toThrow("Plan version not found");
  });
});

describe("metered close-out", () => {
  it("prepared close-out mints standalone METERED usage invoice", async () => {
    await seed(11, { version: V_METERED });
    const r = await run(T(11), {
      planVersionId: V_PRO,
      closeOut: {
        lines: [{ description: "Metered usage", quantity: 1, unitPrice: 300 }],
        total: 300,
        trace: { usage: { orders_per_month: 20 } },
      },
      closeOutFor: {
        subscriptionId: S(11),
        planVersionId: V_METERED,
        currentPeriodStart: new Date(PERIOD_START + "Z"),
        currentPeriodEnd: new Date(PERIOD_END + "Z"),
      },
    });
    expect(r.usageInvoice?.kind).toBe("METERED");
    expect(r.usageInvoice?.subscriptionId).toBeNull();
    expect(r.usageInvoice?.total).toBe(300);
    expect(r.usageInvoice?.notes).toBe(
      "Metered close-out — plan change from Metered to Pro",
    );
    expect(r.invoice?.kind).toBe("SUBSCRIPTION");
  });

  it("unprepared close-out fails closed, nothing written", async () => {
    await seed(12, { version: V_METERED });
    await expect(
      run(T(12), { planVersionId: V_PRO, closeOut: undefined }),
    ).rejects.toThrow("must be prepared");
    const tenant = (await q('SELECT * FROM "Tenant" WHERE id=$1', [T(12)]))[0];
    expect(tenant.planVersionId).toBe(V_METERED);
    expect(await q('SELECT * FROM "Invoice" WHERE "tenantId"=$1', [T(12)])).toHaveLength(0);
  });

  it("stale close-out snapshot conflicts", async () => {
    await seed(13, { version: V_METERED });
    await expect(
      run(T(13), {
        planVersionId: V_PRO,
        closeOut: {
          lines: [{ description: "x", quantity: 1, unitPrice: 10 }],
          total: 10,
          trace: {},
        },
        closeOutFor: {
          subscriptionId: S(13),
          planVersionId: V_BASIC,
          currentPeriodStart: new Date(PERIOD_START + "Z"),
          currentPeriodEnd: new Date(PERIOD_END + "Z"),
        },
      }),
    ).rejects.toThrow("changed while the plan change was being prepared");
  });
});

describe("concurrency + D1", () => {
  it("lock snapshot drift conflicts instead of double-crediting", async () => {
    await seed(14);
    await owner.query("BEGIN");
    await owner.query(
      'SELECT id FROM "Subscription" WHERE id=$1 FOR UPDATE',
      [S(14)],
    );
    const pending = run(T(14), { planVersionId: V_PRO });
    // Let changePlanRow read + block on the row lock, then move
    // the subscription under it (the concurrent winner).
    await new Promise((resolve) => setTimeout(resolve, 500));
    await owner.query(
      'UPDATE "Subscription" SET "planVersionId"=$1 WHERE id=$2',
      [V_PRO, S(14)],
    );
    await owner.query("COMMIT");
    await expect(pending).rejects.toThrow(
      "changed while the plan change was being prepared",
    );
    expect(await q('SELECT * FROM "Invoice" WHERE "tenantId"=$1', [T(14)])).toHaveLength(0);
    expect(await q('SELECT * FROM "CreditNote" WHERE "tenantId"=$1', [T(14)])).toHaveLength(0);
  });

  it("D1: audit insert failure rolls back the whole change", async () => {
    await seed(15);
    await expect(
      db.withPlatform(
        mintOperatorContext({
          operatorId: OP,
          role: "BILLING" as never,
          purpose: MONEY_PURPOSE,
          operationClass: "money",
        }),
        (tx) =>
          changePlanRow(
            tx,
            T(15),
            {
              planVersionId: V_PRO,
              couponsAvailable: true,
              tax: { ratePercent: 0, inclusive: false },
              closeOut: null,
              now: NOW,
            },
            { id: OP, role: "BILLING" },
          ),
        {
          audit: {
            action: "tenant.plan.change",
            entity: "Tenant",
            entityId: T(15),
            // FK violation on AuditLog.tenantId: facade insert fails.
            tenantId: T(98),
          },
        },
      ),
    ).rejects.toThrow();
    const tenant = (await q('SELECT * FROM "Tenant" WHERE id=$1', [T(15)]))[0];
    expect(tenant.planVersionId).toBe(V_BASIC);
    expect(await q('SELECT * FROM "Invoice" WHERE "tenantId"=$1', [T(15)])).toHaveLength(0);
  });
});
