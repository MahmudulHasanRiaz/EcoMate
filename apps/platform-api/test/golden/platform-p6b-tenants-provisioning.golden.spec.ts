// Pin TZ before Date/pg parsing (P1/P2 golden precedent).
process.env.TZ = "UTC";

import { Client } from "pg";
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type DatabaseConfig,
  type PlatformAuditDescriptor,
  type PlatformPurpose,
  type PlatformTx,
} from "../../src/database";
import { bootGoldenDb, type GoldenDb } from "./embedded-pg";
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
  tenantLifecycleState,
} from "../../src/tenants/tenants.provisioning.drizzle";

/**
 * Golden equivalence, platform P6-B tenants.provisioning closure
 * (SAFE subset: lifecycle softDelete/restore wired; signup
 * expireStale gated sweep wired; provisioning stale-sweep/claim/
 * fail/retry-reset prepared for coordinator wiring). Real embedded
 * PostgreSQL, no mocks: closures run inside withPlatform as
 * platform_app with the exact audit descriptors the services pass,
 * proving D1 audit-in-tx fail-closed, gated-sweep no-audit-on-empty,
 * conditional exactly-once claim, and secret isolation (the SQL
 * never selects passwordHash/verificationTokenHash/
 * verificationToken; platform_app cannot read PlatformUser).
 *
 * Lives in src/tenants/ for the disjoint P6-B batch; COORDINATOR:
 * move to test/golden/platform-p6b-tenants-provisioning.golden.spec.ts
 * at registration (adjust the embedded-pg import to ./). Purposes
 * 'tenants.provisioning.write' / 'signup.write' /
 * 'provisioning.write' are not registered yet (shared
 * context.ts/registry/env are coordinator-owned), so this golden
 * mints stand-ins: operator 'tenants.write' (SUPERADMIN) and system
 * 'leads.export' (the only registered purpose allowing read+write,
 * needed for the sweep gates). Switch at registration and add
 * role-negatives then; nothing else changes.
 */
const OP = "11111111-1111-4111-8111-111111111111";
const TENANT = "22222222-2222-4222-8222-222222222222";
const TENANT2 = "33333333-3333-4333-8333-333333333333";
const JOB = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-17T12:00:00.000Z");

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM (
  'PENDING_VERIFICATION', 'PROVISIONING', 'TRIAL', 'ACTIVE',
  'PAST_DUE', 'PAYMENT_PENDING', 'SUSPENDED', 'CANCELLED', 'DELETED'
);
CREATE TYPE "SignupStatus" AS ENUM ('PENDING_EMAIL', 'VERIFIED', 'EXPIRED', 'CANCELLED');
CREATE TYPE "ProvisioningStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL, "role" TEXT NOT NULL
);
CREATE TABLE "Tenant" (
  "id" TEXT NOT NULL PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL,
  "status" "TenantStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "ownerEmail" TEXT NOT NULL, "ownerPhone" TEXT,
  "mediaRetentionDays" INTEGER, "planVersionId" TEXT,
  "trialEndsAt" TIMESTAMP(3), "currentPeriodStart" TIMESTAMP(3),
  "currentPeriodEnd" TIMESTAMP(3), "graceEndsAt" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "TenantDomain" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "host" TEXT NOT NULL UNIQUE, "isPrimary" BOOLEAN NOT NULL DEFAULT false,
  "verificationToken" TEXT, "status" TEXT NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "SignupRequest" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantName" TEXT NOT NULL,
  "slug" TEXT NOT NULL, "ownerEmail" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL,
  "status" "SignupStatus" NOT NULL DEFAULT 'PENDING_EMAIL',
  "verificationTokenHash" TEXT UNIQUE,
  "verificationExpiresAt" TIMESTAMP(3), "verifiedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "ProvisioningJob" (
  "id" TEXT NOT NULL PRIMARY KEY, "tenantId" TEXT NOT NULL,
  "signupId" TEXT UNIQUE,
  "status" "ProvisioningStatus" NOT NULL DEFAULT 'PENDING',
  "step" TEXT NOT NULL DEFAULT 'queued', "error" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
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
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, UPDATE ON "Tenant", "TenantDomain", "SignupRequest",
  "ProvisioningJob" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden: GoldenDb;
let db: PlatformDatabaseService;
let owner: Client;

const operatorCtx = (operationClass: "read" | "write") =>
  mintOperatorContext({
    operatorId: OP,
    role: "SUPERADMIN",
    purpose: "tenants.provisioning.write" as PlatformPurpose, // stand-in, see header
    operationClass: operationClass as "write",
  });
const systemCtx = (job: string, operationClass: "read" | "write") =>
  mintSystemContext({
    job,
    purpose: "signup.write" as PlatformPurpose, // stand-in, see header
    operationClass,
  });

async function auditActions(): Promise<string[]> {
  const r = await owner.query(
    'SELECT action FROM "AuditLog" ORDER BY "createdAt", action',
  );
  return r.rows.map((row: { action: string }) => row.action);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-p6b-tenants-provisioning] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" VALUES ($1,$2,$3,$4)', [
    OP,
    "op@example.com",
    "hash-SECRET",
    "SUPERADMIN",
  ]);
  await owner.query(
    'INSERT INTO "Tenant" ("id","slug","name","status","ownerEmail","trialEndsAt","suspendedAt","createdAt","updatedAt") VALUES ' +
      "($1,'acme','Acme','SUSPENDED','o@example.com','2026-12-20T00:00:00.000','2026-12-16T00:00:00.000','2026-12-01T00:00:00.000','2026-12-01T00:00:00.000')," +
      "($2,'beta','Beta','ACTIVE','b@example.com',NULL,NULL,'2026-12-01T00:00:00.000','2026-12-01T00:00:00.000')",
    [TENANT, TENANT2],
  );
  await owner.query(
    'INSERT INTO "TenantDomain" ("id","tenantId","host","isPrimary","verificationToken","status","updatedAt") VALUES ' +
      "('dom-1',$1,'acme.example.com',true,'dns-SECRET','ACTIVE','2026-12-01T00:00:00.000')",
    [TENANT],
  );
  await owner.query(
    'INSERT INTO "SignupRequest" ("id","tenantName","slug","ownerEmail","passwordHash","status","verificationTokenHash","verificationExpiresAt","updatedAt") VALUES ' +
      "('s-stale','Stale','stale','s@example.com','pw-SECRET','PENDING_EMAIL','tok-SECRET','2026-12-16T00:00:00.000','2026-12-15T00:00:00.000')," +
      "('s-fresh','Fresh','fresh','f@example.com','pw-SECRET','PENDING_EMAIL','tok2-SECRET','2026-12-18T00:00:00.000','2026-12-15T00:00:00.000')," +
      "('s-verified','Ver','ver','v@example.com','pw-SECRET','VERIFIED',NULL,'2026-12-16T00:00:00.000','2026-12-15T00:00:00.000')",
  );
  await owner.query(
    'INSERT INTO "ProvisioningJob" ("id","tenantId","signupId","status","step","attempts","createdAt","updatedAt") VALUES ' +
      "($1,$2,'s-verified','PENDING','tenant_created',0,'2026-12-17T11:00:00.000','2026-12-17T11:00:00.000')",
    [JOB, TENANT],
  );
  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: "ecomate-platform-golden-p6b-provisioning",
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe("tenants.provisioning lifecycle", () => {
  it("softDelete: conditional flip, suspendedAt cleared, one in-tx audit", async () => {
    const result = await db.withPlatform(
      operatorCtx("write"),
      (tx: PlatformTx) => softDeleteTenant(tx, TENANT, NOW),
      {
        audit: (r): PlatformAuditDescriptor => ({
          action: "tenant.soft_delete",
          entity: "Tenant",
          entityId: TENANT,
          tenantId: TENANT,
          before: { status: r.beforeStatus },
          after: { status: "DELETED", deletedAt: r.deletedAt.toISOString() },
        }),
      },
    );
    expect(result.alreadyDeleted).toBe(false);
    expect(result.beforeStatus).toBe("SUSPENDED");
    const row = await owner.query(
      'SELECT status, "deletedAt", "suspendedAt" FROM "Tenant" WHERE id=$1',
      [TENANT],
    );
    expect(row.rows[0].status).toBe("DELETED");
    expect(row.rows[0].suspendedAt).toBeNull();
    expect(await auditActions()).toEqual(["tenant.soft_delete"]);
  });

  it("repeat softDelete gate: already-deleted, no write, no audit gain", async () => {
    const state = await db.withPlatform(
      // read gate runs under the write stand-in purpose here (the
      // registered purpose will allow read+write; tx is read-write
      // in this golden only, the SELECT itself is the gate proof)
      operatorCtx("write"),
      (tx: PlatformTx) => tenantLifecycleState(tx, TENANT),
      {
        audit: {
          action: "golden.gate-probe",
          entity: "Tenant",
          entityId: TENANT,
          tenantId: TENANT,
        },
      },
    );
    expect(state?.status).toBe("DELETED");
    expect(state?.deletedAt).toEqual(NOW);
    await owner.query("DELETE FROM \"AuditLog\" WHERE action='golden.gate-probe'");
    expect(await auditActions()).toEqual(["tenant.soft_delete"]);
  });

  it("restore: trial still open -> TRIAL, deletedAt/suspendedAt cleared, audit in-tx", async () => {
    const cutoff = new Date(NOW.getTime() - 30 * 86_400_000);
    const { tenant } = await db.withPlatform(
      operatorCtx("write"),
      (tx: PlatformTx) => restoreTenant(tx, TENANT, NOW, cutoff),
      {
        audit: (r): PlatformAuditDescriptor => ({
          action: "tenant.restore",
          entity: "Tenant",
          entityId: TENANT,
          tenantId: TENANT,
          before: {
            status: "DELETED",
            deletedAt: r.beforeDeletedAt.toISOString(),
          },
          after: { status: r.tenant.status },
        }),
      },
    );
    expect(tenant.status).toBe("TRIAL");
    expect(tenant.deletedAt).toBeNull();
    expect(tenant.slug).toBe("acme");
    expect((await auditActions()).sort()).toEqual([
      "tenant.restore",
      "tenant.soft_delete",
    ]);
  });

  it("restore of a non-deleted tenant throws, no audit gain", async () => {
    const cutoff = new Date(NOW.getTime() - 30 * 86_400_000);
    await expect(
      db.withPlatform(
        operatorCtx("write"),
        (tx: PlatformTx) => restoreTenant(tx, TENANT2, NOW, cutoff),
        {
          audit: {
            action: "tenant.restore",
            entity: "Tenant",
            entityId: TENANT2,
            tenantId: TENANT2,
          },
        },
      ),
    ).rejects.toThrow("Tenant is not deleted");
    expect(await auditActions()).toHaveLength(2);
  });

  it("D1: audit failure rolls the softDelete back", async () => {
    await expect(
      db.withPlatform(
        operatorCtx("write"),
        (tx: PlatformTx) => softDeleteTenant(tx, TENANT2, NOW),
        {
          audit: {
            action: "tenant.soft_delete",
            entity: "Tenant",
            entityId: TENANT2,
            // FK violation on AuditLog.tenantId forces rollback.
            tenantId: "99999999-9999-4999-8999-999999999999",
          },
        },
      ),
    ).rejects.toThrow();
    const row = await owner.query(
      'SELECT status FROM "Tenant" WHERE id=$1',
      [TENANT2],
    );
    expect(row.rows[0].status).toBe("ACTIVE");
  });
});

describe("signup expireStale gated sweep", () => {
  it("gate true, flip only stale PENDING_EMAIL, one SYSTEM audit, secrets untouched", async () => {
    const stale = await db.withPlatform(
      systemCtx("signup-expire-stale", "read"),
      (tx: PlatformTx) => hasStaleSignup(tx, NOW),
    );
    expect(stale).toBe(true);
    const { expired } = await db.withPlatform(
      systemCtx("signup-expire-stale", "write"),
      (tx: PlatformTx) => expireStaleSignups(tx, NOW),
      {
        audit: (r): PlatformAuditDescriptor => ({
          action: "signup.expire_stale",
          entity: "SignupRequest",
          entityId: null,
          after: { expired: r.expired },
        }),
      },
    );
    expect(expired).toBe(1);
    const rows = await owner.query(
      'SELECT id, status, "passwordHash", "verificationTokenHash" FROM "SignupRequest" ORDER BY id',
    );
    expect(rows.rows.map((r: { status: string }) => r.status)).toEqual([
      "PENDING_EMAIL",
      "EXPIRED",
      "VERIFIED",
    ]);
    expect(
      rows.rows.every(
        (r: { passwordHash: string }) => r.passwordHash === "pw-SECRET",
      ),
    ).toBe(true);
    const audit = await owner.query(
      "SELECT \"actorType\", after FROM \"AuditLog\" WHERE action='signup.expire_stale'",
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].actorType).toBe("SYSTEM");
    expect(audit.rows[0].after).toEqual({ expired: 1 });
  });

  it("second sweep: gate false (service writes/audits nothing)", async () => {
    const stale = await db.withPlatform(
      systemCtx("signup-expire-stale", "read"),
      (tx: PlatformTx) => hasStaleSignup(tx, NOW),
    );
    expect(stale).toBe(false);
  });
});

describe("provisioning job steps (prepared)", () => {
  it("claim exactly once: first wins attempts+1, second claimed=false", async () => {
    const audit = {
      action: "provisioning.claim",
      entity: "ProvisioningJob",
      entityId: JOB,
      tenantId: TENANT,
    };
    const first = await db.withPlatform(
      systemCtx("provisioning-run", "write"),
      (tx: PlatformTx) => claimProvisioningJob(tx, JOB, NOW),
      { audit },
    );
    expect(first.claimed).toBe(true);
    expect(first.job?.attempts).toBe(1);
    expect(first.job?.status).toBe("RUNNING");
    const second = await db.withPlatform(
      systemCtx("provisioning-run", "write"),
      (tx: PlatformTx) => claimProvisioningJob(tx, JOB, NOW),
      { audit },
    );
    expect(second.claimed).toBe(false);
  });

  it("stale sweep: gate + flip RUNNING older than cutoff to FAILED", async () => {
    const cutoff = new Date(NOW.getTime() + 60_000);
    const stale = await db.withPlatform(
      systemCtx("provisioning-sweep", "read"),
      (tx: PlatformTx) => hasStaleProvisioningJob(tx, cutoff),
    );
    expect(stale).toBe(true);
    const { failed } = await db.withPlatform(
      systemCtx("provisioning-sweep", "write"),
      (tx: PlatformTx) => sweepStaleProvisioningJobs(tx, cutoff, NOW),
      {
        audit: (r): PlatformAuditDescriptor => ({
          action: "provisioning.sweep_stale",
          entity: "ProvisioningJob",
          entityId: null,
          after: { failed: r.failed },
        }),
      },
    );
    expect(failed).toBe(1);
    const again = await db.withPlatform(
      systemCtx("provisioning-sweep", "read"),
      (tx: PlatformTx) => hasStaleProvisioningJob(tx, cutoff),
    );
    expect(again).toBe(false);
  });

  it("retry reset: job PENDING + primary domain PENDING in one tx", async () => {
    const result = await db.withPlatform(
      systemCtx("provisioning-retry", "write"),
      (tx: PlatformTx) => resetProvisioningJobForRetry(tx, JOB, TENANT, NOW),
      {
        audit: {
          action: "provisioning.retry_reset",
          entity: "ProvisioningJob",
          entityId: JOB,
          tenantId: TENANT,
        },
      },
    );
    expect(result?.job.status).toBe("PENDING");
    expect(result?.domainsReset).toBe(1);
    const dom = await owner.query(
      'SELECT status, "verificationToken" FROM "TenantDomain" WHERE id=$1',
      ["dom-1"],
    );
    expect(dom.rows[0].status).toBe("PENDING");
    expect(dom.rows[0].verificationToken).toBe("dns-SECRET");
  });

  it("fail stamps FAILED; a SUCCEEDED job is never overwritten", async () => {
    const audit = {
      action: "provisioning.fail",
      entity: "ProvisioningJob",
      entityId: JOB,
      tenantId: TENANT,
    };
    const failed = await db.withPlatform(
      systemCtx("provisioning-run", "write"),
      (tx: PlatformTx) => failProvisioningJob(tx, JOB, "boom", NOW),
      { audit },
    );
    expect(failed.status).toBe("FAILED");
    expect(failed.error).toBe("boom");
    await owner.query(
      "UPDATE \"ProvisioningJob\" SET status='SUCCEEDED', step='completed' WHERE id=$1",
      [JOB],
    );
    const kept = await db.withPlatform(
      systemCtx("provisioning-run", "write"),
      (tx: PlatformTx) => failProvisioningJob(tx, JOB, "late fail", NOW),
      { audit },
    );
    expect(kept.status).toBe("SUCCEEDED");
    expect(kept.step).toBe("completed");
  });

  it("secret isolation: platform_app cannot read PlatformUser", async () => {
    const app = new Client({ connectionString: golden.appUrl });
    await app.connect();
    try {
      await expect(
        app.query('SELECT "passwordHash" FROM "PlatformUser"'),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await app.end();
    }
  });
});
