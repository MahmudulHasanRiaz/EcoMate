import type { PlatformTx } from "../database";
import {
  listConsolePlanChangeRequests,
  listPlanChangeRequestsForTenant,
  planChangeRequestForTenant,
  trialReviewRows,
} from "./plan-change-requests.drizzle";

/**
 * Fake-tx spec for plan-change-requests.reads (P3-C): captures SQL
 * + params and pins exact Prisma shapes (VIEW/CONSOLE includes,
 * full PlanVersion row), Decimal ::text, UTC dates, enum casts,
 * tenant scoping, same-tx add-on resolution and its empty-skip,
 * and trial-review null trees. Real-DB proof is the golden run.
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const RAW_REQUEST: Record<string, unknown> = {
  id: "req-1",
  tenantId: "tenant-1",
  targetPlanId: "plan-1",
  targetPlanVersionId: "version-1",
  status: "PENDING",
  note: null,
  rejectionReason: null,
  requestedAddOnIds: ["addon-1", "addon-gone"],
  addOnChoiceMade: true,
  requestedBy: "user-1",
  decidedBy: null,
  decidedAt: null,
  paymentStatus: "PENDING_APPROVAL",
  paymentProofId: "proof-1",
  couponCode: "SAVE10",
  createdAt: "2026-12-17 09:00:00.000",
  updatedAt: new Date("2026-12-17T10:00:00.000Z"),
  targetPlan_name: "Growth",
};

const RAW_CONSOLE: Record<string, unknown> = {
  ...RAW_REQUEST,
  tenant_id: "tenant-1",
  tenant_name: "ZAMMAM",
  tenant_slug: "zammam",
  pv_id: "version-0",
  pv_planId: "plan-0",
  pv_version: 3,
  pv_price: "2499.00",
  pv_currency: "BDT",
  pv_interval: "MONTHLY",
  pv_intervalDays: null,
  pv_trialDays: 14,
  pv_features: ["inbox"],
  pv_limits: '{"orders":1000}',
  pv_pricing: { baseFee: { amount: 2499 } },
  pv_graceDays: 7,
  pv_effectiveFrom: "2026-12-01 00:00:00.000",
  pv_archivedAt: null,
  pv_isDefault: false,
  pv_createdAt: "2026-12-01 00:00:00.000",
  pv_updatedAt: "2026-12-02 00:00:00.000",
  pv_plan_name: "Starter",
};

describe("listPlanChangeRequestsForTenant / planChangeRequestForTenant", () => {
  it("tenant-scopes, orders createdAt DESC + id tiebreak, maps exact shape", async () => {
    const { tx, calls } = fakeTx([[RAW_REQUEST]]);
    const rows = await listPlanChangeRequestsForTenant(tx, "tenant-1");
    expect(calls[0].text).toContain('WHERE r."tenantId" = $1');
    expect(calls[0].text).toContain('ORDER BY r."createdAt" DESC, r.id DESC');
    expect(calls[0].text).toContain(
      `(r."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
    );
    expect(calls[0].params).toEqual(["tenant-1"]);
    expect(rows[0].targetPlan).toEqual({ name: "Growth" });
    expect(rows[0].createdAt).toEqual(new Date("2026-12-17T09:00:00.000Z"));
    expect(rows[0].decidedAt).toBeNull();
    expect(rows[0].requestedAddOnIds).toEqual(["addon-1", "addon-gone"]);
    // No money/secret columns beyond the Prisma include shape.
    expect(calls[0].text).not.toContain("price");
  });

  it("detail binds id AND tenantId; empty -> null", async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(
      planChangeRequestForTenant(tx, "tenant-1", "req-1"),
    ).resolves.toBeNull();
    expect(calls[0].text).toContain(
      'WHERE r.id = $1 AND r."tenantId" = $2 LIMIT 1',
    );
    expect(calls[0].params).toEqual(["req-1", "tenant-1"]);
  });
});

describe("listConsolePlanChangeRequests", () => {
  it("status bound + enum-cast; add-ons resolved same tx, Decimal exact", async () => {
    const { tx, calls } = fakeTx([
      [RAW_CONSOLE],
      [
        {
          id: "addon-1",
          name: "Inbox",
          price: "499.50",
          currency: "BDT",
        },
      ],
    ]);
    const { rows, addOnRows } = await listConsolePlanChangeRequests(
      tx,
      "PENDING",
    );
    expect(calls).toHaveLength(2);
    expect(calls[0].text).toContain(
      'WHERE r.status = $1::"PlanChangeRequestStatus"',
    );
    expect(calls[0].params).toEqual(["PENDING"]);
    expect(calls[0].text).toContain('pv.price::text AS "pv_price"');
    expect(rows[0].tenant.planVersion?.plan).toEqual({ name: "Starter" });
    expect(rows[0].tenant.planVersion?.price.toString()).toBe("2499");
    expect(JSON.stringify(rows[0].tenant.planVersion?.price)).toBe('"2499"');
    expect(rows[0].tenant.planVersion?.limits).toEqual({ orders: 1000 });
    // Deleted add-on id is queried but simply absent (dropped later).
    expect(calls[1].text).toContain("price::text AS price");
    expect(calls[1].params).toEqual(["addon-1", "addon-gone"]);
    expect(addOnRows[0].price.toString()).toBe("499.5");
  });

  it("no status -> no WHERE; no add-on choice -> add-on query skipped", async () => {
    const noChoice = {
      ...RAW_CONSOLE,
      addOnChoiceMade: false,
      requestedAddOnIds: [],
      pv_id: null,
    };
    const { tx, calls } = fakeTx([[noChoice]]);
    const { rows, addOnRows } = await listConsolePlanChangeRequests(tx);
    expect(calls).toHaveLength(1);
    expect(calls[0].text).not.toContain("WHERE");
    expect(rows[0].tenant.planVersion).toBeNull();
    expect(addOnRows).toEqual([]);
  });
});

describe("trialReviewRows", () => {
  it("maps tenant/subscription/add-ons/plan + pending, Decimal exact", async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: "tenant-1",
          name: "ZAMMAM",
          graceEndsAt: "2026-12-20 00:00:00.000",
          sub_id: "sub-1",
          sub_status: "TRIAL",
          sub_trialEndsAt: "2026-12-19 00:00:00.000",
          plan_name: "Trial",
          plan_slug: "trial",
        },
      ],
      [{ id: "req-1" }],
      [
        {
          id: "sa-1",
          subscriptionId: "sub-1",
          addOnId: "addon-1",
          startedAt: "2026-12-05 00:00:00.000",
          endedAt: null,
          trialGranted: true,
          quantity: 2,
          confirmedAt: null,
          ao_id: "addon-1",
          ao_slug: "inbox",
          ao_name: "Inbox",
          ao_price: "499.50",
          ao_currency: "BDT",
        },
      ],
    ]);
    const { tenant, hasPendingRequest } = await trialReviewRows(tx, "tenant-1");
    expect(calls).toHaveLength(3);
    expect(calls[1].text).toContain(
      `status = 'PENDING'::"PlanChangeRequestStatus"`,
    );
    expect(calls[2].text).toContain('sa."trialGranted" = true');
    expect(calls[2].text).toContain('sa."endedAt" IS NULL');
    expect(calls[2].text).toContain('ORDER BY ao."sortOrder" ASC, ao.id ASC');
    expect(hasPendingRequest).toBe(true);
    expect(tenant?.planVersion).toEqual({
      plan: { name: "Trial", slug: "trial" },
    });
    expect(tenant?.subscription?.addOns[0].addOn.price.toString()).toBe(
      "499.5",
    );
    expect(tenant?.subscription?.addOns[0].confirmedAt).toBeNull();
    expect(tenant?.graceEndsAt).toEqual(new Date("2026-12-20T00:00:00.000Z"));
  });

  it("absent tenant -> null, no follow-up queries", async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(trialReviewRows(tx, "nope")).resolves.toEqual({
      tenant: null,
      hasPendingRequest: false,
    });
    expect(calls).toHaveLength(1);
  });

  it("no subscription/planVersion -> null trees, add-on query skipped", async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: "tenant-1",
          name: "X",
          graceEndsAt: null,
          sub_id: null,
          sub_status: null,
          sub_trialEndsAt: null,
          plan_name: null,
          plan_slug: null,
        },
      ],
      [],
    ]);
    const { tenant, hasPendingRequest } = await trialReviewRows(tx, "tenant-1");
    expect(calls).toHaveLength(2);
    expect(tenant?.subscription).toBeNull();
    expect(tenant?.planVersion).toBeNull();
    expect(hasPendingRequest).toBe(false);
  });
});

describe("plan-change-requests.writes (P4-E safe)", () => {
  it("insertPlanChangeRequest: bound INSERT, PENDING cast, VIEW shape", async () => {
    const { insertPlanChangeRequest } = await import(
      "./plan-change-requests.drizzle"
    );
    const { tx, calls } = fakeTx([[RAW_REQUEST]]);
    const row = await insertPlanChangeRequest(tx, {
      id: "req-1",
      tenantId: "tenant-1",
      targetPlanId: "plan-1",
      targetPlanVersionId: "version-1",
      note: null,
      paymentStatus: "PENDING_APPROVAL",
      paymentProofId: "proof-1",
      couponCode: "SAVE10",
      requestedAddOnIds: ["addon-1"],
      addOnChoiceMade: true,
      requestedBy: "user-1",
    });
    expect(calls[0].text).toContain('INSERT INTO "PlanChangeRequest"');
    expect(calls[0].text).toContain(`'PENDING'::"PlanChangeRequestStatus"`);
    expect(calls[0].text).toContain(`JOIN "Plan" tp`);
    expect(calls[0].params).toEqual([
      "req-1",
      "tenant-1",
      "plan-1",
      "version-1",
      null,
      ["addon-1"],
      true,
      "user-1",
      "PENDING_APPROVAL",
      "proof-1",
      "SAVE10",
    ]);
    expect(row.targetPlan).toEqual({ name: "Growth" });
    expect(row.status).toBe("PENDING");
  });

  it("rejectPlanChangeRequest: conditional claim, decided/updated share instant", async () => {
    const { rejectPlanChangeRequest } = await import(
      "./plan-change-requests.drizzle"
    );
    const decidedAt = new Date("2026-12-17T12:00:00.000Z");
    const { tx, calls } = fakeTx([[{ id: "req-1" }]]);
    expect(
      await rejectPlanChangeRequest(tx, {
        id: "req-1",
        reason: "No",
        decidedBy: "op-1",
        decidedAt,
      }),
    ).toBe(true);
    expect(calls[0].text).toContain(
      `status = 'REJECTED'::"PlanChangeRequestStatus"`,
    );
    expect(calls[0].text).toContain(
      `WHERE id = $1 AND status = 'PENDING'::"PlanChangeRequestStatus" AND "decidedAt" IS NULL`,
    );
    expect(calls[0].params).toEqual([
      "req-1",
      "No",
      "op-1",
      "2026-12-17T12:00:00.000Z",
    ]);
    const lost = fakeTx([[]]);
    expect(
      await rejectPlanChangeRequest(lost.tx, {
        id: "req-1",
        reason: "No",
        decidedBy: null,
        decidedAt,
      }),
    ).toBe(false);
  });

  it("consolePlanChangeRequest: console shape + add-on resolution, null miss", async () => {
    const { consolePlanChangeRequest } = await import(
      "./plan-change-requests.drizzle"
    );
    const { tx, calls } = fakeTx([
      [RAW_CONSOLE],
      [
        {
          id: "addon-1",
          name: "Inbox",
          price: "499.00",
          currency: "BDT",
        },
      ],
    ]);
    const found = await consolePlanChangeRequest(tx, "req-1");
    expect(calls[0].text).toContain("WHERE r.id = $1 LIMIT 1");
    expect(found?.row.tenant.name).toBe("ZAMMAM");
    expect(found?.addOnRows[0].price.toString()).toBe("499");
    const miss = fakeTx([[]]);
    expect(await consolePlanChangeRequest(miss.tx, "gone")).toBeNull();
  });
});
