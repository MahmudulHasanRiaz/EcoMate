/**
 * Golden equivalence, platform P9-C PCR apply + quotes accept
 * (plan-change-requests.money / billing.money closures, flags
 * OFF). Real embedded PostgreSQL, no mocks for the row closures:
 * applyPlanChangeRequestRow / acceptQuoteRow run inside
 * PlatformDatabaseService.withPlatform as platform_app with the
 * exact audit descriptors the services pass.
 *
 * changePlanRow(tx) is stubbed here per the locally-declared
 * interface in src/billing/change-plan-row.ts — the stub
 * switches Tenant.planVersionId on the caller's tx (proving
 * same-tx atomicity: a stub throw rolls back
 * claim/overrides/mark) and records its input. The real leg
 * (TenantsService adapter over batch B, wired P9 integration)
 * is golden-proven in platform-p9b + adapter unit spec
 * (tenants.change-plan-row.spec.ts); this schema has no
 * Subscription/Invoice tables for a composed run.
 */
process.env.TZ = "UTC";

import { randomUUID } from "node:crypto";
import { Client } from "pg";
import {
  PlatformDatabaseService,
  mintOperatorContext,
} from "../../src/database";
import { bootGoldenDb } from "./embedded-pg";
import { applyPlanChangeRequestRow } from "../../src/plan-change-requests/plan-change-requests.drizzle";
import { acceptQuoteRow } from "../../src/billing/billing.money.drizzle";
import type {
  ChangePlanRowFn,
  ChangePlanRowInput,
} from "../../src/billing/change-plan-row";

const PCR_PURPOSE = "plan-change-requests.money" as never;
const BILLING_PURPOSE = "billing.money" as never;
const OP = "11111111-1111-4111-8111-111111111111";
const T = (n: number) =>
  `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const PLAN_BASIC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const PLAN_PRO = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const V_BASIC = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const V_PRO = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const ADDON1 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const NOW = "2026-12-01T00:00:00.000";

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "PlanChangeRequestStatus" AS ENUM ('PENDING','APPLIED','REJECTED');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL, "role" TEXT NOT NULL
);
CREATE TABLE "Plan" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isPublic" BOOLEAN NOT NULL DEFAULT true
);
CREATE TABLE "PlanVersion" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "planId" TEXT NOT NULL REFERENCES "Plan"("id"),
  "version" INTEGER NOT NULL, "price" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "interval" TEXT NOT NULL DEFAULT 'MONTHLY',
  "intervalDays" INTEGER, "trialDays" INTEGER NOT NULL DEFAULT 14,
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
  "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL UNIQUE, "planVersionId" TEXT
);
CREATE TABLE "AddOn" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "price" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "sortOrder" INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE "PlanChangeRequest" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "targetPlanId" TEXT NOT NULL REFERENCES "Plan"("id"),
  "targetPlanVersionId" TEXT NOT NULL REFERENCES "PlanVersion"("id"),
  "status" "PlanChangeRequestStatus" NOT NULL DEFAULT 'PENDING',
  "note" TEXT, "rejectionReason" TEXT,
  "requestedAddOnIds" TEXT[] NOT NULL DEFAULT '{}',
  "addOnChoiceMade" BOOLEAN NOT NULL DEFAULT false,
  "requestedBy" TEXT, "decidedBy" TEXT, "decidedAt" TIMESTAMP(3),
  "paymentStatus" TEXT NOT NULL DEFAULT 'NOT_REQUIRED',
  "paymentProofId" TEXT, "couponCode" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Quote" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "planId" TEXT NOT NULL, "planVersionId" TEXT,
  "pricing" JSONB NOT NULL DEFAULT '{}',
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "validUntil" TIMESTAMP(3), "note" TEXT, "createdById" TEXT,
  "sentAt" TIMESTAMP(3), "decidedAt" TIMESTAMP(3),
  "declineReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "TenantPricingOverride" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL, "key" TEXT NOT NULL,
  "value" DECIMAL(12,4) NOT NULL, "note" TEXT,
  "createdBy" TEXT, "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("tenantId", "key")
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

/** Batch-B stub: same-tx tenant switch + call recording. */
function stubChangePlan(opts: { fail?: boolean } = {}) {
  const calls: Array<{
    tenantId: string;
    input: ChangePlanRowInput;
    actorId?: string;
    prepared?: unknown;
  }> = [];
  const fn: ChangePlanRowFn = async (tx, tenantId, input, actorId, prepared) => {
    calls.push({ tenantId, input, actorId, prepared });
    if (opts.fail) throw new Error("changePlan boom");
    await tx.query(
      'UPDATE "Tenant" SET "planVersionId" = $2 WHERE id = $1',
      [tenantId, input.planVersionId],
    );
    return {};
  };
  return { fn, calls };
}

const opCtx = (purpose: never) =>
  mintOperatorContext({
    operatorId: OP,
    role: "BILLING" as never,
    purpose,
    operationClass: "money",
  });

const opApply = (id: string, changePlanRow: ChangePlanRowFn) =>
  db.withPlatform(
    opCtx(PCR_PURPOSE),
    (tx) => applyPlanChangeRequestRow(tx, id, {}, OP, changePlanRow),
    {
      audit: (applied: never) => {
        const a = applied as {
          tenantId: string;
          targetPlanVersionId: string;
          effectiveAt: string;
          requestedAddOnIds: string[] | null;
          addOnChoiceMade: boolean;
        };
        return {
          action: "plan-change-request.applied",
          entity: "PlanChangeRequest",
          entityId: id,
          tenantId: a.tenantId,
          before: { status: "PENDING" },
          after: {
            status: "APPLIED",
            targetPlanVersionId: a.targetPlanVersionId,
            effectiveAt: a.effectiveAt,
            requestedAddOnIds: a.requestedAddOnIds,
            addOnChoiceMade: a.addOnChoiceMade,
          },
        };
      },
    },
  );

const opAccept = (id: string, changePlanRow: ChangePlanRowFn) =>
  db.withPlatform(
    opCtx(BILLING_PURPOSE),
    (tx) => acceptQuoteRow(tx, id, OP, changePlanRow),
    {
      audit: (accepted: never) => {
        const a = accepted as { tenantId: string; planVersionId: string | null };
        return {
          action: "billing.quote.accepted",
          entity: "Quote",
          entityId: id,
          tenantId: a.tenantId,
          after: { planVersionId: a.planVersionId },
        };
      },
    },
  );

async function seedTenant(n: number) {
  await owner.query(
    'INSERT INTO "Tenant" (id,name,slug,"planVersionId") VALUES ($1,$2,$3,$4)',
    [T(n), `T${n}`, `t${n}`, V_BASIC],
  );
}
async function seedRequest(
  n: number,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const id = randomUUID();
  await owner.query(
    `INSERT INTO "PlanChangeRequest" (id,"tenantId","targetPlanId",
     "targetPlanVersionId",status,"paymentStatus","couponCode",
     "requestedAddOnIds","addOnChoiceMade","updatedAt")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      id,
      T(n),
      PLAN_PRO,
      V_PRO,
      extra.status ?? "PENDING",
      extra.paymentStatus ?? "APPROVED",
      extra.couponCode ?? null,
      extra.requestedAddOnIds ?? [],
      extra.addOnChoiceMade ?? false,
      NOW,
    ],
  );
  return id;
}
async function seedQuote(
  n: number,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const id = randomUUID();
  await owner.query(
    `INSERT INTO "Quote" (id,"tenantId","planId","planVersionId",
     pricing,status,"validUntil","updatedAt")
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)`,
    [
      id,
      T(n),
      PLAN_PRO,
      V_PRO,
      JSON.stringify(extra.pricing ?? {}),
      extra.status ?? "SENT",
      extra.validUntil ?? "2027-01-01T00:00:00.000",
      NOW,
    ],
  );
  return id;
}
async function audits(action: string, entityId: string) {
  const r = await owner.query(
    'SELECT * FROM "AuditLog" WHERE action=$1 AND "entityId"=$2',
    [action, entityId],
  );
  return r.rows;
}
async function one(sql: string, params: unknown[]) {
  const r = await owner.query(sql, params);
  return r.rows[0];
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p9c-apply-accept] mode=${golden.mode} server=${golden.serverVersion}`,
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
    `INSERT INTO "Plan" (id,slug,name) VALUES ($1,'basic','Basic'),($2,'pro','Pro')`,
    [PLAN_BASIC, PLAN_PRO],
  );
  await owner.query(
    `INSERT INTO "PlanVersion" (id,"planId",version,price,"updatedAt") VALUES
     ($1,$3,1,999.00,$5),($2,$4,1,2499.00,$5)`,
    [V_BASIC, V_PRO, PLAN_BASIC, PLAN_PRO, NOW],
  );
  await owner.query(
    'INSERT INTO "AddOn" (id,slug,name,price) VALUES ($1,$2,$3,$4)',
    [ADDON1, "sms", "SMS", "199.00"],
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
      applicationName: "ecomate-platform-golden-p9c-apply-accept",
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe("PCR apply whole-op", () => {
  it("claim + changePlanRow + APPLIED + audit in one tx; add-on choice + coupon threaded", async () => {
    await seedTenant(1);
    const id = await seedRequest(1, {
      couponCode: "OWN100",
      requestedAddOnIds: [ADDON1],
      addOnChoiceMade: true,
    });
    const stub = stubChangePlan();
    const r = await opApply(id, stub.fn);
    expect(r.row.status).toBe("APPLIED");
    expect(r.row.decidedBy).toBe(OP);
    expect(r.addOnRows.map((a) => a.id)).toEqual([ADDON1]);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0].input).toEqual({
      planVersionId: V_PRO,
      effectiveAt: undefined,
      keepAddOnIds: [ADDON1],
      couponCode: "OWN100",
    });
    const tenant = await one('SELECT "planVersionId" FROM "Tenant" WHERE id=$1', [T(1)]);
    expect(tenant.planVersionId).toBe(V_PRO);
    const rows = await audits("plan-change-request.applied", id);
    expect(rows).toHaveLength(1);
    expect(rows[0].actorId).toBe(OP);
    expect(rows[0].after.requestedAddOnIds).toEqual([ADDON1]);
  });

  it("guards: 404 / decided 409 / payment-pending 409, stub never called", async () => {
    await seedTenant(2);
    const stub = stubChangePlan();
    await expect(opApply(randomUUID(), stub.fn)).rejects.toThrow(
      "Plan change request not found",
    );
    const decided = await seedRequest(2, { status: "REJECTED" });
    await expect(opApply(decided, stub.fn)).rejects.toThrow(
      "already been decided",
    );
    const unpaid = await seedRequest(2, { paymentStatus: "PENDING_APPROVAL" });
    await expect(opApply(unpaid, stub.fn)).rejects.toThrow(
      "Payment not yet approved",
    );
    expect(stub.calls).toHaveLength(0);
  });

  it("changePlanRow throw rolls claim back: clean PENDING, no audit (D1)", async () => {
    await seedTenant(3);
    const id = await seedRequest(3);
    await expect(opApply(id, stubChangePlan({ fail: true }).fn)).rejects.toThrow(
      "changePlan boom",
    );
    const row = await one(
      'SELECT status,"decidedAt","decidedBy" FROM "PlanChangeRequest" WHERE id=$1',
      [id],
    );
    expect(row.status).toBe("PENDING");
    expect(row.decidedAt).toBeNull();
    expect(row.decidedBy).toBeNull();
    expect(await audits("plan-change-request.applied", id)).toHaveLength(0);
  });

  it("concurrent apply exactly once", async () => {
    await seedTenant(4);
    const id = await seedRequest(4);
    const stub = stubChangePlan();
    const results = await Promise.allSettled([
      opApply(id, stub.fn),
      opApply(id, stub.fn),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(stub.calls).toHaveLength(1);
    expect(await audits("plan-change-request.applied", id)).toHaveLength(1);
  });
});

describe("quotes accept whole-op", () => {
  it("overrides + changePlanRow + ACCEPTED + audits in one tx", async () => {
    await seedTenant(5);
    const id = await seedQuote(5, {
      pricing: {
        overrides: [
          { key: "per_order_rate", value: 2.5555 },
          { key: "base_fee", value: 500 },
        ],
      },
    });
    const stub = stubChangePlan();
    const r = await opAccept(id, stub.fn);
    expect(r.quote.status).toBe("ACCEPTED");
    expect(r.overrideCount).toBe(2);
    expect(r.slug).toBe("t5");
    expect(stub.calls[0].input).toEqual({
      planVersionId: V_PRO,
      effectiveAt: "immediate",
    });
    const overrides = await owner.query(
      'SELECT key, value::text AS value, note FROM "TenantPricingOverride" WHERE "tenantId"=$1 ORDER BY key',
      [T(5)],
    );
    expect(overrides.rows).toEqual([
      { key: "base_fee", value: "500.0000", note: `Quote ${id}` },
      { key: "per_order_rate", value: "2.5555", note: `Quote ${id}` },
    ]);
    expect(await audits("billing.quote.accepted", id)).toHaveLength(1);
    const overrideAudits = await owner.query(
      `SELECT * FROM "AuditLog" WHERE action='tenant.pricing.override.set' AND "tenantId"=$1`,
      [T(5)],
    );
    expect(overrideAudits.rows).toHaveLength(2);
  });

  it("guards: draft / expired / unknown override key — nothing applied", async () => {
    await seedTenant(6);
    const stub = stubChangePlan();
    const draft = await seedQuote(6, { status: "DRAFT" });
    await expect(opAccept(draft, stub.fn)).rejects.toThrow(
      "Only a sent quote can be accepted",
    );
    const expired = await seedQuote(6, {
      validUntil: "2020-01-01T00:00:00.000",
    });
    await expect(opAccept(expired, stub.fn)).rejects.toThrow(
      "This quote has expired",
    );
    const badKey = await seedQuote(6, {
      pricing: { overrides: [{ key: "bogus", value: 1 }] },
    });
    await expect(opAccept(badKey, stub.fn)).rejects.toThrow(
      'Unknown override key "bogus"',
    );
    const quote = await one('SELECT status FROM "Quote" WHERE id=$1', [badKey]);
    expect(quote.status).toBe("SENT");
    const overrides = await owner.query(
      'SELECT * FROM "TenantPricingOverride" WHERE "tenantId"=$1',
      [T(6)],
    );
    expect(overrides.rows).toHaveLength(0);
    expect(stub.calls).toHaveLength(0);
  });

  it("changePlanRow throw rolls overrides + mark back (Prisma left overrides applied)", async () => {
    await seedTenant(7);
    const id = await seedQuote(7, {
      pricing: { overrides: [{ key: "per_order_rate", value: 3 }] },
    });
    await expect(
      opAccept(id, stubChangePlan({ fail: true }).fn),
    ).rejects.toThrow("changePlan boom");
    const quote = await one('SELECT status FROM "Quote" WHERE id=$1', [id]);
    expect(quote.status).toBe("SENT");
    const overrides = await owner.query(
      'SELECT * FROM "TenantPricingOverride" WHERE "tenantId"=$1',
      [T(7)],
    );
    expect(overrides.rows).toHaveLength(0);
    expect(await audits("billing.quote.accepted", id)).toHaveLength(0);
  });

  it("concurrent accept exactly once", async () => {
    await seedTenant(8);
    const id = await seedQuote(8, {
      pricing: { overrides: [{ key: "base_fee", value: 100 }] },
    });
    const stub = stubChangePlan();
    const results = await Promise.allSettled([
      opAccept(id, stub.fn),
      opAccept(id, stub.fn),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(stub.calls).toHaveLength(1);
    expect(await audits("billing.quote.accepted", id)).toHaveLength(1);
  });
});
