// Pin TZ before Date/pg parsing (P1/P2 golden precedent).
process.env.TZ = "UTC";

import { Client } from "pg";
import {
  PlatformDatabaseService,
  mintOperatorContext,
  type DatabaseConfig,
  type PlatformAuditDescriptor,
  type PlatformContext,
  type PlatformPurpose,
  type PlatformTx,
} from "../../src/database";
import { assertZeroDiff } from "./canonical";
import { bootGoldenDb, type GoldenDb } from "./embedded-pg";
import { updateTenantMediaRetention } from "../../src/tenants/tenants.writes.drizzle";

/**
 * Golden equivalence, platform P5-B tenants writes (tenants.writes
 * closure, SAFE subset: updateMediaRetention only). Real embedded
 * PostgreSQL, no mocks: the write closure runs inside
 * PlatformDatabaseService.withPlatform as platform_app (Tenant
 * SELECT/UPDATE + AuditLog INSERT only) with the exact audit
 * descriptor TenantsService passes, proving D1 audit-in-tx
 * fail-closed (audit failure rolls the mutation back), Prisma-shape
 * zero-diff, validation order, and secret isolation (platform_app
 * cannot read PlatformUser at all).
 *
 * Lives in src/tenants/ for the disjoint P5-B batch; COORDINATOR:
 * move to test/golden/platform-p5b-tenants.golden.spec.ts at
 * registration (adjust the two ../../test/golden imports to ./).
 * Purpose 'tenants.write' is not registered yet (shared
 * context.ts/registry/env are coordinator-owned), so this golden
 * mints the already-registered write purpose 'blog.write' as a
 * STAND-IN — same roles (SUPERADMIN/BILLING) as the converted
 * endpoint. Switch WRITE_PURPOSE to 'tenants.write' in the
 * integration change that registers it and add the role-negative
 * assertions then; nothing else here changes.
 */
const WRITE_PURPOSE = "tenants.write" as PlatformPurpose;

const OP = "11111111-1111-4111-8111-111111111111";
const TENANT = "22222222-2222-4222-8222-222222222222";
const OLD = "2026-12-01T00:00:00.000";

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "TenantStatus" AS ENUM (
  'PENDING_VERIFICATION', 'PROVISIONING', 'TRIAL', 'ACTIVE',
  'PAST_DUE', 'PAYMENT_PENDING', 'SUSPENDED', 'CANCELLED', 'DELETED'
);
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL,
  "role" TEXT NOT NULL
);
CREATE TABLE "Tenant" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "slug" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL,
  "status" "TenantStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "ownerEmail" TEXT NOT NULL,
  "ownerPhone" TEXT,
  "mediaRetentionDays" INTEGER,
  "planVersionId" TEXT,
  "trialEndsAt" TIMESTAMP(3),
  "currentPeriodStart" TIMESTAMP(3),
  "currentPeriodEnd" TIMESTAMP(3),
  "graceEndsAt" TIMESTAMP(3),
  "suspendedAt" TIMESTAMP(3),
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"("id") ON DELETE SET NULL,
  "tenantId" TEXT REFERENCES "Tenant"("id") ON DELETE SET NULL,
  "action" TEXT NOT NULL,
  "entity" TEXT NOT NULL,
  "entityId" TEXT,
  "before" JSONB,
  "after" JSONB,
  "ip" TEXT,
  "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, UPDATE ON "Tenant" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden: GoldenDb;
let db: PlatformDatabaseService;
let owner: Client;

const ctx = (): PlatformContext =>
  mintOperatorContext({
    operatorId: OP,
    role: "SUPERADMIN",
    purpose: WRITE_PURPOSE,
    operationClass: "write",
  });

/** Run the write closure exactly as TenantsService does (descriptor in-tx). */
function write(
  days: number | null,
  auditTenantId: string = TENANT,
): Promise<{ tenant: Record<string, unknown>; before: unknown }> {
  return db.withPlatform(
    ctx(),
    (tx: PlatformTx) => updateTenantMediaRetention(tx, TENANT, days),
    {
      audit: (result): PlatformAuditDescriptor => ({
        action: "tenant.media-retention.update",
        entity: "Tenant",
        entityId: TENANT,
        tenantId: auditTenantId,
        before: result.before,
        after: {
          mediaRetentionDays:
            (result.tenant.mediaRetentionDays as number | null) ?? null,
        },
      }),
    },
  ) as Promise<{ tenant: Record<string, unknown>; before: unknown }>;
}

async function auditRows(): Promise<Array<Record<string, unknown>>> {
  const r = await owner.query(
    'SELECT "actorType" AS "actorType", "actorId" AS "actorId", ' +
      '"tenantId" AS "tenantId", action AS "action", entity AS "entity", ' +
      '"entityId" AS "entityId", before AS "before", after AS "after" ' +
      'FROM "AuditLog" ORDER BY "createdAt" ASC, action ASC',
  );
  return r.rows;
}

async function tenantRetention(): Promise<number | null> {
  const r = await owner.query(
    'SELECT "mediaRetentionDays" AS "mediaRetentionDays" FROM "Tenant" WHERE id = $1',
    [TENANT],
  );
  return r.rows[0].mediaRetentionDays;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-platform-p5b-tenants] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" VALUES ($1, $2, $3, $4)', [
    OP,
    "op@example.com",
    "hash-SECRET",
    "SUPERADMIN",
  ]);
  await owner.query(
    'INSERT INTO "Tenant" ("id", "slug", "name", "status", "ownerEmail", ' +
      '"currentPeriodStart", "currentPeriodEnd", "createdAt", "updatedAt") ' +
      "VALUES ($1, 'acme', 'Acme Store', 'ACTIVE', 'owner@example.com', $2, $3, $2, $2)",
    [TENANT, OLD, "2027-01-01T00:00:00.000"],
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
    applicationName: "ecomate-platform-golden-p5b-tenants",
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe("tenants.writes updateMediaRetention", () => {
  it("set 90: exact Prisma tenant shape, one in-tx audit row, updatedAt bumped", async () => {
    const { tenant, before } = await write(90);
    expect(before).toEqual({ mediaRetentionDays: null });
    expect(tenant.updatedAt).toBeInstanceOf(Date);
    expect((tenant.updatedAt as Date).getTime()).toBeGreaterThan(
      new Date(`${OLD}Z`).getTime(),
    );
    assertZeroDiff(
      "tenant media-retention set",
      {
        id: TENANT,
        slug: "acme",
        name: "Acme Store",
        status: "ACTIVE",
        isSystem: false,
        ownerEmail: "owner@example.com",
        ownerPhone: null,
        mediaRetentionDays: 90,
        planVersionId: null,
        trialEndsAt: null,
        currentPeriodStart: new Date(`${OLD}Z`),
        currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
        graceEndsAt: null,
        suspendedAt: null,
        deletedAt: null,
        createdAt: new Date(`${OLD}Z`),
        updatedAt: "<now>",
      },
      { ...tenant, updatedAt: "<now>" },
    );
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: OP,
      tenantId: TENANT,
      action: "tenant.media-retention.update",
      entity: "Tenant",
      entityId: TENANT,
      before: { mediaRetentionDays: null },
      after: { mediaRetentionDays: 90 },
    });
    expect(await tenantRetention()).toBe(90);
  });

  it("null clears the override, second audit row with before=90", async () => {
    const { tenant, before } = await write(null);
    expect(before).toEqual({ mediaRetentionDays: 90 });
    expect(tenant.mediaRetentionDays).toBeNull();
    const rows = await auditRows();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      before: { mediaRetentionDays: 90 },
      after: { mediaRetentionDays: null },
    });
    expect(await tenantRetention()).toBeNull();
  });

  it("range reject: no mutation, no audit row", async () => {
    await expect(write(29)).rejects.toThrow(
      "mediaRetentionDays must be null or an integer between 30 and 3650",
    );
    expect(await tenantRetention()).toBeNull();
    expect(await auditRows()).toHaveLength(2);
  });

  it("missing tenant: 404, no audit row", async () => {
    await expect(
      db.withPlatform(
        ctx(),
        (tx: PlatformTx) =>
          updateTenantMediaRetention(
            tx,
            "33333333-3333-4333-8333-333333333333",
            90,
          ),
        {
          audit: {
            action: "tenant.media-retention.update",
            entity: "Tenant",
            entityId: "33333333-3333-4333-8333-333333333333",
            tenantId: null,
          },
        },
      ),
    ).rejects.toThrow("Tenant not found");
    expect(await auditRows()).toHaveLength(2);
  });

  it("D1 fail-closed: audit FK failure rolls the mutation back", async () => {
    await expect(
      write(120, "44444444-4444-4444-8444-444444444444"),
    ).rejects.toBeTruthy();
    expect(await tenantRetention()).toBeNull();
    expect(await auditRows()).toHaveLength(2);
  });

  it("secret isolation: platform_app cannot read PlatformUser", async () => {
    const app = new Client({ connectionString: golden.appUrl });
    await app.connect();
    try {
      await expect(
        app.query('SELECT "passwordHash" FROM "PlatformUser"'),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await app.end().catch(() => undefined);
    }
  });
});
