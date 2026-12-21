/**
 * Golden equivalence, platform auth/users safe reads (Better Auth
 * only): auth.reads me row + users.reads remove-guard row.
 * Real embedded PG; no local credential/MFA/session columns exist.
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import { Client } from 'pg';
import { PlatformDatabaseService, mintOperatorContext } from '../../src/database';
import { bootGoldenDb } from './embedded-pg';
import { platformMeRow } from '../../src/auth/auth.reads.drizzle';
import { platformUserById } from '../../src/users/users.drizzle';

const ADMIN = '11111111-1111-4111-8111-111111111111';
const OP = '22222222-2222-4222-8222-222222222222';
const DISABLED = '33333333-3333-4333-8333-333333333333';
const SENTINELS = [];

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "PlatformUserRole" AS ENUM ('SUPERADMIN','BILLING','SUPPORT','READONLY');
CREATE TYPE "PlatformUserStatus" AS ENUM ('ACTIVE','DISABLED');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL,
  "role" "PlatformUserRole" NOT NULL DEFAULT 'READONLY',
  "status" "PlatformUserStatus" NOT NULL DEFAULT 'ACTIVE',
  "avatarKey" TEXT, "lastLoginAt" TIMESTAMP(3),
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
GRANT SELECT (id, email, name, role, status, "avatarKey",
  "lastLoginAt", "createdAt", "updatedAt") ON "PlatformUser" TO platform_app;
GRANT SELECT (id, "actorId", action, "createdAt")
  ON "AuditLog" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden; let db; let owner; let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const readCtx = () => mintOperatorContext({ operatorId: ADMIN, role: 'SUPERADMIN', purpose: 'users.read', operationClass: 'read' });
const authReadCtx = () => mintOperatorContext({ operatorId: ADMIN, role: 'SUPERADMIN', purpose: 'auth.read', operationClass: 'read' });
async function scalar(sql, params = []) { const r = await owner.query(sql, params); return r.rows[0]; }
function expectNoSentinels(value) {
  const text = JSON.stringify(value);
  for (const s of SENTINELS) expect(text).not.toContain(s);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(`[golden-p10c] mode=${golden.mode} server=${golden.serverVersion}`);
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "PlatformUser" (id,email,name,role,status,"lastLoginAt","updatedAt") VALUES
     ($1,'admin@example.com','Admin','SUPERADMIN','ACTIVE','2026-12-16T10:00:00.000','2026-12-01T00:00:00.000'),
     ($2,'op@example.com','Op','READONLY','ACTIVE',NULL,'2026-12-01T00:00:00.000'),
     ($3,'off@example.com','Off','BILLING','DISABLED',NULL,'2026-12-01T00:00:00.000')`,
    [ADMIN, OP, DISABLED]);
  db = new PlatformDatabaseService({ config: {
    enabled: true, connectionString: golden.appUrl, poolMax: 4,
    idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000,
    statementTimeoutMs: 30000, lockTimeoutMs: 5000,
    idleInTransactionTimeoutMs: 60000,
    applicationName: 'ecomate-platform-golden-p10c',
  } });
}, 120000);
afterAll(async () => { await db?.onModuleDestroy?.(); await owner?.end(); await golden?.stop(); });

describe('P10-C auth.reads self-reads', () => {
  it('me row: shape, MFA false until BA session fills it', async () => {
    const row = await db.withPlatform(authReadCtx(), (tx) => platformMeRow(tx, ADMIN));
    expect(row).toMatchObject({ email: 'admin@example.com', role: 'SUPERADMIN', mfaEnabled: false, mfaRequired: true });
    expect(row.lastLoginAt).toBeInstanceOf(Date);
    expectNoSentinels(row);
    await expect(db.withPlatform(authReadCtx(), (tx) => platformMeRow(tx, uid())))
      .rejects.toThrow('Platform account not found');
  });


  it('remove-guard row (users.reads) carries status, no secrets', async () => {
    const row = await db.withPlatform(readCtx(), (tx) => platformUserById(tx, DISABLED));
    expect(row.status).toBe('DISABLED');
    expectNoSentinels(row);
  });
});

