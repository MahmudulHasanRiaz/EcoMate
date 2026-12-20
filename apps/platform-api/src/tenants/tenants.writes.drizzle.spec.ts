import type { PlatformTx } from "../database";
import { TenantsService } from "./tenants.service";
import { updateTenantMediaRetention } from "./tenants.writes.drizzle";

/**
 * Fake-tx spec for the tenants.writes closure (platform P5-B):
 * captures SQL + params and pins validation order/messages (404
 * before range check), the RETURNING tenant shape, updatedAt bump
 * and the P2025-shaped 0-row race. Real-DB shape + D1 audit
 * rollback proof is the golden harness's job
 * (tenants.writes.golden.ts in this folder; coordinator moves it to
 * test/golden/ at registration).
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

type Response =
  | Array<Record<string, unknown>>
  | ((call: CapturedCall) => Array<Record<string, unknown>>);

function fakeTx(responses: Response[]) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      const call = { text, params: [...params] };
      calls.push(call);
      const next = queue.shift() ?? [];
      return typeof next === "function" ? next(call) : next;
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const RAW_TENANT: Record<string, unknown> = {
  id: "tenant-1",
  slug: "acme",
  name: "Acme Store",
  status: "ACTIVE",
  isSystem: false,
  ownerEmail: "owner@example.com",
  ownerPhone: null,
  mediaRetentionDays: null,
  planVersionId: "pv-1",
  trialEndsAt: null,
  currentPeriodStart: "2026-12-01 00:00:00.000",
  currentPeriodEnd: "2027-01-01 00:00:00.000",
  graceEndsAt: null,
  suspendedAt: null,
  deletedAt: null,
  createdAt: "2026-12-01 00:00:00.000",
  updatedAt: "2026-12-01 00:00:00.000",
};

describe("updateTenantMediaRetention (tenants.writes)", () => {
  it("sets the override: pre-read, parameterized UPDATE ... RETURNING, before captured", async () => {
    const { tx, calls } = fakeTx([
      [RAW_TENANT],
      [{ ...RAW_TENANT, mediaRetentionDays: 90 }],
    ]);
    const result = await updateTenantMediaRetention(tx, "tenant-1", 90);
    expect(result.before).toEqual({ mediaRetentionDays: null });
    expect(result.tenant.mediaRetentionDays).toBe(90);
    expect(result.tenant.slug).toBe("acme");
    expect(result.tenant.createdAt).toBeInstanceOf(Date);
    expect(calls).toHaveLength(2);
    expect(calls[1].text).toContain('UPDATE "Tenant" AS t');
    expect(calls[1].text).toContain('"mediaRetentionDays" = $1');
    expect(calls[1].text).toContain(
      `"updatedAt" = (now() AT TIME ZONE 'UTC')`,
    );
    expect(calls[1].text).toContain("RETURNING");
    expect(calls[1].params).toEqual([90, "tenant-1"]);
  });

  it("null clears the override", async () => {
    const { tx, calls } = fakeTx([
      [{ ...RAW_TENANT, mediaRetentionDays: 90 }],
      [RAW_TENANT],
    ]);
    const result = await updateTenantMediaRetention(tx, "tenant-1", null);
    expect(result.before).toEqual({ mediaRetentionDays: 90 });
    expect(result.tenant.mediaRetentionDays).toBeNull();
    expect(calls[1].params).toEqual([null, "tenant-1"]);
  });

  it("404s before the range check (Prisma-path order), no UPDATE issued", async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(updateTenantMediaRetention(tx, "gone", 10)).rejects.toThrow(
      "Tenant not found",
    );
    expect(calls).toHaveLength(1);
  });

  it.each([29, 3651, 30.5, Number.NaN])(
    "rejects out-of-range/non-integer days=%s with the service message, no UPDATE",
    async (days) => {
      const { tx, calls } = fakeTx([[RAW_TENANT]]);
      await expect(
        updateTenantMediaRetention(tx, "tenant-1", days),
      ).rejects.toThrow(
        "mediaRetentionDays must be null or an integer between 30 and 3650",
      );
      expect(calls).toHaveLength(1);
    },
  );

  it("accepts the 30 and 3650 boundaries", async () => {
    for (const days of [30, 3650]) {
      const { tx } = fakeTx([
        [RAW_TENANT],
        [{ ...RAW_TENANT, mediaRetentionDays: days }],
      ]);
      const result = await updateTenantMediaRetention(tx, "tenant-1", days);
      expect(result.tenant.mediaRetentionDays).toBe(days);
    }
  });

  it("0-row UPDATE after pre-read throws P2025-shaped error", async () => {
    const { tx } = fakeTx([[RAW_TENANT], []]);
    await expect(
      updateTenantMediaRetention(tx, "tenant-1", 90),
    ).rejects.toMatchObject({ code: "P2025" });
  });
});

describe("TenantsService.updateMediaRetention dual-path selection", () => {
  it("stays on Prisma when flag off (registered P5)", async () => {
    const prisma: any = {
      tenant: {
        findUnique: jest.fn().mockResolvedValue({
          id: "tenant-1",
          mediaRetentionDays: null,
        }),
        update: jest.fn().mockResolvedValue({
          id: "tenant-1",
          mediaRetentionDays: 90,
        }),
      },
    };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const platformDb = { withPlatform: jest.fn() };
    const closureFlags = {
      isEnabled: jest.fn(() => false),
    };
    const service = new TenantsService(
      prisma,
      { getConfig: () => ({ primaryDomain: "ecomate.bd" }) } as any,
      audit as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      platformDb as any,
      closureFlags as any,
    );
    const updated = await service.updateMediaRetention(
      "tenant-1",
      { mediaRetentionDays: 90 },
      "op-1",
      { id: "11111111-1111-4111-8111-111111111111", role: "SUPERADMIN" },
    );
    // Registered P5, flag OFF: Prisma serves, audit post-commit.
    expect(updated.mediaRetentionDays).toBe(90);
    expect(prisma.tenant.update).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(platformDb.withPlatform).not.toHaveBeenCalled();
  });
});
