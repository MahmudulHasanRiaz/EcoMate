import type { PlatformTx } from "../database";
import {
  activePlanRates,
  affectedSubscriptions,
  currentDefaultVersion,
  detailPlan,
  latestPlanVersion,
  listPlans,
  planById,
  planBySlug,
  planVersionForApply,
  planVersionForSetDefault,
} from "./plans.drizzle";

/**
 * Fake-tx spec for plans.reads (P2-A): captures SQL + params and
 * pins ordering/tiebreakers, include assembly, exact select shapes
 * (set-default / apply / affected / PAYG rates) and Decimal-string
 * normalisation. Real-DB shape proof is the golden harness's job.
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

const RAW_PLAN: Record<string, unknown> = {
  id: "plan-1",
  slug: "growth",
  name: "Growth",
  description: null,
  isActive: true,
  isPublic: true,
  isFree: false,
  sortOrder: 2,
  badge: null,
  createdAt: "2026-12-17 10:30:00.000",
  updatedAt: new Date("2026-12-17T11:00:00.000Z"),
};

const RAW_VERSION: Record<string, unknown> = {
  id: "pv-2",
  planId: "plan-1",
  version: 2,
  price: "2499.00",
  currency: "BDT",
  interval: "MONTHLY",
  intervalDays: null,
  trialDays: 14,
  features: ["orders"],
  limits: {},
  pricing: { pricingVersion: 1, metering: { ratePerUnit: 3 } },
  graceDays: 7,
  effectiveFrom: new Date("2026-12-01T00:00:00.000Z"),
  archivedAt: null,
  isDefault: true,
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  updatedAt: new Date("2026-12-01T00:00:00.000Z"),
};

describe("plans.drizzle list/detail", () => {
  it("list orders plans + versions with tiebreakers and assembles", async () => {
    const { tx, calls } = fakeTx([[RAW_PLAN], [RAW_VERSION]]);
    const plans = await listPlans(tx);
    expect(calls[0].text).toContain(
      'ORDER BY p."sortOrder" ASC, p."createdAt" ASC, p.id ASC',
    );
    expect(calls[1].text).toContain("ORDER BY pv.version DESC, pv.id DESC");
    expect(calls[1].params).toEqual(["plan-1"]);
    expect(plans[0].createdAt).toEqual(new Date("2026-12-17T10:30:00.000Z"));
    expect((plans[0].versions as any[])[0].price).toBe("2499");
  });

  it("detail returns null when absent, versions [] when none", async () => {
    const missing = fakeTx([[]]);
    await expect(detailPlan(missing.tx, "nope")).resolves.toBeNull();
    const { tx } = fakeTx([[RAW_PLAN], []]);
    expect((await detailPlan(tx, "plan-1"))?.versions).toEqual([]);
  });
});

describe("plans.drizzle scalar reads", () => {
  it("planById / planBySlug / latestPlanVersion / currentDefaultVersion", async () => {
    const a = fakeTx([[RAW_PLAN]]);
    expect((await planById(a.tx, "plan-1"))?.slug).toBe("growth");
    const b = fakeTx([[]]);
    await expect(planBySlug(b.tx, "growth")).resolves.toBeNull();
    expect(b.calls[0].text).toContain("p.slug = $1");
    const c = fakeTx([[RAW_VERSION]]);
    expect((await latestPlanVersion(c.tx, "plan-1"))?.version).toBe(2);
    expect(c.calls[0].text).toContain("LIMIT 1");
    const d = fakeTx([[{ id: "pv-2" }]]);
    await expect(currentDefaultVersion(d.tx)).resolves.toEqual({
      id: "pv-2",
    });
    expect(d.calls[0].text).toContain('pv."isDefault" = true');
  });

  it("activePlanRates: LATERAL latest pricing, [] when no version", async () => {
    const { tx, calls } = fakeTx([
      [
        { slug: "growth", latestPricing: { metering: { ratePerUnit: 3 } } },
        { slug: "empty", latestPricing: null },
      ],
    ]);
    const rates = await activePlanRates(tx);
    expect(calls[0].text).toContain("LEFT JOIN LATERAL");
    expect(calls[0].text).toContain('p."isActive" = true');
    expect(rates).toEqual([
      {
        slug: "growth",
        versions: [{ pricing: { metering: { ratePerUnit: 3 } } }],
      },
      { slug: "empty", versions: [] },
    ]);
  });

  it("version+plan selects keep exact plan shape per caller", async () => {
    const a = fakeTx([
      [
        {
          ...RAW_VERSION,
          plan_id: "plan-1",
          plan_name: "Growth",
          plan_isActive: true,
        },
      ],
    ]);
    const forDefault = await planVersionForSetDefault(a.tx, "pv-2");
    expect(forDefault?.plan).toEqual({
      id: "plan-1",
      name: "Growth",
      isActive: true,
    });

    const b = fakeTx([
      [{ ...RAW_VERSION, plan_id: "plan-1", plan_name: "Growth" }],
    ]);
    const forApply = await planVersionForApply(b.tx, "pv-2");
    expect(forApply?.plan).toEqual({ id: "plan-1", name: "Growth" });
    expect(b.calls[0].text).not.toContain("plan_isActive");
  });

  it("affectedSubscriptions binds plan/version/statuses and tenant select", async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: "sub-1",
          tenantId: "tenant-1",
          planVersionId: "pv-1",
          status: "ACTIVE",
          startedAt: new Date(),
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(),
          trialEndsAt: null,
          cancelAtPeriodEnd: false,
          canceledAt: null,
          endedAt: null,
          pendingPlanVersionId: null,
          pendingPlanEffectiveAt: null,
          entitlementsSnapshot: {},
          freePeriodsRemaining: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          tenant_id: "tenant-1",
          tenant_name: "Acme",
          tenant_slug: "acme",
        },
      ],
    ]);
    const affected = await affectedSubscriptions(tx, "plan-1", "pv-2");
    expect(calls[0].params).toEqual([
      "plan-1",
      "pv-2",
      "TRIAL",
      "ACTIVE",
      "PAST_DUE",
    ]);
    expect(calls[0].text).toContain('s."planVersionId" <> $2');
    expect(calls[0].text).toContain('::"SubscriptionStatus"');
    expect(affected[0].tenant).toEqual({
      id: "tenant-1",
      name: "Acme",
      slug: "acme",
    });
  });
});

describe("plans.writes (P4-E safe non-money)", () => {
  it("updatePlanMetadata: whitelist SET only, bound params, RETURNING shape", async () => {
    const { updatePlanMetadata } = await import("./plans.drizzle");
    const { tx, calls } = fakeTx([[{ ...RAW_PLAN, name: "Growth X" }]]);
    const row = await updatePlanMetadata(tx, "plan-1", {
      name: "Growth X",
      badge: null,
      sortOrder: 5,
    });
    expect(calls[0].text).toContain(
      'UPDATE "Plan" SET "name" = $1, "sortOrder" = $2, "badge" = $3',
    );
    expect(calls[0].text).toContain(
      `"updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $4 RETURNING`,
    );
    expect(calls[0].text).not.toMatch(/price|pricing/);
    expect(calls[0].params).toEqual(["Growth X", 5, null, "plan-1"]);
    expect(row?.name).toBe("Growth X");
    expect(row?.createdAt).toEqual(new Date("2026-12-17T10:30:00.000Z"));
  });

  it("updatePlanMetadata: empty patch bumps updatedAt only; missing row null", async () => {
    const { updatePlanMetadata } = await import("./plans.drizzle");
    const { tx, calls } = fakeTx([[]]);
    expect(await updatePlanMetadata(tx, "gone", {})).toBeNull();
    expect(calls[0].text).toContain(
      `SET "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1`,
    );
    expect(calls[0].params).toEqual(["gone"]);
  });

  it("setDefaultPlanVersion: lock, clear without bump, set with bump", async () => {
    const { setDefaultPlanVersion } = await import("./plans.drizzle");
    const { tx, calls } = fakeTx([[], [], [{ id: "pv-2" }]]);
    expect(await setDefaultPlanVersion(tx, "pv-2")).toBe(true);
    expect(calls[0].text).toContain(
      "pg_advisory_xact_lock(hashtext('ecomate:plan-version-default'))",
    );
    expect(calls[1].text).toBe(
      `UPDATE "PlanVersion" SET "isDefault" = false WHERE "isDefault" = true`,
    );
    expect(calls[2].text).toContain(
      `SET "isDefault" = true, "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1`,
    );
    expect(calls[2].params).toEqual(["pv-2"]);
    const missing = fakeTx([[], [], []]);
    expect(await setDefaultPlanVersion(missing.tx, "gone")).toBe(false);
  });
});
