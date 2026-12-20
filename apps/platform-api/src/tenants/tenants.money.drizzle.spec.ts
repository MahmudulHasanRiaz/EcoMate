import {
  changePlanAuditDescriptor,
  runTenantsMoney,
  tenantsMoneyEnabled,
  type ChangePlanRowResult,
} from "./tenants.money.drizzle";

const flags = (known: boolean, on: boolean) =>
  ({
    snapshot: () => (known ? [{ key: "tenants.money" }] : []),
    isEnabled: () => on,
  }) as never;
const platformDb = { withPlatform: jest.fn() } as never;

describe("tenantsMoneyEnabled (fail-to-Prisma)", () => {
  it("off without deps, unregistered, or flag off; on only when registered + on", () => {
    expect(tenantsMoneyEnabled({})).toBe(false);
    expect(tenantsMoneyEnabled({ platformDb })).toBe(false);
    expect(
      tenantsMoneyEnabled({ platformDb, closureFlags: flags(false, true) }),
    ).toBe(false);
    expect(
      tenantsMoneyEnabled({ platformDb, closureFlags: flags(true, false) }),
    ).toBe(false);
    expect(
      tenantsMoneyEnabled({ platformDb, closureFlags: flags(true, true) }),
    ).toBe(true);
  });
});

describe("runTenantsMoney identity", () => {
  it("fails closed without operator id+role (no SYSTEM attribution)", () => {
    const deps = { platformDb, closureFlags: flags(true, true) };
    const audit = { action: "x", entity: "Tenant", entityId: "t" };
    expect(() => runTenantsMoney(deps, undefined, audit, async () => 1)).toThrow(
      "Operator identity with role is required",
    );
    expect(() =>
      runTenantsMoney(deps, { id: "u1", role: "" }, audit, async () => 1),
    ).toThrow("Operator identity with role is required");
  });
});

describe("changePlanAuditDescriptor", () => {
  const base = {
    tenant: {} as never,
    tenantId: "t1",
    slug: "acme",
    subscriptionId: "s1",
    beforePlanVersionId: "v1",
    planVersionId: "v2",
    pendingPlanVersionId: null,
    pendingPlanEffectiveAt: null,
    prorationCredit: 10.5,
    invoice: { id: "inv1" },
    usageInvoice: null,
    keptAddOns: [],
    droppedAddOnIds: null,
  } satisfies Partial<ChangePlanRowResult>;

  it("immediate descriptor mirrors Prisma audit.record content", () => {
    const d = changePlanAuditDescriptor({
      ...base,
      effectiveAt: "immediate",
    } as ChangePlanRowResult);
    expect(d.action).toBe("tenant.plan.change");
    expect(d.before).toEqual({ planVersionId: "v1" });
    expect(d.after).toEqual({
      planVersionId: "v2",
      prorationCredit: 10.5,
      invoiceId: "inv1",
      usageInvoiceId: null,
      keptAddOnIds: null,
      droppedAddOnIds: null,
    });
  });

  it("scheduled descriptor carries effectiveAt ISO + selection", () => {
    const d = changePlanAuditDescriptor({
      ...base,
      effectiveAt: "next_period",
      pendingPlanVersionId: "v2",
      pendingPlanEffectiveAt: new Date("2027-01-01T00:00:00.000Z"),
      keptAddOns: [{ id: "a1", name: "SMS", price: 1, currency: "BDT" }],
      droppedAddOnIds: ["a2"],
    } as ChangePlanRowResult);
    expect(d.action).toBe("tenant.plan.change.scheduled");
    expect(d.after).toEqual({
      planVersionId: "v2",
      effectiveAt: "2027-01-01T00:00:00.000Z",
      keptAddOnIds: ["a1"],
      droppedAddOnIds: ["a2"],
    });
  });
});
