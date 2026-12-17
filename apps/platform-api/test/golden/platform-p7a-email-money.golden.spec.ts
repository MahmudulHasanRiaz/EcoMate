/**
 * Golden equivalence, platform P7-A email-balance money
 * (email-balance.money closure). Real embedded PostgreSQL, no
 * mocks: row closures run inside PlatformDatabaseService
 * .withPlatform as platform_app with the exact audit descriptors
 * EmailBalanceService passes, proving D1 audit-in-tx fail-closed,
 * exactly-once grant/consume/credit (incl. concurrent), FEFO
 * drain, exact bignumber top-up amounts (divergence pinned),
 * open-credit settle + immediate credit, expire/reconcile
 * sweeps with no-audit no-ops, and ensure-account audit-once.
 *
 * Lives in src/email-balance/ for the disjoint P7-A batch;
 * COORDINATOR: move to test/golden/platform-p7a-email-money
 * .golden.spec.ts at registration (adjust imports). Purpose
 * 'email-balance.money' is not registered yet (shared
 * context.ts/registry/env are coordinator-owned), so this golden
 * mints the registered money-allowlisted purpose 'billing.money'
 * as a STAND-IN (roles SUPERADMIN/BILLING — the same union
 * email-balance.money must register). Switch MONEY_PURPOSE to
 * 'email-balance.money' in the integration change. The no-op
 * sentinel catch below mirrors runEmailMoney exactly.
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
  EmailMoneyNoOp,
  adjustBalanceRow,
  consumeEmailRow,
  countSendsInWindowRow,
  createTopUpRow,
  creditTopUpRow,
  emailMoneyEnabled,
  emailMoneyText,
  emailsForAmountExact,
  ensureEmailAccountForViewRow,
  expireLotsRow,
  grantFreeAllowanceRow,
  reconcileRow,
  runEmailMoney,
  spendableBalanceRow,
} from "../../src/email-balance/email-balance.money.drizzle";

const MONEY_PURPOSE = "email-balance.money";
const OP = "11111111-1111-4111-8111-111111111111";
const T1 = "22222222-2222-4222-8222-222222222222";
const T2 = "33333333-3333-4333-8333-333333333333";
const T3 = "44444444-4444-4444-8444-444444444444";
const T4 = "55555555-5555-4555-8555-555555555555";
const T5 = "66666666-6666-4666-8666-666666666666";
const OLD = "2026-12-01T00:00:00.000";

const SETTINGS = {
  unit: "PER_EMAIL",
  pricePerUnit: 0.5,
  freeAllowance: 10,
  lowBalanceThreshold: 3,
  expiry: { mode: "NONE", days: 90, warnDays: 7 },
};

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM ('TRIAL','ACTIVE','SUSPENDED','CANCELLED','DELETED','PAYMENT_PENDING');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','METERED','MANUAL','TOPUP');
CREATE TYPE "EmailLotSource" AS ENUM ('FREE_GRANT','TOPUP','ADJUSTMENT');
CREATE TYPE "EmailLedgerKind" AS ENUM ('GRANT','SEND','EXPIRE','ADJUSTMENT');
CREATE TYPE "EmailTopUpStatus" AS ENUM ('PENDING','PAID','VOID');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL, "role" TEXT NOT NULL
);
CREATE TABLE "Tenant" (
  "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "ownerEmail" TEXT NOT NULL,
  "status" "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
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
CREATE TABLE "TenantEmailAccount" (
  "tenantId" TEXT NOT NULL PRIMARY KEY REFERENCES "Tenant"("id"),
  "balanceCached" INTEGER NOT NULL DEFAULT 0,
  "freeGrantClaimed" BOOLEAN NOT NULL DEFAULT false,
  "lowBalanceNotifiedAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "EmailTopUp" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "invoiceId" TEXT NOT NULL UNIQUE REFERENCES "Invoice"("id"),
  "amountBDT" DECIMAL(12,2) NOT NULL,
  "emailsGranted" INTEGER NOT NULL,
  "rateSnapshot" JSONB NOT NULL,
  "status" "EmailTopUpStatus" NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "paidAt" TIMESTAMP(3)
);
CREATE TABLE "EmailBalanceLot" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "source" "EmailLotSource" NOT NULL,
  "emailsTotal" INTEGER NOT NULL,
  "emailsRemaining" INTEGER NOT NULL,
  "expiresAt" TIMESTAMP(3),
  "topUpId" TEXT REFERENCES "EmailTopUp"("id") ON DELETE SET NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "EmailBalanceLedger" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "lotId" TEXT REFERENCES "EmailBalanceLot"("id") ON DELETE SET NULL,
  "kind" "EmailLedgerKind" NOT NULL,
  "delta" INTEGER NOT NULL,
  "balanceAfter" INTEGER NOT NULL,
  "reference" TEXT, "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "EmailBalanceLedger_send_ref_key"
  ON "EmailBalanceLedger" ("tenantId", "reference")
  WHERE kind = 'SEND';
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT ON "Tenant", "Payment" TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "Invoice","InvoiceLine","CreditNote","TenantEmailAccount",
  "EmailTopUp","EmailBalanceLot","EmailBalanceLedger" TO platform_app;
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

/** runEmailMoney shape with the stand-in purpose (see header). */
async function money(ctx, fn, audit) {
  try {
    return await db.withPlatform(ctx, fn, { audit });
  } catch (err) {
    if (err instanceof EmailMoneyNoOp) return err.result;
    throw err;
  }
}
const sysMoney = (job, fn, audit) => money(sysCtx(job), fn, audit);
const opMoney = (fn, audit) => money(opCtx(), fn, audit);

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
async function seedAccount(tenantId, balanceCached, freeGrantClaimed = true) {
  await owner.query(
    'INSERT INTO "TenantEmailAccount" VALUES ($1,$2,$3,NULL,$4) ' +
      'ON CONFLICT ("tenantId") DO UPDATE SET "balanceCached" = $2, "freeGrantClaimed" = $3',
    [tenantId, balanceCached, freeGrantClaimed, OLD],
  );
}
async function seedLot(id, tenantId, remaining, expiresAt, createdAt = OLD) {
  await owner.query(
    'INSERT INTO "EmailBalanceLot" VALUES ($1,$2,$3,$4,$4,$5,NULL,$6)',
    [id, tenantId, "TOPUP", remaining, expiresAt, createdAt],
  );
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p7a-email-money] mode=${golden.mode} server=${golden.serverVersion}`,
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
    await owner.query('INSERT INTO "Tenant" ("id","name","slug","ownerEmail") VALUES ($1,$2,$3,$4)', [
      id,
      slug.toUpperCase(),
      slug,
      "owner@example.com",
    ]);
  }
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
      applicationName: "ecomate-platform-golden-p7a-email-money",
    },
  });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe("flag guard / identity / exact divergence (unit)", () => {
  it("fail-to-Prisma when deps absent or closure unregistered", () => {
    expect(emailMoneyEnabled({})).toBe(false);
    expect(
      emailMoneyEnabled({
        platformDb: {} as never,
        closureFlags: {
          snapshot: () => [{ key: "email-balance.reads" }],
          isEnabled: () => true,
        } as never,
      }),
    ).toBe(false);
  });
  it("operator money write without role fails closed before checkout", async () => {
    const withPlatform = jest.fn();
    await expect(
      runEmailMoney(
        { platformDb: { withPlatform } as never, closureFlags: {} as never },
        { actor: undefined },
        { action: "a", entity: "E", entityId: null },
        async () => 1,
      ),
    ).rejects.toThrow("Operator identity with role is required");
    expect(withPlatform).not.toHaveBeenCalled();
  });
  it("exact rounding-once diverges from float round2 on >2dp input (pinned)", () => {
    const floatRound2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
    expect(floatRound2(2.135)).toBe(2.13);
    expect(emailMoneyText(2.135)).toBe("2.14");
    expect(emailMoneyText(500)).toBe("500.00");
    expect(emailsForAmountExact("500.00", SETTINGS as never)).toBe(1000);
    expect(
      emailsForAmountExact("2.14", { ...SETTINGS, pricePerUnit: 0.01 } as never),
    ).toBe(214);
  });
});

describe("grantFreeAllowance exactly-once", () => {
  const audit = (tenantId) => (r) => ({
    tenantId,
    action: "email.balance.free_grant",
    entity: "TenantEmailAccount",
    entityId: tenantId,
    after: { emails: r.emails },
  });
  it("concurrent grants: one lot, one ledger, one audit; repeat is no-audit no-op", async () => {
    const run = () =>
      sysMoney(
        "email-balance-free-grant",
        (tx) =>
          grantFreeAllowanceRow(tx, {
            tenantId: T1,
            settings: SETTINGS as never,
            now: new Date(),
          }),
        audit(T1),
      );
    const results = await Promise.all([run(), run()]);
    expect(results.filter((r) => r.granted)).toHaveLength(1);
    expect(results.filter((r) => !r.granted)).toHaveLength(1);
    const again = await run();
    expect(again).toEqual({ granted: false, emails: 0 });
    const lots = await scalar(
      'SELECT count(*)::text AS c, sum("emailsRemaining")::text AS s FROM "EmailBalanceLot" WHERE "tenantId" = $1',
      [T1],
    );
    expect(lots).toEqual({ c: "1", s: "10" });
    const account = await scalar(
      'SELECT "balanceCached", "freeGrantClaimed" FROM "TenantEmailAccount" WHERE "tenantId" = $1',
      [T1],
    );
    expect(account).toEqual({ balanceCached: 10, freeGrantClaimed: true });
    expect(await auditCount("email.balance.free_grant", T1)).toBe(1);
  });
});

describe("consume FEFO / idempotency / concurrency", () => {
  const audit = (tenantId, count, reference) => (r) => ({
    tenantId,
    action: "email.balance.consume",
    entity: "TenantEmailAccount",
    entityId: tenantId,
    after: { count, remaining: r.remaining, reference },
  });
  const consume = (tenantId, count, reference) =>
    sysMoney(
      "email-balance-consume",
      (tx) =>
        consumeEmailRow(tx, {
          tenantId,
          count,
          reference,
          settings: SETTINGS as never,
          now: new Date(),
        }),
      audit(tenantId, count, reference),
    );

  it("FEFO multi-lot drain, duplicate + insufficient are no-audit no-ops", async () => {
    await seedAccount(T2, 12);
    const soon = new Date(Date.now() + 86_400_000).toISOString();
    const later = new Date(Date.now() + 7 * 86_400_000).toISOString();
    await seedLot("lot-t2-late", T2, 5, later);
    await seedLot("lot-t2-soon", T2, 4, soon);
    await seedLot("lot-t2-never", T2, 3, null);

    const first = await consume(T2, 6, "job-1");
    expect(first).toMatchObject({ allowed: true, remaining: 6 });
    const lots = await owner.query(
      'SELECT id, "emailsRemaining" FROM "EmailBalanceLot" WHERE "tenantId" = $1 ORDER BY id',
      [T2],
    );
    expect(lots.rows).toEqual([
      { id: "lot-t2-late", emailsRemaining: 3 },
      { id: "lot-t2-never", emailsRemaining: 3 },
      { id: "lot-t2-soon", emailsRemaining: 0 },
    ]);
    const ledger = await owner.query(
      'SELECT delta, "balanceAfter", reference FROM "EmailBalanceLedger" WHERE "tenantId" = $1 ORDER BY "balanceAfter" DESC',
      [T2],
    );
    expect(ledger.rows).toEqual([
      { delta: -4, balanceAfter: 8, reference: "job-1" },
      { delta: -2, balanceAfter: 6, reference: null },
    ]);
    expect(await auditCount("email.balance.consume", T2)).toBe(1);

    const dup = await consume(T2, 6, "job-1");
    expect(dup).toMatchObject({ allowed: true, remaining: 6, duplicate: true });
    const short = await consume(T2, 99, "job-2");
    expect(short).toMatchObject({ allowed: false, remaining: 6 });
    expect(await auditCount("email.balance.consume", T2)).toBe(1);
    const account = await scalar(
      'SELECT "balanceCached" FROM "TenantEmailAccount" WHERE "tenantId" = $1',
      [T2],
    );
    expect(account.balanceCached).toBe(6);

    // In-tx decision-read helpers agree with the ledger truth.
    const readCtx = mintSystemContext({
      job: "golden-read",
      purpose: "email-balance.read",
      operationClass: "read",
    });
    const [spendable, sends] = await db.withPlatform(readCtx, async (tx) => [
      await spendableBalanceRow(tx, T2, new Date()),
      await countSendsInWindowRow(
        tx,
        T2,
        new Date(Date.now() - 86_400_000),
        new Date(Date.now() + 86_400_000),
      ),
    ]);
    expect(spendable).toBe(6);
    expect(sends).toBe(2);
  });

  it("concurrent same-reference consume drains exactly once", async () => {
    await seedAccount(T3, 5);
    await seedLot("lot-t3", T3, 5, null);
    const results = await Promise.allSettled([
      consume(T3, 2, "job-race"),
      consume(T3, 2, "job-race"),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    for (const r of results) {
      if (r.status === "rejected") expect(r.reason.code).toBe("P2002");
    }
    const lot = await scalar(
      'SELECT "emailsRemaining" FROM "EmailBalanceLot" WHERE id = $1',
      ["lot-t3"],
    );
    expect(lot.emailsRemaining).toBe(3);
    const sends = await scalar(
      'SELECT count(*)::text AS c FROM "EmailBalanceLedger" WHERE "tenantId" = $1 AND kind = \'SEND\'',
      [T3],
    );
    expect(sends.c).toBe("1");
  });

  it("concurrent different-reference consumes never overspend", async () => {
    await seedAccount(T4, 5);
    await seedLot("lot-t4", T4, 5, null);
    const results = await Promise.all([
      consume(T4, 4, "job-a"),
      consume(T4, 4, "job-b"),
    ]);
    expect(results.filter((r) => r.allowed)).toHaveLength(1);
    expect(results.filter((r) => !r.allowed)).toHaveLength(1);
    const lot = await scalar(
      'SELECT "emailsRemaining" FROM "EmailBalanceLot" WHERE id = $1',
      ["lot-t4"],
    );
    expect(lot.emailsRemaining).toBe(1);
  });
});

describe("createTopUp whole-op + credit claim", () => {
  const topUpAudit = (tenantId) => (r) => ({
    tenantId,
    action: "email.topup.create",
    entity: "EmailTopUp",
    entityId: r.topUpId,
    after: {
      invoiceId: r.invoiceId,
      invoiceNumber: r.invoiceNumber,
      emailsGranted: r.emailsGranted,
      amountBDT: Number(r.amountText),
    },
  });

  it("OPEN top-up: invoice TOPUP kind, exact amount, two audit rows in order", async () => {
    const result = await opMoney(
      (tx) =>
        createTopUpRow(tx, {
          tenantId: T5,
          amountBDT: 500,
          settings: SETTINGS as never,
          actorId: OP,
          actorType: "PLATFORM",
          now: new Date(),
        }),
      topUpAudit(T5),
    );
    expect(result).toMatchObject({
      invoiceStatus: "OPEN",
      emailsGranted: 1000,
      amountText: "500.00",
    });
    expect(result.invoiceNumber).toMatch(/^INV-\d{4}-\d{4}$/);
    const invoice = await scalar(
      'SELECT kind::text AS kind, total::text AS total, status::text AS status FROM "Invoice" WHERE id = $1',
      [result.invoiceId],
    );
    expect(invoice).toEqual({ kind: "TOPUP", total: "500.00", status: "OPEN" });
    const audits = await owner.query(
      'SELECT action, "actorType", "actorId" FROM "AuditLog" WHERE "tenantId" = $1 ORDER BY "createdAt" ASC, action ASC',
      [T5],
    );
    expect(audits.rows.map((r) => r.action).sort()).toEqual([
      "billing.invoice.create",
      "email.topup.create",
    ]);
    expect(audits.rows.every((r) => r.actorType === "PLATFORM" && r.actorId === OP)).toBe(true);
  });

  it("exact divergence pinned: 2.135 at 0.01/email stores 2.14 / 214 emails", async () => {
    const result = await opMoney(
      (tx) =>
        createTopUpRow(tx, {
          tenantId: T5,
          amountBDT: 2.135,
          settings: { ...SETTINGS, pricePerUnit: 0.01 } as never,
          actorId: OP,
          actorType: "PLATFORM",
          now: new Date(),
        }),
      topUpAudit(T5),
    );
    expect(result.amountText).toBe("2.14");
    expect(result.emailsGranted).toBe(214);
    const topUp = await scalar(
      'SELECT "amountBDT"::text AS amount, "emailsGranted" FROM "EmailTopUp" WHERE id = $1',
      [result.topUpId],
    );
    expect(topUp).toEqual({ amount: "2.14", emailsGranted: 214 });
  });

  it("open credit settles PAID, split excess survives, lot credited immediately", async () => {
    await owner.query(
      'INSERT INTO "CreditNote" ("id","tenantId","amount","reason") VALUES ($1,$2,$3,$4)',
      ["cn-t5", T5, "600.00", "prepaid"],
    );
    const result = await opMoney(
      (tx) =>
        createTopUpRow(tx, {
          tenantId: T5,
          amountBDT: 500,
          settings: SETTINGS as never,
          actorId: OP,
          actorType: "PLATFORM",
          now: new Date(),
        }),
      topUpAudit(T5),
    );
    expect(result.invoiceStatus).toBe("PAID");
    const topUp = await scalar(
      'SELECT status::text AS status FROM "EmailTopUp" WHERE id = $1',
      [result.topUpId],
    );
    expect(topUp.status).toBe("PAID");
    const open = await scalar(
      'SELECT amount::text AS amount FROM "CreditNote" WHERE "tenantId" = $1 AND "appliedInvoiceId" IS NULL',
      [T5],
    );
    expect(open.amount).toBe("100.00");
    const account = await scalar(
      'SELECT "balanceCached" FROM "TenantEmailAccount" WHERE "tenantId" = $1',
      [T5],
    );
    expect(account.balanceCached).toBe(1000);
  });

  it("creditTopUpRow claim: concurrent credit exactly once, unpaid is null", async () => {
    await owner.query(
      `INSERT INTO "Invoice" ("id","tenantId","number","status","subtotal","total","dueAt","kind","updatedAt")
       VALUES ($1,$2,$3,'PAID',100,100,$4,'TOPUP',$4)`,
      ["inv-credit", T1, "INV-0000-7001", OLD],
    );
    await owner.query(
      'INSERT INTO "EmailTopUp" ("id","tenantId","invoiceId","amountBDT","emailsGranted","rateSnapshot") VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
      ["topup-credit", T1, "inv-credit", "100.00", 200, JSON.stringify({ unit: "PER_EMAIL", pricePerUnit: 0.5 })],
    );
    const audit = {
      tenantId: T1,
      action: "billing.proof.approved",
      entity: "Invoice",
      entityId: "inv-credit",
      after: {},
    };
    const run = () =>
      opMoney(
        (tx) =>
          creditTopUpRow(tx, {
            invoice: { id: "inv-credit", status: "PAID", number: "INV-0000-7001" },
            settings: SETTINGS as never,
            now: new Date(),
          }),
        audit,
      );
    const results = await Promise.all([run(), run()]);
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(1);
    const account = await scalar(
      'SELECT "balanceCached" FROM "TenantEmailAccount" WHERE "tenantId" = $1',
      [T1],
    );
    expect(account.balanceCached).toBe(210); // 10 free + 200 credited once
    const unpaid = await opMoney(
      (tx) =>
        creditTopUpRow(tx, {
          invoice: { id: "inv-credit", status: "OPEN" },
          settings: SETTINGS as never,
          now: new Date(),
        }),
      audit,
    );
    expect(unpaid).toBeNull();
  });
});

describe("adjust / expire / reconcile / ensure / D1", () => {
  it("adjust positive + negative, exceed rolls back", async () => {
    const audit = (delta) => (r) => ({
      tenantId: T2,
      action: "email.balance.adjust",
      entity: "TenantEmailAccount",
      entityId: T2,
      before: { balance: r.before },
      after: { balance: r.balance, delta, reason: "golden" },
    });
    const up = await opMoney(
      (tx) =>
        adjustBalanceRow(tx, {
          tenantId: T2,
          delta: 4,
          note: "golden",
          settings: SETTINGS as never,
          now: new Date(),
        }),
      audit(4),
    );
    expect(up.balance).toBe(10); // cache 6 + 4
    const down = await opMoney(
      (tx) =>
        adjustBalanceRow(tx, {
          tenantId: T2,
          delta: -3,
          note: "golden",
          settings: SETTINGS as never,
          now: new Date(),
        }),
      audit(-3),
    );
    expect(down.balance).toBe(7); // spendable 10 - 3
    await expect(
      opMoney(
        (tx) =>
          adjustBalanceRow(tx, {
            tenantId: T2,
            delta: -99,
            note: "golden",
            settings: SETTINGS as never,
            now: new Date(),
          }),
        audit(-99),
      ),
    ).rejects.toThrow("exceeds the spendable balance");
    expect(await auditCount("email.balance.adjust", T2)).toBe(2);
  });

  it("expire sweep: per-tenant audits, repeat no-op; reconcile fixes drift once", async () => {
    const past = new Date(Date.now() - 86_400_000).toISOString();
    await seedLot("lot-exp-t3", T3, 2, past);
    await seedLot("lot-exp-t4", T4, 1, past);
    await owner.query(
      'UPDATE "TenantEmailAccount" SET "balanceCached" = "balanceCached" + 2 WHERE "tenantId" = $1',
      [T3],
    );
    await owner.query(
      'UPDATE "TenantEmailAccount" SET "balanceCached" = "balanceCached" + 1 WHERE "tenantId" = $1',
      [T4],
    );
    const expireAudit = (r) => {
      const last = r.perTenant[r.perTenant.length - 1];
      return {
        tenantId: last.tenantId,
        action: "email.balance.expire",
        entity: "TenantEmailAccount",
        entityId: last.tenantId,
        after: { lotsExpired: last.lotsExpired, emailsExpired: last.emailsExpired },
      };
    };
    const expired = await sysMoney(
      "email-balance-expire",
      (tx) => expireLotsRow(tx, { now: new Date(), batchSize: 500 }),
      expireAudit,
    );
    expect(expired).toMatchObject({ lotsExpired: 2, emailsExpired: 3, tenantsAffected: 2 });
    expect(await auditCount("email.balance.expire", T3)).toBe(1);
    expect(await auditCount("email.balance.expire", T4)).toBe(1);
    const again = await sysMoney(
      "email-balance-expire",
      (tx) => expireLotsRow(tx, { now: new Date(), batchSize: 500 }),
      expireAudit,
    );
    expect(again).toMatchObject({ lotsExpired: 0, tenantsAffected: 0 });
    expect(await auditCount("email.balance.expire", T3)).toBe(1);

    await owner.query(
      'UPDATE "TenantEmailAccount" SET "balanceCached" = 999 WHERE "tenantId" = $1',
      [T4],
    );
    const reconcileAudit = (r) => ({
      action: "email.balance.reconcile",
      entity: "TenantEmailAccount",
      entityId: null,
      after: { checked: r.checked, drifted: r.drifted, drifts: r.drifts },
    });
    const reconciled = await sysMoney(
      "email-balance-reconcile",
      (tx) => reconcileRow(tx, { batchSize: 500, now: new Date() }),
      reconcileAudit,
    );
    expect(reconciled.drifted).toBe(1);
    const account = await scalar(
      'SELECT "balanceCached" FROM "TenantEmailAccount" WHERE "tenantId" = $1',
      [T4],
    );
    expect(account.balanceCached).toBe(1); // lot-t4 remaining
    const clean = await sysMoney(
      "email-balance-reconcile",
      (tx) => reconcileRow(tx, { batchSize: 500, now: new Date() }),
      reconcileAudit,
    );
    expect(clean.drifted).toBe(0);
  });

  it("ensure-account view leg audits only on creation", async () => {
    const audit = {
      tenantId: T5,
      action: "email.account.ensure",
      entity: "TenantEmailAccount",
      entityId: T5,
      after: {},
    };
    // T5 account already exists (top-up credit): no-op, no audit.
    const existing = await sysMoney(
      "email-balance-ensure-account",
      (tx) => ensureEmailAccountForViewRow(tx, T5, new Date()),
      audit,
    );
    expect(existing.tenantId).toBe(T5);
    expect(await auditCount("email.account.ensure", T5)).toBe(0);
    await owner.query('DELETE FROM "TenantEmailAccount" WHERE "tenantId" = $1', [T5]);
    const created = await sysMoney(
      "email-balance-ensure-account",
      (tx) => ensureEmailAccountForViewRow(tx, T5, new Date()),
      audit,
    );
    expect(created.balanceCached).toBe(0);
    expect(await auditCount("email.account.ensure", T5)).toBe(1);
  });

  it("audit failure rolls the mutation back (D1 fail-closed)", async () => {
    const before = await scalar(
      'SELECT "balanceCached" FROM "TenantEmailAccount" WHERE "tenantId" = $1',
      [T2],
    );
    await expect(
      opMoney(
        (tx) =>
          adjustBalanceRow(tx, {
            tenantId: T2,
            delta: 5,
            note: "golden",
            settings: SETTINGS as never,
            now: new Date(),
          }),
        {
          tenantId: "99999999-9999-4999-8999-999999999999",
          action: "email.balance.adjust",
          entity: "TenantEmailAccount",
          entityId: T2,
          after: {},
        },
      ),
    ).rejects.toThrow();
    const after = await scalar(
      'SELECT "balanceCached" FROM "TenantEmailAccount" WHERE "tenantId" = $1',
      [T2],
    );
    expect(after.balanceCached).toBe(before.balanceCached);
  });
});
