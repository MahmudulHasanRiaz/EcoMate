// Packet 33 batch D session-preservation proof, hardened 39 E,
// extended 41 F: prod session config mirrored (cookieCache compact
// 300s, updateAge 1d, freshAge 1d) plus the organization/admin
// plugins that own the session plugin fields
// (activeOrganizationId / impersonatedBy), every preservation read
// forces disableCookieCache (cache cookie present yet bypassed),
// tampered cookie rejected, flip-flop idempotent, rollback expiry
// + reverse credential sign-in, plugin fields preserved across
// flips AND across a Drizzle sliding-refresh write (updateAge
// elapsed), impersonation-handoff + login-lockout cross-path
// (social was the only service table proven cross-path before),
// expired session rejected by both adapters, revocation
// cross-path, expired handoff.
//
// The DEC-4/DEC-18 flip gate: a session minted under one adapter
// must survive flag flip + restart under the other, both ways,
// with the same cookie, token row and expiry — and service-table
// rows minted under one path must claim under the other. This
// harness proves it on embedded real PG + live migration DDL;
// staging must re-run the same sequence against the real staging
// instance/cookie/host before any production flip (steps in
// docs/DRIZZLE-SERVICE-TABLES-AND-SCRIPTS-CENSUS.md).
//
// Gated: AUTH_DRIZZLE_GOLDEN=1, run under BOTH TZ=UTC and
// TZ=Asia/Dhaka (AUTH-SPIKE-C diff-1 gate; TIMESTAMP(3) wall UTC,
// OID 1114 read as UTC, no raw now() writes anywhere below).
// With auth-drizzle-golden in one command use --test-concurrency=1:
// parallel embedded-PG boots collide (proven packet 33 D).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { betterAuth } from 'better-auth';
import { admin, organization } from 'better-auth/plugins';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client, Pool } from 'pg';
import { bootGoldenDb } from '../../backend/test/golden/embedded-pg.js';
import { PrismaClient } from '../src/generated/prisma/index.js';
import { AuthDrizzleDb } from '../src/database/auth-db.js';
import { selectAuthDatabaseAdapter } from '../src/database/adapter-seam.js';
import {
  claimImpersonationHandoff,
  claimSocialHandoff,
  createImpersonationHandoff,
  createSocialHandoff,
  deleteLoginLockout,
  findLoginLockout,
  upsertLoginLockout,
  type ServiceTableDeps,
  type ServiceTablesPrisma,
} from '../src/database/service-tables.js';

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

const SECRET = 'session-preservation-secret-session-preservation';
const ENV_ON = {
  AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
  AUTH_DRIZZLE_CLOSURES:
    'auth.adapter,auth.social-handoff,auth.impersonation-handoff,auth.login-lockout',
};

test(
  'session preservation: Prisma -> Drizzle -> Prisma (embedded PG)',
  { skip: !ENABLED && 'set AUTH_DRIZZLE_GOLDEN=1 to run' },
  async () => {
    const golden = await bootGoldenDb();
    let authDb: AuthDrizzleDb | null = null;
    let prisma: PrismaClient | null = null;
    let prismaPool: Pool | null = null;
    try {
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
      await owner.end();

      prismaPool = new Pool({ connectionString: golden.appUrl, max: 4 });
      // Idle-client termination during golden.stop() must not fail
      // the proof after every check has passed.
      prismaPool.on('error', () => undefined);
      prisma = new PrismaClient({ adapter: new PrismaPg(prismaPool) });
      authDb = new AuthDrizzleDb({ connectionString: golden.appUrl, env: ENV_ON });

      const build = (env: Record<string, string>) =>
        betterAuth({
          secret: SECRET,
          baseURL: 'http://localhost:3000',
          database: selectAuthDatabaseAdapter({
            prisma: prisma as never,
            authDb,
            env,
          }),
          emailAndPassword: { enabled: true },
          user: {
            additionalFields: {
              platformRole: { type: 'string', required: false, input: false },
            },
          },
          // Mirror prod auth-options session config exactly, so the
          // cookie cache that could mask a broken swap is present.
          session: {
            expiresIn: 60 * 60 * 24 * 7,
            updateAge: 60 * 60 * 24,
            freshAge: 60 * 60 * 24,
            cookieCache: { enabled: true, maxAge: 300, strategy: 'compact' },
          },
          // Prod registers both (auth-options plugins); they own the
          // session plugin fields proven in 3b. Without them the
          // adapter could drop activeOrganizationId/impersonatedBy
          // on read or refresh-write and this golden would not see it.
          plugins: [
            organization({ allowUserToCreateOrganization: true }),
            admin(),
          ],
        });

      // DB-forced read: disableCookieCache, as the staging harness
      // does. A plain read inside 300s may resolve from the signed
      // session_data cookie and prove nothing about the adapter.
      const getDbSession = (auth: ReturnType<typeof build>, cookie: string) =>
        auth.api.getSession({
          headers: new Headers({ cookie }),
          query: { disableCookieCache: 'true' },
        } as never);

      const email = 'preserve@example.test';
      const password = 'preserve-password-123';

      // 1. Mint under Prisma (flag OFF = today's live path).
      const prismaAuth = build({});
      const signUp = await prismaAuth.api.signUpEmail({
        body: { name: 'Preserve', email, password },
        returnHeaders: true,
      });
      const cookie1 = signUp.headers.get('set-cookie') ?? '';
      check(cookie1.includes('session_token'), 'prisma sign-up mints session cookie');
      check(
        cookie1.includes('session_data'),
        'cookie-cache cookie present (bypass below is meaningful)',
      );
      const s1 = await getDbSession(prismaAuth, cookie1);
      eq(s1?.user.email, email, 'prisma getSession round-trip');
      const token1 = s1!.session.token;
      const expiry1 = new Date(s1!.session.expiresAt).toISOString();

      // 2. Flip ON + "restart" (fresh instance, Drizzle adapter):
      //    the SAME cookie must resolve the SAME session row.
      const drizzleAuth = build(ENV_ON);
      const s2 = await getDbSession(drizzleAuth, cookie1);
      eq(s2?.user.email, email, 'drizzle reads prisma-minted session');
      eq(s2?.session.token, token1, 'same session token after flip ON');
      eq(
        new Date(s2!.session.expiresAt).toISOString(),
        expiry1,
        'same expiry after flip ON (no TZ shift)',
      );

      // 2b. Negative control: tampered cookie resolves nothing
      //     under Drizzle (DB-forced), so 2. is not a cache/public
      //     false positive.
      const tampered = cookie1.replace(
        /(session_token=)([^;]+)/,
        (_m, pre: string, v: string) =>
          pre + v.slice(0, -1) + (v.endsWith('A') ? 'B' : 'A'),
      );
      eq(
        await getDbSession(drizzleAuth, tampered),
        null,
        'tampered cookie rejected under drizzle',
      );

      // 3. Mint under Drizzle, roll back OFF, same cookie resolves.
      const signIn = await drizzleAuth.api.signInEmail({
        body: { email, password },
        returnHeaders: true,
      });
      const cookie2 = signIn.headers.get('set-cookie') ?? '';
      check(cookie2.includes('session_token'), 'drizzle sign-in mints session cookie');
      const expiry2 = new Date(
        (await getDbSession(drizzleAuth, cookie2))!.session.expiresAt,
      ).toISOString();
      const rollbackAuth = build({});
      const s3 = await getDbSession(rollbackAuth, cookie2);
      eq(s3?.user.email, email, 'prisma reads drizzle-minted session (rollback)');
      eq(s3?.session.token, signIn.response.token, 'same token after rollback');
      eq(
        new Date(s3!.session.expiresAt).toISOString(),
        expiry2,
        'same expiry after rollback (no TZ shift)',
      );
      // Reverse credential path: Prisma sign-in against the account
      // row Drizzle just authenticated, then flip ON again — both
      // pre-existing cookies still resolve (flip-flop idempotent).
      const signInP = await rollbackAuth.api.signInEmail({
        body: { email, password },
        returnHeaders: true,
      });
      const cookie3 = signInP.headers.get('set-cookie') ?? '';
      check(
        cookie3.includes('session_token'),
        'prisma sign-in after rollback mints session',
      );
      const flip2 = build(ENV_ON);
      eq(
        (await getDbSession(flip2, cookie1))?.session.token,
        token1,
        'cookie1 survives second flip ON',
      );
      eq(
        (await getDbSession(flip2, cookie2))?.session.token,
        signIn.response.token,
        'cookie2 survives second flip ON',
      );

      // 3b. Plugin fields + sliding refresh (41 F). Set
      //     activeOrganizationId through the real org plugin under
      //     Prisma, impersonatedBy as the admin plugin would store
      //     it, then flip ON: Drizzle must surface both fields, and
      //     its updateAge refresh WRITE must not null them.
      const org = await rollbackAuth.api.createOrganization({
        body: { name: 'Preserve Org', slug: 'preserve-org' },
        headers: new Headers({ cookie: cookie1 }),
      });
      check(org?.id, 'organization created under prisma');
      await rollbackAuth.api.setActiveOrganization({
        body: { organizationId: org!.id },
        headers: new Headers({ cookie: cookie1 }),
      } as never);
      await authDb.rawQuery(
        'UPDATE "session" SET "impersonatedBy" = $1 WHERE token = $2',
        ['operator-1', token1],
      );
      const sPlugin = await getDbSession(flip2, cookie1);
      eq(
        (sPlugin?.session as { activeOrganizationId?: string | null })
          ?.activeOrganizationId,
        org!.id,
        'activeOrganizationId preserved prisma -> drizzle',
      );
      eq(
        (sPlugin?.session as { impersonatedBy?: string | null })
          ?.impersonatedBy,
        'operator-1',
        'impersonatedBy preserved prisma -> drizzle',
      );
      // Simulate 2d elapsed: BA refresh condition is
      // expiresAt - expiresIn + updateAge <= now (session.mjs), so
      // both timestamps move — updatedAt alone never triggers it.
      // Explicit JS Date binds, never raw now() (diff-1 ban).
      const agedUpdatedAt = new Date(Date.now() - 2 * 24 * 3600_000);
      const agedExpiry = new Date(Date.now() + 5 * 24 * 3600_000);
      await authDb.rawQuery(
        'UPDATE "session" SET "updatedAt" = $1, "expiresAt" = $2 WHERE token = $3',
        [agedUpdatedAt, agedExpiry, token1],
      );
      const sRefresh = await getDbSession(flip2, cookie1);
      const refreshedExpiry = new Date(
        sRefresh!.session.expiresAt,
      ).toISOString();
      check(
        refreshedExpiry > agedExpiry.toISOString(),
        'drizzle sliding refresh extends expiry',
      );
      check(
        Math.abs(
          new Date(refreshedExpiry).getTime() -
            (Date.now() + 7 * 24 * 3600_000),
        ) < 120_000,
        'refreshed expiry = now+7d (TZ-safe)',
      );
      eq(
        (sRefresh?.session as { activeOrganizationId?: string | null })
          ?.activeOrganizationId,
        org!.id,
        'refresh write keeps activeOrganizationId',
      );
      eq(
        (sRefresh?.session as { impersonatedBy?: string | null })
          ?.impersonatedBy,
        'operator-1',
        'refresh write keeps impersonatedBy',
      );
      // Roll back OFF again: Prisma reads the Drizzle-refreshed row
      // with the same expiry and plugin fields.
      const sRefreshP = await getDbSession(rollbackAuth, cookie1);
      eq(
        new Date(sRefreshP!.session.expiresAt).toISOString(),
        refreshedExpiry,
        'prisma reads drizzle-refreshed expiry (no TZ shift)',
      );
      eq(
        (sRefreshP?.session as { activeOrganizationId?: string | null })
          ?.activeOrganizationId,
        org!.id,
        'activeOrganizationId preserved drizzle -> prisma',
      );

      // 4. Row-level truth: exactly the minted rows, expiry wall-UTC.
      const rows = await authDb.rawQuery<{ token: string; expiresAt: Date }>(
        'SELECT token, "expiresAt" FROM "session" ORDER BY "createdAt"',
      );
      eq(rows.rows.length, 3, 'three session rows, none duplicated by flips');
      eq(rows.rows[0].token, token1, 'stored token unchanged');
      eq(
        rows.rows[0].expiresAt.toISOString(),
        refreshedExpiry,
        'stored refreshed expiry = UTC wall',
      );

      // 5. Service-table cross-path: mint Prisma, claim Drizzle;
      //    mint Drizzle, claim Prisma. Replay rejected both ways.
      const prismaDeps: ServiceTableDeps = {
        prisma: prisma as unknown as ServiceTablesPrisma,
        authDb: null,
        env: {},
      };
      const drizzleDeps: ServiceTableDeps = {
        prisma: prisma as unknown as ServiceTablesPrisma,
        authDb,
        env: ENV_ON,
      };
      const base = {
        userId: signUp.response.user.id,
        organizationId: 'platform',
        returnTo: 'app',
        expiresAt: new Date(Date.now() + 300_000),
      };
      await createSocialHandoff(prismaDeps, { ...base, codeHash: 'd'.repeat(64) });
      const claimD = await claimSocialHandoff(drizzleDeps, {
        codeHash: 'd'.repeat(64),
        now: new Date(),
        consumedIp: '127.0.0.1',
        consumedUserAgent: 'harness',
      });
      eq(claimD.count, 1, 'drizzle claims prisma-minted handoff');
      await createSocialHandoff(drizzleDeps, { ...base, codeHash: 'e'.repeat(64) });
      const claimP = await claimSocialHandoff(prismaDeps, {
        codeHash: 'e'.repeat(64),
        now: new Date(),
        consumedIp: null,
        consumedUserAgent: null,
      });
      eq(claimP.count, 1, 'prisma claims drizzle-minted handoff');
      eq(
        (await claimSocialHandoff(prismaDeps, {
          codeHash: 'd'.repeat(64),
          now: new Date(),
          consumedIp: null,
          consumedUserAgent: null,
        })).count,
        0,
        'cross-path replay rejected',
      );

      // 6. Expired handoff claims 0 on both paths; revocation
      //    cross-path: sign out cookie2 under Prisma, DB-forced
      //    read under Drizzle must then resolve nothing.
      await createSocialHandoff(prismaDeps, {
        ...base,
        codeHash: 'f'.repeat(64),
        expiresAt: new Date(Date.now() - 60_000),
      });
      eq(
        (await claimSocialHandoff(drizzleDeps, {
          codeHash: 'f'.repeat(64),
          now: new Date(),
          consumedIp: null,
          consumedUserAgent: null,
        })).count,
        0,
        'expired handoff claim rejected (drizzle)',
      );
      await rollbackAuth.api.signOut({
        headers: new Headers({ cookie: cookie2 }),
      } as never);
      eq(
        await getDbSession(drizzleAuth, cookie2),
        null,
        'prisma sign-out revokes session for drizzle read',
      );
      eq(
        (await getDbSession(drizzleAuth, cookie1))?.session.token,
        token1,
        'revocation is per-session, cookie1 untouched',
      );

      // 7. Remaining service tables cross-path (41 F): social was
      //    proven in 5, impersonation + lockout only same-path in
      //    auth-drizzle-golden. Mint one way, claim/read the other.
      const impBase = {
        organizationId: org!.id,
        targetUserId: signUp.response.user.id,
        adminUserId: 'operator-1',
        adminSessionTokenEnc: 'enc-sentinel',
        expiresAt: new Date(Date.now() + 300_000),
      };
      await createImpersonationHandoff(prismaDeps, {
        ...impBase,
        tokenHash: '1'.repeat(64),
      });
      const impClaimD = await claimImpersonationHandoff(drizzleDeps, {
        tokenHash: '1'.repeat(64),
        now: new Date(),
        consumedIp: '127.0.0.1',
        consumedUserAgent: 'harness',
      });
      eq(impClaimD.count, 1, 'drizzle claims prisma-minted impersonation handoff');
      eq(
        impClaimD.row?.targetUserId,
        signUp.response.user.id,
        'impersonation row shape cross-path',
      );
      await createImpersonationHandoff(drizzleDeps, {
        ...impBase,
        tokenHash: '2'.repeat(64),
      });
      eq(
        (await claimImpersonationHandoff(prismaDeps, {
          tokenHash: '2'.repeat(64),
          now: new Date(),
          consumedIp: null,
          consumedUserAgent: null,
        })).count,
        1,
        'prisma claims drizzle-minted impersonation handoff',
      );
      eq(
        (await claimImpersonationHandoff(drizzleDeps, {
          tokenHash: '2'.repeat(64),
          now: new Date(),
          consumedIp: null,
          consumedUserAgent: null,
        })).count,
        0,
        'impersonation cross-path replay rejected',
      );
      await createImpersonationHandoff(prismaDeps, {
        ...impBase,
        tokenHash: '3'.repeat(64),
        expiresAt: new Date(Date.now() - 60_000),
      });
      eq(
        (await claimImpersonationHandoff(drizzleDeps, {
          tokenHash: '3'.repeat(64),
          now: new Date(),
          consumedIp: null,
          consumedUserAgent: null,
        })).count,
        0,
        'expired impersonation handoff claim rejected (drizzle)',
      );

      const lockUntil = new Date(Date.now() + 900_000);
      await upsertLoginLockout(prismaDeps, {
        email,
        failedAttempts: 3,
        lockoutUntil: lockUntil,
      });
      const lockReadD = await findLoginLockout(drizzleDeps, email);
      eq(lockReadD?.failedAttempts, 3, 'drizzle reads prisma lockout attempts');
      eq(
        lockReadD?.lockoutUntil?.toISOString(),
        lockUntil.toISOString(),
        'lockoutUntil exact cross-path (no TZ shift)',
      );
      const lockUntil2 = new Date(Date.now() + 1_800_000);
      await upsertLoginLockout(drizzleDeps, {
        email,
        failedAttempts: 5,
        lockoutUntil: lockUntil2,
      });
      const lockReadP = await findLoginLockout(prismaDeps, email);
      eq(lockReadP?.failedAttempts, 5, 'prisma reads drizzle lockout attempts');
      eq(
        lockReadP?.lockoutUntil?.toISOString(),
        lockUntil2.toISOString(),
        'lockoutUntil exact reverse cross-path',
      );
      eq(
        await deleteLoginLockout(drizzleDeps, email),
        1,
        'drizzle deletes prisma-visible lockout',
      );
      eq(
        await findLoginLockout(prismaDeps, email),
        null,
        'lockout gone for prisma after drizzle delete',
      );

      // 8. Expired session rejected by BOTH adapters (41 F): the
      //    third minted session is backdated past expiry with ms
      //    precision; DB-forced reads resolve nothing either way,
      //    and the live cookie1 is unaffected.
      const expiredAt = new Date(Date.now() - 60_000);
      expiredAt.setUTCMilliseconds(123);
      await authDb.rawQuery(
        'UPDATE "session" SET "expiresAt" = $1 WHERE token = $2',
        [expiredAt, signInP.response.token],
      );
      // Stored wall must be the exact UTC instant in both TZ: a raw
      // JS-Date bind through node-pg stored Dhaka wall verbatim
      // (+6h) before prepareAuthRawParams (41 F find).
      const storedExpired = await authDb.rawQuery<{ expiresAt: Date }>(
        'SELECT "expiresAt" FROM "session" WHERE token = $1',
        [signInP.response.token],
      );
      eq(
        storedExpired.rows[0].expiresAt.toISOString(),
        expiredAt.toISOString(),
        'backdated expiry stored exact UTC wall',
      );
      eq(
        await getDbSession(drizzleAuth, cookie3),
        null,
        'expired session rejected under drizzle',
      );
      eq(
        await getDbSession(rollbackAuth, cookie3),
        null,
        'expired session rejected under prisma',
      );
      eq(
        (await getDbSession(drizzleAuth, cookie1))?.session.token,
        token1,
        'expiry rejection is per-session, cookie1 untouched',
      );

      console.log(
        `AUTH SESSION-PRESERVATION PASS checks=${checks} tz=${process.env.TZ ?? '(unset)'} pg=${golden.serverVersion}`,
      );
    } finally {
      await authDb?.close().catch(() => undefined);
      await prisma?.$disconnect().catch(() => undefined);
      await prismaPool?.end().catch(() => undefined);
      await golden.stop();
    }
  },
);
