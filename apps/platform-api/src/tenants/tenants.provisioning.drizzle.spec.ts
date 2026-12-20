import type { PlatformTx } from "../database";
import {
  claimProvisioningJob,
  expireStaleSignups,
  failProvisioningJob,
  hasStaleProvisioningJob,
  hasStaleSignup,
  resetProvisioningJobForRetry,
  restoreTenant,
  softDeleteTenant,
  sweepStaleProvisioningJobs,
} from "./tenants.provisioning.drizzle";
import { TenantLifecycleService } from "./tenant-lifecycle.service";

/**
 * Fake-tx spec for the tenants.provisioning closure (platform
 * P6-B): pins conditional/idempotent SQL, validation order/messages,
 * sweep gates, and secret isolation (no passwordHash /
 * verificationTokenHash / verificationToken in any SQL). Real-DB
 * equivalence + D1 audit rollback is the golden harness's job
 * (tenants.provisioning.golden.spec.ts in this folder; coordinator moves
 * it to test/golden/ at registration).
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

const NOW = new Date("2026-12-17T12:00:00.000Z");
const STATE = {
  id: "tenant-1",
  slug: "acme",
  status: "ACTIVE",
  deletedAt: null,
};
const JOB = {
  id: "job-1",
  tenantId: "tenant-1",
  signupId: "signup-1",
  status: "RUNNING",
  step: "seeding",
  error: null,
  attempts: 2,
  createdAt: "2026-12-17 11:00:00.000",
  updatedAt: "2026-12-17 12:00:00.000",
};

function expectNoSecrets(calls: CapturedCall[]) {
  for (const call of calls) {
    expect(call.text).not.toMatch(
      /passwordHash|verificationToken|INTERNAL_SERVICE_SECRET/,
    );
  }
}

describe("softDeleteTenant", () => {
  it("conditional UPDATE, before-status captured", async () => {
    const { tx, calls } = fakeTx([
      [STATE],
      [{ id: "tenant-1", slug: "acme", deletedAt: "2026-12-17 12:00:00.000" }],
    ]);
    const r = await softDeleteTenant(tx, "tenant-1", NOW);
    expect(r.alreadyDeleted).toBe(false);
    expect(r.beforeStatus).toBe("ACTIVE");
    expect(r.deletedAt).toEqual(NOW);
    expect(calls[1].text).toContain(
      "NOT (status = 'DELETED' AND \"deletedAt\" IS NOT NULL)",
    );
    expect(calls[1].params).toEqual(["tenant-1", "2026-12-17T12:00:00.000"]);
    expectNoSecrets(calls);
  });

  it("already DELETED is a no-write idempotent success", async () => {
    const deletedAt = "2026-12-10 00:00:00.000";
    const { tx, calls } = fakeTx([
      [{ ...STATE, status: "DELETED", deletedAt }],
    ]);
    const r = await softDeleteTenant(tx, "tenant-1", NOW);
    expect(r.alreadyDeleted).toBe(true);
    expect(r.deletedAt).toEqual(new Date("2026-12-10T00:00:00.000Z"));
    expect(calls).toHaveLength(1);
  });

  it("404s on missing tenant, no UPDATE", async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(softDeleteTenant(tx, "gone", NOW)).rejects.toThrow(
      "Tenant not found",
    );
    expect(calls).toHaveLength(1);
  });

  it("concurrent-delete race returns the winner's deletedAt", async () => {
    const { tx } = fakeTx([
      [STATE],
      [],
      [{ ...STATE, status: "DELETED", deletedAt: "2026-12-17 11:59:00.000" }],
    ]);
    const r = await softDeleteTenant(tx, "tenant-1", NOW);
    expect(r.alreadyDeleted).toBe(true);
    expect(r.deletedAt).toEqual(new Date("2026-12-17T11:59:00.000Z"));
  });
});

describe("restoreTenant", () => {
  const cutoff = new Date(NOW.getTime() - 30 * 86_400_000);
  const deleted = {
    ...STATE,
    status: "DELETED",
    deletedAt: "2026-12-10 00:00:00.000",
  };

  it("conditional UPDATE re-derives TRIAL/ACTIVE in SQL, exact deletedAt guard", async () => {
    const { tx, calls } = fakeTx([
      [deleted],
      [
        {
          id: "tenant-1",
          slug: "acme",
          name: "Acme",
          status: "ACTIVE",
          isSystem: false,
          ownerEmail: "o@example.com",
          ownerPhone: null,
          mediaRetentionDays: null,
          planVersionId: null,
          trialEndsAt: null,
          currentPeriodStart: null,
          currentPeriodEnd: null,
          graceEndsAt: null,
          suspendedAt: null,
          deletedAt: null,
          createdAt: "2026-12-01 00:00:00.000",
          updatedAt: "2026-12-17 12:00:00.000",
        },
      ],
    ]);
    const r = await restoreTenant(tx, "tenant-1", NOW, cutoff);
    expect(r.tenant.status).toBe("ACTIVE");
    expect(r.beforeDeletedAt).toEqual(new Date("2026-12-10T00:00:00.000Z"));
    expect(calls[1].text).toContain("CASE WHEN");
    expect(calls[1].text).toContain("'TRIAL' ELSE 'ACTIVE'");
    expect(calls[1].text).toContain('"deletedAt" = $2');
    expectNoSecrets(calls);
  });

  it.each([
    [[], "Tenant not found"],
    [[STATE], "Tenant is not deleted"],
    [
      [{ ...deleted, deletedAt: "2026-11-01 00:00:00.000" }],
      "The restore window for this tenant has passed",
    ],
  ])("validation order: %s -> %s, no UPDATE", async (rows, message) => {
    const { tx, calls } = fakeTx([rows as Array<Record<string, unknown>>]);
    await expect(restoreTenant(tx, "tenant-1", NOW, cutoff)).rejects.toThrow(
      message as string,
    );
    expect(calls).toHaveLength(1);
  });
});

describe("signup expireStale sweep (gated audit policy)", () => {
  it("gate: EXISTS over PENDING_EMAIL + expiry, secret-free", async () => {
    const { tx, calls } = fakeTx([[{ one: 1 }]]);
    await expect(hasStaleSignup(tx, NOW)).resolves.toBe(true);
    expect(calls[0].text).toContain("status = 'PENDING_EMAIL'");
    expect(calls[0].text).toContain('"verificationExpiresAt" < $1');
    expectNoSecrets(calls);
  });

  it("gate false when nothing stale (service then writes/audits nothing)", async () => {
    const { tx } = fakeTx([[]]);
    await expect(hasStaleSignup(tx, NOW)).resolves.toBe(false);
  });

  it("bulk conditional flip returns count only", async () => {
    const { tx, calls } = fakeTx([[{ id: "s1" }, { id: "s2" }]]);
    await expect(expireStaleSignups(tx, NOW)).resolves.toEqual({
      expired: 2,
    });
    expect(calls[0].text).toContain("SET status = 'EXPIRED'");
    expect(calls[0].text).toContain("RETURNING id");
    expectNoSecrets(calls);
  });
});

describe("provisioning job steps (prepared, coordinator wires)", () => {
  it("stale sweep gate + conditional flip with the exact Prisma error text", async () => {
    const cutoff = new Date(NOW.getTime() - 600_000);
    const gate = fakeTx([[{ one: 1 }]]);
    await expect(hasStaleProvisioningJob(gate.tx, cutoff)).resolves.toBe(
      true,
    );
    const { tx, calls } = fakeTx([[{ id: "job-1" }]]);
    await expect(sweepStaleProvisioningJobs(tx, cutoff, NOW)).resolves.toEqual(
      { failed: 1 },
    );
    expect(calls[0].text).toContain("status = 'RUNNING'");
    expect(calls[0].params[2]).toContain("Provisioning was interrupted");
    expectNoSecrets(calls);
  });

  it("claim: conditional PENDING/FAILED -> RUNNING, attempts+1", async () => {
    const { tx, calls } = fakeTx([[JOB]]);
    const r = await claimProvisioningJob(tx, "job-1", NOW);
    expect(r.claimed).toBe(true);
    expect(r.job?.attempts).toBe(2);
    expect(calls[0].text).toContain("attempts = attempts + 1");
    expect(calls[0].text).toContain("status IN ('PENDING', 'FAILED')");
  });

  it("claim lost (0 rows) mirrors updateMany count 0", async () => {
    const { tx } = fakeTx([[]]);
    await expect(claimProvisioningJob(tx, "job-1", NOW)).resolves.toEqual({
      claimed: false,
      job: null,
    });
  });

  it("fail: stamps FAILED, truncates error to 2000, never overwrites SUCCEEDED", async () => {
    const failed = { ...JOB, status: "FAILED", step: "failed", error: "x" };
    const { tx, calls } = fakeTx([[failed]]);
    const r = await failProvisioningJob(tx, "job-1", "x".repeat(3000), NOW);
    expect(r.status).toBe("FAILED");
    expect(String(calls[0].params[1])).toHaveLength(2000);
    expect(calls[0].text).toContain("status <> 'SUCCEEDED'");

    const succeeded = { ...JOB, status: "SUCCEEDED", step: "completed" };
    const race = fakeTx([[], [succeeded]]);
    const kept = await failProvisioningJob(race.tx, "job-1", "late", NOW);
    expect(kept.status).toBe("SUCCEEDED");

    const missing = fakeTx([[], []]);
    await expect(
      failProvisioningJob(missing.tx, "gone", "x", NOW),
    ).rejects.toMatchObject({ code: "P2025" });
  });

  it("retry reset: job + primary domain in one tx; null when not resettable", async () => {
    const pending = { ...JOB, status: "PENDING", step: "retrying" };
    const { tx, calls } = fakeTx([[pending], [{ id: "dom-1" }]]);
    const r = await resetProvisioningJobForRetry(
      tx,
      "job-1",
      "tenant-1",
      NOW,
    );
    expect(r?.job.status).toBe("PENDING");
    expect(r?.domainsReset).toBe(1);
    expect(calls[1].text).toContain('"TenantDomain"');
    expect(calls[1].text).toContain('"isPrimary" = true');
    expectNoSecrets(calls);

    const running = fakeTx([[]]);
    await expect(
      resetProvisioningJobForRetry(running.tx, "job-1", "tenant-1", NOW),
    ).resolves.toBeNull();
    expect(running.calls).toHaveLength(1); // domain untouched
  });
});

describe("TenantLifecycleService Drizzle wiring", () => {
  it("softDelete runs on SQL with in-tx audit descriptor", async () => {
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const state = {
      id: "tenant-1",
      slug: "acme",
      status: "ACTIVE",
      deletedAt: null,
    };
    const deleted = {
      id: "tenant-1",
      slug: "acme",
      deletedAt: "2026-12-20 00:00:00.000",
    };
    const queue: any[][] = [[state], [state], [deleted]];
    const tx: any = { query: jest.fn(async () => queue.shift() ?? []) };
    const platformDb = {
      withPlatform: jest.fn(async (_ctx: any, fn: any, opts: any) => {
        const result = await fn(tx);
        if (opts?.audit) {
          expect(opts.audit(result)).toMatchObject({
            action: "tenant.soft_delete",
            entity: "Tenant",
            entityId: "tenant-1",
          });
        }
        return result;
      }),
    };
    const service = new TenantLifecycleService(
      audit as any,
      undefined,
      undefined,
      undefined,
      platformDb as any,
    );
    const summary = await service.softDelete("tenant-1", "op-1", {
      id: "11111111-1111-4111-8111-111111111111",
      role: "SUPERADMIN",
    });
    expect(summary.status).toBe("DELETED");
    expect(platformDb.withPlatform).toHaveBeenCalledTimes(2);
    expect(audit.record).not.toHaveBeenCalled();
  });
});
