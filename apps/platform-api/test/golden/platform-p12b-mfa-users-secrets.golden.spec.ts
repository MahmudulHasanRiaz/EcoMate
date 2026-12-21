/**
 * Golden equivalence, platform users invite/create SQL legs
 * (Better Auth only — no local password/MFA/session columns).
 * Real embedded PG. Exactly-once invite accept; invite tokenHash
 * is a write-only/WHERE bind and never returned or audited.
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
import {
  acceptPlatformUserInvite,
  createPlatformUserInvite,
  insertPlatformUser,
  platformUserExistsByEmail,
  readPlatformInviteForAccept,
} from '../../src/users/users.secrets.drizzle';

const ADMIN = '11111111-1111-4111-8111-111111111111';
const OP = '22222222-2222-4222-8222-222222222222';
const SENTINELS = ['TOKEN-HASH-SENTINEL'];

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
CREATE TABLE "PlatformUserInvite" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "role" "PlatformUserRole" NOT NULL DEFAULT 'READONLY',
  "tokenHash" TEXT NOT NULL UNIQUE,
  "expiresAt" TIMESTAMP(3) NOT NULL, "usedAt" TIMESTAMP(3),
  "createdById" TEXT REFERENCES "PlatformUser"("id") ON DELETE SET NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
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
  "lastLoginAt", "createdAt", "updatedAt")
  ON "PlatformUser" TO platform_app;
GRANT INSERT (id, email, name, role,
  "createdAt", "updatedAt") ON "PlatformUser" TO platform_app;
GRANT UPDATE ("updatedAt") ON "PlatformUser" TO platform_app;
GRANT SELECT (id, email, name, role, "tokenHash", "expiresAt",
  "usedAt") ON "PlatformUserInvite" TO platform_app;
GRANT INSERT (id, email, name, role, "tokenHash", "expiresAt",
  "createdById", "createdAt") ON "PlatformUserInvite" TO platform_app;
GRANT UPDATE ("usedAt") ON "PlatformUserInvite" TO platform_app;
GRANT DELETE ON "PlatformUserInvite" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden; let db; let owner; let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
// Real secret purposes on writes; read stand-ins (see header).
const usersCtx = (purpose) => (op) => mintOperatorContext({ operatorId: ADMIN, role: 'SUPERADMIN', purpose, operationClass: op });
const createCtx = usersCtx('users.create.write');
const inviteCtx = usersCtx('users.invite.write');
const acceptCtx = (op) => mintSystemContext({ job: 'invite-accept', purpose: 'users.invite.accept', operationClass: op });
async function scalar(sql, params = []) { const r = await owner.query(sql, params); return r.rows[0]; }
function expectNoSentinels(value) {
  const text = JSON.stringify(value);
  for (const s of SENTINELS) expect(text).not.toContain(s);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(`[golden-p12b] mode=${golden.mode} server=${golden.serverVersion}`);
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "PlatformUser" (id,email,name,role,status,"updatedAt") VALUES
     ($1,'admin@example.com','Admin','SUPERADMIN','ACTIVE','2026-12-01T00:00:00.000'),
     ($2,'op@example.com','Op','SUPPORT','ACTIVE','2026-12-01T00:00:00.000')`,
    [ADMIN, OP]);
  db = new PlatformDatabaseService({ config: {
    enabled: true, connectionString: golden.appUrl, poolMax: 6,
    idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000,
    statementTimeoutMs: 30000, lockTimeoutMs: 5000,
    idleInTransactionTimeoutMs: 60000,
    applicationName: 'ecomate-platform-golden-p12b',
  } });
}, 120000);
afterAll(async () => { await db?.onModuleDestroy?.(); await owner?.end(); await golden?.stop(); });

describe('P12-B users invite/create legs', () => {
  it('create: safe row returned, duplicate email conflicts', async () => {
    const exists = await db.withPlatform(createCtx('read'), (tx) => platformUserExistsByEmail(tx, 'new@example.com'));
    expect(exists).toBe(false);
    const user = await db.withPlatform(createCtx('write'),
      (tx) => insertPlatformUser(tx, { id: uid(), email: 'new@example.com', name: 'New', role: 'READONLY' }),
      { audit: (u) => ({ action: 'users.create', entity: 'PlatformUser', entityId: u.id, after: { email: u.email, name: u.name, role: u.role } }) });
    expect(user).toMatchObject({ email: 'new@example.com', role: 'READONLY', status: 'ACTIVE' });
    expectNoSentinels(user);
    await expect(db.withPlatform(createCtx('write'),
      (tx) => insertPlatformUser(tx, { id: uid(), email: 'new@example.com', name: 'Dup', role: 'READONLY' }),
      { audit: { action: 'users.create', entity: 'PlatformUser', entityId: user.id } }))
      .rejects.toThrow('A platform user with this email exists');
  });


  it('invite create/replace: old token dead, tokenHash never returned', async () => {
    const mk = (hash) => db.withPlatform(inviteCtx('write'),
      (tx) => createPlatformUserInvite(tx, { email: 'inv@example.com', name: 'Inv', role: 'SUPPORT', tokenHash: hash, expiresAt: new Date(Date.now() + 3600_000), createdById: ADMIN }),
      { audit: (r) => ({ action: 'users.invite', entity: 'PlatformUserInvite', entityId: r.id, after: { email: r.email, name: r.name, role: r.role } }) });
    const first = await mk('TOKEN-HASH-SENTINEL-old');
    expectNoSentinels(first);
    const second = await mk('TOKEN-HASH-SENTINEL');
    expect(second.id).not.toBe(first.id);
    const count = await scalar("SELECT count(*)::text AS c FROM \"PlatformUserInvite\" WHERE email='inv@example.com'");
    expect(count.c).toBe('1');
    const stale = await db.withPlatform(acceptCtx('read'), (tx) => readPlatformInviteForAccept(tx, 'TOKEN-HASH-SENTINEL-old'));
    expect(stale).toBeNull();
    const live = await db.withPlatform(acceptCtx('read'), (tx) => readPlatformInviteForAccept(tx, 'TOKEN-HASH-SENTINEL'));
    expect(live).toMatchObject({ email: 'inv@example.com', used: false, userExists: false });
    expectNoSentinels(live);
  });

  it('invite accept: concurrent accepts commit exactly once', async () => {
    const accept = () => db.withPlatform(acceptCtx('write'),
      (tx) => acceptPlatformUserInvite(tx, { tokenHash: 'TOKEN-HASH-SENTINEL', centralId: uid(), name: 'Inv' }),
      { audit: (u) => ({ actorId: u.id, action: 'users.invite.accept', entity: 'PlatformUser', entityId: u.id, after: { email: u.email, role: u.role } }) });
    const results = await Promise.allSettled([accept(), accept(), accept()]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok).toHaveLength(1);
    expectNoSentinels(ok[0].value);
    for (const r of results.filter((x) => x.status === 'rejected')) {
      expect(r.reason.message).toMatch(/Invalid or expired invite|A platform user with this email exists/);
    }
    const users = await scalar("SELECT count(*)::text AS c FROM \"PlatformUser\" WHERE email='inv@example.com'");
    expect(users.c).toBe('1');
    const invite = await scalar("SELECT \"usedAt\" IS NOT NULL AS used FROM \"PlatformUserInvite\" WHERE email='inv@example.com'");
    expect(invite.used).toBe(true);
    const audits = await scalar("SELECT count(*)::text AS c FROM \"AuditLog\" WHERE action='users.invite.accept'");
    expect(audits.c).toBe('1');
    // Gated actorId override: PLATFORM + new user, like Prisma.
    const auditRow = await scalar("SELECT \"actorType\"::text AS t, \"actorId\" = \"entityId\" AS self FROM \"AuditLog\" WHERE action='users.invite.accept'");
    expect(auditRow).toMatchObject({ t: 'PLATFORM', self: true });
  });

  it('D1 audit failure rolls accept back (invite unused, no user)', async () => {
    await db.withPlatform(inviteCtx('write'),
      (tx) => createPlatformUserInvite(tx, { email: 'inv2@example.com', name: 'Inv2', role: 'READONLY', tokenHash: 'TOKEN-HASH-SENTINEL-2', expiresAt: new Date(Date.now() + 3600_000), createdById: ADMIN }),
      { audit: (r) => ({ action: 'users.invite', entity: 'PlatformUserInvite', entityId: r.id, after: { email: r.email } }) });
    await expect(db.withPlatform(acceptCtx('write'),
      (tx) => acceptPlatformUserInvite(tx, { tokenHash: 'TOKEN-HASH-SENTINEL-2', centralId: uid(), name: 'Inv2' }),
      { audit: () => { throw new Error('audit boom'); } })).rejects.toThrow();
    const invite = await scalar("SELECT \"usedAt\" FROM \"PlatformUserInvite\" WHERE email='inv2@example.com'");
    expect(invite.usedAt).toBeNull();
    const users = await scalar("SELECT count(*)::text AS c FROM \"PlatformUser\" WHERE email='inv2@example.com'");
    expect(users.c).toBe('0');
  });

  it('secret-absence: no sentinel in any AuditLog payload', async () => {
    const rows = await owner.query('SELECT action, "before", "after" FROM "AuditLog"');
    expect(rows.rows.length).toBeGreaterThan(5);
    expectNoSentinels(rows.rows);
  });
});
