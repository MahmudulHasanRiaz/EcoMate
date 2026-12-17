/**
 * Golden, platform P12-D secret facade/guard identity: guard
 * identity reads under auth.identity.read (one exact system job
 * per guard), secret-absence grant proof (platform_app has no
 * privilege on passwordHash/mfaSecret/mfaPendingSecret/
 * mfaRecoveryCodes — 42501 if touched), gated audit actorId
 * override in-tx + rollback, allowlist fail-closed before checkout.
 * Real embedded PG. Flag OFF in production; this proves the SQL
 * leg only (DEC-27 shadow/soak before any flip).
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintSystemContext,
} from '../../src/database';
import { bootGoldenDb } from './embedded-pg';
import { guardIdentityRow } from '../../src/auth/guard-identity.drizzle';

const ADMIN = '11111111-1111-4111-8111-111111111111';
const DISABLED = '33333333-3333-4333-8333-333333333333';
const MISSING = '99999999-9999-4999-8999-999999999999';
const SENTINELS = ['PW-HASH-SENTINEL', 'MFA-SECRET-SENTINEL', 'RECOVERY-SENTINEL'];

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "PlatformUserRole" AS ENUM ('SUPERADMIN','BILLING','SUPPORT','READONLY');
CREATE TYPE "PlatformUserStatus" AS ENUM ('ACTIVE','DISABLED');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL UNIQUE,
  "passwordHash" TEXT NOT NULL, "name" TEXT NOT NULL,
  "role" "PlatformUserRole" NOT NULL DEFAULT 'READONLY',
  "status" "PlatformUserStatus" NOT NULL DEFAULT 'ACTIVE',
  "mfaSecret" TEXT, "mfaPendingSecret" TEXT,
  "mfaRecoveryCodes" TEXT[] NOT NULL DEFAULT '{}',
  "failedLoginCount" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"("id") ON DELETE SET NULL,
  "tenantId" TEXT,
  "action" TEXT NOT NULL, "entity" TEXT NOT NULL, "entityId" TEXT,
  "before" JSONB, "after" JSONB, "ip" TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
-- Golden grant shape: identity safe columns only; secret columns
-- deliberately absent (42501 proof), incl. mfaRecoveryCodes.
GRANT SELECT (id, email, name, role, status, "failedLoginCount") ON "PlatformUser" TO platform_app;
GRANT UPDATE ("failedLoginCount") ON "PlatformUser" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
GRANT SELECT (id, "actorType", "actorId", action) ON "AuditLog" TO platform_app;
`;

let golden; let db; let owner;
const identityCtx = (job) =>
  mintSystemContext({ job, purpose: 'auth.identity.read', operationClass: 'read' });
async function scalar(sql, params = []) {
  const r = await owner.query(sql, params);
  return r.rows[0];
}
function expectNoSentinels(value) {
  const text = JSON.stringify(value);
  for (const s of SENTINELS) expect(text).not.toContain(s);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(`[golden-p12d] mode=${golden.mode} server=${golden.serverVersion}`);
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "PlatformUser" (id,email,"passwordHash",name,role,status,"mfaSecret","mfaRecoveryCodes","updatedAt") VALUES
     ($1,'admin@example.com','PW-HASH-SENTINEL','Admin','SUPERADMIN','ACTIVE','MFA-SECRET-SENTINEL',ARRAY['RECOVERY-SENTINEL'],'2026-12-01T00:00:00.000'),
     ($2,'off@example.com','PW-HASH-SENTINEL','Off','BILLING','DISABLED',NULL,'{}','2026-12-01T00:00:00.000')`,
    [ADMIN, DISABLED],
  );
  db = new PlatformDatabaseService({
    config: {
      enabled: true, connectionString: golden.appUrl, poolMax: 4,
      idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000,
      statementTimeoutMs: 30000, lockTimeoutMs: 5000,
      idleInTransactionTimeoutMs: 60000,
      applicationName: 'ecomate-platform-golden-p12d',
    },
  });
}, 120000);
afterAll(async () => {
  await db?.onModuleDestroy?.();
  await owner?.end();
  await golden?.stop();
});

describe('P12-D guard identity (auth.identity.read)', () => {
  it.each(['auth-guard-legacy', 'auth-guard-central', 'auth-guard-mfa-pending'])(
    '%s: DB role/status row, secret sentinels absent',
    async (job) => {
      const row = await db.withPlatform(identityCtx(job), (tx) =>
        guardIdentityRow(tx, ADMIN),
      );
      expect(row).toEqual({
        id: ADMIN,
        email: 'admin@example.com',
        name: 'Admin',
        role: 'SUPERADMIN',
        status: 'ACTIVE',
      });
      expectNoSentinels(row);
    },
  );

  it('DISABLED status from DB; missing -> null (guard 401 parity inputs)', async () => {
    const off = await db.withPlatform(identityCtx('auth-guard-legacy'), (tx) =>
      guardIdentityRow(tx, DISABLED),
    );
    expect(off.status).toBe('DISABLED');
    expect(off.role).toBe('BILLING');
    const missing = await db.withPlatform(
      identityCtx('auth-guard-central'),
      (tx) => guardIdentityRow(tx, MISSING),
    );
    expect(missing).toBeNull();
  });

  it('secret columns are grant-denied for platform_app (42501)', async () => {
    for (const col of ['"passwordHash"', '"mfaSecret"', '"mfaPendingSecret"', '"mfaRecoveryCodes"']) {
      await expect(
        db.withPlatform(identityCtx('auth-guard-legacy'), (tx) =>
          tx.query(`SELECT ${col} FROM "PlatformUser" WHERE id = $1`, [ADMIN]),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('allowlist fail-closed: wrong job throws at mint, no tx/audit', () => {
    expect(() => identityCtx('auth-login')).toThrow(/may not mint/);
    expect(() =>
      mintSystemContext({ job: 'auth-guard-legacy', purpose: 'auth.credential.read' }),
    ).toThrow(/may not mint/);
  });
});

describe('P12-D gated audit actorId override', () => {
  it('auth.login.write + override: counter + PLATFORM audit in one tx', async () => {
    await db.withPlatform(
      mintSystemContext({ job: 'auth-login', purpose: 'auth.login.write' }),
      async (tx) => {
        await tx.query(
          'UPDATE "PlatformUser" SET "failedLoginCount" = "failedLoginCount" + 1 WHERE id = $1',
          [ADMIN],
        );
      },
      {
        audit: {
          actorId: ADMIN,
          action: 'auth.login.failed',
          entity: 'PlatformUser',
          entityId: ADMIN,
          after: { failedLoginCount: 1 },
        },
      },
    );
    const audit = await scalar(
      `SELECT "actorType"::text AS t, "actorId" FROM "AuditLog" WHERE action='auth.login.failed'`,
    );
    expect(audit).toEqual({ t: 'PLATFORM', actorId: ADMIN });
    const user = await scalar(
      'SELECT "failedLoginCount" AS c FROM "PlatformUser" WHERE id=$1',
      [ADMIN],
    );
    expect(user.c).toBe(1);
  });

  it('closure failure rolls back mutation + audit together (D1)', async () => {
    await expect(
      db.withPlatform(
        mintSystemContext({ job: 'auth-login', purpose: 'auth.login.write' }),
        async (tx) => {
          await tx.query(
            'UPDATE "PlatformUser" SET "failedLoginCount" = 99 WHERE id = $1',
            [ADMIN],
          );
          throw new Error('boom');
        },
        {
          audit: {
            actorId: ADMIN,
            action: 'auth.login.failed',
            entity: 'PlatformUser',
            entityId: ADMIN,
          },
        },
      ),
    ).rejects.toThrow('boom');
    const user = await scalar(
      'SELECT "failedLoginCount" AS c FROM "PlatformUser" WHERE id=$1',
      [ADMIN],
    );
    expect(user.c).toBe(1);
    const audits = await scalar(
      `SELECT count(*)::text AS c FROM "AuditLog" WHERE action='auth.login.failed'`,
    );
    expect(audits.c).toBe('1');
  });
});
