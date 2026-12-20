/**
 * Golden equivalence, platform P8-C pricing attach/purchase/
 * ceiling/margin (pricing.money closure, flag OFF). Real
 * embedded PostgreSQL, no mocks: row legs run inside
 * PlatformDatabaseService.withPlatform as platform_app with the
 * exact audit descriptors the services pass, proving attach-
 * immediate claim+prorated mint whole-op rollback, purchase
 * create + open-credit settle/split + effect claim/apply,
 * ceiling read/write legs (advisory-locked mid-cycle once-per-
 * period), margin/max-held/resolve/emails-sent read legs with
 * sentinel no-audit rollback, D1 audit fail-closed, and exact
 * bignumber rounding-once (divergence pinned: 10.95 x 7/30 =
 * 2.555 -> 2.56 exact, float round2 gave 2.55).
 */
process.env.TZ = "UTC";

import { Client } from "pg";
import {
  PlatformDatabaseService,
  mintOperatorContext,
} from "../../src/database";
import { bootGoldenDb } from "./embedded-pg";
import {
  advisoryXactLockRow,
  applyOneTimePurchaseEffectRow,
  ceilingSubscriptionRow,
  claimSubscriptionAddOn,
  emailsSentInWindowRow,
  existingMidCycleInvoiceRow,
  insertPurchaseRow,
  lastNonMidCycleInvoiceTotalRow,
  latestHeldRow,
  linkPurchaseInvoiceRow,
  marginTenantRows,
  maxHeldForBillingRow,
  maxHeldInPeriodRow,
  mintInvoiceRow,
  proratedFeeText,
  pricingMoneyTextFromNumber,
  purchaseTenantGuard,
  resolveSubscriptionPricingRow,
  runPricingMoneySystem,
  snapshotScanRows,
  subscriptionAddOnByKey,
  superadminEmailsRow,
  usageDailyWindowRows,
  usageTrendRows,
} from "../../src/pricing/pricing.money.drizzle";

const OP = "11111111-1111-4111-8111-111111111111";
const T1 = "22222222-2222-4222-8222-222222222222";
const T2 = "33333333-3333-4333-8333-333333333333";
const PLAN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PV = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SUB1 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SUB2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ADDON = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const ADDON2 = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const OLD = "2026-12-01T00:00:00.000";
const NOW = new Date("2026-12-17T00:00:00.000Z");

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION','PROVISIONING','TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','DELETED');
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL','ACTIVE','PAST_DUE','PAYMENT_PENDING','SUSPENDED','CANCELLED','EXPIRED');
CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY','YEARLY','CUSTOM','ONE_TIME');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TYPE "PurchaseType" AS ENUM ('SETUP_FEE','LIMIT_INCREASE','RATE_TIER','FEATURE_UNLOCK');
CREATE TYPE "PurchaseStatus" AS ENUM ('PENDING','PAID','APPLIED','CANCELLED');
CREATE TYPE "PlatformUserRole" AS ENUM ('SUPERADMIN','BILLING','SUPPORT','READONLY');
CREATE TYPE "PlatformUserStatus" AS ENUM ('ACTIVE','DISABLED');
CREATE TYPE "EmailLedgerKind" AS ENUM ('GRANT','SEND','EXPIRE','ADJUSTMENT');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL, "name" TEXT NOT NULL DEFAULT '',
  "role" "PlatformUserRole" NOT NULL DEFAULT 'READONLY',
  "status" "PlatformUserStatus" NOT NULL DEFAULT 'ACTIVE'
);
CREATE TABLE "Tenant" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "status" "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "ownerEmail" TEXT NOT NULL, "planVersionId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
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
CREATE TABLE "Plan" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL
);
CREATE TABLE "PlanVersion" (
  "id" TEXT NOT NULL PRIMARY KEY, "planId" TEXT NOT NULL REFERENCES "Plan"("id"),
  "version" INTEGER NOT NULL DEFAULT 1,
  "price" DECIMAL(12,2) NOT NULL, "currency" TEXT NOT NULL DEFAULT 'BDT',
  "interval" "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, "features" TEXT[] NOT NULL DEFAULT '{}',
  "limits" JSONB NOT NULL DEFAULT '{}', "pricing" JSONB NOT NULL DEFAULT '{}',
  "graceDays" INTEGER NOT NULL DEFAULT 7
);
CREATE TABLE "Subscription" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL UNIQUE REFERENCES "Tenant"("id"),
  "planVersionId" TEXT NOT NULL REFERENCES "PlanVersion"("id"),
  "status" "SubscriptionStatus" NOT NULL DEFAULT 'ACTIVE',
  "currentPeriodStart" TIMESTAMP(3) NOT NULL,
  "currentPeriodEnd" TIMESTAMP(3) NOT NULL,
  "entitlementsSnapshot" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "AddOn" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "price" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "interval" "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, "features" TEXT[] NOT NULL DEFAULT '{}',
  "limits" JSONB NOT NULL DEFAULT '{}',
  "isActive" BOOLEAN NOT NULL DEFAULT true, "metering" JSONB
);
CREATE TABLE "SubscriptionAddOn" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "subscriptionId" TEXT NOT NULL REFERENCES "Subscription"("id"),
  "addOnId" TEXT NOT NULL REFERENCES "AddOn"("id"),
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "endedAt" TIMESTAMP(3),
  "trialGranted" BOOLEAN NOT NULL DEFAULT false,
  "quantity" INTEGER NOT NULL DEFAULT 1, "confirmedAt" TIMESTAMP(3),
  UNIQUE ("subscriptionId", "addOnId")
);
CREATE TABLE "Invoice" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "subscriptionId" TEXT, "number" TEXT NOT NULL UNIQUE,
  "status" "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
  "subtotal" DECIMAL(12,2) NOT NULL,
  "discount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "tax" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "total" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "dueAt" TIMESTAMP(3) NOT NULL, "paidAt" TIMESTAMP(3),
  "periodStart" TIMESTAMP(3), "periodEnd" TIMESTAMP(3),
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
CREATE TABLE "Payment" (
  "id" TEXT NOT NULL PRIMARY KEY, "invoiceId" TEXT NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL
);
CREATE TABLE "CreditNote" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "amount" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "reason" TEXT NOT NULL, "appliedInvoiceId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "TenantPurchase" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "subscriptionId" TEXT, "type" "PurchaseType" NOT NULL,
  "feeKey" TEXT NOT NULL, "label" TEXT NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT', "effect" JSONB NOT NULL,
  "status" "PurchaseStatus" NOT NULL DEFAULT 'PENDING',
  "invoiceId" TEXT UNIQUE, "createdBy" TEXT, "appliedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "TenantLimitOverride" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "key" TEXT NOT NULL, "value" INTEGER NOT NULL, "note" TEXT,
  "createdBy" TEXT, "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("tenantId", "key")
);
CREATE TABLE "TenantPricingOverride" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "key" TEXT NOT NULL, "value" DECIMAL(12,4) NOT NULL, "note" TEXT,
  "createdBy" TEXT, "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("tenantId", "key")
);
CREATE TABLE "HeldLimitSnapshot" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "date" DATE NOT NULL, "limitKey" TEXT NOT NULL, "held" INTEGER NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("tenantId", "date", "limitKey")
);
CREATE TABLE "UsageDaily" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "date" DATE NOT NULL, "metric" TEXT NOT NULL,
  "value" DECIMAL(18,4) NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("tenantId", "date", "metric")
);
CREATE TABLE "PlatformSetting" (
  "key" TEXT NOT NULL PRIMARY KEY, "value" JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "PostpaidGrant" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "metric" TEXT NOT NULL, "revokedAt" TIMESTAMP(3),
  UNIQUE ("tenantId", "metric")
);
CREATE TABLE "EmailBalanceLedger" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "kind" "EmailLedgerKind" NOT NULL, "delta" INTEGER NOT NULL,
  "balanceAfter" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT ON "PlatformUser", "Tenant", "Plan", "PlanVersion",
  "Subscription", "AddOn", "PlatformSetting", "PostpaidGrant",
  "EmailBalanceLedger", "UsageDaily", "HeldLimitSnapshot",
  "TenantPricingOverride" TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "SubscriptionAddOn", "Invoice", "InvoiceLine", "CreditNote",
  "TenantPurchase", "TenantLimitOverride" TO platform_app;
GRANT SELECT, INSERT, UPDATE ON "Subscription", "TenantPricingOverride"
  TO platform_app;
GRANT SELECT ON "Payment" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden;
let db;
let owner;

const deps = () => ({ platformDb: db, closureFlags: undefined });
const opMoney = (fn, audit) =>
  db.withPlatform(
    mintOperatorContext({
      operatorId: OP,
      role: "BILLING",
      purpose: "pricing.money",
      operationClass: "money",
    }),
    fn,
    { audit },
  );
const sysRead = (job, fn) => runPricingMoneySystem(deps(), job, null, fn);
const sysWrite = (job, audit, fn) =>
  runPricingMoneySystem(deps(), job, audit, fn);

async function scalar(sql, params = []) {
  const r = await owner.query(sql, params);
  return r.rows[0];
}
async function auditCount(action, tenantId) {
  const r = await scalar(
    'SELECT count(*)::text AS c FROM "AuditLog" WHERE action = $1 AND "tenantId" = $2',
    [action, tenantId],
  );
  return Number(r.c);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p8c-pricing-money] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    'INSERT INTO "PlatformUser" (id,email,"passwordHash",role,status) VALUES ($1,$2,$3,$4,$5),($6,$7,$3,$8,$5)',
    [OP, "op@example.com", "hash", "BILLING", "ACTIVE",
     "99999999-9999-4999-8999-999999999999", "admin@example.com", "SUPERADMIN"],
  );
  await owner.query('INSERT INTO "Plan" VALUES ($1,$2,$3)', [PLAN, "growth", "Growth"]);
  await owner.query(
    'INSERT INTO "PlanVersion" (id,"planId",price,features,limits,pricing) VALUES ($1,$2,$3,$4,$5,$6)',
    [PV, PLAN, "999.00", ["orders", "inbox"], JSON.stringify({ staff: 5 }),
     JSON.stringify({
       baseFee: { amount: 999, currency: "BDT" },
       metering: { metric: "orders_per_month", included: 330, ratePerUnit: 3 },
       pricedLimits: [{ limitKey: "staff", included: 5, unitPrice: 100 }],
       oneTimeFees: [{
         key: "extra-staff", label: "Extra staff", amount: 500,
         effect: { type: "limit_increase", limits: { staff: 2, branches: 1 } },
       }],
     })],
  );
  for (const [id, slug, sub] of [[T1, "t1", SUB1], [T2, "t2", SUB2]]) {
    await owner.query(
      'INSERT INTO "Tenant" (id,slug,name,"ownerEmail","planVersionId") VALUES ($1,$2,$3,$4,$5)',
      [id, slug, slug.toUpperCase(), "owner@example.com", PV],
    );
    await owner.query(
      'INSERT INTO "Subscription" (id,"tenantId","planVersionId",status,"currentPeriodStart","currentPeriodEnd","entitlementsSnapshot") VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [sub, id, PV, "ACTIVE", "2026-12-01T00:00:00.000",
       "2026-12-31T00:00:00.000", JSON.stringify({ features: ["orders"] })],
    );
  }
  await owner.query(
    'INSERT INTO "AddOn" (id,slug,name,price,features) VALUES ($1,$2,$3,$4,$5),($6,$7,$8,$9,$10)',
    [ADDON, "pos", "POS", "10.95", ["pos"], ADDON2, "inbox-pack", "Inbox Pack", "300.00", ["inbox"]],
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
      applicationName: "ecomate-platform-golden-p8c-pricing-money",
    },
  });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe("exact money (unit)", () => {
  it("prorated fee rounds once HALF_UP; float divergence pinned", () => {
    const floatRound2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
    expect(floatRound2(10.95 * (7 / 30))).toBe(2.55);
    expect(proratedFeeText("10.95", 7, 30)).toBe("2.56");
    expect(proratedFeeText("10.95", 45, 30)).toBe("10.95");
    expect(pricingMoneyTextFromNumber(2.135)).toBe("2.14");
  });
});

describe("attach-immediate whole-op", () => {
  const attachTx = (tenantId, subId) =>
    opMoney(
      async (tx) => {
        const existing = await subscriptionAddOnByKey(tx, subId, ADDON);
        const row = await claimSubscriptionAddOn(
          tx, existing, subId, ADDON, NOW, NOW,
        );
        if (!row) throw new Error("already attached");
        const invoice = await mintInvoiceRow(tx, {
          tenantId,
          lines: [{
            description: "POS add-on — prorated (7 of 30 days remaining)",
            quantity: 1,
            unitPriceText: proratedFeeText("10.95", 7, 30),
          }],
          kind: "MANUAL",
          metadata: { addOnId: ADDON, attachProration: true, oneTime: false },
          notes: "Add-on POS attached mid-period",
          now: NOW,
        });
        return { row, invoice };
      },
      ({ row, invoice }) => ({
        tenantId,
        action: "tenant.addon.attach",
        entity: "SubscriptionAddOn",
        entityId: row.id,
        after: { addOnId: ADDON, invoiceId: invoice.id },
      }),
    );

  it("claim + prorated mint + audit commit together; concurrent claim loses, one invoice", async () => {
    const results = await Promise.allSettled([
      attachTx(T1, SUB1),
      attachTx(T1, SUB1),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    expect(ok).toHaveLength(1);
    expect(String(ok[0].value.invoice.total)).toBe("2.56");
    expect(ok[0].value.invoice.kind).toBe("MANUAL");
    expect(ok[0].value.invoice.subscriptionId).toBeNull();
    const inv = await scalar(
      'SELECT count(*)::text AS c FROM "Invoice" WHERE "tenantId" = $1 AND kind = $2',
      [T1, "MANUAL"],
    );
    expect(Number(inv.c)).toBe(1);
    expect(await auditCount("tenant.addon.attach", T1)).toBe(1);
  });

  it("mint failure rolls the claim back (no row, no invoice, no audit)", async () => {
    await expect(
      opMoney(
        async (tx) => {
          const row = await claimSubscriptionAddOn(
            tx, null, SUB2, ADDON, NOW, NOW,
          );
          expect(row).not.toBeNull();
          await mintInvoiceRow(tx, {
            tenantId: T2,
            lines: [{ description: "x", quantity: 1, unitPriceText: "-1.00" }],
            kind: "MANUAL",
            metadata: {},
            notes: null,
            now: NOW,
          });
          return row;
        },
        (row) => ({
          tenantId: T2,
          action: "tenant.addon.attach",
          entity: "SubscriptionAddOn",
          entityId: row.id,
          after: { addOnId: ADDON },
        }),
      ),
    ).rejects.toThrow("Line prices cannot be negative");
    const rows = await scalar(
      'SELECT count(*)::text AS c FROM "SubscriptionAddOn" WHERE "subscriptionId" = $1',
      [SUB2],
    );
    expect(Number(rows.c)).toBe(0);
    expect(await auditCount("tenant.addon.attach", T2)).toBe(0);
  });
});

describe("purchase create whole-op + effect apply", () => {
  const purchaseTx = (tenantId, effect, type, amountText) =>
    opMoney(
      async (tx) => {
        const tenant = await purchaseTenantGuard(tx, tenantId);
        const purchase = await insertPurchaseRow(tx, {
          tenantId,
          subscriptionId: tenant.subscriptionId,
          type,
          feeKey: "extra-staff",
          label: "Extra staff",
          amountText,
          effect,
          createdBy: OP,
          now: NOW,
        });
        const invoice = await mintInvoiceRow(tx, {
          tenantId,
          subscriptionId: tenant.subscriptionId,
          lines: [{
            description: "One-time purchase — Extra staff",
            quantity: 1,
            unitPriceText: amountText,
          }],
          kind: "ONE_TIME",
          metadata: { purchaseId: purchase.id, feeKey: "extra-staff" },
          notes: "One-time purchase Extra staff (extra-staff)",
          now: NOW,
        });
        const linked = await linkPurchaseInvoiceRow(
          tx, purchase.id, invoice.id, NOW,
        );
        let applied = null;
        if (invoice.status === "PAID") {
          applied = await applyOneTimePurchaseEffectRow(tx, invoice.id, NOW);
          if (applied) linked.status = "APPLIED";
        }
        return { purchase, invoice, linked, applied };
      },
      ({ purchase, invoice, applied }) => ({
        tenantId,
        action: "tenant.purchase.create",
        entity: "TenantPurchase",
        entityId: purchase.id,
        after: {
          feeKey: "extra-staff", label: "Extra staff", amount: 500,
          type, invoiceId: invoice.id,
          purchaseApplied: applied
            ? { id: applied.id, type: applied.type }
            : null,
        },
      }),
    );

  it("no credit: PENDING purchase linked to OPEN ONE_TIME invoice", async () => {
    const r = await purchaseTx(
      T2, { type: "limit_increase", limits: { staff: 2 } },
      "LIMIT_INCREASE", "500.00",
    );
    expect(r.invoice.status).toBe("OPEN");
    expect(r.linked.status).toBe("PENDING");
    expect(r.linked.invoiceId).toBe(r.invoice.id);
    expect(r.applied).toBeNull();
    expect(await auditCount("tenant.purchase.create", T2)).toBe(1);
  });

  it("open credit settles PAID with split excess; limit effect applied, unlimited skipped", async () => {
    await owner.query(
      'INSERT INTO "CreditNote" (id,"tenantId",amount,reason,"createdAt") VALUES ($1,$2,$3,$4,$5)',
      ["12121212-1212-4121-8121-121212121212", T1, "700.00", "goodwill", OLD],
    );
    const r = await purchaseTx(
      T1, { type: "limit_increase", limits: { staff: 2, branches: 1 } },
      "LIMIT_INCREASE", "500.00",
    );
    expect(r.invoice.status).toBe("PAID");
    expect(r.invoice.remaining).toBe(0);
    expect(r.linked.status).toBe("APPLIED");
    expect(r.applied.skippedLimits).toEqual(["branches"]);
    const override = await scalar(
      'SELECT value, note FROM "TenantLimitOverride" WHERE "tenantId" = $1 AND key = $2',
      [T1, "staff"],
    );
    expect(override.value).toBe(7);
    expect(override.note).toBe("one-time purchase extra-staff");
    const excess = await scalar(
      'SELECT amount::text AS amount, reason FROM "CreditNote" WHERE "tenantId" = $1 AND "appliedInvoiceId" IS NULL',
      [T1],
    );
    expect(excess.amount).toBe("200.00");
    expect(excess.reason).toContain("Credit remainder from invoice");
    // Idempotent: second apply is a no-op claim loss.
    const again = await sysRead("p8c-reapply", (tx) =>
      applyOneTimePurchaseEffectRow(tx, r.invoice.id, NOW),
    ).catch((e) => e);
    // Read leg rolls back; claim already APPLIED -> null either way.
    expect(again).toBeNull();
  });

  it("rate-tier + feature-unlock effects upsert/merge exactly once", async () => {
    await owner.query(
      'INSERT INTO "CreditNote" (id,"tenantId",amount,reason,"createdAt") VALUES ($1,$2,$3,$4,$5)',
      ["34343434-3434-4343-8343-343434343434", T2, "1000.00", "goodwill", OLD],
    );
    const rate = await purchaseTx(
      T2, { type: "rate_tier", perOrderRate: 1.5 }, "RATE_TIER", "100.00",
    );
    expect(rate.linked.status).toBe("APPLIED");
    const unlock = await purchaseTx(
      T2, { type: "feature_unlock", features: ["pos", "orders"] },
      "FEATURE_UNLOCK", "100.00",
    );
    expect(unlock.linked.status).toBe("APPLIED");
    const override = await scalar(
      'SELECT value::text AS value FROM "TenantPricingOverride" WHERE "tenantId" = $1 AND key = $2',
      [T2, "per_order_rate"],
    );
    expect(override.value).toBe("1.5000");
    const sub = await scalar(
      'SELECT "entitlementsSnapshot" AS snap FROM "Subscription" WHERE id = $1',
      [SUB2],
    );
    expect(sub.snap.features).toEqual(["orders", "pos"]);
  });

  it("D1 audit failure rolls the whole purchase back (fail-closed)", async () => {
    await expect(
      opMoney(
        async (tx) => {
          const purchase = await insertPurchaseRow(tx, {
            tenantId: T2, subscriptionId: SUB2, type: "SETUP_FEE",
            feeKey: "setup", label: "Setup", amountText: "10.00",
            effect: { type: "setup" }, createdBy: OP, now: NOW,
          });
          return purchase;
        },
        (purchase) => ({
          tenantId: "00000000-0000-4000-8000-000000000001",
          action: "tenant.purchase.create",
          entity: "TenantPurchase",
          entityId: purchase.id,
          after: {},
        }),
      ),
    ).rejects.toThrow();
    const rows = await scalar(
      'SELECT count(*)::text AS c FROM "TenantPurchase" WHERE "feeKey" = $1',
      ["setup"],
    );
    expect(Number(rows.c)).toBe(0);
  });
});

describe("ceiling legs", () => {
  it("subscription + resolve shaping (trial exclusion, quantity, included, override wins)", async () => {
    // POS row on SUB1 already exists from the attach test.
    await owner.query(
      'INSERT INTO "SubscriptionAddOn" (id,"subscriptionId","addOnId","startedAt","trialGranted",quantity,"confirmedAt") VALUES ($1,$2,$3,$4,true,2,NULL)',
      ["56565656-5656-4565-8565-565656565656", SUB1, ADDON2, OLD],
    );
    await owner.query(
      'INSERT INTO "TenantPricingOverride" (id,"tenantId",key,value) VALUES ($1,$2,$3,$4) ON CONFLICT ("tenantId",key) DO UPDATE SET value = EXCLUDED.value',
      ["90909090-9090-4909-8909-909090909090", T1, "per_order_rate", "2.2500"],
    );
    const leg = await sysRead("ceiling-check", async (tx) => {
      const subscription = await ceilingSubscriptionRow(tx, T1);
      const resolved = await resolveSubscriptionPricingRow(
        tx, subscription.id, subscription.planVersion, NOW,
      );
      return { subscription, resolved };
    });
    expect(leg.subscription.tenant.slug).toBe("t1");
    expect(leg.subscription.planVersion.planName).toBe("Growth");
    // Trial-granted unconfirmed Inbox Pack excluded; POS included.
    expect(leg.resolved.addOns.map((a) => a.name)).toEqual(["POS"]);
    expect(leg.resolved.pricing.metering.ratePerUnit).toBe(2.25);
    const emails = await sysRead("ceiling-check", (tx) =>
      superadminEmailsRow(tx),
    );
    expect(emails).toEqual(["admin@example.com"]);
  });

  it("run-rate anchor excludes mid-cycle; advisory lock mints once per period", async () => {
    await owner.query(
      'INSERT INTO "Invoice" (id,"tenantId","subscriptionId",number,status,subtotal,total,"dueAt",kind,metadata,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10,$10),($11,$2,$3,$12,$5,$13,$13,$7,$14,$15,$16,$16)',
      ["a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1", T1, SUB1, "INV-2611-9001",
       "PAID", "999.00", OLD, "SUBSCRIPTION", "{}", "2026-12-18T00:00:00.000",
       "b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2", "INV-2612-9001", "5000.00",
       "METERED", JSON.stringify({ midCycle: true }), "2026-12-19T00:00:00.000"],
    );
    const anchor = await sysRead("ceiling-check", (tx) =>
      lastNonMidCycleInvoiceTotalRow(tx, SUB1),
    );
    expect(anchor).toBe("999.00");
    const periodStart = new Date("2026-12-01T00:00:00.000Z");
    const mintOnce = () =>
      sysWrite(
        "ceiling-check",
        ({ created, skipped }) => ({
          tenantId: T1,
          action: "billing.ceiling.soft-breach",
          entity: "Subscription",
          entityId: SUB1,
          after: { created: created?.id ?? null, skipped },
        }),
        async (tx) => {
          await advisoryXactLockRow(
            tx, `ceiling-mid-cycle:${SUB1}:${periodStart.toISOString()}`,
          );
          const existing = await existingMidCycleInvoiceRow(
            tx, SUB1, periodStart,
          );
          if (existing) return { created: null, skipped: true };
          const created = await mintInvoiceRow(tx, {
            tenantId: T1,
            subscriptionId: SUB1,
            lines: [{ description: "metered", quantity: 1, unitPriceText: "2500.00" }],
            kind: "METERED",
            metadata: { midCycle: true, ceilingState: "soft" },
            periodStart,
            periodEnd: new Date("2026-12-31T00:00:00.000Z"),
            notes: "Mid-cycle invoice — soft financial ceiling reached (E4).",
            now: NOW,
          });
          return { created, skipped: false };
        },
      );
    // Existing mid-cycle row has no periodStart, so the guard
    // does not see it; concurrent legs mint exactly one.
    const [a, b] = await Promise.all([mintOnce(), mintOnce()]);
    expect([a, b].filter((r) => r.created)).toHaveLength(1);
    expect([a, b].filter((r) => r.skipped)).toHaveLength(1);
    expect(await auditCount("billing.ceiling.soft-breach", T1)).toBe(2);
  });
});

describe("margin / max-held / emails-sent read legs (no audit)", () => {
  it("max-held max/latest/fallback + snapshot scan", async () => {
    await owner.query(
      'INSERT INTO "HeldLimitSnapshot" (id,"tenantId",date,"limitKey",held) VALUES ($1,$2,$3,$4,$5),($6,$2,$7,$4,$8),($9,$2,$10,$4,$11)',
      ["c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3", T1, "2026-12-02", "staff", 6,
       "d4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4", "2026-12-05", 9,
       "e5e5e5e5-e5e5-4e5e-8e5e-e5e5e5e5e5e5", "2026-11-20", 4],
    );
    const before = await scalar('SELECT count(*)::text AS c FROM "AuditLog"');
    const leg = await sysRead("max-held-read", async (tx) => ({
      max: await maxHeldInPeriodRow(tx, T1, "staff", "2026-12-01", "2026-12-31"),
      latest: await latestHeldRow(tx, T1, "staff", "2026-12-31"),
      fallback: await maxHeldForBillingRow(tx, T1, "staff", "2027-01-01", "2027-01-31"),
      none: await maxHeldForBillingRow(tx, T2, "staff", "2026-12-01", "2026-12-31"),
      scan: await snapshotScanRows(tx),
    }));
    expect(leg.max).toBe(9);
    expect(leg.latest).toBe(9);
    expect(leg.fallback).toBe(9);
    expect(leg.none).toBeNull();
    expect(leg.scan.map((r) => r.slug)).toEqual(["t1", "t2"]);
    const after = await scalar('SELECT count(*)::text AS c FROM "AuditLog"');
    expect(after.c).toBe(before.c);
  });

  it("margin tenants/usage/trend shapes; deleted+system excluded", async () => {
    await owner.query(
      'INSERT INTO "Tenant" (id,slug,name,status,"isSystem","ownerEmail") VALUES ($1,$2,$3,$4,false,$5),($6,$7,$8,$9,true,$5)',
      ["f6f6f6f6-f6f6-4f6f-8f6f-f6f6f6f6f6f6", "gone", "Gone", "DELETED",
       "owner@example.com", "17171717-1717-4171-8171-171717171717",
       "sys", "System", "ACTIVE"],
    );
    await owner.query(
      'INSERT INTO "UsageDaily" (id,"tenantId",date,metric,value) VALUES ($1,$2,$3,$4,$5),($6,$2,$7,$4,$8),($9,$2,$10,$11,$12)',
      ["28282828-2828-4282-8282-282828282828", T1, "2026-12-01",
       "orders_per_month", "100.0000",
       "39393939-3939-4393-8393-393939393939", "2026-12-15", "450.0000",
       "40404040-4040-4404-8404-404040404040", "2026-12-15",
       "emails_sent_saas", "12.0000"],
    );
    const leg = await sysRead("margin-fleet-read", async (tx) => {
      const tenants = await marginTenantRows(tx);
      const usage = await usageDailyWindowRows(
        tx, tenants.map((t) => t.id), new Date("2026-11-17T00:00:00.000Z"),
      );
      const trend = await usageTrendRows(
        tx, T1, new Date("2026-11-17T00:00:00.000Z"),
      );
      return { tenants, usage, trend };
    });
    expect(leg.tenants.map((t) => t.slug)).toEqual(["t1", "t2"]);
    expect(leg.tenants[0].subscriptionPlanVersion.planName).toBe("Growth");
    expect(leg.usage).toHaveLength(3);
    expect(leg.trend).toEqual([
      { date: "2026-12-01", valueText: "100.0000" },
      { date: "2026-12-15", valueText: "450.0000" },
    ]);
  });

  it("emails-sent count respects [from, to) window", async () => {
    await owner.query(
      'INSERT INTO "EmailBalanceLedger" (id,"tenantId",kind,delta,"balanceAfter","createdAt") VALUES ($1,$2,$3,-1,0,$4),($5,$2,$3,-1,0,$6),($7,$2,$8,5,5,$4)',
      ["51515151-5151-4515-8515-515151515151", T1, "SEND", "2026-12-05T00:00:00.000",
       "62626262-6262-4626-8626-626262626262", "2026-12-31T00:00:00.000",
       "73737373-7373-4737-8737-737373737373", "GRANT"],
    );
    const count = await sysRead("fetch-period-usage", (tx) =>
      emailsSentInWindowRow(
        tx, T1,
        new Date("2026-12-01T00:00:00.000Z"),
        new Date("2026-12-31T00:00:00.000Z"),
      ),
    );
    expect(count).toBe(1);
  });
});
