import type { PlatformTx } from "../database";
import { Prisma } from "../generated/prisma/client";
import {
  detailTenant,
  latestProvisioningJob,
  listTenants,
  planVersionById,
  subscriptionByTenantId,
  tenantById,
  tenantBySlug,
  tenantSummaryById,
} from "./tenants.drizzle";

/**
 * Fake-tx spec for tenants.reads (P2-A): captures SQL + params and
 * pins list filter parity (system excluded, status cast, ILIKE
 * escaping), pagination, include assembly, the _count shape, and
 * the no-secret-columns guarantee (verificationToken never
 * selected, emitted null). Real-DB shape proof is the golden
 * harness's job, not this.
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

const RAW_TENANT: Record<string, unknown> = {
  id: "tenant-1",
  slug: "acme",
  name: "Acme",
  status: "ACTIVE",
  isSystem: false,
  ownerEmail: "owner@acme.example",
  ownerPhone: null,
  mediaRetentionDays: null,
  planVersionId: "pv-1",
  trialEndsAt: null,
  currentPeriodStart: "2026-12-01 00:00:00.000",
  currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
  graceEndsAt: null,
  suspendedAt: null,
  deletedAt: null,
  // Naive UTC text: mapper must read it as UTC, never host-local.
  createdAt: "2026-12-17 10:30:00.000",
  updatedAt: new Date("2026-12-17T11:00:00.000Z"),
};

const RAW_DOMAIN: Record<string, unknown> = {
  id: "dom-1",
  tenantId: "tenant-1",
  host: "acme.example",
  type: "CUSTOM",
  baseDomain: null,
  isPrimary: true,
  role: "STANDARD",
  isApex: false,
  makePrimaryOnVerify: false,
  status: "ACTIVE",
  tlsStatus: null,
  verifiedAt: null,
  lastCheckedAt: null,
  createdAt: new Date("2026-12-17T10:30:00.000Z"),
  updatedAt: new Date("2026-12-17T10:30:00.000Z"),
};

const RAW_PLAN_VERSION: Record<string, unknown> = {
  id: "pv-1",
  planId: "plan-1",
  version: 2,
  price: "1500.00",
  currency: "BDT",
  interval: "MONTHLY",
  intervalDays: null,
  trialDays: 14,
  features: ["orders"],
  limits: {},
  pricing: { pricingVersion: 1 },
  graceDays: 7,
  effectiveFrom: new Date("2026-12-01T00:00:00.000Z"),
  archivedAt: null,
  isDefault: false,
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  updatedAt: new Date("2026-12-01T00:00:00.000Z"),
};

const RAW_SUBSCRIPTION: Record<string, unknown> = {
  id: "sub-1",
  tenantId: "tenant-1",
  planVersionId: "pv-1",
  status: "ACTIVE",
  startedAt: new Date("2026-12-01T00:00:00.000Z"),
  currentPeriodStart: new Date("2026-12-01T00:00:00.000Z"),
  currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
  trialEndsAt: null,
  cancelAtPeriodEnd: false,
  canceledAt: null,
  endedAt: null,
  pendingPlanVersionId: null,
  pendingPlanEffectiveAt: null,
  entitlementsSnapshot: {},
  freePeriodsRemaining: 0,
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  updatedAt: new Date("2026-12-01T00:00:00.000Z"),
};

function expectNoSecrets(calls: CapturedCall[]) {
  for (const call of calls) {
    expect(call.text).not.toContain("verificationToken");
    expect(call.text).not.toContain("passwordHash");
  }
}

describe("tenants.drizzle listTenants", () => {
  it("excludes system tenant, casts status, escapes ILIKE, paginates, assembles includes", async () => {
    const { tx, calls } = fakeTx([
      [RAW_TENANT],
      [{ total: "41" }],
      [RAW_DOMAIN],
      [RAW_PLAN_VERSION],
      [RAW_SUBSCRIPTION],
      [RAW_PLAN_VERSION],
    ]);
    const { data, total } = await listTenants(tx, {
      page: 2,
      limit: 20,
      status: "ACTIVE",
      search: "  a%_\\c  ",
    });
    expect(total).toBe(41);
    expect(calls[0].text).toContain('t."isSystem" = false');
    expect(calls[0].text).toContain('t.status = $1::"TenantStatus"');
    expect(calls[0].text).toContain("ILIKE $2 ESCAPE '\\'");
    expect(calls[0].params).toEqual(["ACTIVE", "%a\\%\\_\\\\c%", 20, 20]);
    expect(calls[0].text).toContain('ORDER BY t."createdAt" DESC, t.id DESC');
    // count shares the where + params, no pagination params
    expect(calls[1].params).toEqual(["ACTIVE", "%a\\%\\_\\\\c%"]);
    expect(data[0].createdAt).toEqual(new Date("2026-12-17T10:30:00.000Z"));
    expect((data[0].domains as any[])[0].verificationToken).toBeNull();
    expect((data[0].planVersion as any).price).toEqual(new Prisma.Decimal("1500.00"));
    expect((data[0].subscription as any).planVersion.id).toBe("pv-1");
    expectNoSecrets(calls);
  });

  it("clamps page/limit like the service and skips batch queries on empty page", async () => {
    const { tx, calls } = fakeTx([[], [{ total: "0" }]]);
    const { data, total } = await listTenants(tx, { page: 0, limit: 500 });
    expect(data).toEqual([]);
    expect(total).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[0].params).toEqual([100, 0]);
    expect(calls[0].text).not.toContain("ILIKE");
  });
});

describe("tenants.drizzle detailTenant", () => {
  it("assembles detail includes + _count, null when absent", async () => {
    const { tx, calls } = fakeTx([
      [RAW_TENANT],
      [RAW_DOMAIN],
      [],
      [RAW_PLAN_VERSION],
      [RAW_SUBSCRIPTION],
      [RAW_PLAN_VERSION],
      [
        {
          id: "inv-1",
          tenantId: "tenant-1",
          subscriptionId: "sub-1",
          number: "INV-1",
          status: "OPEN",
          subtotal: "1500.00",
          discount: "0.00",
          tax: "0.00",
          total: "1500.00",
          currency: "BDT",
          dueAt: new Date("2027-01-08T00:00:00.000Z"),
          paidAt: null,
          periodStart: null,
          periodEnd: null,
          notes: null,
          kind: "SUBSCRIPTION",
          metadata: {},
          createdAt: new Date("2026-12-17T10:30:00.000Z"),
          updatedAt: new Date("2026-12-17T10:30:00.000Z"),
        },
      ],
      [],
      [{ invoices: "3", payments: "2" }],
    ]);
    const tenant = await detailTenant(tx, "tenant-1");
    expect(tenant?._count).toEqual({ invoices: 3, payments: 2 });
    expect((tenant?.invoices as any[])[0].total).toEqual(new Prisma.Decimal("1500.00"));
    expect((tenant?.invoices as any[])[0].discount).toEqual(new Prisma.Decimal("0.00"));
    // HTTP JSON form identical to the Prisma leg (Decimal toJSON).
    expect(JSON.stringify((tenant?.invoices as any[])[0].discount)).toBe('"0"');
    expect(tenant?.externalStoreBindings).toEqual([]);
    expect(tenant?.provisioningJobs).toEqual([]);
    expect(calls.some((c) => c.text.includes("LIMIT 20"))).toBe(true);
    expectNoSecrets(calls);

    const missing = fakeTx([[]]);
    await expect(detailTenant(missing.tx, "nope")).resolves.toBeNull();
    expect(missing.calls).toHaveLength(1);
  });
});

describe("tenants.drizzle scalar reads", () => {
  it("tenantById / tenantBySlug / summary / planVersion / job / subscription", async () => {
    const a = fakeTx([[RAW_TENANT]]);
    expect((await tenantById(a.tx, "tenant-1"))?.slug).toBe("acme");
    expect(a.calls[0].params).toEqual(["tenant-1"]);

    const b = fakeTx([[]]);
    await expect(tenantBySlug(b.tx, "acme")).resolves.toBeNull();
    expect(b.calls[0].text).toContain("t.slug = $1");

    const c = fakeTx([[{ id: "tenant-1", slug: "acme", status: "ACTIVE" }]]);
    await expect(tenantSummaryById(c.tx, "tenant-1")).resolves.toEqual({
      id: "tenant-1",
      slug: "acme",
      status: "ACTIVE",
    });
    expect(c.calls[0].text).toContain("SELECT t.id, t.slug, t.status");

    const d = fakeTx([[RAW_PLAN_VERSION]]);
    expect((await planVersionById(d.tx, "pv-1"))?.price).toEqual(new Prisma.Decimal("1500.00"));

    const e = fakeTx([
      [
        {
          id: "job-1",
          tenantId: "tenant-1",
          signupId: null,
          status: "FAILED",
          step: "db",
          error: "boom",
          attempts: 2,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    ]);
    expect((await latestProvisioningJob(e.tx, "tenant-1"))?.status).toBe(
      "FAILED",
    );
    expect(e.calls[0].text).toContain(
      'ORDER BY j."createdAt" DESC, j.id DESC LIMIT 1',
    );

    const f = fakeTx([[RAW_SUBSCRIPTION]]);
    expect((await subscriptionByTenantId(f.tx, "tenant-1"))?.status).toBe(
      "ACTIVE",
    );
    expect(f.calls[0].text).toContain('s."tenantId" = $1');
    expectNoSecrets([
      ...a.calls,
      ...b.calls,
      ...c.calls,
      ...d.calls,
      ...e.calls,
      ...f.calls,
    ]);
  });
});
