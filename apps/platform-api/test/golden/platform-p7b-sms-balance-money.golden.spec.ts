/**
 * Golden equivalence, platform P7-B sms-balance money
 * (sms-balance.money closure). Real embedded PostgreSQL, no
 * mocks: row closures run inside
 * PlatformDatabaseService.withPlatform as platform_app with the
 * audit descriptors SmsBalanceService passes, proving D1
 * audit-in-tx fail-closed, FEFO drain + idempotency,
 * concurrent consume/grant/credit exactly-once, refund
 * restore, top-up invoice/credit/settle/credit leg, adjust,
 * expire/reconcile gated sweeps and availability reads.
 *
 * Lives in src/sms-balance/ for the disjoint P7-B batch;
 * COORDINATOR: move to
 * test/golden/platform-p7b-sms-balance-money.golden.spec.ts at
 * registration (adjust ../../test/golden imports to ./, drop
 * @ts-nocheck). Purpose 'sms-balance.money' is not registered
 * yet (shared context.ts/registry/env are coordinator-owned),
 * so this golden mints already-registered stand-ins:
 * 'leads.write' for money (roles SUPERADMIN/BILLING/SUPPORT;
 * sms-balance.money must be SUPERADMIN/BILLING only) and
 * 'leads.export' for the read legs. Switch MONEY_PURPOSE /
 * READ_PURPOSE at integration and add the SUPPORT-denied
 * assertion then.
 */
process.env.TZ = "UTC";

import { Client } from "pg";
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
} from "../../src/database";
import { bootGoldenDb } from "./embedded-pg";
import {
  SmsMoneyNoOpError,
  adjustSmsBalanceRow,
  consumeSmsRow,
  createSmsTopUpRow,
  creditTopUpRow,
  expireSmsLotsScanRow,
  expireSmsTenantLotsRow,
  grantFreeAllowanceRow,
  reconcileSmsScanRow,
  reconcileSmsTenantRow,
  refundConsumeRow,
  smsAvailabilityRow,
  smsTopUpAmountText,
  spendableSmsBalanceRow,
} from "../../src/sms-balance/sms-balance.money.drizzle";
import { DEFAULT_SAAS_SMS } from "../../src/sms-balance/sms-balance.utils";

const MONEY_PURPOSE = "sms-balance.money";
const READ_PURPOSE = "sms-balance.money";
const OP = "11111111-1111-4111-8111-111111111111";
const T1 = "22222222-2222-4222-8222-222222222222";
const T2 = "33333333-3333-4333-8333-333333333333";
const T3 = "44444444-4444-4444-8444-444444444444";
const T4 = "55555555-5555-4555-8555-555555555555";
const T5 = "66666666-6666-4666-8666-666666666666";
const OLD = "2026-12-01T00:00:00.000";
const SETTINGS = {
  ...DEFAULT_SAAS_SMS,
  pricePerUnit: 0.5,
  freeAllowance: 10,
  lowBalanceThreshold: 10,
};

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TYPE "SmsLotSource" AS ENUM ('FREE_GRANT','TOPUP','ADJUSTMENT');
CREATE TYPE "SmsLedgerKind" AS ENUM ('GRANT','SEND','EXPIRE','ADJUSTMENT');
CREATE TYPE "SmsTopUpStatus" AS ENUM ('PENDING','PAID','VOID');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL, "role" TEXT NOT NULL
);
CREATE TABLE "Tenant" (
  "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "ownerEmail" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "currentPeriodEnd" TIMESTAMP(3)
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
CREATE TABLE "PlatformSetting" (
  "key" TEXT NOT NULL PRIMARY KEY, "value" JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Invoice" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "subscriptionId" TEXT,
  "number" TEXT NOT NULL UNIQUE,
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
CREATE TABLE "TenantSmsAccount" (
  "tenantId" TEXT NOT NULL PRIMARY KEY REFERENCES "Tenant"("id"),
  "balanceCached" INTEGER NOT NULL DEFAULT 0,
  "freeGrantClaimed" BOOLEAN NOT NULL DEFAULT false,
  "lowBalanceNotifiedAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "SmsTopUp" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "invoiceId" TEXT NOT NULL UNIQUE REFERENCES "Invoice"("id"),
  "amountBDT" DECIMAL(12,2) NOT NULL,
  "smsGranted" INTEGER NOT NULL,
  "rateSnapshot" JSONB NOT NULL,
  "status" "SmsTopUpStatus" NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "paidAt" TIMESTAMP(3)
);
CREATE TABLE "SmsBalanceLot" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "source" "SmsLotSource" NOT NULL,
  "smsTotal" INTEGER NOT NULL,
  "smsRemaining" INTEGER NOT NULL,
  "expiresAt" TIMESTAMP(3),
  "topUpId" TEXT REFERENCES "SmsTopUp"("id") ON DELETE SET NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "SmsBalanceLedger" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "lotId" TEXT REFERENCES "SmsBalanceLot"("id") ON DELETE SET NULL,
  "kind" "SmsLedgerKind" NOT NULL,
  "delta" INTEGER NOT NULL,
  "balanceAfter" INTEGER NOT NULL,
  "reference" TEXT, "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "SmsBalanceLedger_send_reference_key"
  ON "SmsBalanceLedger" ("tenantId", "reference")
  WHERE "kind" = 'SEND';
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "Invoice","InvoiceLine","CreditNote","TenantSmsAccount",
  "SmsTopUp","SmsBalanceLot","SmsBalanceLedger" TO platform_app;
GRANT SELECT ON "Tenant","Payment","PlatformSetting" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden;
let db;
let owner;

const opCtx = () =>
  mintOperatorContext({
    operatorId: OP,
    role: "BILLING",
    purpose: MONEY_PURPOSE,
    operationClass: "money",
  });
const sysCtx = (job) =>
  mintSystemContext({ job, purpose: MONEY_PURPOSE, operationClass: "money" });
const readCtx = (job) =>
  mintSystemContext({ job, purpose: READ_PURPOSE, operationClass: "read" });

const money = (fn, audit) => db.withPlatform(opCtx(), fn, { audit });
const sysMoney = (job, fn, audit) => db.withPlatform(sysCtx(job), fn, { audit });
const read = (job, fn) => db.withPlatform(readCtx(job), fn);

async function scalar(sql, params = []) {
  const r = await owner.query(sql, params);
  return r.rows[0];
}
async function auditCount(action) {
  const r = await scalar(
    'SELECT count(*)::text AS c FROM "AuditLog" WHERE action = $1',
    [action],
  );
  return Number(r.c);
}
async function seedAccount(tenantId, balanceCached) {
  await owner.query(
    'INSERT INTO "TenantSmsAccount" VALUES ($1,$2,true,NULL,$3) ' +
      'ON CONFLICT ("tenantId") DO UPDATE SET "balanceCached" = $2',
    [tenantId, balanceCached, OLD],
  );
}
async function seedLot(id, tenantId, remaining, expiresAt, createdAt = OLD) {
  await owner.query(
    'INSERT INTO "SmsBalanceLot" ("id","tenantId","source","smsTotal",' +
      '"smsRemaining","expiresAt","topUpId","createdAt") ' +
      "VALUES ($1,$2,'ADJUSTMENT',$3,$3,$4,NULL,$5)",
    [id, tenantId, remaining, expiresAt, createdAt],
  );
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p7b-sms-balance-money] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" VALUES ($1,$2,$3,$4)', [
    OP,
    "op@example.com",
    "hash-SECRET",
    "BILLING",
  ]);
  for (const [id, slug] of [
    [T1, "t1"],
    [T2, "t2"],
    [T3, "t3"],
    [T4, "t4"],
    [T5, "t5"],
  ]) {
    await owner.query(
      'INSERT INTO "Tenant" ("id","name","slug","ownerEmail") VALUES ($1,$2,$3,$4)',
      [id, slug.toUpperCase(), slug, "owner@example.com"],
    );
  }
  await owner.query(
    'INSERT INTO "PlatformSetting" VALUES ($1,$2::jsonb,$3)',
    ["saas_sms", "{}", OLD],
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
      applicationName: "ecomate-platform-golden-p7b-sms-balance-money",
    },
  });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe("sms-balance.money grant / consume / refund", () => {
  it("free grant exactly once, incl. concurrent; repeat is no-audit no-op", async () => {
    const audit = (r) => ({
      tenantId: T1,
      action: "sms.free_grant",
      entity: "TenantSmsAccount",
      entityId: T1,
      after: { SMS: r.SMS, balanceAfter: r.balanceAfter },
    });
    const results = await Promise.allSettled([
      sysMoney("sms-free-grant", (tx) =>
        grantFreeAllowanceRow(tx, { tenantId: T1, settings: SETTINGS }), audit),
      sysMoney("sms-free-grant", (tx) =>
        grantFreeAllowanceRow(tx, { tenantId: T1, settings: SETTINGS }), audit),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const noOp = results.filter(
      (r) => r.status === "rejected" && r.reason instanceof SmsMoneyNoOpError,
    );
    expect(ok).toHaveLength(1);
    expect(ok[0].value).toMatchObject({ granted: true, SMS: 10 });
    expect(noOp).toHaveLength(1);
    expect(noOp[0].reason.result).toMatchObject({ granted: false, SMS: 0 });
    const lots = await scalar(
      'SELECT count(*)::text AS c, sum("smsRemaining")::text AS s ' +
        'FROM "SmsBalanceLot" WHERE "tenantId" = $1 AND source = \'FREE_GRANT\'',
      [T1],
    );
    expect(lots).toEqual({ c: "1", s: "10" });
    expect(await auditCount("sms.free_grant")).toBe(1);
  });

  it("FEFO multi-lot drain, reference on first ledger row only, duplicate no-op", async () => {
    await seedAccount(T2, 18);
    const soon = new Date(Date.now() + 86_400_000).toISOString();
    const later = new Date(Date.now() + 7 * 86_400_000).toISOString();
    await seedLot("lot-soon", T2, 3, soon);
    await seedLot("lot-later", T2, 5, later);
    await seedLot("lot-never", T2, 10, null);
    const audit = (r) => ({
      tenantId: T2,
      action: "sms.consume",
      entity: "TenantSmsAccount",
      entityId: T2,
      after: { count: 6, reference: "otp-1", remaining: r.remaining },
    });
    const result = await sysMoney(
      "sms-consume",
      (tx) =>
        consumeSmsRow(tx, {
          tenantId: T2,
          count: 6,
          reference: "otp-1",
          settings: SETTINGS,
        }),
      audit,
    );
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(12);
    expect(result.allocations).toEqual([
      { lotId: "lot-soon", taken: 3 },
      { lotId: "lot-later", taken: 3 },
    ]);
    const ledger = await owner.query(
      'SELECT "lotId", delta, "balanceAfter", reference FROM "SmsBalanceLedger" ' +
        'WHERE "tenantId" = $1 AND kind = \'SEND\' ORDER BY "balanceAfter" DESC',
      [T2],
    );
    expect(ledger.rows).toEqual([
      { lotId: "lot-soon", delta: -3, balanceAfter: 15, reference: "otp-1" },
      { lotId: "lot-later", delta: -3, balanceAfter: 12, reference: null },
    ]);
    const account = await scalar(
      'SELECT "balanceCached" FROM "TenantSmsAccount" WHERE "tenantId" = $1',
      [T2],
    );
    expect(account.balanceCached).toBe(12);

    const auditsBefore = await auditCount("sms.consume");
    await expect(
      sysMoney(
        "sms-consume",
        (tx) =>
          consumeSmsRow(tx, {
            tenantId: T2,
            count: 6,
            reference: "otp-1",
            settings: SETTINGS,
          }),
        audit,
      ),
    ).rejects.toBeInstanceOf(SmsMoneyNoOpError);
    expect(await auditCount("sms.consume")).toBe(auditsBefore);
    const after = await scalar(
      'SELECT "balanceCached" FROM "TenantSmsAccount" WHERE "tenantId" = $1',
      [T2],
    );
    expect(after.balanceCached).toBe(12);
  });

  it("concurrent consume: same reference drains once; competing refs never overspend", async () => {
    await seedAccount(T3, 10);
    await seedLot("lot-t3", T3, 10, null);
    const auditFor = (reference) => (r) => ({
      tenantId: T3,
      action: "sms.consume",
      entity: "TenantSmsAccount",
      entityId: T3,
      after: { reference, remaining: r.remaining },
    });
    const sameRef = await Promise.allSettled([
      sysMoney("sms-consume", (tx) =>
        consumeSmsRow(tx, { tenantId: T3, count: 4, reference: "otp-x", settings: SETTINGS }),
        auditFor("otp-x")),
      sysMoney("sms-consume", (tx) =>
        consumeSmsRow(tx, { tenantId: T3, count: 4, reference: "otp-x", settings: SETTINGS }),
        auditFor("otp-x")),
    ]);
    expect(sameRef.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const dup = sameRef.find((r) => r.status === "rejected");
    expect(dup.reason).toBeInstanceOf(SmsMoneyNoOpError);
    expect(dup.reason.result).toMatchObject({
      allowed: true,
      duplicate: true,
      remaining: 6,
    });

    const competing = await Promise.allSettled([
      sysMoney("sms-consume", (tx) =>
        consumeSmsRow(tx, { tenantId: T3, count: 6, reference: "otp-a", settings: SETTINGS }),
        auditFor("otp-a")),
      sysMoney("sms-consume", (tx) =>
        consumeSmsRow(tx, { tenantId: T3, count: 6, reference: "otp-b", settings: SETTINGS }),
        auditFor("otp-b")),
    ]);
    expect(competing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const short = competing.find((r) => r.status === "rejected");
    expect(short.reason.result).toMatchObject({ allowed: false, remaining: 0 });
    const account = await scalar(
      'SELECT "balanceCached" FROM "TenantSmsAccount" WHERE "tenantId" = $1',
      [T3],
    );
    expect(account.balanceCached).toBe(0);
    const sent = await scalar(
      'SELECT COALESCE(sum(delta),0)::text AS s FROM "SmsBalanceLedger" ' +
        'WHERE "tenantId" = $1 AND kind = \'SEND\'',
      [T3],
    );
    expect(sent.s).toBe("-10");
  });

  it("refund restores exact lots once; duplicate refund writes no ledger", async () => {
    const audit = (r) => ({
      tenantId: T2,
      action: "sms.consume.refund",
      entity: "TenantSmsAccount",
      entityId: T2,
      after: { refundedTotal: r.refundedTotal, remaining: r.remaining },
    });
    const allocations = [
      { lotId: "lot-soon", taken: 3 },
      { lotId: "lot-later", taken: 3 },
    ];
    const first = await sysMoney(
      "sms-refund",
      (tx) =>
        refundConsumeRow(tx, {
          tenantId: T2,
          allocations,
          reference: "otp-1",
          settings: SETTINGS,
        }),
      audit,
    );
    expect(first).toMatchObject({
      remaining: 18,
      refundedTotal: 6,
      alreadyRefunded: false,
    });
    const second = await sysMoney(
      "sms-refund",
      (tx) =>
        refundConsumeRow(tx, {
          tenantId: T2,
          allocations,
          reference: "otp-1",
          settings: SETTINGS,
        }),
      audit,
    );
    expect(second).toMatchObject({ refundedTotal: 0, alreadyRefunded: true });
    const lots = await scalar(
      'SELECT sum("smsRemaining")::text AS s FROM "SmsBalanceLot" WHERE "tenantId" = $1',
      [T2],
    );
    expect(lots.s).toBe("18");
    const refundRows = await scalar(
      'SELECT count(*)::text AS c FROM "SmsBalanceLedger" ' +
        'WHERE "tenantId" = $1 AND reference = $2',
      [T2, "refund:otp-1"],
    );
    expect(refundRows.c).toBe("2");
  });
});

describe("sms-balance.money top-up / credit / adjust", () => {
  it("createTopUp with open credit: settle PAID, split remainder, credit leg mints lot", async () => {
    await owner.query(
      'INSERT INTO "CreditNote" ("id","tenantId","amount","reason") VALUES ($1,$2,$3,$4)',
      ["cn-t4", T4, "1000.00", "prepaid"],
    );
    const result = await money(
      (tx) =>
        createSmsTopUpRow(tx, {
          tenantId: T4,
          amountText: smsTopUpAmountText(500),
          smsGranted: 1000,
          settings: SETTINGS,
        }),
      (r) => ({
        tenantId: T4,
        action: "sms.topup.create",
        entity: "SmsTopUp",
        entityId: r.topUpId,
        after: { invoiceId: r.invoiceId, smsGranted: 1000, amountBDT: 500 },
      }),
    );
    expect(result.invoiceStatus).toBe("PAID");
    expect(result.credited).toBe(true);
    const invoice = await scalar(
      'SELECT status::text AS status, kind::text AS kind, total::text AS total ' +
        'FROM "Invoice" WHERE id = $1',
      [result.invoiceId],
    );
    expect(invoice).toEqual({ status: "PAID", kind: "TOPUP", total: "500.00" });
    const topUp = await scalar(
      'SELECT status::text AS status, "amountBDT"::text AS amount, "paidAt" IS NOT NULL AS paid ' +
        'FROM "SmsTopUp" WHERE id = $1',
      [result.topUpId],
    );
    expect(topUp).toEqual({ status: "PAID", amount: "500.00", paid: true });
    const lot = await scalar(
      'SELECT "smsRemaining" FROM "SmsBalanceLot" WHERE "topUpId" = $1',
      [result.topUpId],
    );
    expect(lot.smsRemaining).toBe(1000);
    const remainder = await scalar(
      'SELECT amount::text AS amount FROM "CreditNote" ' +
        'WHERE "tenantId" = $1 AND "appliedInvoiceId" IS NULL',
      [T4],
    );
    expect(remainder.amount).toBe("500.00");
    const grant = await scalar(
      'SELECT reference, delta, "balanceAfter" FROM "SmsBalanceLedger" ' +
        'WHERE "tenantId" = $1 AND kind = \'GRANT\'',
      [T4],
    );
    expect(grant).toEqual({
      reference: result.invoiceNumber,
      delta: 1000,
      balanceAfter: 1000,
    });
  });

  it("createTopUp without credit stays OPEN/PENDING; exact 2.675 -> 2.68", async () => {
    expect(smsTopUpAmountText(2.675)).toBe("2.68");
    const result = await sysMoney(
      "internal-sms-topup",
      (tx) =>
        createSmsTopUpRow(tx, {
          tenantId: T5,
          amountText: smsTopUpAmountText(2.675),
          smsGranted: 5,
          settings: SETTINGS,
        }),
      (r) => ({
        tenantId: T5,
        action: "sms.topup.create",
        entity: "SmsTopUp",
        entityId: r.topUpId,
        after: { amountBDT: 2.68 },
      }),
    );
    expect(result.invoiceStatus).toBe("OPEN");
    expect(result.credited).toBe(false);
    const invoice = await scalar(
      'SELECT total::text AS total, kind::text AS kind FROM "Invoice" WHERE id = $1',
      [result.invoiceId],
    );
    expect(invoice).toEqual({ total: "2.68", kind: "TOPUP" });

    // Concurrent credit claim on this top-up once PAID: one lot.
    await owner.query(
      'UPDATE "Invoice" SET status = \'PAID\' WHERE id = $1',
      [result.invoiceId],
    );
    const creditAudit = {
      tenantId: T5,
      action: "billing.invoice.approved",
      entity: "Invoice",
      entityId: result.invoiceId,
    };
    const claims = await Promise.all([
      money(
        (tx) =>
          creditTopUpRow(
            tx,
            { id: result.invoiceId, status: "PAID", number: result.invoiceNumber },
            SETTINGS,
          ),
        creditAudit,
      ),
      money(
        (tx) =>
          creditTopUpRow(
            tx,
            { id: result.invoiceId, status: "PAID", number: result.invoiceNumber },
            SETTINGS,
          ),
        creditAudit,
      ),
    ]);
    expect(claims.filter((c) => c !== null)).toHaveLength(1);
    const lots = await scalar(
      'SELECT count(*)::text AS c FROM "SmsBalanceLot" WHERE "topUpId" = $1',
      [result.topUpId],
    );
    expect(lots.c).toBe("1");
  });

  it("adjust positive/negative; overdraw rolls back; D1 audit failure rolls back", async () => {
    const audit = (r) => ({
      tenantId: T5,
      action: "sms.balance.adjust",
      entity: "TenantSmsAccount",
      entityId: T5,
      before: { balance: r.before },
      after: { balance: r.balance },
    });
    const up = await money(
      (tx) =>
        adjustSmsBalanceRow(tx, {
          tenantId: T5,
          delta: 20,
          note: "operator error",
          settings: SETTINGS,
        }),
      audit,
    );
    expect(up.balance).toBe(25); // 5 credited + 20
    const down = await money(
      (tx) =>
        adjustSmsBalanceRow(tx, {
          tenantId: T5,
          delta: -7,
          note: "operator error",
          settings: SETTINGS,
        }),
      audit,
    );
    expect(down.balance).toBe(18);
    await expect(
      money(
        (tx) =>
          adjustSmsBalanceRow(tx, {
            tenantId: T5,
            delta: -100,
            note: "too much",
            settings: SETTINGS,
          }),
        audit,
      ),
    ).rejects.toThrow("exceeds the spendable balance of 18");

    const before = await scalar(
      'SELECT "balanceCached" FROM "TenantSmsAccount" WHERE "tenantId" = $1',
      [T5],
    );
    await expect(
      money(
        (tx) =>
          adjustSmsBalanceRow(tx, {
            tenantId: T5,
            delta: 3,
            note: "audit will fail",
            settings: SETTINGS,
          }),
        {
          tenantId: "99999999-9999-4999-8999-999999999999",
          action: "sms.balance.adjust",
          entity: "TenantSmsAccount",
          entityId: T5,
        },
      ),
    ).rejects.toThrow();
    const after = await scalar(
      'SELECT "balanceCached" FROM "TenantSmsAccount" WHERE "tenantId" = $1',
      [T5],
    );
    expect(after.balanceCached).toBe(before.balanceCached);
  });
});

describe("sms-balance.money expire / reconcile / decision reads", () => {
  it("expire gated sweep zeroes once; repeat scan finds nothing", async () => {
    const past = new Date(Date.now() - 86_400_000).toISOString();
    await seedLot("lot-expired", T1, 4, past);
    await owner.query(
      'UPDATE "TenantSmsAccount" SET "balanceCached" = "balanceCached" + 4 WHERE "tenantId" = $1',
      [T1],
    );
    const lots = await read("sms-expire-lots-scan", (tx) =>
      expireSmsLotsScanRow(tx, { now: new Date(), batchSize: 500 }),
    );
    const mine = lots.filter((l) => l.tenantId === T1);
    expect(mine).toHaveLength(1);
    const expired = await sysMoney(
      "sms-expire-lots",
      (tx) => expireSmsTenantLotsRow(tx, { tenantId: T1, lots: mine }),
      (r) => ({
        tenantId: T1,
        action: "sms.balance.expire",
        entity: "TenantSmsAccount",
        entityId: T1,
        after: { lotsExpired: r.lotsExpired, smsExpired: r.smsExpired },
      }),
    );
    expect(expired).toEqual({ lotsExpired: 1, smsExpired: 4 });
    const lot = await scalar(
      'SELECT "smsRemaining" FROM "SmsBalanceLot" WHERE id = $1',
      ["lot-expired"],
    );
    expect(lot.smsRemaining).toBe(0);
    const auditsBefore = await auditCount("sms.balance.expire");
    await expect(
      sysMoney(
        "sms-expire-lots",
        (tx) => expireSmsTenantLotsRow(tx, { tenantId: T1, lots: mine }),
        {
          tenantId: T1,
          action: "sms.balance.expire",
          entity: "TenantSmsAccount",
          entityId: T1,
        },
      ),
    ).rejects.toBeInstanceOf(SmsMoneyNoOpError);
    expect(await auditCount("sms.balance.expire")).toBe(auditsBefore);
  });

  it("reconcile fixes drift once; clean recheck is no-audit no-op", async () => {
    await owner.query(
      'UPDATE "TenantSmsAccount" SET "balanceCached" = 999 WHERE "tenantId" = $1',
      [T1],
    );
    const scan = await read("sms-reconcile-scan", (tx) =>
      reconcileSmsScanRow(tx, 500),
    );
    const mine = scan.find((a) => a.tenantId === T1);
    expect(mine.balanceCached).toBe(999);
    expect(mine.actual).toBe(10);
    const fixed = await sysMoney(
      "sms-reconcile",
      (tx) => reconcileSmsTenantRow(tx, T1),
      (r) => ({
        tenantId: T1,
        action: "sms.balance.reconcile",
        entity: "TenantSmsAccount",
        entityId: T1,
        after: { cached: r.cached, actual: r.actual, delta: r.delta },
      }),
    );
    expect(fixed).toMatchObject({ cached: 999, actual: 10, delta: -989 });
    const account = await scalar(
      'SELECT "balanceCached" FROM "TenantSmsAccount" WHERE "tenantId" = $1',
      [T1],
    );
    expect(account.balanceCached).toBe(10);
    const auditsBefore = await auditCount("sms.balance.reconcile");
    await expect(
      sysMoney("sms-reconcile", (tx) => reconcileSmsTenantRow(tx, T1), {
        tenantId: T1,
        action: "sms.balance.reconcile",
        entity: "TenantSmsAccount",
        entityId: T1,
      }),
    ).rejects.toBeInstanceOf(SmsMoneyNoOpError);
    expect(await auditCount("sms.balance.reconcile")).toBe(auditsBefore);
  });

  it("availability + spendable decision reads in read txs", async () => {
    const availability = await read("sms-availability", (tx) =>
      smsAvailabilityRow(tx, T1),
    );
    expect(availability).toEqual({
      tenantExists: true,
      balance: 10,
      settingExists: true,
    });
    const missing = await read("sms-availability", (tx) =>
      smsAvailabilityRow(tx, "99999999-9999-4999-8999-999999999999"),
    );
    expect(missing.tenantExists).toBe(false);
    const spendable = await read("sms-spendable-balance", (tx) =>
      spendableSmsBalanceRow(tx, T2),
    );
    expect(spendable).toBe(18);
  });
});
