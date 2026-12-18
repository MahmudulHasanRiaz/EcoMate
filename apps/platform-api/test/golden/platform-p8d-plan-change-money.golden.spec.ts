/**
 * Golden equivalence, platform P8-D plan-change-requests money
 * (plan-change-requests.money closure, proposed — see service
 * header). Real embedded PostgreSQL, no mocks: row closures run
 * inside PlatformDatabaseService.withPlatform as platform_app with
 * the exact audit descriptors PlanChangeRequestsService passes,
 * proving create whole-op (six pre-reads + coupon validation +
 * INSERT, advisory-lock pending race), approvePayment leg
 * (FOR UPDATE guard + amountDueFor + proof/PAID verification +
 * conditional claim, concurrent exactly-once), exact bignumber
 * discount/amount-due (float divergence pinned), D1 audit-in-tx
 * fail-closed, and resolveRequestedAddOnRows.
 *
 * Purpose 'plan-change-requests.money' is not registered yet
 * (shared context.ts/registry/env are coordinator-owned), so this
 * golden mints the registered money purpose 'plan-change-requests.money' as a
 * STAND-IN (roles SUPERADMIN/BILLING — the same union
 * plan-change-requests.money must register). Switch MONEY_PURPOSE
 * at integration. apply() is pinned on Prisma (TenantsService
 * .changePlan has no PlatformTx form) and is NOT exercised here.
 */
process.env.TZ = "UTC";

import { randomUUID } from "node:crypto";
import { Client } from "pg";
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
} from "../../src/database";
import { bootGoldenDb } from "./embedded-pg";
import {
  amountDueForRow,
  approvePlanChangePaymentRow,
  couponDiscountText,
  createPlanChangeRequestRow,
  resolveRequestedAddOnRows,
} from "../../src/plan-change-requests/plan-change-requests.drizzle";

const MONEY_PURPOSE = "plan-change-requests.money" as never;
const OP = "11111111-1111-4111-8111-111111111111";
const T = (n: number) =>
  `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const PLAN_BASIC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const PLAN_PRO = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const PLAN_PRIVATE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
const V_BASIC = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const V_PRO = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const V_PRO_OLD = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3";
const V_PRIVATE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4";
const ADDON1 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const NOW = "2026-12-01T00:00:00.000";

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "PlanChangeRequestStatus" AS ENUM ('PENDING','APPLIED','REJECTED');
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT','OPEN','PAID','VOID','UNCOLLECTIBLE');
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
CREATE TABLE "Subscription" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL UNIQUE REFERENCES "Tenant"("id")
);
CREATE TABLE "AddOn" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "price" DECIMAL(12,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'BDT',
  "sortOrder" INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE "SubscriptionAddOn" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "subscriptionId" TEXT NOT NULL REFERENCES "Subscription"("id"),
  "addOnId" TEXT NOT NULL REFERENCES "AddOn"("id"),
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "endedAt" TIMESTAMP(3), "trialGranted" BOOLEAN NOT NULL DEFAULT false,
  "quantity" INTEGER NOT NULL DEFAULT 1, "confirmedAt" TIMESTAMP(3)
);
CREATE TABLE "Invoice" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "number" TEXT NOT NULL UNIQUE,
  "status" "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
  "total" DECIMAL(12,2) NOT NULL,
  "dueAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "PaymentProof" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "invoiceId" TEXT, "tenantId" TEXT NOT NULL REFERENCES "Tenant"("id"),
  "amount" DECIMAL(12,2) NOT NULL, "status" TEXT NOT NULL DEFAULT 'PENDING'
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

const sysCreate = (tenantId: string, input: Record<string, unknown>) =>
  db.withPlatform(
    mintSystemContext({
      job: "internal-plan-change-requests",
      purpose: MONEY_PURPOSE,
      operationClass: "money",
      tenantIds: [tenantId],
    }),
    (tx) =>
      createPlanChangeRequestRow(tx, {
        id: randomUUID(),
        tenantId,
        targetPlanId: PLAN_PRO,
        note: null,
        requestedBy: null,
        couponsAvailable: true,
        ...input,
      } as never),
    {
      audit: (created: never) => {
        const c = created as {
          row: { id: string; targetPlanId: string; targetPlanVersionId: string };
          paymentStatus: string;
          couponCode: string | null;
        };
        return {
          action: "plan-change-request.created",
          entity: "PlanChangeRequest",
          entityId: c.row.id,
          tenantId,
          after: {
            status: "PENDING",
            targetPlanId: c.row.targetPlanId,
            targetPlanVersionId: c.row.targetPlanVersionId,
            paymentStatus: c.paymentStatus,
            couponCode: c.couponCode,
            requestedBy: null,
          },
        };
      },
    },
  );

const opApprove = (id: string) =>
  db.withPlatform(
    mintOperatorContext({
      operatorId: OP,
      role: "BILLING" as never,
      purpose: MONEY_PURPOSE,
      operationClass: "money",
    }),
    (tx) => approvePlanChangePaymentRow(tx, id, true),
    {
      audit: (approved: never) => {
        const a = approved as { tenantId: string; amountDueText: string };
        return {
          action: "plan-change-request.payment-approved",
          entity: "PlanChangeRequest",
          entityId: id,
          tenantId: a.tenantId,
          before: { paymentStatus: "PENDING_APPROVAL" },
          after: {
            paymentStatus: "APPROVED",
            amountDue: Number(a.amountDueText),
          },
        };
      },
    },
  );

async function seedTenant(n: number, planVersionId: string | null) {
  await owner.query(
    'INSERT INTO "Tenant" (id,name,slug,"planVersionId") VALUES ($1,$2,$3,$4)',
    [T(n), `T${n}`, `t${n}`, planVersionId],
  );
}
async function audits(action: string, entityId?: string) {
  const r = entityId
    ? await owner.query(
        'SELECT * FROM "AuditLog" WHERE action=$1 AND "entityId"=$2',
        [action, entityId],
      )
    : await owner.query('SELECT * FROM "AuditLog" WHERE action=$1', [action]);
  return r.rows;
}
async function requestRow(id: string) {
  const r = await owner.query(
    'SELECT * FROM "PlanChangeRequest" WHERE id=$1',
    [id],
  );
  return r.rows[0];
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(
    `[golden-platform-p8d-plan-change-money] mode=${golden.mode} server=${golden.serverVersion}`,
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
    `INSERT INTO "Plan" (id,slug,name,"isPublic") VALUES
     ($1,'basic','Basic',true),($2,'pro','Pro',true),($3,'private','Private',false)`,
    [PLAN_BASIC, PLAN_PRO, PLAN_PRIVATE],
  );
  // Basic 999.00; Pro latest v2 2499.00 (v1 archived 1999 must not pin).
  await owner.query(
    `INSERT INTO "PlanVersion" (id,"planId",version,price,"archivedAt","updatedAt") VALUES
     ($1,$5,1,999.00,NULL,$8),($2,$6,2,2499.00,NULL,$8),
     ($3,$6,1,1999.00,$8,$8),($4,$7,1,4999.00,NULL,$8)`,
    [V_BASIC, V_PRO, V_PRO_OLD, V_PRIVATE, PLAN_BASIC, PLAN_PRO, PLAN_PRIVATE, NOW],
  );
  await owner.query(
    `INSERT INTO "Coupon" (id,code,type,value,"updatedAt") VALUES
     ('dddddddd-dddd-4ddd-8ddd-ddddddddddd1','OWN100','PERCENT',100,$1),
     ('dddddddd-dddd-4ddd-8ddd-ddddddddddd2','HALF','PERCENT',50,$1),
     ('dddddddd-dddd-4ddd-8ddd-ddddddddddd3','FLAT2000','FIXED',2000,$1)`,
    [NOW],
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
      applicationName: "ecomate-platform-golden-p8d-plan-change-money",
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe("exact money (unit)", () => {
  it("PERCENT discount rounds once HALF_UP; float discountFor diverges (pinned)", () => {
    const floatRound2 = (v: number) =>
      Math.round((v + Number.EPSILON) * 100) / 100;
    // 50% of 4.27 = 2.135 exact -> 2.14; float path gives 2.13.
    expect(floatRound2((4.27 * 50) / 100)).toBe(2.13);
    expect(couponDiscountText({ type: "PERCENT", value: "50.00" }, "4.27")).toBe("2.14");
    expect(couponDiscountText({ type: "FIXED", value: "2000.00" }, "2499.00")).toBe("2000.00");
    expect(couponDiscountText({ type: "FIXED", value: "9999.00" }, "2499.00")).toBe("2499.00");
  });
});

describe("create whole-op", () => {
  it("upgrade pins latest version, PENDING_APPROVAL, SYSTEM audit in-tx", async () => {
    await seedTenant(1, V_BASIC);
    const r = await sysCreate(T(1), {});
    expect(r.row.targetPlanVersionId).toBe(V_PRO);
    expect(r.amountDueText).toBe("1500.00");
    expect(r.paymentStatus).toBe("PENDING_APPROVAL");
    const rows = await audits("plan-change-request.created", r.row.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].actorType).toBe("SYSTEM");
    expect(rows[0].actorId).toBeNull();
  });

  it("concurrent creates: exactly one PENDING, loser 409, one audit", async () => {
    await seedTenant(2, V_BASIC);
    const settled = await Promise.allSettled([
      sysCreate(T(2), {}),
      sysCreate(T(2), {}),
    ]);
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.filter((s) => s.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain(
      "already has a pending",
    );
    const count = await owner.query(
      'SELECT count(*)::int AS c FROM "PlanChangeRequest" WHERE "tenantId"=$1',
      [T(2)],
    );
    expect(count.rows[0].c).toBe(1);
  });

  it("guards: private plan, already-on-plan, verified method, foreign proof", async () => {
    await seedTenant(3, V_BASIC);
    await expect(
      sysCreate(T(3), { targetPlanId: PLAN_PRIVATE }),
    ).rejects.toThrow("not available for plan change requests");
    await expect(
      sysCreate(T(3), { targetPlanId: PLAN_BASIC }),
    ).rejects.toThrow("already on this plan");
    await expect(
      sysCreate(T(3), { payment: { method: "verified" } }),
    ).rejects.toThrow("Automatic payment verification is not available");
    await owner.query(
      'INSERT INTO "PaymentProof" (id,"tenantId",amount,status) VALUES ($1,$2,1500,$3)',
      ["eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1", T(1), "APPROVED"],
    );
    await expect(
      sysCreate(T(3), {
        payment: {
          method: "manual",
          proofId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1",
        },
      }),
    ).rejects.toThrow("Payment proof not found for this tenant");
    const count = await owner.query(
      'SELECT count(*)::int AS c FROM "PlanChangeRequest" WHERE "tenantId"=$1',
      [T(3)],
    );
    expect(count.rows[0].c).toBe(0);
  });

  it("downgrade NOT_REQUIRED; approved proof and 100% coupon APPROVED", async () => {
    await seedTenant(4, V_PRO);
    const down = await sysCreate(T(4), { targetPlanId: PLAN_BASIC });
    expect(down.paymentStatus).toBe("NOT_REQUIRED");
    expect(down.amountDueText).toBe("-1500.00");

    await seedTenant(5, V_BASIC);
    await owner.query(
      'INSERT INTO "PaymentProof" (id,"tenantId",amount,status) VALUES ($1,$2,1500,$3)',
      ["eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2", T(5), "APPROVED"],
    );
    const withProof = await sysCreate(T(5), {
      payment: {
        method: "manual",
        proofId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2",
      },
    });
    expect(withProof.paymentStatus).toBe("APPROVED");

    await seedTenant(6, V_BASIC);
    const withCoupon = await sysCreate(T(6), { couponCode: " own100 " });
    expect(withCoupon.paymentStatus).toBe("APPROVED");
    expect(withCoupon.couponCode).toBe("OWN100");
    expect(withCoupon.couponDiscountText).toBe("2499.00");
  });

  it("trial add-on choice validated in-tx; unknown rejected, choice stored", async () => {
    await seedTenant(7, V_BASIC);
    const sub = "ffffffff-ffff-4fff-8fff-fffffffffff1";
    await owner.query('INSERT INTO "Subscription" (id,"tenantId") VALUES ($1,$2)', [
      sub,
      T(7),
    ]);
    await owner.query(
      'INSERT INTO "SubscriptionAddOn" (id,"subscriptionId","addOnId","trialGranted") VALUES ($1,$2,$3,true)',
      ["ffffffff-ffff-4fff-8fff-fffffffffff2", sub, ADDON1],
    );
    await expect(sysCreate(T(7), { addOnIds: ["nope"] })).rejects.toThrow(
      "not part of this trial",
    );
    const r = await sysCreate(T(7), { addOnIds: [ADDON1, ADDON1] });
    expect(r.row.addOnChoiceMade).toBe(true);
    expect(r.row.requestedAddOnIds).toEqual([ADDON1]);
  });

  it("D1: audit failure rolls the INSERT back", async () => {
    await seedTenant(8, V_BASIC);
    await expect(
      db.withPlatform(
        mintSystemContext({
          job: "internal-plan-change-requests",
          purpose: MONEY_PURPOSE,
          operationClass: "money",
          tenantIds: [T(8)],
        }),
        (tx) =>
          createPlanChangeRequestRow(tx, {
            id: randomUUID(),
            tenantId: T(8),
            targetPlanId: PLAN_PRO,
            note: null,
            requestedBy: null,
            couponsAvailable: true,
          }),
        {
          audit: () => {
            throw new Error("audit boom");
          },
        },
      ),
    ).rejects.toThrow("audit boom");
    const count = await owner.query(
      'SELECT count(*)::int AS c FROM "PlanChangeRequest" WHERE "tenantId"=$1',
      [T(8)],
    );
    expect(count.rows[0].c).toBe(0);
  });
});

describe("amountDueForRow", () => {
  it("step-up exact, filed coupon reduces, downgrade floors at 0", async () => {
    // T(6) filed OWN100 against V_PRO from Basic: due 0.
    const due = await db.withPlatform(
      mintOperatorContext({
        operatorId: OP,
        role: "BILLING" as never,
        purpose: MONEY_PURPOSE,
        operationClass: "money",
      }),
      (tx) => amountDueForRow(tx, T(6), V_PRO, true),
      {
        audit: {
          action: "test.amount-due",
          entity: "PlanChangeRequest",
          entityId: null,
          tenantId: T(6),
        },
      },
    );
    expect(due).toBe("0.00");
  });
});

describe("approvePayment leg", () => {
  async function pendingRequest(n: number, extra: Record<string, unknown> = {}) {
    await seedTenant(n, V_BASIC);
    const r = await sysCreate(T(n), extra);
    return r.row.id;
  }

  it("approved proof covering due: APPROVED + operator audit", async () => {
    const id = await pendingRequest(10);
    const proofId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee10";
    await owner.query(
      'INSERT INTO "PaymentProof" (id,"tenantId",amount,status) VALUES ($1,$2,1500,$3)',
      [proofId, T(10), "APPROVED"],
    );
    await owner.query(
      'UPDATE "PlanChangeRequest" SET "paymentProofId"=$1 WHERE id=$2',
      [proofId, id],
    );
    const r = await opApprove(id);
    expect(r.amountDueText).toBe("1500.00");
    expect((await requestRow(id)).paymentStatus).toBe("APPROVED");
    const rows = await audits("plan-change-request.payment-approved", id);
    expect(rows).toHaveLength(1);
    expect(rows[0].actorType).toBe("PLATFORM");
    expect(rows[0].actorId).toBe(OP);
  });

  it("short proof but PAID invoice covering due verifies; neither refuses clean", async () => {
    const id = await pendingRequest(11);
    await expect(opApprove(id)).rejects.toThrow("No approved payment found");
    expect((await requestRow(id)).paymentStatus).toBe("PENDING_APPROVAL");
    expect(await audits("plan-change-request.payment-approved", id)).toHaveLength(0);
    await owner.query(
      'INSERT INTO "Invoice" (id,"tenantId",number,status,total,"dueAt","updatedAt") VALUES ($1,$2,$3,$4,1500,$5,$5)',
      [randomUUID(), T(11), "INV-P8D-11", "PAID", NOW],
    );
    await opApprove(id);
    expect((await requestRow(id)).paymentStatus).toBe("APPROVED");
  });

  it("filed FLAT2000 coupon: due floors via discount cap, small proof verifies", async () => {
    // Step-up 1500, discount on target 2000 -> due 0; proof >= 0 verifies.
    const id = await pendingRequest(12, { couponCode: "FLAT2000" });
    expect((await requestRow(id)).paymentStatus).toBe("APPROVED");
    await owner.query(
      'UPDATE "PlanChangeRequest" SET "paymentStatus"=$1 WHERE id=$2',
      ["PENDING_APPROVAL", id],
    );
    const proofId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee12";
    await owner.query(
      'INSERT INTO "PaymentProof" (id,"tenantId",amount,status) VALUES ($1,$2,1,$3)',
      [proofId, T(12), "APPROVED"],
    );
    await owner.query(
      'UPDATE "PlanChangeRequest" SET "paymentProofId"=$1 WHERE id=$2',
      [proofId, id],
    );
    const r = await opApprove(id);
    expect(r.amountDueText).toBe("0.00");
  });

  it("zero due without proof stays unverified (Prisma parity quirk)", async () => {
    const id = await pendingRequest(13, { couponCode: "OWN100" });
    await owner.query(
      'UPDATE "PlanChangeRequest" SET "paymentStatus"=$1 WHERE id=$2',
      ["PENDING_APPROVAL", id],
    );
    await owner.query(
      'INSERT INTO "Invoice" (id,"tenantId",number,status,total,"dueAt","updatedAt") VALUES ($1,$2,$3,$4,9999,$5,$5)',
      [randomUUID(), T(13), "INV-P8D-13", "PAID", NOW],
    );
    await expect(opApprove(id)).rejects.toThrow("No approved payment found");
  });

  it("concurrent approves: exactly one wins, one audit; repeat 409", async () => {
    const id = await pendingRequest(14);
    await owner.query(
      'INSERT INTO "Invoice" (id,"tenantId",number,status,total,"dueAt","updatedAt") VALUES ($1,$2,$3,$4,1500,$5,$5)',
      [randomUUID(), T(14), "INV-P8D-14", "PAID", NOW],
    );
    const settled = await Promise.allSettled([opApprove(id), opApprove(id)]);
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    expect(settled.filter((s) => s.status === "rejected")).toHaveLength(1);
    expect(await audits("plan-change-request.payment-approved", id)).toHaveLength(1);
    await expect(opApprove(id)).rejects.toThrow("already been approved");
  });

  it("NOT_REQUIRED refuses 400-shape; decided refuses 409-shape", async () => {
    await seedTenant(15, V_PRO);
    const down = await sysCreate(T(15), { targetPlanId: PLAN_BASIC });
    await expect(opApprove(down.row.id)).rejects.toThrow(
      "No payment is required",
    );
    await owner.query(
      'UPDATE "PlanChangeRequest" SET status=$1 WHERE id=$2',
      ["REJECTED", down.row.id],
    );
    await expect(opApprove(down.row.id)).rejects.toThrow("already been decided");
  });
});

describe("resolveRequestedAddOnRows", () => {
  it("resolves ids on tx, drops deleted, empty skips", async () => {
    const rows = await db.withPlatform(
      mintOperatorContext({
        operatorId: OP,
        role: "BILLING" as never,
        purpose: MONEY_PURPOSE,
        operationClass: "money",
      }),
      async (tx) => {
        expect(await resolveRequestedAddOnRows(tx, [])).toEqual([]);
        return resolveRequestedAddOnRows(tx, [ADDON1, "gone", ADDON1]);
      },
      {
        audit: {
          action: "test.resolve-addons",
          entity: "AddOn",
          entityId: null,
        },
      },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("SMS");
    expect(String(rows[0].price)).toBe("199");
  });
});
