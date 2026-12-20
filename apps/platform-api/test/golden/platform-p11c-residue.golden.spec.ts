/**
 * Golden equivalence, platform P11 batch C: remaining non-secret
 * legs in domains/media/plans/features/usage/internal/landing.
 * Real embedded PostgreSQL. Existing closures/purposes only
 * (plans.writes/plans.write, internal.writes/internal.write,
 * domains.reads/domains.read, media.writes/media.write,
 * landing.writes seed env gate) — no new registry/env.
 * Secret-token legs (domains list/listAll rows, verify guard,
 * addDomain create) are NOT converted and not exercised here
 * beyond asserting the primaries census never returns a token.
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
} from '../../src/database';
import { bootGoldenDb } from './embedded-pg';
import { applyPlanVersionToSubscription } from '../../src/plans/plans.drizzle';
import {
  ImpersonationAlreadyRecordedError,
  recordImpersonationConsumed,
} from '../../src/internal/internal.writes.drizzle';
import { primaryHostsForTenants } from '../../src/domains/domains.drizzle';
import { deleteMediaAssetAndClearAvatar } from '../../src/media/media.drizzle';
import {
  landingSeedSqlEnabled,
  seedLandingContentSql,
} from '../../src/landing-content/landing-content-seed';

const OP = '11111111-1111-4111-8111-111111111111';
const T1 = '22222222-2222-4222-8222-222222222222';
const T2 = '33333333-3333-4333-8333-333333333333';
const PLAN = '55555555-5555-4555-8555-555555555555';
const PV1 = '66666666-6666-4666-8666-666666666661';
const PV2 = '66666666-6666-4666-8666-666666666662';
const SUB1 = '88888888-8888-4888-8888-888888888888';
const SUB2 = '88888888-8888-4888-8888-888888888889';
const DOM1 = '99999999-9999-4999-8999-999999999991';
const DOM2 = '99999999-9999-4999-8999-999999999992';
const DOM3 = '99999999-9999-4999-8999-999999999993';
const MEDIA1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const HANDOFF = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const OLD = '2026-12-01T00:00:00.000';
const NOW = new Date('2026-12-17T12:00:00.000Z');

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "TenantDomainType" AS ENUM ('SUBDOMAIN','CUSTOM');
CREATE TYPE "TenantDomainRole" AS ENUM ('STANDARD','REDIRECT');
CREATE TYPE "TenantDomainStatus" AS ENUM ('PENDING','VERIFIED','FAILED','ACTIVE');
CREATE TABLE "PlatformUser" (
  id TEXT PRIMARY KEY, email TEXT NOT NULL,
  "avatarKey" TEXT, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "Plan" (id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL);
CREATE TABLE "PlanVersion" (
  id TEXT PRIMARY KEY, "planId" TEXT NOT NULL REFERENCES "Plan"(id),
  version INTEGER NOT NULL
);
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL,
  "planVersionId" TEXT REFERENCES "PlanVersion"(id),
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "Subscription" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL UNIQUE REFERENCES "Tenant"(id),
  "planVersionId" TEXT NOT NULL REFERENCES "PlanVersion"(id),
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  "entitlementsSnapshot" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AuditLog" (
  id TEXT PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"(id),
  "tenantId" TEXT REFERENCES "Tenant"(id),
  action TEXT NOT NULL, entity TEXT NOT NULL, "entityId" TEXT,
  before JSONB, after JSONB, ip TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "TenantDomain" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  host TEXT NOT NULL UNIQUE, type "TenantDomainType" NOT NULL,
  role "TenantDomainRole" NOT NULL DEFAULT 'STANDARD',
  status "TenantDomainStatus" NOT NULL DEFAULT 'PENDING',
  "isPrimary" BOOLEAN NOT NULL DEFAULT false,
  "verificationToken" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "MediaAsset" (
  id TEXT PRIMARY KEY, "objectKey" TEXT NOT NULL
);
CREATE TABLE "LandingContent" (
  id TEXT PRIMARY KEY, section TEXT NOT NULL, key TEXT NOT NULL,
  locale TEXT NOT NULL, value JSONB NOT NULL,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  status TEXT NOT NULL DEFAULT 'draft', version INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE (section, key, locale)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden: any;
let owner: Client;
let db: any;

const opCtx = (purpose: string) =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose: purpose as never,
    operationClass: 'write',
  });
const sysCtx = (job: string, purpose: string, op = 'write') =>
  mintSystemContext({
    job,
    purpose: purpose as never,
    operationClass: op as never,
  });

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "PlatformUser" (id,email,"avatarKey") VALUES ($1,'ops@example.com','obj-1')`,
    [OP],
  );
  await owner.query(`INSERT INTO "Plan" VALUES ($1,'growth','Growth')`, [PLAN]);
  await owner.query(
    `INSERT INTO "PlanVersion" VALUES ($1,$3,1),($2,$3,2)`,
    [PV1, PV2, PLAN],
  );
  await owner.query(
    `INSERT INTO "Tenant" (id,slug,name,"planVersionId","createdAt","updatedAt")
     VALUES ($1,'t1','T1',$3,$5,$5),($2,'t2','T2',$4,$5,$5)`,
    [T1, T2, PV1, PV1, OLD],
  );
  await owner.query(
    `INSERT INTO "Subscription" (id,"tenantId","planVersionId","entitlementsSnapshot","createdAt","updatedAt")
     VALUES ($1,$3,$5,'{"features":["old"]}'::jsonb,$6,$6),
            ($2,$4,$5,'{}'::jsonb,$6,$6)`,
    [SUB1, SUB2, T1, T2, PV1, OLD],
  );
  await owner.query(
    `INSERT INTO "TenantDomain" (id,"tenantId",host,type,role,status,"isPrimary","verificationToken","createdAt","updatedAt")
     VALUES ($1,$4,'t1.example.com','CUSTOM','STANDARD','VERIFIED',true,'SECRET-TOKEN-1',$6,$6),
            ($2,$4,'alias.example.com','CUSTOM','REDIRECT','VERIFIED',false,'SECRET-TOKEN-2',$6,$6),
            ($3,$5,'t2.example.com','CUSTOM','STANDARD','VERIFIED',true,'SECRET-TOKEN-3',$6,$6)`,
    [DOM1, DOM2, DOM3, T1, T2, OLD],
  );
  await owner.query(`INSERT INTO "MediaAsset" VALUES ($1,'obj-1')`, [MEDIA1]);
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
      applicationName: 'ecomate-platform-golden-p11c',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('plans applyVersion write leg (plans.writes)', () => {
  it('moves subscription+tenant, snapshot exact, per-tenant audit in-tx', async () => {
    const snapshot = {
      features: ['a', 'b'],
      limits: { orders: 100 },
      changedAt: NOW.toISOString(),
    };
    await db.withPlatform(
      opCtx('plans.write'),
      (tx: any) =>
        applyPlanVersionToSubscription(tx, {
          subscriptionId: SUB1,
          tenantId: T1,
          versionId: PV2,
          snapshot,
          now: NOW,
        }),
      {
        audit: {
          tenantId: T1,
          action: 'tenant.plan.version.apply',
          entity: 'Tenant',
          entityId: T1,
          before: { planVersionId: PV1 },
          after: { planVersionId: PV2, planId: PLAN },
        },
      },
    );
    const sub = await owner.query(
      `SELECT "planVersionId","entitlementsSnapshot","updatedAt" FROM "Subscription" WHERE id=$1`,
      [SUB1],
    );
    expect(sub.rows[0].planVersionId).toBe(PV2);
    expect(sub.rows[0].entitlementsSnapshot).toEqual(snapshot);
    const tenant = await owner.query(
      `SELECT "planVersionId" FROM "Tenant" WHERE id=$1`,
      [T1],
    );
    expect(tenant.rows[0].planVersionId).toBe(PV2);
    const audit = await owner.query(
      `SELECT "actorType","actorId",action,before,after FROM "AuditLog"
       WHERE action='tenant.plan.version.apply'`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].actorType).toBe('PLATFORM');
    expect(audit.rows[0].actorId).toBe(OP);
    expect(audit.rows[0].after).toEqual({ planVersionId: PV2, planId: PLAN });
  });

  it('vanished tenant synthesises P2025 and rolls the pair back', async () => {
    await expect(
      db.withPlatform(
        opCtx('plans.write'),
        (tx: any) =>
          applyPlanVersionToSubscription(tx, {
            subscriptionId: SUB2,
            tenantId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
            versionId: PV2,
            snapshot: {},
            now: NOW,
          }),
        {
          audit: {
            action: 'tenant.plan.version.apply',
            entity: 'Tenant',
            entityId: T2,
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'P2025' });
    const sub = await owner.query(
      `SELECT "planVersionId" FROM "Subscription" WHERE id=$1`,
      [SUB2],
    );
    expect(sub.rows[0].planVersionId).toBe(PV1);
  });
});

describe('internal impersonation consumed (internal.writes)', () => {
  const descriptor = {
    tenantId: T1,
    action: 'tenant.impersonate.consumed',
    entity: 'Tenant',
    entityId: T1,
    after: {
      handoffId: HANDOFF,
      targetUserId: 'central-target',
      adminUserId: 'central-admin',
      consumedAt: NOW.toISOString(),
    },
  };
  const run = () =>
    db.withPlatform(
      sysCtx('internal-service', 'internal.write'),
      (tx: any) =>
        recordImpersonationConsumed(tx, {
          organizationId: T1,
          handoffId: HANDOFF,
        }),
      { audit: descriptor },
    );

  it('records exactly once; duplicate sentinel writes no second row', async () => {
    await run();
    await expect(run()).rejects.toBeInstanceOf(
      ImpersonationAlreadyRecordedError,
    );
    const rows = await owner.query(
      `SELECT "actorType","actorId",after FROM "AuditLog"
       WHERE action='tenant.impersonate.consumed'`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].actorType).toBe('SYSTEM');
    expect(rows.rows[0].actorId).toBeNull();
    expect(rows.rows[0].after).toEqual(descriptor.after);
  });

  it('concurrent callbacks: exactly one records', async () => {
    const handoff2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
    const run2 = () =>
      db.withPlatform(
        sysCtx('internal-service', 'internal.write'),
        (tx: any) =>
          recordImpersonationConsumed(tx, {
            organizationId: T1,
            handoffId: handoff2,
          }),
        {
          audit: {
            ...descriptor,
            after: { ...descriptor.after, handoffId: handoff2 },
          },
        },
      );
    const results = await Promise.allSettled([run2(), run2(), run2()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rows = await owner.query(
      `SELECT count(*)::int AS n FROM "AuditLog"
       WHERE after->>'handoffId'=$1`,
      [handoff2],
    );
    expect(rows.rows[0].n).toBe(1);
  });

  it('unknown tenant 404s, no audit row', async () => {
    await expect(
      db.withPlatform(
        sysCtx('internal-service', 'internal.write'),
        (tx: any) =>
          recordImpersonationConsumed(tx, {
            organizationId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
            handoffId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
          }),
        { audit: descriptor },
      ),
    ).rejects.toThrow('Tenant not found');
  });
});

describe('domains listAll primaries census (domains.reads)', () => {
  it('returns primary hosts only, never a token', async () => {
    const rows = await db.withPlatform(
      mintOperatorContext({
        operatorId: OP,
        role: 'SUPERADMIN',
        purpose: 'domains.read' as never,
        operationClass: 'read',
      }),
      (tx: any) => primaryHostsForTenants(tx, [T1, T2]),
    );
    expect(rows).toEqual([
      { tenantId: T1, host: 't1.example.com' },
      { tenantId: T2, host: 't2.example.com' },
    ]);
    expect(JSON.stringify(rows)).not.toContain('SECRET-TOKEN');
    await expect(
      db.withPlatform(
        mintOperatorContext({
          operatorId: OP,
          role: 'SUPERADMIN',
          purpose: 'domains.read' as never,
          operationClass: 'read',
        }),
        (tx: any) => primaryHostsForTenants(tx, []),
      ),
    ).resolves.toEqual([]);
  });
});

describe('media retention delete leg (media.writes, SYSTEM)', () => {
  it('deletes row, clears avatar, SYSTEM audit in-tx', async () => {
    const deleted = await db.withPlatform(
      sysCtx('retention-cleanup', 'media.write'),
      (tx: any) => deleteMediaAssetAndClearAvatar(tx, MEDIA1, 'obj-1'),
      {
        audit: {
          action: 'media.delete',
          entity: 'MediaAsset',
          entityId: MEDIA1,
          before: { objectKey: 'obj-1' },
        },
      },
    );
    expect(deleted).toBe(true);
    const user = await owner.query(
      `SELECT "avatarKey" FROM "PlatformUser" WHERE id=$1`,
      [OP],
    );
    expect(user.rows[0].avatarKey).toBeNull();
    const audit = await owner.query(
      `SELECT "actorType","actorId" FROM "AuditLog" WHERE action='media.delete'`,
    );
    expect(audit.rows).toEqual([{ actorType: 'SYSTEM', actorId: null }]);
  });
});

describe('landing seed SQL form (landing.writes env gate)', () => {
  const rows = [
    { section: 'hero', key: 'badge', locale: 'en', value: 'Commerce OS' },
    {
      section: 'faq',
      key: 'faq-1',
      locale: 'bn',
      value: { question: 'Q', answer: 'A' },
      sortOrder: 2,
      isActive: false,
    },
  ];

  it('creates published v1 rows, idempotent, never overwrites', async () => {
    await expect(seedLandingContentSql(owner, rows)).resolves.toEqual({
      created: 2,
      skipped: 0,
    });
    await owner.query(
      `UPDATE "LandingContent" SET value='"Edited"'::jsonb WHERE section='hero'`,
    );
    await expect(seedLandingContentSql(owner, rows)).resolves.toEqual({
      created: 0,
      skipped: 2,
    });
    const stored = await owner.query(
      `SELECT section,value,"sortOrder","isActive",status,version
       FROM "LandingContent" ORDER BY section`,
    );
    expect(stored.rows[0]).toMatchObject({
      section: 'faq',
      value: { question: 'Q', answer: 'A' },
      sortOrder: 2,
      isActive: false,
      status: 'published',
      version: 1,
    });
    expect(stored.rows[1].value).toBe('Edited');
  });

  it('flag resolver mirrors ClosureFlagsService semantics', () => {
    expect(landingSeedSqlEnabled({})).toBe(false);
    expect(
      landingSeedSqlEnabled({
        PLATFORM_DRIZZLE_CLOSURE_LANDING_WRITES: 'true',
      }),
    ).toBe(false);
    expect(
      landingSeedSqlEnabled({
        PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
        PLATFORM_DRIZZLE_CLOSURES: 'leads.reads, landing.writes',
      }),
    ).toBe(true);
    expect(
      landingSeedSqlEnabled({
        PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
        PLATFORM_DRIZZLE_CLOSURES: 'landing.writes',
        PLATFORM_DRIZZLE_CLOSURE_LANDING_WRITES: 'false',
      }),
    ).toBe(false);
    expect(
      landingSeedSqlEnabled({
        PLATFORM_DRIZZLE_DATABASE_ENABLED: ' TRUE ',
        PLATFORM_DRIZZLE_CLOSURE_LANDING_WRITES: 'true',
      }),
    ).toBe(true);
  });
});
