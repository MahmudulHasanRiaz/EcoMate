// Packet 27 batch C golden proof (DEC-22): real embedded PostgreSQL,
// live migration DDL, hand schema catalog diff, BA Drizzle adapter
// flows through the seam, service-table closures, TZ contract.
// Gated: runs only with AUTH_DRIZZLE_GOLDEN=1 (embedded PG binaries
// via GOLDEN_PG_BIN_DIR / ~/workspace/ecomate-review/pg, or a
// disposable GOLDEN_DATABASE_URL). Must pass under BOTH TZ=UTC and
// TZ=Asia/Dhaka — that is the AUTH-SPIKE-C diff-1 gate.
//   AUTH_DRIZZLE_GOLDEN=1 TZ=UTC        node --import tsx --test tests/auth-drizzle-golden.test.ts
//   AUTH_DRIZZLE_GOLDEN=1 TZ=Asia/Dhaka node --import tsx --test tests/auth-drizzle-golden.test.ts
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { betterAuth } from 'better-auth';
import {
  admin,
  emailOTP,
  organization,
  phoneNumber,
  twoFactor,
} from 'better-auth/plugins';
import { Client } from 'pg';
import { getTableConfig } from 'drizzle-orm/pg-core';
// Monorepo golden harness (owner/app role split, embedded PG).
import { bootGoldenDb } from '../../backend/test/golden/embedded-pg.js';
import { AuthDrizzleDb } from '../src/database/auth-db.js';
import { selectAuthDatabaseAdapter } from '../src/database/adapter-seam.js';
import * as schema from '../src/database/schema.js';
import {
  claimImpersonationHandoff,
  claimSocialHandoff,
  createImpersonationHandoff,
  createSocialHandoff,
  deleteLoginLockout,
  findLoginLockout,
  sweepSocialHandoffs,
  upsertLoginLockout,
  type ServiceTablesPrisma,
} from '../src/database/service-tables.js';
import {
  findMember,
  findMemberId,
  findOrganizationById,
  findOrganizationSlugById,
  findOwnerMember,
  findUserByEmail,
  findUserByEmailInsensitive,
  findUserById,
  findUserIdByEmailInsensitive,
  findUserIdByPhone,
  type DirectReadsPrisma,
} from '../src/database/direct-reads.js';
import {
  createInternalUser,
  createInternalUserSql,
  deleteInternalUserSql,
  findAccountId,
  findMembershipRole,
  findUserIdById,
  listMemberships,
  listUserSessions,
  resetUserMfaSql,
  revokeAllUserSessionsSql,
  revokeUserSessionSql,
  searchInternalUsers,
  syncUserRoleSql,
  updateInternalUser,
  updateInternalUserSql,
  type InternalOpsPrisma,
} from '../src/database/internal-ops.js';
import {
  countUserOrganizationsOp,
  provisionOrganizationOp,
  type OrgOpsPrisma,
} from '../src/database/org-ops.js';

const ENABLED = process.env.AUTH_DRIZZLE_GOLDEN === '1';
let checks = 0;
function check(cond: unknown, label: string): void {
  checks += 1;
  assert.ok(cond, label);
}
function eq(actual: unknown, expected: unknown, label: string): void {
  checks += 1;
  assert.deepEqual(actual, expected, label);
}

const TABLES = [
  schema.user, schema.session, schema.account, schema.verification,
  schema.organization, schema.organizationRole, schema.member,
  schema.invitation, schema.twoFactor, schema.loginLockout,
  schema.impersonationHandoff, schema.socialHandoff,
];

test(
  'auth drizzle golden (embedded PG, live DDL)',
  { skip: !ENABLED && 'set AUTH_DRIZZLE_GOLDEN=1 to run' },
  async () => {
    const golden = await bootGoldenDb();
    const envOn = {
      AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
      AUTH_DRIZZLE_CLOSURES:
        'auth.adapter,auth.social-handoff,auth.impersonation-handoff,auth.login-lockout,auth.direct-reads,auth.internal-writes,auth.org-limits',
    };
    let authDb: AuthDrizzleDb | null = null;
    try {
      // Apply the exact live migration DDL as owner; runtime app role
      // gets DML only (scoped auth_app posture proof).
      const migrationsDir = join(process.cwd(), 'prisma', 'migrations');
      const ddl = readdirSync(migrationsDir)
        .filter((d) => /^\d/.test(d))
        .sort()
        .map((d) => readFileSync(join(migrationsDir, d, 'migration.sql'), 'utf8'))
        .join('\n');
      const owner = new Client({ connectionString: golden.ownerUrl });
      await owner.connect();
      await owner.query(ddl);
      await owner.query(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ecomate_app',
      );

      // --- Catalog diff: hand schema vs live DDL -------------------
      const cols = await owner.query<{
        table_name: string; column_name: string; data_type: string;
        datetime_precision: number | null; is_nullable: string;
      }>(
        `SELECT table_name, column_name, data_type, datetime_precision, is_nullable
           FROM information_schema.columns WHERE table_schema = 'public'`,
      );
      const live = new Map<string, Map<string, (typeof cols.rows)[number]>>();
      for (const row of cols.rows) {
        if (!live.has(row.table_name)) live.set(row.table_name, new Map());
        live.get(row.table_name)!.set(row.column_name, row);
      }
      eq([...live.keys()].sort(), TABLES.map((t) => getTableConfig(t).name).sort(), '12 live tables');
      for (const table of TABLES) {
        const cfg = getTableConfig(table);
        const liveCols = live.get(cfg.name)!;
        eq(
          [...liveCols.keys()].sort(),
          cfg.columns.map((c) => c.name).sort(),
          `${cfg.name} column set`,
        );
        for (const col of cfg.columns) {
          const liveCol = liveCols.get(col.name)!;
          eq(liveCol.is_nullable, col.notNull ? 'NO' : 'YES', `${cfg.name}.${col.name} nullability`);
          if (col.columnType === 'PgTimestamp') {
            eq(liveCol.data_type, 'timestamp without time zone', `${cfg.name}.${col.name} type`);
            eq(liveCol.datetime_precision, 3, `${cfg.name}.${col.name} precision 3`);
          }
        }
      }
      const idx = await owner.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`,
      );
      const liveIdx = new Set(idx.rows.map((r) => r.indexname));
      for (const table of TABLES) {
        for (const index of getTableConfig(table).indexes) {
          check(liveIdx.has(index.config.name as string), `index ${index.config.name} live`);
        }
      }
      check(!liveIdx.has('member_organizationId_userId_idx'), 'member composite drift pin: absent live');
      await owner.end();

      // --- OFF facade: 0 connections -------------------------------
      const offDb = new AuthDrizzleDb({ connectionString: golden.appUrl, env: {} });
      eq(offDb.stats().poolCreated, false, 'OFF pool uncreated');
      eq(offDb.stats().totalCount, 0, 'OFF 0 connections');

      authDb = new AuthDrizzleDb({ connectionString: golden.appUrl, env: envOn });
      const deps = {
        prisma: null as unknown as ServiceTablesPrisma,
        authDb,
        env: envOn,
      };

      // --- TZ contract ----------------------------------------------
      const tz = await authDb.rawQuery<{ tz: string }>(
        `SELECT current_setting('TimeZone') AS tz`,
      );
      eq(tz.rows[0].tz, 'UTC', 'session TimeZone pinned UTC');
      const rawTs = await authDb.rawQuery<{ t: Date }>(
        `SELECT TIMESTAMP '2026-12-17 11:36:10.994' AS t`,
      );
      eq(rawTs.rows[0].t.toISOString(), '2026-12-17T11:36:10.994Z', 'raw OID1114 read as UTC');
      const role = await authDb.rawQuery<{ current_user: string }>(
        'SELECT current_user',
      );
      eq(role.rows[0].current_user, 'ecomate_app', 'scoped non-owner runtime role');

      // --- BA adapter flows through the seam -------------------------
      const auth = betterAuth({
        secret: 'golden-secret-golden-secret-golden-32ch',
        baseURL: 'http://localhost:3000',
        database: selectAuthDatabaseAdapter({
          prisma: null as never,
          authDb,
          env: envOn,
        }),
        emailAndPassword: { enabled: true },
        user: {
          additionalFields: {
            platformRole: { type: 'string', required: false, input: false },
          },
        },
        session: { expiresIn: 60 * 60 * 24 * 7 },
        plugins: [
          organization({
            allowUserToCreateOrganization: true,
            dynamicAccessControl: { enabled: true },
          }),
          twoFactor(),
          emailOTP({ async sendVerificationOTP() {} }),
          phoneNumber({ async sendOTP() {} }),
          admin(),
        ],
      });
      const email = 'golden@example.test';
      const password = 'golden-password-123';
      const signUp = await auth.api.signUpEmail({
        body: { name: 'সোনালি পরীক্ষা', email, password },
        returnHeaders: true,
      });
      check(signUp.response.user.id.length >= 16, 'BA text id generated');
      eq(signUp.response.user.emailVerified, false, 'emailVerified false');
      const cookie = signUp.headers.get('set-cookie') ?? '';
      check(cookie.includes('session'), 'session cookie minted');
      const headers = new Headers({ cookie });
      const session = await auth.api.getSession({ headers });
      eq(session?.user.email, email, 'getSession round-trip');
      check(
        Math.abs(
          new Date(session!.session.expiresAt).getTime() -
            (Date.now() + 7 * 24 * 3600_000),
        ) < 120_000,
        'session expiry +7d (TZ-safe)',
      );
      await assert.rejects(
        () => auth.api.signUpEmail({ body: { name: 'Dup', email, password } }),
        'duplicate email rejected',
      );
      checks += 1;
      const wrong = await auth.api
        .signInEmail({ body: { email, password: 'wrong-password-123' } })
        .catch((e: unknown) => e);
      check(wrong instanceof Error, 'wrong password rejected');
      const signIn = await auth.api.signInEmail({
        body: { email, password },
        returnHeaders: true,
      });
      eq(signIn.response.user.email, email, 'sign-in ok');
      const headers2 = new Headers({
        cookie: signIn.headers.get('set-cookie') ?? '',
      });

      const org = await auth.api.createOrganization({
        body: { name: 'Golden Org', slug: 'golden-org' },
        headers: headers2,
      });
      check(org?.id, 'organization created');
      const orgs = await auth.api.listOrganizations({ headers: headers2 });
      eq(orgs?.length, 1, 'owner member listed');
      const invitation = await auth.api.createInvitation({
        body: {
          email: 'invitee@example.test',
          role: 'member',
          organizationId: org!.id,
        },
        headers: headers2,
      });
      eq(invitation?.status, 'pending', 'invitation pending');
      check(
        Math.abs(
          new Date(invitation!.expiresAt).getTime() -
            (Date.now() + 48 * 3600_000),
        ) < 300_000,
        'invitation expiry ~+48h',
      );
      // organizationRole direct insert (dynamic-AC create API proof is
      // still owed — AUTH-SPIKE-C diff 6; row shape proven here).
      const now = new Date();
      await authDb.withDrizzle(async (db) => {
        await db.insert(schema.organizationRole).values({
          id: 'golden-org-role-1',
          organizationId: org!.id,
          role: 'cashier',
          permission: '{"order":["read"]}',
          createdAt: now,
          updatedAt: now,
        });
        const rows = await db.select().from(schema.organizationRole);
        eq(rows.length, 1, 'organizationRole row');
        eq(rows[0].createdAt.toISOString(), now.toISOString(), 'orgRole createdAt UTC round-trip');
      });

      // Raw row shape: stored wall time is UTC text.
      const rawUser = await authDb.rawQuery<{ createdAt: Date; platformRole: string | null; role: string | null }>(
        'SELECT "createdAt", "platformRole", "role" FROM "user" WHERE email = $1',
        [email],
      );
      check(
        Math.abs(rawUser.rows[0].createdAt.getTime() - Date.now()) < 120_000,
        'raw createdAt near now in any TZ',
      );
      eq(rawUser.rows[0].platformRole, null, 'platformRole null');
      eq(rawUser.rows[0].role, 'user', 'admin default role');

      // --- Service-table closures (Drizzle path) ---------------------
      const social = await createSocialHandoff(deps, {
        codeHash: 'a'.repeat(64),
        userId: signUp.response.user.id,
        organizationId: org!.id,
        returnTo: 'https://tenant.example.test/admin',
        expiresAt: new Date(Date.now() + 300_000),
      });
      check(/^[0-9a-f-]{36}$/.test(social.id), 'social uuid id client-side');
      eq(social.usedAt, null, 'social unused');
      eq(
        Object.keys(social),
        ['id', 'codeHash', 'userId', 'organizationId', 'returnTo', 'expiresAt', 'usedAt', 'consumedIp', 'consumedUserAgent', 'createdAt'],
        'social row key order = Prisma shape',
      );
      const claim = await claimSocialHandoff(deps, {
        codeHash: 'a'.repeat(64),
        now: new Date(),
        consumedIp: '127.0.0.1',
        consumedUserAgent: 'golden',
      });
      eq(claim.count, 1, 'social claim wins');
      eq(claim.row?.consumedIp, '127.0.0.1', 'social claim audit fields');
      const replay = await claimSocialHandoff(deps, {
        codeHash: 'a'.repeat(64),
        now: new Date(),
        consumedIp: null,
        consumedUserAgent: null,
      });
      eq(replay.count, 0, 'social replay rejected');
      await createSocialHandoff(deps, {
        codeHash: 'b'.repeat(64),
        userId: signUp.response.user.id,
        organizationId: org!.id,
        returnTo: 'app',
        expiresAt: new Date(Date.now() - 1000),
      });
      const expired = await claimSocialHandoff(deps, {
        codeHash: 'b'.repeat(64),
        now: new Date(),
        consumedIp: null,
        consumedUserAgent: null,
      });
      eq(expired.count, 0, 'expired social claim rejected');
      eq(await sweepSocialHandoffs(deps, new Date(Date.now() + 1000)), 2, 'social sweep count');

      const imp = await createImpersonationHandoff(deps, {
        tokenHash: 'c'.repeat(64),
        organizationId: org!.id,
        targetUserId: signUp.response.user.id,
        adminUserId: 'operator-1',
        adminSessionTokenEnc: 'enc',
        expiresAt: new Date(Date.now() + 300_000),
      });
      check(imp.id.length === 36, 'impersonation uuid id');
      const impClaim = await claimImpersonationHandoff(deps, {
        tokenHash: 'c'.repeat(64),
        now: new Date(),
        consumedIp: '127.0.0.1',
        consumedUserAgent: 'golden',
      });
      eq(impClaim.count, 1, 'impersonation claim wins');
      eq(
        (await claimImpersonationHandoff(deps, {
          tokenHash: 'c'.repeat(64),
          now: new Date(),
          consumedIp: null,
          consumedUserAgent: null,
        })).count,
        0,
        'impersonation replay rejected',
      );

      const lock1 = await upsertLoginLockout(
        deps,
        { email: 'lock@example.test', failedAttempts: 3, lockoutUntil: null },
        new Date('2026-12-17T00:00:00.000Z'),
      );
      eq(lock1.updatedAt.toISOString(), '2026-12-17T00:00:00.000Z', 'lockout updatedAt explicit');
      const lockUntil = new Date(Date.now() + 900_000);
      const lock2 = await upsertLoginLockout(deps, {
        email: 'lock@example.test',
        failedAttempts: 4,
        lockoutUntil: lockUntil,
      });
      eq(lock2.failedAttempts, 4, 'lockout upsert update');
      check(lock2.updatedAt.getTime() > lock1.updatedAt.getTime(), 'lockout updatedAt advances');
      eq(
        (await findLoginLockout(deps, 'lock@example.test'))?.lockoutUntil?.toISOString(),
        lockUntil.toISOString(),
        'lockoutUntil UTC round-trip',
      );
      eq(await deleteLoginLockout(deps, 'lock@example.test'), 1, 'lockout clear');
      eq(await findLoginLockout(deps, 'lock@example.test'), null, 'lockout gone');

      // --- Direct reads closure (packet 34 E, Drizzle path) ----------
      const readDeps = {
        prisma: null as unknown as DirectReadsPrisma,
        authDb,
        env: envOn,
      };
      const uid = signUp.response.user.id;
      await authDb.rawQuery(
        'UPDATE "user" SET "phoneNumber" = $1 WHERE id = $2',
        ['+8801700000000', uid],
      );
      const byId = await findUserById(readDeps, uid);
      eq(byId?.email, email, 'direct-read user by id');
      eq(byId?.name, 'সোনালি পরীক্ষা', 'direct-read Bangla name');
      check(byId?.createdAt instanceof Date, 'direct-read createdAt Date');
      eq((await findUserByEmail(readDeps, email))?.id, uid, 'direct-read user by email');
      eq(
        (await findUserByEmailInsensitive(readDeps, 'GOLDEN@EXAMPLE.TEST'))?.id,
        uid,
        'direct-read insensitive email',
      );
      eq(
        await findUserByEmailInsensitive(readDeps, 'golden%@example.test'),
        null,
        'direct-read insensitive % is literal, not pattern',
      );
      eq(
        await findUserIdByEmailInsensitive(readDeps, 'golden_example.test'),
        null,
        'direct-read insensitive _ is literal, not pattern',
      );
      eq(
        (await findUserIdByEmailInsensitive(readDeps, 'Golden@Example.Test'))?.id,
        uid,
        'direct-read user id by insensitive email',
      );
      eq(
        (await findUserIdByPhone(readDeps, '+8801700000000'))?.id,
        uid,
        'direct-read user id by phone',
      );
      eq(await findUserIdByPhone(readDeps, '+8801799999999'), null, 'direct-read phone miss null');
      eq((await findOrganizationById(readDeps, org!.id))?.slug, 'golden-org', 'direct-read org by id');
      eq(
        (await findOrganizationSlugById(readDeps, org!.id))?.slug,
        'golden-org',
        'direct-read org slug',
      );
      eq(await findOrganizationById(readDeps, 'no-such-org'), null, 'direct-read org miss null');
      const ownerMember = await findOwnerMember(readDeps, org!.id);
      eq(ownerMember?.userId, uid, 'direct-read earliest owner');
      eq(ownerMember?.role, 'owner', 'direct-read owner role');
      eq(
        (await findMember(readDeps, {
          organizationId: org!.id,
          userId: uid,
          role: 'owner',
        }))?.id,
        ownerMember?.id,
        'direct-read member triple',
      );
      eq(
        await findMember(readDeps, {
          organizationId: org!.id,
          userId: uid,
          role: 'admin',
        }),
        null,
        'direct-read member role miss null',
      );
      eq(
        (await findMemberId(readDeps, { userId: uid, organizationId: org!.id }))?.id,
        ownerMember?.id,
        'direct-read member id',
      );

      // --- Internal ops (packet 35 D) ---------------------------------
      // Reads ride auth.direct-reads; write SQL legs are proven here
      // directly (dispatch stays Prisma until the proposed
      // auth.internal-writes closure is registered). Secret
      // sentinels must never appear in any returned shape.
      const opsDeps = {
        prisma: null as unknown as InternalOpsPrisma,
        authDb,
        env: envOn,
      };
      const p35Now = new Date('2026-12-17T12:00:00.000Z');
      await authDb.rawQuery(
        `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt", "twoFactorEnabled", role)
         VALUES ($1, $2, $3, true, $4, $4, true, 'user')`,
        ['p35-user', 'Packet35 %_ User', 'p35@example.test', p35Now],
      );
      await authDb.rawQuery(
        `INSERT INTO "session" (id, "expiresAt", token, "createdAt", "updatedAt", "ipAddress", "userAgent", "userId")
         VALUES ('p35-s1', $1, 'SENTINEL-SESSION-TOKEN-1', $2, $2, '203.0.113.9', 'golden-agent', 'p35-user'),
                ('p35-s2', $1, 'SENTINEL-SESSION-TOKEN-2', $3, $3, NULL, NULL, 'p35-user')`,
        [
          new Date('2027-01-01T00:00:00.000Z'),
          new Date('2026-12-17T10:00:00.000Z'),
          new Date('2026-12-17T11:00:00.000Z'),
        ],
      );
      await authDb.rawQuery(
        `INSERT INTO "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
         VALUES ('p35-acc-fb', 'fb-12345', 'facebook', 'p35-user', NULL, $1, $1),
                ('p35-acc-cred', 'p35-user', 'credential', 'p35-user', 'SENTINEL-PASSWORD-HASH', $1, $1)`,
        [p35Now],
      );
      await authDb.rawQuery(
        `INSERT INTO "twoFactor" (id, secret, "backupCodes", "userId")
         VALUES ('p35-tf', 'SENTINEL-TOTP-SECRET', 'SENTINEL-BACKUP-CODES', 'p35-user')`,
      );
      await authDb.rawQuery(
        `INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
         VALUES ('p35-mem', $1, 'p35-user', 'cashier', $2)`,
        [org!.id, p35Now],
      );
      eq((await findUserIdById(opsDeps, 'p35-user'))?.id, 'p35-user', 'internal user id exists');
      eq(await findUserIdById(opsDeps, 'no-such-user'), null, 'internal user id miss null');
      const found = await searchInternalUsers(opsDeps, 'P35@EXAMPLE', 20);
      eq(found.map((u) => u.id), ['p35-user'], 'internal search insensitive contains');
      eq(
        await searchInternalUsers(opsDeps, '%_', 20),
        [{ id: 'p35-user', name: 'Packet35 %_ User', email: 'p35@example.test' }],
        'internal search %_ literal, not pattern',
      );
      eq(await searchInternalUsers(opsDeps, 'zzz-no-match', 20), [], 'internal search miss empty');
      const sessions = await listUserSessions(opsDeps, 'p35-user');
      eq(sessions.map((s) => s.id), ['p35-s2', 'p35-s1'], 'internal sessions createdAt desc');
      check(
        !JSON.stringify(sessions).includes('SENTINEL-SESSION-TOKEN'),
        'session token sentinel absent',
      );
      eq(sessions[1].ipAddress, '203.0.113.9', 'session ip parity');
      eq(
        (await findMembershipRole(opsDeps, org!.id, 'p35-user'))?.role,
        'cashier',
        'membership role',
      );
      eq(await findMembershipRole(opsDeps, org!.id, 'no-such'), null, 'membership miss null');
      const memberships = await listMemberships(opsDeps, org!.id);
      check(
        memberships.some((m) => m.userId === 'p35-user' && m.role === 'cashier'),
        'memberships list contains seeded member',
      );
      eq(
        (await findAccountId(opsDeps, 'p35-user', 'facebook'))?.accountId,
        'fb-12345',
        'linked account id',
      );
      const cred = await findAccountId(opsDeps, 'p35-user', 'credential');
      check(
        !JSON.stringify(cred).includes('SENTINEL-PASSWORD-HASH'),
        'password sentinel absent',
      );
      eq(await findAccountId(opsDeps, 'p35-user', 'google'), null, 'account miss null');
      // Write SQL legs (guarded dispatch; proven directly).
      eq(await syncUserRoleSql(authDb, 'p35-user', 'SUPPORT', 'operator', p35Now), true, 'role sync sql');
      eq(await syncUserRoleSql(authDb, 'no-such-user', 'SUPPORT', 'operator', p35Now), false, 'role sync miss false');
      const roleRow = await authDb.rawQuery<{ platformRole: string; role: string; updatedAt: Date }>(
        'SELECT "platformRole", role, "updatedAt" FROM "user" WHERE id = $1',
        ['p35-user'],
      );
      eq(roleRow.rows[0].platformRole, 'SUPPORT', 'role sync platformRole stored');
      eq(roleRow.rows[0].role, 'operator', 'role sync BA role stored');
      eq(roleRow.rows[0].updatedAt.toISOString(), p35Now.toISOString(), 'role sync updatedAt explicit UTC');
      eq(await resetUserMfaSql(authDb, 'p35-user', p35Now), true, 'mfa reset sql');
      eq(await resetUserMfaSql(authDb, 'no-such-user', p35Now), false, 'mfa reset miss false');
      const tfLeft = await authDb.rawQuery<{ n: string; enabled: boolean }>(
        `SELECT (SELECT count(*) FROM "twoFactor" WHERE "userId" = 'p35-user') AS n,
                (SELECT "twoFactorEnabled" FROM "user" WHERE id = 'p35-user') AS enabled`,
      );
      eq(tfLeft.rows[0].n, '0', 'mfa reset deletes secret rows');
      eq(tfLeft.rows[0].enabled, false, 'mfa reset clears flag atomically');
      eq(
        await revokeUserSessionSql(authDb, 'p35-user', 'p35-s1'),
        'ok',
        'revoke one sql',
      );
      eq(
        await revokeUserSessionSql(authDb, 'p35-user', 'p35-s1'),
        'session_not_found',
        'revoke one replay session_not_found',
      );
      eq(
        await revokeUserSessionSql(authDb, 'no-such-user', 'p35-s2'),
        'user_not_found',
        'revoke one user miss',
      );
      eq(await revokeAllUserSessionsSql(authDb, 'p35-user'), 1, 'revoke all count');
      eq(await revokeAllUserSessionsSql(authDb, 'no-such-user'), null, 'revoke all user miss null');
      eq(await deleteInternalUserSql(authDb, 'p35-user'), true, 'delete user sql');
      eq(await deleteInternalUserSql(authDb, 'p35-user'), false, 'delete user replay false');
      const p35Left = await authDb.rawQuery<{ n: string }>(
        `SELECT (SELECT count(*) FROM "session" WHERE "userId" = 'p35-user')
              + (SELECT count(*) FROM "account" WHERE "userId" = 'p35-user')
              + (SELECT count(*) FROM "member" WHERE "userId" = 'p35-user') AS n`,
      );
      eq(p35Left.rows[0].n, '0', 'delete user cascades session/account/member');

      // --- Packet 36 D residue: org-limits + internal create/update --
      // Dispatch ON via envOn closures (prisma null proves no Prisma
      // leg is touched). uid/org from BA flows above.
      const p36Now = new Date('2026-12-18T00:30:00.000Z');
      const orgDeps = {
        prisma: null as unknown as OrgOpsPrisma,
        authDb,
        env: envOn,
      };
      const beforeCount = await countUserOrganizationsOp(orgDeps, uid);
      check(beforeCount >= 1, 'org count sql >=1');
      const provisioned = await provisionOrganizationOp(
        orgDeps,
        { userId: uid, name: 'P36 Org', slug: 'p36-org', organizationId: 'p36-org-id' },
        async () => 1000,
        () => new Error('limit'),
      );
      eq(provisioned, { id: 'p36-org-id', name: 'P36 Org', slug: 'p36-org' }, 'provision create sql');
      eq(await countUserOrganizationsOp(orgDeps, uid), beforeCount + 1, 'org count increments');
      // Idempotent repair: same id+slug, owner exists -> same result.
      eq(
        await provisionOrganizationOp(
          orgDeps,
          { userId: uid, name: 'P36 Org', slug: 'p36-org', organizationId: 'p36-org-id' },
          async () => 1,
          () => new Error('limit'),
        ),
        provisioned,
        'provision repair idempotent sql',
      );
      // Slug conflict + user miss + limit.
      await assert.rejects(
        provisionOrganizationOp(orgDeps, { userId: uid, name: 'X', slug: 'p36-org' }, async () => 1000, () => new Error('limit')),
        (err: Error & { code?: string }) => err.code === 'ORGANIZATION_ALREADY_EXISTS',
      );
      checks += 1;
      await assert.rejects(
        provisionOrganizationOp(orgDeps, { userId: 'no-such', name: 'X', slug: 'p36-x' }, async () => 1000, () => new Error('limit')),
        (err: Error & { code?: string }) => err.code === 'USER_NOT_FOUND',
      );
      checks += 1;
      await assert.rejects(
        provisionOrganizationOp(orgDeps, { userId: uid, name: 'X', slug: 'p36-y' }, async () => 1, () => new Error('ORG_LIMIT')),
        /ORG_LIMIT/,
      );
      checks += 1;
      const p36OrgRow = await authDb.rawQuery<{ createdAt: Date }>(
        'SELECT "createdAt" FROM "organization" WHERE id = $1', ['p36-org-id'],
      );
      check(p36OrgRow.rows[0].createdAt instanceof Date, 'provision createdAt date shape');

      // Internal create whole-op SQL (dispatch ON).
      const createdRes = await createInternalUser(opsDeps, {
        name: 'P36 User',
        email: 'p36@example.test',
        emailVerified: true,
        password: 'secret123',
        organizationId: 'p36-org-id',
        orgRole: 'cashier',
        membershipLimit: 100,
        hashPassword: async () => 'P36-HASH-SENTINEL',
      });
      eq(createdRes.kind, 'created', 'internal create sql kind');
      const p36Uid = createdRes.kind === 'created' ? createdRes.user.id : '';
      check(!JSON.stringify(createdRes).includes('P36-HASH-SENTINEL'), 'create hash sentinel absent');
      eq(
        await createInternalUser(opsDeps, {
          name: 'Dup', email: 'p36@example.test', emailVerified: true,
          membershipLimit: 100, hashPassword: async () => 'h',
        }),
        { kind: 'email_exists' },
        'internal create dup email 23505 normalised',
      );
      eq(
        (await createInternalUserSql(authDb, {
          name: 'NoOrg', email: 'p36-noorg@example.test', emailVerified: true,
          organizationId: 'no-such-org', orgRole: 'cashier', membershipLimit: 100,
          hashPassword: async () => 'h',
        }, undefined, p36Now)).kind,
        'organization_not_found',
        'internal create org miss sql',
      );
      eq(
        (await createInternalUserSql(authDb, {
          name: 'Full', email: 'p36-full@example.test', emailVerified: true,
          organizationId: 'p36-org-id', orgRole: 'cashier', membershipLimit: 1,
          hashPassword: async () => 'h',
        }, undefined, p36Now)).kind,
        'organization_member_limit',
        'internal create member limit sql',
      );
      const p36Rows = await authDb.rawQuery<{ createdAt: Date; updatedAt: Date; role: string }>(
        `SELECT u."createdAt", u."updatedAt", m.role FROM "user" u
         JOIN "member" m ON m."userId" = u.id WHERE u.id = $1`, [p36Uid],
      );
      eq(p36Rows.rows[0].role, 'cashier', 'internal create member role');
      check(p36Rows.rows[0].createdAt instanceof Date, 'internal create createdAt UTC date');

      // Internal update whole-op SQL (dispatch ON): rename + password
      // rotate (existing credential) + role change, then membership
      // removal, clash, misses, member-limit rollback.
      const updRes = await updateInternalUser(opsDeps, {
        userId: p36Uid, name: 'P36 Renamed', password: 'secret456',
        organizationId: 'p36-org-id', orgRole: 'admin', membershipLimit: 100,
        hashPassword: async () => 'P36-HASH-2',
      });
      eq(updRes.kind, 'updated', 'internal update sql kind');
      eq(updRes.kind === 'updated' ? updRes.user.name : '', 'P36 Renamed', 'internal update name');
      check(!JSON.stringify(updRes).includes('P36-HASH-2'), 'update hash sentinel absent');
      eq(
        await updateInternalUser(opsDeps, {
          userId: p36Uid, email: 'p36@example.test', membershipLimit: 100,
          hashPassword: async () => 'h',
        }).then((r) => r.kind),
        'updated',
        'internal update same email no clash',
      );
      eq(
        (await updateInternalUserSql(authDb, {
          userId: 'no-such', membershipLimit: 100, hashPassword: async () => 'h',
        }, undefined, p36Now)).kind,
        'user_not_found',
        'internal update user miss sql',
      );
      eq(
        (await updateInternalUserSql(authDb, {
          userId: p36Uid, organizationId: 'no-such-org', orgRole: 'admin',
          membershipLimit: 100, hashPassword: async () => 'h',
        }, undefined, p36Now)).kind,
        'organization_not_found',
        'internal update org miss sql',
      );
      // Member-limit on new membership rolls back the name change too.
      const rollbackRes = await updateInternalUserSql(authDb, {
        userId: p36Uid, name: 'Should Rollback', organizationId: org!.id,
        orgRole: 'cashier', membershipLimit: 1, hashPassword: async () => 'h',
      }, undefined, p36Now);
      eq(rollbackRes.kind, 'organization_member_limit', 'internal update member limit sql');
      const nameRow = await authDb.rawQuery<{ name: string }>(
        'SELECT name FROM "user" WHERE id = $1', [p36Uid],
      );
      eq(nameRow.rows[0].name, 'P36 Renamed', 'member-limit tx rollback keeps name');
      eq(
        (await updateInternalUser(opsDeps, {
          userId: p36Uid, organizationId: 'p36-org-id', orgRole: null,
          membershipLimit: 100, hashPassword: async () => 'h',
        })).kind,
        'updated',
        'internal update membership removal sql',
      );
      eq(await countUserOrganizationsOp(orgDeps, p36Uid), 0, 'membership removed count 0');
      await authDb.rawQuery('DELETE FROM "user" WHERE id = $1', [p36Uid]);
      await authDb.rawQuery('DELETE FROM "organization" WHERE id = $1', ['p36-org-id']);


      // --- Cascade + pool stats ---------------------------------------
      await authDb.rawQuery('DELETE FROM "user" WHERE email = $1', [email]);
      const leftovers = await authDb.rawQuery<{ n: string }>(
        `SELECT (SELECT count(*) FROM "session") + (SELECT count(*) FROM "account")
              + (SELECT count(*) FROM "member") AS n`,
      );
      eq(leftovers.rows[0].n, '0', 'cascade clears session/account/member');
      check(authDb.stats().totalCount <= 4, 'pool within budget');
      console.log(
        `AUTH GOLDEN PASS checks=${checks} tz=${process.env.TZ ?? '(unset)'} pg=${golden.serverVersion}`,
      );
    } finally {
      await authDb?.close().catch(() => undefined);
      await golden.stop();
    }
  },
);
