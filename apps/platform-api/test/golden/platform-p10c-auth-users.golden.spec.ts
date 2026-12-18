/**
 * Golden equivalence, platform P10-C auth/users safe non-secret
 * legs: auth.reads me/status/backup-marker read, auth.writes
 * backup-marker exactly-once mark, users.writes legacy session
 * family revoke, users.reads remove-guard row. Real embedded PG.
 *
 * Secret-absence is grant-proven: platform_app has NO privilege on
 * passwordHash / mfaSecret / mfaPendingSecret / tokenHash columns,
 * so any SQL path touching them would fail with 42501. Seeded
 * sentinel secret values are also asserted absent from results.
 * mfaRecoveryCodes is SELECT-granted only because cardinality()
 * needs it; its values are asserted absent from every result.
 *
 * Purpose note: auth read legs run under the real registered
 * 'auth.read' purpose (P10 integration); the users.reads
 * remove-guard leg keeps 'users.read'. Mark/revoke use their real
 * registered purposes (auth.write / users.write).
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import { Client } from 'pg';
import { PlatformDatabaseService, mintOperatorContext } from '../../src/database';
import { bootGoldenDb } from './embedded-pg';
import { platformMeRow, mfaStatusRow, backupCodesPresentedRow } from '../../src/auth/auth.reads.drizzle';
import { markBackupCodesPresentedRow, BackupCodesAlreadyPresentedError } from '../../src/auth/auth.writes.drizzle';
import { revokePlatformSessionFamily } from '../../src/users/users.writes.drizzle';
import { platformUserById } from '../../src/users/users.drizzle';

const ADMIN = '11111111-1111-4111-8111-111111111111';
const OP = '22222222-2222-4222-8222-222222222222';
const DISABLED = '33333333-3333-4333-8333-333333333333';
const ACTION = 'auth.mfa.backup-codes.presented';
const SENTINELS = ['PW-HASH-SENTINEL', 'MFA-SECRET-SENTINEL', 'MFA-PENDING-SENTINEL', 'RECOVERY-HASH-SENTINEL', 'TOKEN-HASH-SENTINEL'];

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
-- Column grants: secret columns deliberately absent (42501 proof).
GRANT SELECT (id, email, name, role, status, "avatarKey",
  "mfaEnabledAt", "mfaRecoveryCodes", "lastLoginAt",
  "createdAt", "updatedAt") ON "PlatformUser" TO platform_app;
GRANT SELECT (id, "userId", "familyId", "revokedAt")
  ON "PlatformRefreshToken" TO platform_app;
GRANT UPDATE ("revokedAt") ON "PlatformRefreshToken" TO platform_app;
GRANT SELECT (id, "actorId", action, "createdAt")
  ON "AuditLog" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden; let db; let owner; let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const readCtx = () => mintOperatorContext({ operatorId: ADMIN, role: 'SUPERADMIN', purpose: 'users.read', operationClass: 'read' });
const authReadCtx = () => mintOperatorContext({ operatorId: ADMIN, role: 'SUPERADMIN', purpose: 'auth.read', operationClass: 'read' });
const authWriteCtx = (id = OP, role = 'READONLY') => mintOperatorContext({ operatorId: id, role, purpose: 'auth.write', operationClass: 'write' });
const usersWriteCtx = () => mintOperatorContext({ operatorId: ADMIN, role: 'SUPERADMIN', purpose: 'users.write', operationClass: 'write' });
async function scalar(sql, params = []) { const r = await owner.query(sql, params); return r.rows[0]; }
function expectNoSentinels(value) {
  const text = JSON.stringify(value);
  for (const s of SENTINELS) expect(text).not.toContain(s);
}
/** Mirrors MfaService.markBackupCodesPresented SQL leg. */
async function mark(userId, role = 'READONLY') {
  const presentedAt = new Date().toISOString();
  try {
    return await db.withPlatform(authWriteCtx(userId, role),
      (tx) => markBackupCodesPresentedRow(tx, { userId, action: ACTION, presentedAt }),
      { audit: { action: ACTION, entity: 'PlatformUser', entityId: userId, after: { presentedAt } } });
  } catch (err) {
    if (err instanceof BackupCodesAlreadyPresentedError) {
      return { presented: true, presentedAt: err.presentedAt };
    }
    throw err;
  }
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(`[golden-p10c] mode=${golden.mode} server=${golden.serverVersion}`);
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    `INSERT INTO "PlatformUser" (id,email,"passwordHash",name,role,status,"mfaSecret","mfaPendingSecret","mfaEnabledAt","mfaRecoveryCodes","lastLoginAt","updatedAt") VALUES
     ($1,'admin@example.com','PW-HASH-SENTINEL','Admin','SUPERADMIN','ACTIVE','MFA-SECRET-SENTINEL','MFA-PENDING-SENTINEL','2026-12-01T00:00:00.000',ARRAY['RECOVERY-HASH-SENTINEL','h2','h3'],'2026-12-16T10:00:00.000','2026-12-01T00:00:00.000'),
     ($2,'op@example.com','PW-HASH-SENTINEL','Op','READONLY','ACTIVE',NULL,NULL,NULL,'{}',NULL,'2026-12-01T00:00:00.000'),
     ($3,'off@example.com','PW-HASH-SENTINEL','Off','BILLING','DISABLED',NULL,NULL,NULL,'{}',NULL,'2026-12-01T00:00:00.000')`,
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
  it('me row: shape + MFA presence, secret sentinels absent', async () => {
    const row = await db.withPlatform(authReadCtx(), (tx) => platformMeRow(tx, ADMIN));
    expect(row).toMatchObject({ email: 'admin@example.com', role: 'SUPERADMIN', mfaEnabled: true, mfaRequired: true });
    expect(row.lastLoginAt).toBeInstanceOf(Date);
    expectNoSentinels(row);
    await expect(db.withPlatform(authReadCtx(), (tx) => platformMeRow(tx, uid())))
      .rejects.toThrow('Platform account not found');
  });

  it('mfa status: count only; DISABLED 401', async () => {
    const s = await db.withPlatform(authReadCtx(), (tx) => mfaStatusRow(tx, ADMIN));
    expect(s).toEqual({ enabled: true, required: true, recoveryCodesRemaining: 3 });
    expectNoSentinels(s);
    await expect(db.withPlatform(authReadCtx(), (tx) => mfaStatusRow(tx, DISABLED)))
      .rejects.toThrow('Platform account is not active');
  });

  it('remove-guard row (users.reads) carries status, no secrets', async () => {
    const row = await db.withPlatform(readCtx(), (tx) => platformUserById(tx, DISABLED));
    expect(row.status).toBe('DISABLED');
    expectNoSentinels(row);
  });
});

describe('P10-C backup-codes marker exactly-once', () => {
  it('status false -> mark -> status true; re-mark sentinel, one row', async () => {
    const before = await db.withPlatform(authReadCtx(), (tx) => backupCodesPresentedRow(tx, OP, ACTION));
    expect(before).toEqual({ presented: false, presentedAt: null });
    const marked = await mark(OP);
    expect(marked.presented).toBe(true);
    const after = await db.withPlatform(authReadCtx(), (tx) => backupCodesPresentedRow(tx, OP, ACTION));
    expect(after.presented).toBe(true);
    expect(after.presentedAt).toBeTruthy();
    const again = await mark(OP);
    expect(again).toEqual({ presented: true, presentedAt: after.presentedAt });
    const c = await scalar('SELECT count(*)::text AS c FROM "AuditLog" WHERE "actorId"=$1 AND action=$2', [OP, ACTION]);
    expect(c.c).toBe('1');
  });

  it('concurrent marks: exactly one marker commits', async () => {
    const results = await Promise.allSettled([mark(ADMIN, 'SUPERADMIN'), mark(ADMIN, 'SUPERADMIN'), mark(ADMIN, 'SUPERADMIN')]);
    expect(results.every((r) => r.status === 'fulfilled' && r.value.presented)).toBe(true);
    const c = await scalar('SELECT count(*)::text AS c FROM "AuditLog" WHERE "actorId"=$1 AND action=$2', [ADMIN, ACTION]);
    expect(c.c).toBe('1');
  });

  it('D1 audit failure rolls the mark back (no marker)', async () => {
    await expect(db.withPlatform(authWriteCtx(DISABLED, 'BILLING'),
      (tx) => markBackupCodesPresentedRow(tx, { userId: DISABLED, action: ACTION, presentedAt: new Date().toISOString() }),
      { audit: () => { throw new Error('audit boom'); } })).rejects.toThrow();
    const c = await scalar('SELECT count(*)::text AS c FROM "AuditLog" WHERE "actorId"=$1 AND action=$2', [DISABLED, ACTION]);
    expect(c.c).toBe('0');
  });
});

describe('P10-C users.writes session family revoke', () => {
  async function seedFamily(familyId, live, revoked) {
    for (let i = 0; i < live; i++) {
      await owner.query('INSERT INTO "PlatformRefreshToken" (id,"userId","tokenHash","familyId","expiresAt") VALUES ($1,$2,$3,$4,$5)',
        [uid(), OP, `TOKEN-HASH-SENTINEL-${familyId}-live-${i}`, familyId, '2027-01-01T00:00:00.000']);
    }
    for (let i = 0; i < revoked; i++) {
      await owner.query('INSERT INTO "PlatformRefreshToken" (id,"userId","tokenHash","familyId","expiresAt","revokedAt") VALUES ($1,$2,$3,$4,$5,$6)',
        [uid(), OP, `TOKEN-HASH-SENTINEL-${familyId}-rev-${i}`, familyId, '2027-01-01T00:00:00.000', '2026-12-15T00:00:00.000']);
    }
  }
  const revoke = (userId, familyId, audit) => db.withPlatform(usersWriteCtx(),
    (tx) => revokePlatformSessionFamily(tx, { userId, familyId }),
    { audit: audit ?? ((r) => ({ action: 'users.session.revoke', entity: 'PlatformRefreshToken', entityId: familyId, after: { userId, revokedCount: r.revokedCount } })) });

  it('revokes live rows only, audits in-tx, idempotent re-revoke', async () => {
    await seedFamily('family-a', 2, 1);
    const r = await revoke(OP, 'family-a');
    expect(r).toEqual({ revokedCount: 2 });
    expectNoSentinels(r);
    const live = await scalar('SELECT count(*)::text AS c FROM "PlatformRefreshToken" WHERE "familyId"=$1 AND "revokedAt" IS NULL', ['family-a']);
    expect(live.c).toBe('0');
    const a = await scalar('SELECT count(*)::text AS c FROM "AuditLog" WHERE action=$1 AND "entityId"=$2', ['users.session.revoke', 'family-a']);
    expect(a.c).toBe('1');
    await expect(revoke(OP, 'family-a')).resolves.toEqual({ revokedCount: 0 });
  });

  it('404 order: unknown user, then unknown family', async () => {
    await expect(revoke(uid(), 'family-a')).rejects.toThrow('Platform user not found');
    await expect(revoke(OP, 'no-such-family')).rejects.toThrow('Session not found');
  });

  it('D1 audit failure rolls the revoke back', async () => {
    await seedFamily('family-b', 1, 0);
    await expect(revoke(OP, 'family-b', () => { throw new Error('audit boom'); })).rejects.toThrow();
    const live = await scalar('SELECT count(*)::text AS c FROM "PlatformRefreshToken" WHERE "familyId"=$1 AND "revokedAt" IS NULL', ['family-b']);
    expect(live.c).toBe('1');
  });
});
