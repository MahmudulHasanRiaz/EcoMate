/**
 * Golden equivalence, platform P12-B MFA/users SECRET legs
 * (Boss-approved P10-C secret design): MFA setup/verify-
 * activate/recovery-consume/regenerate/clear and users
 * create/resetPassword/invite/acceptInvite SQL closures.
 * Real embedded PG.
 *
 * Purposes: the strict secret purposes are REGISTERED (P12-D)
 * and every WRITE leg below mints its real purpose (accept:
 * real system job 'invite-accept' + gated audit actorId
 * override). Decision-READ legs use stand-ins ('auth.read' /
 * 'users.read' operator) because the registered context.ts
 * operationClass allowlist for the secret purposes is
 * ['write'] only — the batch report carries the ['read',
 * 'write'] line needed before enabling. Closure flags
 * (auth.mfa.secrets / users.secrets, unregistered) are not
 * exercised here; the closures are called directly.
 *
 * Secret-absence: sentinel secret values (password hash,
 * encrypted MFA secrets, recovery hash, invite token hash) are
 * asserted absent from every closure result and every
 * AuditLog before/after payload. Grant shape is the secret-
 * purpose template: platform_app has NO SELECT on
 * passwordHash (write-only bind, 42501 if read) and tokenHash
 * is SELECT-granted only because the WHERE-bind claim needs
 * it — it is never in a RETURNING list.
 *
 * Exactly-once: concurrent recovery-code consume and
 * concurrent invite accept each commit for exactly one caller.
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
  activateMfaSecret,
  clearMfaSecretState,
  consumeMfaRecoveryCode,
  readMfaSecretState,
  regenerateMfaRecoveryCodes,
  setupMfaPendingSecret,
} from '../../src/auth/mfa.secrets.drizzle';
import {
  acceptPlatformUserInvite,
  createPlatformUserInvite,
  insertPlatformUser,
  platformUserExistsByEmail,
  readPlatformInviteForAccept,
  resetPlatformUserPassword,
} from '../../src/users/users.secrets.drizzle';

const ADMIN = '11111111-1111-4111-8111-111111111111';
const OP = '22222222-2222-4222-8222-222222222222';
const SENTINELS = [
  'PW-HASH-SENTINEL',
  'ENC-PENDING-SENTINEL',
  'ENC-ACTIVE-SENTINEL',
  'RECOVERY-HASH-SENTINEL',
  'TOKEN-HASH-SENTINEL',
  'NEW-PW-HASH-SENTINEL',
];

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TYPE "PlatformUserRole" AS ENUM ('SUPERADMIN','BILLING','SUPPORT','READONLY');
CREATE TYPE "PlatformUserStatus" AS ENUM ('ACTIVE','DISABLED');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL UNIQUE,
  "passwordHash" TEXT NOT NULL, "name" TEXT NOT NULL,
  "role" "PlatformUserRole" NOT NULL DEFAULT 'READONLY',
  "status" "PlatformUserStatus" NOT NULL DEFAULT 'ACTIVE',
  "avatarKey" TEXT, "mfaSecret" TEXT, "mfaPendingSecret" TEXT,
  "mfaEnabledAt" TIMESTAMP(3),
  "mfaRecoveryCodes" TEXT[] NOT NULL DEFAULT '{}',
  "failedLoginCount" INTEGER NOT NULL DEFAULT 0,
  "lockedUntil" TIMESTAMP(3), "lastLoginAt" TIMESTAMP(3),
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
CREATE TABLE "PlatformRefreshToken" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "PlatformUser"("id") ON DELETE CASCADE,
  "tokenHash" TEXT NOT NULL UNIQUE,
  "familyId" TEXT NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "userAgent" TEXT, "ipAddress" TEXT, "lastUsedAt" TIMESTAMP(3)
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
-- Secret-purpose grant template: passwordHash INSERT/UPDATE
-- only (never SELECT); MFA secret columns SELECT/UPDATE under
-- the strict purpose; tokenHash SELECT only for WHERE-binds.
GRANT SELECT (id, email, name, role, status, "avatarKey",
  "mfaSecret", "mfaPendingSecret", "mfaEnabledAt",
  "mfaRecoveryCodes", "lastLoginAt", "createdAt", "updatedAt")
  ON "PlatformUser" TO platform_app;
GRANT INSERT (id, email, "passwordHash", name, role,
  "createdAt", "updatedAt") ON "PlatformUser" TO platform_app;
GRANT UPDATE ("passwordHash", "mfaSecret", "mfaPendingSecret",
  "mfaEnabledAt", "mfaRecoveryCodes", "updatedAt")
  ON "PlatformUser" TO platform_app;
GRANT SELECT (id, email, name, role, "tokenHash", "expiresAt",
  "usedAt") ON "PlatformUserInvite" TO platform_app;
GRANT INSERT (id, email, name, role, "tokenHash", "expiresAt",
  "createdById", "createdAt") ON "PlatformUserInvite" TO platform_app;
GRANT UPDATE ("usedAt") ON "PlatformUserInvite" TO platform_app;
GRANT DELETE ON "PlatformUserInvite" TO platform_app;
GRANT SELECT (id, "userId", "revokedAt")
  ON "PlatformRefreshToken" TO platform_app;
GRANT UPDATE ("revokedAt") ON "PlatformRefreshToken" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden; let db; let owner; let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
// Real secret purposes on writes; read stand-ins (see header).
const mfaCtx = (op) => mintOperatorContext({ operatorId: OP, role: 'SUPPORT', purpose: 'auth.mfa.secret.write', operationClass: op });
const usersCtx = (purpose) => (op) => mintOperatorContext({ operatorId: ADMIN, role: 'SUPERADMIN', purpose, operationClass: op });
const createCtx = usersCtx('users.create.write');
const passwordCtx = usersCtx('users.password.write');
const usersMfaCtx = usersCtx('users.mfa.write');
const inviteCtx = usersCtx('users.invite.write');
const acceptCtx = (op) => mintSystemContext({ job: 'invite-accept', purpose: 'users.invite.accept', operationClass: op });
async function scalar(sql, params = []) { const r = await owner.query(sql, params); return r.rows[0]; }
function expectNoSentinels(value) {
  const text = JSON.stringify(value);
  for (const s of SENTINELS) expect(text).not.toContain(s);
}
async function seedToken(userId) {
  await owner.query(
    'INSERT INTO "PlatformRefreshToken" (id,"userId","tokenHash","familyId","expiresAt") VALUES ($1,$2,$3,$4,$5)',
    [uid(), userId, `refresh-${uid()}`, 'fam', '2027-01-01T00:00:00.000']);
}
/** Mirrors MfaService.verifyLoginCode SQL consume leg (sentinel rollback). */
async function consume(userId, hash) {
  try {
    await db.withPlatform(mfaCtx('write'), async (tx) => {
      const consumed = await consumeMfaRecoveryCode(tx, { userId, recoveryCodeHash: hash });
      if (!consumed) throw new Error('already-consumed');
      return consumed;
    }, { audit: (r) => ({ action: 'auth.mfa.recovery.used', entity: 'PlatformUser', entityId: userId, after: { remaining: r.remaining } }) });
    return true;
  } catch (err) {
    if (err.message === 'already-consumed') return false;
    throw err;
  }
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(`[golden-p12b] mode=${golden.mode} server=${golden.serverVersion}`);
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "PlatformUser" (id,email,"passwordHash",name,role,status,"updatedAt") VALUES
     ($1,'admin@example.com','PW-HASH-SENTINEL','Admin','SUPERADMIN','ACTIVE','2026-12-01T00:00:00.000'),
     ($2,'op@example.com','PW-HASH-SENTINEL','Op','SUPPORT','ACTIVE','2026-12-01T00:00:00.000')`,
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

describe('P12-B MFA secret legs', () => {
  it('setup -> activate: pending moves, sessions revoked, audit secret-free', async () => {
    await seedToken(OP);
    const setup = await db.withPlatform(mfaCtx('write'),
      (tx) => setupMfaPendingSecret(tx, { userId: OP, encryptedPendingSecret: 'ENC-PENDING-SENTINEL' }),
      { audit: { action: 'auth.mfa.setup.started', entity: 'PlatformUser', entityId: OP, after: { pendingSecretSet: true } } });
    expect(setup).toEqual({ email: 'op@example.com' });
    expectNoSentinels(setup);

    const state = await db.withPlatform(mfaCtx('read'), (tx) => readMfaSecretState(tx, OP));
    expect(state.mfaPendingSecret).toBe('ENC-PENDING-SENTINEL');
    expect(state.mfaEnabled).toBe(false);

    await db.withPlatform(mfaCtx('write'),
      (tx) => activateMfaSecret(tx, { userId: OP, provedPendingSecret: 'ENC-PENDING-SENTINEL', recoveryCodeHashes: ['RECOVERY-HASH-SENTINEL', 'h2', 'h3'] }),
      { audit: { action: 'auth.mfa.enabled', entity: 'PlatformUser', entityId: OP, after: { sessionsRevoked: true } } });
    const row = await scalar('SELECT "mfaSecret", "mfaPendingSecret", "mfaEnabledAt" IS NOT NULL AS enabled FROM "PlatformUser" WHERE id=$1', [OP]);
    expect(row).toMatchObject({ mfaSecret: 'ENC-PENDING-SENTINEL', mfaPendingSecret: null, enabled: true });
    const live = await scalar('SELECT count(*)::text AS c FROM "PlatformRefreshToken" WHERE "userId"=$1 AND "revokedAt" IS NULL', [OP]);
    expect(live.c).toBe('0');
    // Second activation with the same proved secret: exactly-once 400.
    await expect(db.withPlatform(mfaCtx('write'),
      (tx) => activateMfaSecret(tx, { userId: OP, provedPendingSecret: 'ENC-PENDING-SENTINEL', recoveryCodeHashes: [] }),
      { audit: { action: 'auth.mfa.enabled', entity: 'PlatformUser', entityId: OP } }))
      .rejects.toThrow('No MFA setup in progress');
  });

  it('recovery consume: concurrent same code succeeds exactly once', async () => {
    const results = await Promise.all([
      consume(OP, 'RECOVERY-HASH-SENTINEL'),
      consume(OP, 'RECOVERY-HASH-SENTINEL'),
      consume(OP, 'RECOVERY-HASH-SENTINEL'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const row = await scalar('SELECT cardinality("mfaRecoveryCodes") AS c FROM "PlatformUser" WHERE id=$1', [OP]);
    expect(row.c).toBe(2);
    const audits = await scalar("SELECT count(*)::text AS c FROM \"AuditLog\" WHERE action='auth.mfa.recovery.used' AND \"entityId\"=$1", [OP]);
    expect(audits.c).toBe('1');
    await expect(consume(OP, 'RECOVERY-HASH-SENTINEL')).resolves.toBe(false);
  });

  it('D1 audit failure rolls the consume back (code still stored)', async () => {
    await expect(db.withPlatform(mfaCtx('write'),
      (tx) => consumeMfaRecoveryCode(tx, { userId: OP, recoveryCodeHash: 'h2' }),
      { audit: () => { throw new Error('audit boom'); } })).rejects.toThrow();
    const row = await scalar('SELECT $2 = ANY("mfaRecoveryCodes") AS present FROM "PlatformUser" WHERE id=$1', [OP, 'h2']);
    expect(row.present).toBe(true);
  });

  it('regenerate conditional on proved secret; stale proof 400s', async () => {
    await expect(db.withPlatform(mfaCtx('write'),
      (tx) => regenerateMfaRecoveryCodes(tx, { userId: OP, provedSecret: 'ENC-ACTIVE-SENTINEL', recoveryCodeHashes: ['x'] }),
      { audit: { action: 'auth.mfa.recovery.regenerated', entity: 'PlatformUser', entityId: OP } }))
      .rejects.toThrow('MFA is not enabled for this account');
    await db.withPlatform(mfaCtx('write'),
      (tx) => regenerateMfaRecoveryCodes(tx, { userId: OP, provedSecret: 'ENC-PENDING-SENTINEL', recoveryCodeHashes: ['n1', 'n2'] }),
      { audit: { action: 'auth.mfa.recovery.regenerated', entity: 'PlatformUser', entityId: OP } });
    const row = await scalar('SELECT "mfaRecoveryCodes" AS codes FROM "PlatformUser" WHERE id=$1', [OP]);
    expect(row.codes).toEqual(['n1', 'n2']);
  });

  it('clear (users.mfa.write leg): state nulled, sessions revoked', async () => {
    await seedToken(OP);
    await db.withPlatform(usersMfaCtx('write'),
      (tx) => clearMfaSecretState(tx, OP),
      { audit: { action: 'users.mfa.reset', entity: 'PlatformUser', entityId: OP, after: { sessionsRevoked: true } } });
    const row = await scalar('SELECT "mfaSecret", "mfaEnabledAt", cardinality("mfaRecoveryCodes") AS c FROM "PlatformUser" WHERE id=$1', [OP]);
    expect(row).toMatchObject({ mfaSecret: null, mfaEnabledAt: null, c: 0 });
    const live = await scalar('SELECT count(*)::text AS c FROM "PlatformRefreshToken" WHERE "userId"=$1 AND "revokedAt" IS NULL', [OP]);
    expect(live.c).toBe('0');
  });
});

describe('P12-B users secret legs', () => {
  it('create: safe row returned, duplicate email conflicts', async () => {
    const exists = await db.withPlatform(createCtx('read'), (tx) => platformUserExistsByEmail(tx, 'new@example.com'));
    expect(exists).toBe(false);
    const user = await db.withPlatform(createCtx('write'),
      (tx) => insertPlatformUser(tx, { email: 'new@example.com', name: 'New', role: 'READONLY', passwordHash: 'PW-HASH-SENTINEL' }),
      { audit: (u) => ({ action: 'users.create', entity: 'PlatformUser', entityId: u.id, after: { email: u.email, name: u.name, role: u.role } }) });
    expect(user).toMatchObject({ email: 'new@example.com', role: 'READONLY', status: 'ACTIVE' });
    expectNoSentinels(user);
    await expect(db.withPlatform(createCtx('write'),
      (tx) => insertPlatformUser(tx, { email: 'new@example.com', name: 'Dup', role: 'READONLY', passwordHash: 'PW-HASH-SENTINEL' }),
      { audit: { action: 'users.create', entity: 'PlatformUser', entityId: user.id } }))
      .rejects.toThrow('A platform user with this email exists');
  });

  it('resetPassword: hash replaced, sessions revoked, 404 missing', async () => {
    const target = await scalar("SELECT id FROM \"PlatformUser\" WHERE email='new@example.com'");
    await seedToken(target.id);
    await db.withPlatform(passwordCtx('write'),
      (tx) => resetPlatformUserPassword(tx, { id: target.id, passwordHash: 'NEW-PW-HASH-SENTINEL' }),
      { audit: { action: 'users.password.reset', entity: 'PlatformUser', entityId: target.id, after: { sessionsRevoked: true } } });
    const row = await scalar('SELECT "passwordHash" FROM "PlatformUser" WHERE id=$1', [target.id]);
    expect(row.passwordHash).toBe('NEW-PW-HASH-SENTINEL');
    const live = await scalar('SELECT count(*)::text AS c FROM "PlatformRefreshToken" WHERE "userId"=$1 AND "revokedAt" IS NULL', [target.id]);
    expect(live.c).toBe('0');
    await expect(db.withPlatform(passwordCtx('write'),
      (tx) => resetPlatformUserPassword(tx, { id: uid(), passwordHash: 'x' }),
      { audit: { action: 'users.password.reset', entity: 'PlatformUser', entityId: target.id } }))
      .rejects.toThrow('Platform user not found');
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
      (tx) => acceptPlatformUserInvite(tx, { tokenHash: 'TOKEN-HASH-SENTINEL', name: 'Inv', passwordHash: 'PW-HASH-SENTINEL' }),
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
      (tx) => acceptPlatformUserInvite(tx, { tokenHash: 'TOKEN-HASH-SENTINEL-2', name: 'Inv2', passwordHash: 'PW-HASH-SENTINEL' }),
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
