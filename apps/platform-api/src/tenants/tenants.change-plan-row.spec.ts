import { resolveChangePlanRow } from "../billing/change-plan-row";
import { TenantsService } from "./tenants.service";
import { attachSqlFake, withActor } from "../__tests__/sql-fake";

/**
 * P9 integration adapter spec: TenantsService.changePlanRow /
 * prepareChangePlanRow bridge batch C's interface to batch B's
 * free function. Money-path equivalence itself is golden-proven
 * (platform-p9b); this pins the glue — resolve no longer fails
 * closed, prepare validation/tax snapshot, descriptor as extra
 * in-tx audit row, refresh only as immediate afterCommit.
 */

const TENANT = {
  id: "t1",
  slug: "acme",
  name: "Acme",
  status: "ACTIVE",
  isSystem: false,
  ownerEmail: "o@example.com",
  ownerPhone: null,
  mediaRetentionDays: null,
  planVersionId: "v1",
  trialEndsAt: null,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  graceEndsAt: null,
  suspendedAt: null,
  deletedAt: null,
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  updatedAt: new Date("2026-12-01T00:00:00.000Z"),
};

function makeService(prismaOverrides: Record<string, unknown> = {}) {
  const prisma: any = {
    tenant: { findUnique: jest.fn(async () => TENANT) },
    planVersion: {
      findUnique: jest.fn(async ({ where }: any) => ({
        id: where.id,
        planId: "p2",
        archivedAt: null,
        pricing: null,
        plan: { name: where.id === "v2" ? "Pro" : "Basic" },
      })),
    },
    subscription: {
      findUnique: jest.fn(async () => ({
        id: "s1",
        planVersionId: "v1",
        status: "ACTIVE",
        currentPeriodStart: new Date("2026-12-01T00:00:00.000Z"),
        currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
        planVersion: { pricing: null, plan: { name: "Basic" } },
      })),
    },
    ...prismaOverrides,
  };
  const refresh = { pushRefresh: jest.fn(async () => ({ ok: true })) };
  const settings = { getTax: jest.fn(() => ({ ratePercent: 15, inclusive: true })) };
  const audit = { record: jest.fn() };
  const service = withActor(new TenantsService(
    {} as never,
    audit as never,
    settings as never,
    {} as never,
    {} as never,
    refresh as never,
    {} as never,
    {
      resolveForSubscription: jest.fn(),
      fetchPeriodUsage: jest.fn(),
    } as never,
    {} as never,
    {} as never,
    undefined,
    attachSqlFake(prisma, audit) as never,
  ));
  return { service, prisma, refresh, settings };
}

describe("TenantsService changePlanRow adapter (P9 integration)", () => {
  it("resolveChangePlanRow finds both legs on the real service", () => {
    const { service } = makeService();
    const provider = resolveChangePlanRow(service);
    expect(typeof provider.changePlanRow).toBe("function");
    expect(typeof provider.prepareChangePlanRow).toBe("function");
  });

  it("prepare: validation order + tax snapshot, no close-out when not metered", async () => {
    const { service } = makeService();
    const prepared = await service.prepareChangePlanRow("t1", {
      planVersionId: "v2",
      effectiveAt: "immediate",
    });
    expect(prepared.closeOut).toBeNull();
    expect(prepared.closeOutFor).toBeNull();
    expect(prepared.tax).toEqual({ ratePercent: 15, inclusive: true });
    expect(prepared.now).toBeInstanceOf(Date);

    await expect(
      service.prepareChangePlanRow("t1", {
        planVersionId: "v2",
        effectiveAt: "next_period",
        couponCode: "X",
      }),
    ).rejects.toThrow(
      "A coupon plan change must apply immediately, not next period",
    );
  });

  it("prepare: missing tenant fails with the changePlan message, pre-tx", async () => {
    const { service } = makeService({
      tenant: { findUnique: jest.fn(async () => null) },
    });
    await expect(
      service.prepareChangePlanRow("nope", { planVersionId: "v2" }),
    ).rejects.toThrow("Tenant not found");
  });

  it("tx leg next_period: descriptor lands as extra in-tx audit row, no afterCommit/refresh", async () => {
    const { service, refresh } = makeService();
    const calls: Array<{ text: string; params: readonly unknown[] }> = [];
    const subRow = {
      id: "s1",
      planVersionId: "v1",
      status: "ACTIVE",
      currentPeriodStart: "2026-12-01T00:00:00.000",
      currentPeriodEnd: "2027-01-01T00:00:00.000",
      oldPrice: "999",
      oldCurrency: "BDT",
      oldPricing: null,
      oldPlanName: "Basic",
    };
    const tx: any = {
      query: jest.fn(async (text: string, params: readonly unknown[] = []) => {
        calls.push({ text, params });
        if (text.includes('FROM "Tenant" AS t')) return [TENANT];
        if (text.includes('FROM "PlanVersion" pv'))
          return [
            {
              id: "v2",
              planId: "p2",
              price: "2499",
              currency: "BDT",
              interval: "MONTHLY",
              intervalDays: null,
              features: {},
              limits: {},
              archivedAt: null,
              planName: "Pro",
            },
          ];
        if (text.includes('FROM "Subscription" s')) return [subRow];
        if (text.includes("FOR UPDATE")) return [{ id: "s1" }];
        if (text.includes('UPDATE "Subscription"')) return [{ id: "s1" }];
        if (text.includes('INSERT INTO "AuditLog"')) return [{ id: "a1" }];
        throw new Error(`unexpected query: ${text}`);
      }),
    };
    const prepared = await service.prepareChangePlanRow("t1", {
      planVersionId: "v2",
      effectiveAt: "next_period",
    });
    const result = await service.changePlanRow(
      tx,
      "t1",
      { planVersionId: "v2", effectiveAt: "next_period" },
      "op-1",
      prepared,
    );
    expect(result.effectiveAt).toBe("next_period");
    expect(result.pendingPlanVersionId).toBe("v2");
    expect(result.afterCommit).toBeUndefined();
    expect(refresh.pushRefresh).not.toHaveBeenCalled();
    const audits = calls.filter((c) => c.text.includes('INSERT INTO "AuditLog"'));
    expect(audits).toHaveLength(1);
    // [id, PLATFORM, actorId, tenantId, action, entity, entityId, before, after]
    expect(audits[0].params[1]).toBe("PLATFORM");
    expect(audits[0].params[2]).toBe("op-1");
    expect(audits[0].params[3]).toBe("t1");
    expect(audits[0].params[4]).toBe("tenant.plan.change.scheduled");
    expect(JSON.parse(audits[0].params[7] as string)).toEqual({
      planVersionId: "v1",
    });
  });
});
