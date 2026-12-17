/**
 * Golden equivalence, Packet27 batch B platform residue converts.
 * Real embedded PostgreSQL. Legs: settings lazy re-encryption
 * migrate upsert (settings.secret / settings-migrate SYSTEM),
 * external-stores forceUnbind delete (external-stores.writes;
 * operator role registration pending — row proven under the
 * existing system identity, service guard keeps Prisma until
 * SUPERADMIN is added to the purpose roles), MFA challenge
 * user read (auth.mfa.secrets; purpose/job registration
 * pending — row proven under auth.mfa.secret.write operator
 * read), public tenant-host lookup + purge due scan
 * (tenants.reads; public purpose/job registration pending —
 * rows proven under tenants.read operator). All flags OFF in
 * production config; no new closure.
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
import { upsertSecretSetting } from '../../src/settings/settings.drizzle';
import { deleteBindingRow } from '../../src/external-stores/external-stores.drizzle';
import { mfaChallengeUserRow } from '../../src/auth/mfa.secrets.drizzle';
import {
  publicTenantHostRow,
  purgeDueTenantsRow,
} from '../../src/tenants/tenants.drizzle';

const OP = '11111111-1111-4111-8111-111111111111';
const T1 = '22222222-2222-4222-8222-222222222222';
const T2 = '33333333-3333-4333-8333-333333333333';
const T3 = '44444444-4444-4444-8444-444444444444';
const STORE1 = '55555555-5555-4555-8555-555555555551';
const OLD = '2026-11-01T00:00:00.000';
const NOW = new Date('2026-12-17T12:00:00.000Z');
const SECRET_SENTINEL = 'enc:v1:SECRET-SENTINEL-27B';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TYPE "PlatformRole" AS ENUM ('SUPERADMIN','BILLING','SUPPORT','READONLY');
CREATE TYPE "PlatformUserStatus" AS ENUM ('ACTIVE','DISABLED');
CREATE TYPE "TenantStatus" AS ENUM ('TRIAL','ACTIVE','DELETED');
CREATE TYPE "TenantDomainStatus" AS ENUM ('PENDING','VERIFIED','FAILED','ACTIVE');
CREATE TABLE "PlatformUser" (
  id TEXT PRIMARY KEY, email TEXT NOT NULL,
  role "PlatformRole" NOT NULL DEFAULT 'SUPERADMIN',
  status "PlatformUserStatus" NOT NULL DEFAULT 'ACTIVE',
  "passwordHash" TEXT, "mfaSecret" TEXT, "mfaPendingSecret" TEXT,
  "mfaEnabledAt" TIMESTAMP(3), "mfaRecoveryCodes" TEXT[] NOT NULL DEFAULT '{}',
  "failedLoginCount" INTEGER, "lockedUntil" TIMESTAMP(3)
);
CREATE TABLE "Tenant" (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL,
  status "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3)
);
CREATE TABLE "TenantDomain" (
  id TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  host TEXT NOT NULL UNIQUE, status "TenantDomainStatus" NOT NULL DEFAULT 'PENDING',
  "isPrimary" BOOLEAN NOT NULL DEFAULT false,
  "verificationToken" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "TenantExternalStoreBinding" (
  "storeId" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL REFERENCES "Tenant"(id),
  provider TEXT NOT NULL, "domainNormalised" TEXT, status TEXT NOT NULL,
  "identityFingerprint" TEXT
);
CREATE TABLE "PlatformSetting" (
  key TEXT PRIMARY KEY, value JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AuditLog" (
  id TEXT PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"(id),
  "tenantId" TEXT REFERENCES "Tenant"(id),
  action TEXT NOT NULL, entity TEXT NOT NULL, "entityId" TEXT,
  before JSONB, after JSONB, ip TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden: any;
let owner: Client;
let db: any;

const opCtx = (purpose: string, op = 'read') =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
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
    `INSERT INTO "PlatformUser"
       (id,email,"passwordHash","mfaSecret","mfaPendingSecret","mfaEnabledAt",
        "mfaRecoveryCodes","failedLoginCount","lockedUntil")
     VALUES ($1,'ops@example.com','HASH-SENTINEL',$2,'PENDING-SENTINEL',$3,
             ARRAY['rc-hash-1','rc-hash-2'],2,$4)`,
    [OP, SECRET_SENTINEL, OLD, '2026-12-17T13:00:00.000'],
  );
  await owner.query(
    `INSERT INTO "Tenant" (id,slug,name,status,"deletedAt") VALUES
       ($1,'t1','T1','ACTIVE',NULL),
       ($2,'t2','T2','DELETED',$4),
       ($3,'sys','Sys','DELETED',$4)`,
    [T1, T2, T3, OLD],
  );
  await owner.query(`UPDATE "Tenant" SET "isSystem"=true WHERE id=$1`, [T3]);
  await owner.query(
    `INSERT INTO "TenantDomain" (id,"tenantId",host,status,"isPrimary","verificationToken","createdAt") VALUES
       ('66666666-6666-4666-8666-666666666661',$1,'alias.example.com','VERIFIED',false,'TOKEN-SENTINEL',$2),
       ('66666666-6666-4666-8666-666666666662',$1,'main.example.com','ACTIVE',true,'TOKEN-SENTINEL-2',$2),
       ('66666666-6666-4666-8666-666666666663',$1,'pending.example.com','PENDING',true,NULL,$2)`,
    [T1, OLD],
  );
  await owner.query(
    `INSERT INTO "TenantExternalStoreBinding" VALUES ($1,$2,'shopify','shop.example.com','ACTIVE','FINGERPRINT-SENTINEL')`,
    [STORE1, T1],
  );
  await owner.query(
    `INSERT INTO "PlatformSetting" VALUES ('smtp','{"host":"h","pass":"plaintext"}'::jsonb,$1)`,
    [OLD],
  );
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
      applicationName: 'ecomate-platform-golden-packet27b',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('settings migrate leg (settings.secret)', () => {
  it('SYSTEM settings-migrate upsert + presence-only audit, secret absent', async () => {
    await db.withPlatform(
      mintSystemContext({
        job: 'settings-migrate',
        purpose: 'settings.secret.write' as never,
        operationClass: 'write',
      }),
      (tx: any) =>
        upsertSecretSetting(
          tx,
          'smtp',
          { host: 'h', pass: SECRET_SENTINEL },
          NOW,
        ),
      {
        audit: {
          action: 'settings.secret.reencrypted',
          entity: 'PlatformSetting',
          entityId: 'smtp',
          after: { key: 'smtp', updated: true },
        },
      },
    );
    const row = await owner.query(
      `SELECT value FROM "PlatformSetting" WHERE key='smtp'`,
    );
    expect(row.rows[0].value).toEqual({ host: 'h', pass: SECRET_SENTINEL });
    const audit = await owner.query(
      `SELECT "actorType","actorId",after FROM "AuditLog"
       WHERE action='settings.secret.reencrypted'`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].actorType).toBe('SYSTEM');
    expect(audit.rows[0].actorId).toBeNull();
    expect(JSON.stringify(audit.rows)).not.toContain(SECRET_SENTINEL);
  });

  it('audit failure rolls the upsert back (D1 fail-closed)', async () => {
    await expect(
      db.withPlatform(
        mintSystemContext({
          job: 'settings-migrate',
          purpose: 'settings.secret.write' as never,
          operationClass: 'write',
        }),
        (tx: any) =>
          upsertSecretSetting(tx, 'smtp', { host: 'changed' }, NOW),
        {
          audit: {
            action: 'settings.secret.reencrypted',
            entity: 'PlatformSetting',
            entityId: 'smtp',
            // actorId FK to a missing user forces audit insert failure.
            actorId: '77777777-7777-4777-8777-777777777777',
          },
        },
      ),
    ).rejects.toBeTruthy();
    const row = await owner.query(
      `SELECT value FROM "PlatformSetting" WHERE key='smtp'`,
    );
    expect(row.rows[0].value.host).toBe('h');
  });
});

describe('external-stores forceUnbind delete leg', () => {
  it('tenant-scoped delete returns guard fields, fingerprint never selected', async () => {
    const deleted = await db.withPlatform(
      mintSystemContext({
        job: 'internal-external-stores',
        purpose: 'external-stores.write' as never,
        operationClass: 'write',
      }),
      (tx: any) => deleteBindingRow(tx, T1, STORE1),
      {
        audit: (row: any) => ({
          tenantId: T1,
          action: 'tenant.external_store.unbind',
          entity: 'TenantExternalStoreBinding',
          entityId: STORE1,
          before: row,
        }),
      },
    );
    expect(deleted).toEqual({
      provider: 'shopify',
      domainNormalised: 'shop.example.com',
      status: 'ACTIVE',
    });
    expect(JSON.stringify(deleted)).not.toContain('FINGERPRINT');
    const left = await owner.query(
      `SELECT count(*)::int AS c FROM "TenantExternalStoreBinding"`,
    );
    expect(left.rows[0].c).toBe(0);
  });

  it('wrong tenant deletes nothing (null)', async () => {
    await owner.query(
      `INSERT INTO "TenantExternalStoreBinding" VALUES ($1,$2,'shopify',NULL,'ACTIVE','FP')`,
      [STORE1, T1],
    );
    const deleted = await db.withPlatform(
      mintSystemContext({
        job: 'internal-external-stores',
        purpose: 'external-stores.write' as never,
        operationClass: 'write',
      }),
      (tx: any) => deleteBindingRow(tx, T2, STORE1),
      {
        audit: {
          action: 'tenant.external_store.unbind',
          entity: 'TenantExternalStoreBinding',
          entityId: STORE1,
        },
      },
    );
    expect(deleted).toBeNull();
    const left = await owner.query(
      `SELECT count(*)::int AS c FROM "TenantExternalStoreBinding"`,
    );
    expect(left.rows[0].c).toBe(1);
  });
});

describe('MFA challenge user read', () => {
  it('exact consumed columns; password/pending secrets absent', async () => {
    const user = await db.withPlatform(
      opCtx('auth.mfa.secret.write', 'read'),
      (tx: any) => mfaChallengeUserRow(tx, OP),
    );
    expect(user.id).toBe(OP);
    expect(user.role).toBe('SUPERADMIN');
    expect(user.status).toBe('ACTIVE');
    expect(user.mfaEnabledAt).toBeInstanceOf(Date);
    expect(user.lockedUntil).toBeInstanceOf(Date);
    expect(user.failedLoginCount).toBe(2);
    expect(user.mfaSecret).toBe(SECRET_SENTINEL);
    expect(user.mfaRecoveryCodes).toEqual(['rc-hash-1', 'rc-hash-2']);
    expect(JSON.stringify(user)).not.toContain('HASH-SENTINEL');
    expect(JSON.stringify(user)).not.toContain('PENDING-SENTINEL');
  });

  it('missing user is null', async () => {
    const user = await db.withPlatform(
      opCtx('auth.mfa.secret.write', 'read'),
      (tx: any) =>
        mfaChallengeUserRow(tx, '77777777-7777-4777-8777-777777777777'),
    );
    expect(user).toBeNull();
  });
});

describe('public tenant host + purge due scan (tenants.reads)', () => {
  it('primary usable domain wins; token never returned', async () => {
    const found = await db.withPlatform(opCtx('tenants.read'), (tx: any) =>
      publicTenantHostRow(tx, T1),
    );
    expect(found).toEqual({
      tenant: { id: T1, slug: 't1', name: 'T1' },
      host: 'main.example.com',
    });
    expect(JSON.stringify(found)).not.toContain('TOKEN-SENTINEL');
  });

  it('missing tenant and hostless tenant are distinct nulls', async () => {
    const missing = await db.withPlatform(opCtx('tenants.read'), (tx: any) =>
      publicTenantHostRow(tx, '77777777-7777-4777-8777-777777777777'),
    );
    expect(missing).toEqual({ tenant: null, host: null });
    const hostless = await db.withPlatform(opCtx('tenants.read'), (tx: any) =>
      publicTenantHostRow(tx, T2),
    );
    expect(hostless.tenant?.slug).toBe('t2');
    expect(hostless.host).toBeNull();
  });

  it('purge due scan excludes system tenant and active tenants', async () => {
    const due = await db.withPlatform(opCtx('tenants.read'), (tx: any) =>
      purgeDueTenantsRow(tx, NOW),
    );
    expect(due.map((t: any) => t.id)).toEqual([T2]);
    expect(due[0].deletedAt).toBeInstanceOf(Date);
  });
});
