/**
 * Golden equivalence, platform P12-A auth secret login/session/
 * password legs (auth.secret.drizzle.ts). Real embedded PG.
 *
 * Purposes/jobs are the real registered P12-D secret purposes
 * (auth.credential.read/auth.login.write job 'auth-login',
 * auth.session.write jobs 'auth-refresh'/'auth-logout'/
 * 'auth-logout-central', auth.password.write operator) EXCEPT
 * the two decision-read legs: context.ts currently allows only
 * 'write' for auth.session.write/auth.password.write, so those
 * reads run under the 'auth.read' operator stand-in until the
 * coordinator widens the allowlist to ['read','write'] (same
 * line the P12-B/C secret decision reads need). Closures
 * auth.login/auth.session/auth.password are still unregistered
 * (coordinator lines in the P12-A report); golden calls the SQL
 * legs directly, flag state is not exercised here.
 *
 * Secret-absence: seeded sentinel values for passwordHash (where
 * the leg must not return it), mfaSecret, mfaPendingSecret,
 * mfaRecoveryCodes and tokenHash are asserted absent from every
 * result and audit row. Grant shape is the proposed
 * platform_secret target applied to platform_app in this scratch
 * DB: NO privilege on mfaSecret/mfaPendingSecret/
 * mfaRecoveryCodes (42501 if touched). Note tokenHash needs the
 * SELECT *privilege* for WHERE-bind lookup even though it is
 * never in a SELECT list/RETURNING — column grants cannot
 * express bind-only; the select-list rule is code + this spec.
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
  SessionNoopError,
  SessionRotateLostError,
  changePasswordRow,
  credentialByEmail,
  credentialById,
  logoutTokenRow,
  ownCredentialById,
  recordFailedLoginRow,
  recordLoginSuccessRow,
  revokeSessionFamilyRow,
  revokeUserSessionsRow,
  rotateSessionRow,
  sessionByTokenHash,
} from '../../src/auth/auth.secret.drizzle';

const OP = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const SENTINELS = [
  'MFA-SECRET-SENTINEL',
  'MFA-PENDING-SENTINEL',
  'RECOVERY-HASH-SENTINEL',
  'TOKEN-HASH-SENTINEL',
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
-- Proposed platform_secret column grants (MFA columns absent).
GRANT SELECT (id, email, name, role, status, "avatarKey",
  "passwordHash", "mfaEnabledAt", "failedLoginCount",
  "lockedUntil", "lastLoginAt") ON "PlatformUser" TO platform_app;
GRANT UPDATE ("passwordHash", "failedLoginCount", "lockedUntil",
  "lastLoginAt", "updatedAt") ON "PlatformUser" TO platform_app;
GRANT SELECT (id, "userId", "tokenHash", "familyId", "expiresAt",
  "revokedAt", "userAgent", "ipAddress")
  ON "PlatformRefreshToken" TO platform_app;
GRANT UPDATE ("revokedAt") ON "PlatformRefreshToken" TO platform_app;
GRANT INSERT (id, "userId", "tokenHash", "familyId", "expiresAt",
  "userAgent", "ipAddress", "lastUsedAt")
  ON "PlatformRefreshToken" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden; let db; let owner; let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
// Stand-in contexts (see header). Jobs mirror the proposed
// system-job identities auth-login / auth-session.
const credRead = () => mintSystemContext({ job: 'auth-login', purpose: 'auth.credential.read', operationClass: 'read' });
const loginWrite = () => mintSystemContext({ job: 'auth-login', purpose: 'auth.login.write', operationClass: 'write' });
const sessionWrite = (job) => mintSystemContext({ job, purpose: 'auth.session.write', operationClass: 'write' });
// Decision-read stand-in (see header): production mints
// auth.session.write/'auth-refresh' read-class post-allowlist.
const sessionRead = () => mintSystemContext({ job: 'auth-refresh', purpose: 'auth.session.write', operationClass: 'read' });
const pwRead = (id = OP, role = 'SUPPORT') => mintOperatorContext({ operatorId: id, role, purpose: 'auth.password.write', operationClass: 'read' });
const pwWrite = (id = OP, role = 'SUPPORT') => mintOperatorContext({ operatorId: id, role, purpose: 'auth.password.write', operationClass: 'write' });
async function scalar(sql, params = []) { const r = await owner.query(sql, params); return r.rows[0]; }
function expectNoSentinels(value, extra = []) {
  const text = JSON.stringify(value);
  for (const s of [...SENTINELS, ...extra]) expect(text).not.toContain(s);
}
const lockout = (n) => (n < 5 ? 0 : Math.min(5 * 2 ** (n - 5), 240));
function tokenRow(userId, familyId, hash) {
  return {
    id: uid(), userId, tokenHash: hash, familyId,
    expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    userAgent: 'golden-ua', ipAddress: '127.0.0.1',
    lastUsedAt: new Date(),
  };
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(`[golden-p12a] mode=${golden.mode} server=${golden.serverVersion}`);
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "PlatformUser" (id,email,"passwordHash",name,role,status,"mfaSecret","mfaPendingSecret","mfaEnabledAt","mfaRecoveryCodes","failedLoginCount","updatedAt") VALUES
     ($1,'op@example.com','PW-HASH-SENTINEL','Op','SUPPORT','ACTIVE','MFA-SECRET-SENTINEL','MFA-PENDING-SENTINEL','2026-12-01T00:00:00.000',ARRAY['RECOVERY-HASH-SENTINEL'],4,'2026-12-01T00:00:00.000'),
     ($2,'other@example.com','PW-HASH-OTHER','Other','READONLY','ACTIVE',NULL,NULL,NULL,'{}',0,'2026-12-01T00:00:00.000')`,
    [OP, OTHER]);
  db = new PlatformDatabaseService({ config: {
    enabled: true, connectionString: golden.appUrl, poolMax: 6,
    idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000,
    statementTimeoutMs: 30000, lockTimeoutMs: 5000,
    idleInTransactionTimeoutMs: 60000,
    applicationName: 'ecomate-platform-golden-p12a',
  } });
}, 120000);
afterAll(async () => { await db?.onModuleDestroy?.(); await owner?.end(); await golden?.stop(); });

describe('P12-A credential reads', () => {
  it('by email: hash for bcrypt + MFA presence, MFA sentinels absent', async () => {
    const row = await db.withPlatform(credRead(),
      (tx) => credentialByEmail(tx, 'op@example.com'));
    expect(row).toMatchObject({
      id: OP, passwordHash: 'PW-HASH-SENTINEL', mfaEnabled: true,
      failedLoginCount: 4, status: 'ACTIVE',
    });
    expectNoSentinels(row);
    await expect(db.withPlatform(credRead(),
      (tx) => credentialByEmail(tx, 'ghost@example.com'))).resolves.toBeNull();
  });

  it('by id without hash: passwordHash sentinel absent', async () => {
    const row = await db.withPlatform(credRead(),
      (tx) => credentialById(tx, OP, false));
    expect(row.passwordHash).toBeNull();
    expectNoSentinels(row, ['PW-HASH-SENTINEL']);
  });

  it('grant proof: MFA secret columns are 42501 for the app role', async () => {
    await expect(db.withPlatform(credRead(),
      (tx) => tx.query('SELECT "mfaSecret" FROM "PlatformUser" LIMIT 1')))
      .rejects.toThrow(/permission denied/);
    await expect(db.withPlatform(credRead(),
      (tx) => tx.query('SELECT "mfaRecoveryCodes" FROM "PlatformUser" LIMIT 1')))
      .rejects.toThrow(/permission denied/);
  });
});

describe('P12-A login writes', () => {
  it('failed login: atomic increment to threshold locks + D1 audit', async () => {
    const result = await db.withPlatform(loginWrite(),
      (tx) => recordFailedLoginRow(tx, { userId: OP, now: new Date(), lockoutMinutesFor: lockout }),
      { audit: (r) => ({ actorId: OP, action: 'auth.login.failed', entity: 'PlatformUser', entityId: OP,
          after: { reason: 'bad_password', failedLoginCount: r.failedLoginCount,
            lockedUntil: r.lockedUntil?.toISOString() ?? null } }) });
    expect(result.failedLoginCount).toBe(5);
    expect(result.lockedUntil.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
    expectNoSentinels(result, ['PW-HASH-SENTINEL']);
    const audit = await scalar(
      `SELECT "actorType"::text AS t, "actorId", after FROM "AuditLog"
       WHERE action='auth.login.failed' AND "entityId"=$1`, [OP]);
    expect(audit.t).toBe('PLATFORM');
    expect(audit.actorId).toBe(OP);
    expect(audit.after).toMatchObject({ reason: 'bad_password', failedLoginCount: 5 });
    expectNoSentinels(audit, ['PW-HASH-SENTINEL']);
  });

  it('unknown-login audit-only tx records one SYSTEM row', async () => {
    await db.withPlatform(loginWrite(),
      async () => ({ recorded: true }),
      { audit: { action: 'auth.login.failed', entity: 'PlatformUser', entityId: null,
          after: { reason: 'unknown', email: 'ghost@example.com' } } });
    const c = await scalar(
      `SELECT count(*)::text AS c FROM "AuditLog"
       WHERE action='auth.login.failed' AND "entityId" IS NULL`);
    expect(c.c).toBe('1');
  });

  it('login success: counters reset + token insert + audit, one tx', async () => {
    const familyId = uid();
    const result = await db.withPlatform(loginWrite(),
      (tx) => recordLoginSuccessRow(tx, {
        userId: OP, now: new Date(),
        token: tokenRow(OP, familyId, 'TOKEN-HASH-SENTINEL-login'),
      }),
      { audit: { actorId: OP, action: 'auth.login.success', entity: 'PlatformUser', entityId: OP } });
    expect(result).toEqual({ familyId });
    expectNoSentinels(result);
    const user = await scalar(
      'SELECT "failedLoginCount", "lockedUntil", "lastLoginAt" FROM "PlatformUser" WHERE id=$1', [OP]);
    expect(user.failedLoginCount).toBe(0);
    expect(user.lockedUntil).toBeNull();
    expect(user.lastLoginAt).toBeTruthy();
    const tok = await scalar(
      'SELECT count(*)::text AS c FROM "PlatformRefreshToken" WHERE "familyId"=$1 AND "revokedAt" IS NULL',
      [familyId]);
    expect(tok.c).toBe('1');
  });

  it('D1 audit failure rolls the success whole-op back', async () => {
    await owner.query('UPDATE "PlatformUser" SET "failedLoginCount"=3 WHERE id=$1', [OTHER]);
    const familyId = uid();
    await expect(db.withPlatform(loginWrite(),
      (tx) => recordLoginSuccessRow(tx, {
        userId: OTHER, now: new Date(),
        token: tokenRow(OTHER, familyId, 'TOKEN-HASH-SENTINEL-rollback'),
      }),
      { audit: () => { throw new Error('audit boom'); } })).rejects.toThrow();
    const user = await scalar(
      'SELECT "failedLoginCount" FROM "PlatformUser" WHERE id=$1', [OTHER]);
    expect(user.failedLoginCount).toBe(3);
    const tok = await scalar(
      'SELECT count(*)::text AS c FROM "PlatformRefreshToken" WHERE "familyId"=$1', [familyId]);
    expect(tok.c).toBe('0');
  });
});

describe('P12-A session legs', () => {
  async function seedToken(userId, familyId, hash, revokedAt = null) {
    const id = uid();
    await owner.query(
      `INSERT INTO "PlatformRefreshToken" (id,"userId","tokenHash","familyId","expiresAt","revokedAt","userAgent","ipAddress")
       VALUES ($1,$2,$3,$4,'2027-01-01T00:00:00.000',$5,'seed-ua','10.0.0.1')`,
      [id, userId, hash, familyId, revokedAt]);
    return id;
  }
  const rotate = (tokenId, familyId, hash) => db.withPlatform(
    sessionWrite('auth-refresh'),
    (tx) => rotateSessionRow(tx, {
      tokenId, userId: OP, now: new Date(),
      token: tokenRow(OP, familyId, hash),
    }),
    { audit: (r) => ({ actorId: OP, action: 'auth.refresh', entity: 'PlatformRefreshToken',
        entityId: tokenId, after: { familyId: r.familyId, rotatedCount: r.rotatedCount } }) });

  it('session read by tokenHash bind: shape, hash sentinel absent', async () => {
    const familyId = uid();
    const tokenId = await seedToken(OP, familyId, 'TOKEN-HASH-SENTINEL-read');
    const row = await db.withPlatform(sessionRead(),
      (tx) => sessionByTokenHash(tx, 'TOKEN-HASH-SENTINEL-read'));
    expect(row).toMatchObject({ tokenId, userId: OP, familyId, revokedAt: null });
    expect(row.user).toMatchObject({ email: 'op@example.com', status: 'ACTIVE' });
    expectNoSentinels(row, ['PW-HASH-SENTINEL']);
    await expect(db.withPlatform(sessionRead(),
      (tx) => sessionByTokenHash(tx, 'TOKEN-HASH-SENTINEL-wrong'))).resolves.toBeNull();
  });

  it('concurrent rotate: exactly one wins, one insert, one audit', async () => {
    const familyId = uid();
    const tokenId = await seedToken(OP, familyId, 'TOKEN-HASH-SENTINEL-rotate');
    const results = await Promise.allSettled([
      rotate(tokenId, familyId, 'TOKEN-HASH-SENTINEL-rot-a'),
      rotate(tokenId, familyId, 'TOKEN-HASH-SENTINEL-rot-b'),
      rotate(tokenId, familyId, 'TOKEN-HASH-SENTINEL-rot-c'),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(2);
    for (const r of lost) expect(r.reason).toBeInstanceOf(SessionRotateLostError);
    expectNoSentinels(won[0].value);
    const live = await scalar(
      'SELECT count(*)::text AS c FROM "PlatformRefreshToken" WHERE "familyId"=$1 AND "revokedAt" IS NULL',
      [familyId]);
    expect(live.c).toBe('1');
    const total = await scalar(
      'SELECT count(*)::text AS c FROM "PlatformRefreshToken" WHERE "familyId"=$1', [familyId]);
    expect(total.c).toBe('2');
    const audits = await scalar(
      `SELECT count(*)::text AS c FROM "AuditLog"
       WHERE action='auth.refresh' AND "entityId"=$1`, [tokenId]);
    expect(audits.c).toBe('1');
    // Sequential replay of the rotated token also loses.
    await expect(rotate(tokenId, familyId, 'TOKEN-HASH-SENTINEL-rot-d'))
      .rejects.toBeInstanceOf(SessionRotateLostError);
  });

  it('reuse family revoke: live rows only, count + audit', async () => {
    const familyId = uid();
    const presented = await seedToken(OP, familyId, 'TOKEN-HASH-SENTINEL-reuse-old', '2026-12-01T00:00:00.000');
    await seedToken(OP, familyId, 'TOKEN-HASH-SENTINEL-reuse-live-1');
    await seedToken(OP, familyId, 'TOKEN-HASH-SENTINEL-reuse-live-2');
    const result = await db.withPlatform(sessionWrite('auth-refresh'),
      (tx) => revokeSessionFamilyRow(tx, { familyId, now: new Date() }),
      { audit: (r) => ({ actorId: OP, action: 'auth.refresh.reuse', entity: 'PlatformRefreshToken',
          entityId: presented, after: { familyId, sessionsRevoked: true, revokedCount: r.revokedCount } }) });
    expect(result).toEqual({ revokedCount: 2 });
    expectNoSentinels(result);
  });

  it('logout: conditional revoke + audit; replay is audit-free no-op', async () => {
    const familyId = uid();
    await seedToken(OP, familyId, 'TOKEN-HASH-SENTINEL-logout');
    const logout = (hash) => db.withPlatform(sessionWrite('auth-logout'),
      (tx) => logoutTokenRow(tx, { tokenHash: hash, now: new Date() }),
      { audit: (r) => ({ actorId: r.userId, action: 'auth.logout', entity: 'PlatformRefreshToken',
          entityId: r.tokenId, after: { familyId: r.familyId, sessionsRevoked: 1 } }) });
    const result = await logout('TOKEN-HASH-SENTINEL-logout');
    expect(result.familyId).toBe(familyId);
    expectNoSentinels(result);
    await expect(logout('TOKEN-HASH-SENTINEL-logout'))
      .rejects.toBeInstanceOf(SessionNoopError);
    await expect(logout('TOKEN-HASH-SENTINEL-unknown'))
      .rejects.toBeInstanceOf(SessionNoopError);
    const audits = await scalar(
      `SELECT count(*)::text AS c FROM "AuditLog" WHERE action='auth.logout'`);
    expect(audits.c).toBe('1');
  });

  it('central-logout local revoke: count, then zero', async () => {
    const familyId = uid();
    await seedToken(OTHER, familyId, 'TOKEN-HASH-SENTINEL-central-1');
    await seedToken(OTHER, familyId, 'TOKEN-HASH-SENTINEL-central-2');
    const revoke = () => db.withPlatform(sessionWrite('auth-logout-central'),
      (tx) => revokeUserSessionsRow(tx, { userId: OTHER, now: new Date() }),
      { audit: (r) => ({ actorId: OTHER, action: 'auth.logout', entity: 'PlatformUser',
          entityId: OTHER, after: { sessionsRevoked: r.revokedCount } }) });
    await expect(revoke()).resolves.toEqual({ revokedCount: 2 });
    await expect(revoke()).resolves.toEqual({ revokedCount: 0 });
  });
});

describe('P12-A password change', () => {
  it('own read: GUC mismatch reads zero rows, match reads hash', async () => {
    await expect(db.withPlatform(pwRead(OTHER, 'READONLY'),
      (tx) => ownCredentialById(tx, OP, true))).resolves.toBeNull();
    const row = await db.withPlatform(pwRead(),
      (tx) => ownCredentialById(tx, OP, true));
    expect(row.passwordHash).toBe('PW-HASH-SENTINEL');
    expectNoSentinels(row);
    const noHash = await db.withPlatform(pwRead(),
      (tx) => ownCredentialById(tx, OP, false));
    expect(noHash.passwordHash).toBeNull();
    expectNoSentinels(noHash, ['PW-HASH-SENTINEL']);
  });

  it('change: hash bind + session revoke + PLATFORM audit, counts only', async () => {
    const familyId = uid();
    await owner.query(
      `INSERT INTO "PlatformRefreshToken" (id,"userId","tokenHash","familyId","expiresAt")
       VALUES ($1,$2,'TOKEN-HASH-SENTINEL-pw',$3,'2027-01-01T00:00:00.000')`,
      [uid(), OP, familyId]);
    const result = await db.withPlatform(pwWrite(),
      (tx) => changePasswordRow(tx, {
        userId: OP, newPasswordHash: 'NEW-PW-HASH-SENTINEL', now: new Date(),
      }),
      { audit: (r) => ({ action: 'auth.password.change', entity: 'PlatformUser',
          entityId: OP, after: { sessionsRevoked: true, revokedCount: r.revokedCount } }) });
    expect(result.revokedCount).toBeGreaterThanOrEqual(1);
    expectNoSentinels(result, ['NEW-PW-HASH-SENTINEL']);
    const user = await scalar(
      'SELECT "passwordHash" FROM "PlatformUser" WHERE id=$1', [OP]);
    expect(user.passwordHash).toBe('NEW-PW-HASH-SENTINEL');
    const audit = await scalar(
      `SELECT "actorType"::text AS t, "actorId", after FROM "AuditLog"
       WHERE action='auth.password.change' AND "entityId"=$1`, [OP]);
    expect(audit.t).toBe('PLATFORM');
    expect(audit.actorId).toBe(OP);
    expectNoSentinels(audit, ['NEW-PW-HASH-SENTINEL', 'PW-HASH-SENTINEL']);
  });

  it('GUC mismatch write fails closed, hash untouched', async () => {
    await expect(db.withPlatform(pwWrite(OTHER, 'READONLY'),
      (tx) => changePasswordRow(tx, {
        userId: OP, newPasswordHash: 'EVIL-HASH', now: new Date(),
      }),
      { audit: { action: 'auth.password.change', entity: 'PlatformUser', entityId: OP } }))
      .rejects.toThrow('Platform account is not active');
    const user = await scalar(
      'SELECT "passwordHash" FROM "PlatformUser" WHERE id=$1', [OP]);
    expect(user.passwordHash).toBe('NEW-PW-HASH-SENTINEL');
  });

  it('D1 audit failure rolls hash + revoke back', async () => {
    await expect(db.withPlatform(pwWrite(),
      (tx) => changePasswordRow(tx, {
        userId: OP, newPasswordHash: 'ROLLED-BACK-HASH', now: new Date(),
      }),
      { audit: () => { throw new Error('audit boom'); } })).rejects.toThrow();
    const user = await scalar(
      'SELECT "passwordHash" FROM "PlatformUser" WHERE id=$1', [OP]);
    expect(user.passwordHash).toBe('NEW-PW-HASH-SENTINEL');
  });
});
