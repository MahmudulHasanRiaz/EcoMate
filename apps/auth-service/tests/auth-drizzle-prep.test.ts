// Packet 27 batch C unit proof (no DB): schema physical names,
// facade laziness/OFF behaviour, OID-1114 UTC parser, raw-now ban,
// closure dispatch to Prisma while OFF, adapter seam fail-to-Prisma,
// and the src census pin (76 delegate sites, 14 service-owned).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { getTableConfig } from 'drizzle-orm/pg-core';
import {
  AuthDrizzleDb,
  AuthDrizzleDisabledError,
  RawNowWriteBannedError,
  parseAuthTimestampUtc,
  prepareAuthRawParams,
} from '../src/database/auth-db.js';
import { selectAuthDatabaseAdapter } from '../src/database/adapter-seam.js';
import * as schema from '../src/database/schema.js';
import {
  claimSocialHandoff,
  upsertLoginLockout,
  type ServiceTablesPrisma,
} from '../src/database/service-tables.js';

const TABLES = [
  schema.user,
  schema.session,
  schema.account,
  schema.verification,
  schema.organization,
  schema.organizationRole,
  schema.member,
  schema.invitation,
  schema.twoFactor,
  schema.loginLockout,
  schema.impersonationHandoff,
  schema.socialHandoff,
];

test('schema: 12 tables, live physical names, no snake_case drift', () => {
  assert.deepEqual(
    TABLES.map((t) => getTableConfig(t).name),
    [
      'user',
      'session',
      'account',
      'verification',
      'organization',
      'organizationRole',
      'member',
      'invitation',
      'twoFactor',
      'login_lockout',
      'impersonation_handoff',
      'social_handoff',
    ],
  );
  // Adapter schema carries exactly the 9 BA models (+ relations).
  const adapterTables = Object.values(schema.betterAuthAdapterSchema).filter(
    (v) => typeof v === 'object' && v !== null && 'id' in (v as object),
  );
  assert.equal(adapterTables.length, 9);
});

test('schema: every timestamp is TIMESTAMP(3) without time zone', () => {
  let count = 0;
  for (const table of TABLES) {
    for (const col of getTableConfig(table).columns) {
      if (col.columnType === 'PgTimestamp') {
        count += 1;
        assert.equal(
          col.getSQLType(),
          'timestamp (3)',
          `${getTableConfig(table).name}.${col.name}`,
        );
        // No Drizzle timestamp defaults: prep code binds explicit
        // Dates; raw now() writes are banned (AUTH-SPIKE-C diff 1).
        assert.equal(col.hasDefault, false, col.name);
      }
    }
  }
  assert.equal(count, 28);
});

test('schema: camelCase columns verbatim, PKs and uniques pinned', () => {
  const userCols = getTableConfig(schema.user).columns.map((c) => c.name);
  assert.ok(userCols.includes('emailVerified'));
  assert.ok(userCols.includes('phoneNumberVerified'));
  assert.ok(!userCols.some((c) => c.includes('_')));
  const indexNames = TABLES.flatMap((t) =>
    getTableConfig(t).indexes.map((i) => i.config.name),
  );
  for (const expected of [
    'user_email_key',
    'user_phoneNumber_key',
    'session_token_key',
    'session_userId_expiresAt_idx',
    'account_providerId_accountId_idx',
    'verification_identifier_expiresAt_idx',
    'organization_slug_key',
    'impersonation_handoff_tokenHash_key',
    'social_handoff_codeHash_key',
  ]) {
    assert.ok(indexNames.includes(expected), expected);
  }
  // account(providerId, accountId) must stay non-unique (live dup
  // check owed); member composite index must stay absent (drift pin).
  const accountIdx = getTableConfig(schema.account).indexes.find(
    (i) => i.config.name === 'account_providerId_accountId_idx',
  );
  assert.equal(accountIdx?.config.unique, false);
  assert.ok(!indexNames.includes('member_organizationId_userId_idx'));
});

test('facade: construction + OFF use opens 0 connections', async () => {
  const db = new AuthDrizzleDb({
    connectionString: 'postgres://nobody@127.0.0.1:1/none',
    env: {},
  });
  assert.equal(db.enabled, false);
  assert.deepEqual(db.stats(), {
    poolCreated: false,
    totalCount: 0,
    idleCount: 0,
    waitingCount: 0,
    poolMax: 4,
  });
  await assert.rejects(() => db.withDrizzle(async () => 1), AuthDrizzleDisabledError);
  await assert.rejects(
    () => db.rawQuery('SELECT 1'),
    AuthDrizzleDisabledError,
  );
  assert.throws(() => db.createBetterAuthAdapter(), AuthDrizzleDisabledError);
  assert.equal(db.stats().poolCreated, false);
  await db.close(); // no-op while OFF
});

test('facade: pool max clamped to dual-pool budget', () => {
  const mk = (env: Record<string, string>) =>
    new AuthDrizzleDb({ connectionString: 'postgres://x/y', env }).stats()
      .poolMax;
  assert.equal(mk({}), 4);
  assert.equal(mk({ AUTH_DRIZZLE_POOL_MAX: '2' }), 2);
  assert.equal(mk({ AUTH_DRIZZLE_POOL_MAX: '99' }), 10);
  assert.equal(mk({ AUTH_DRIZZLE_POOL_MAX: 'garbage' }), 4);
  assert.equal(mk({ AUTH_DRIZZLE_POOL_MAX: '0' }), 1);
});

test('OID 1114 parser: wall time read as UTC in any process TZ', () => {
  assert.equal(
    parseAuthTimestampUtc('2026-12-17 11:36:10.994').toISOString(),
    '2026-12-17T11:36:10.994Z',
  );
  assert.equal(
    parseAuthTimestampUtc('2026-01-01 00:00:00').toISOString(),
    '2026-01-01T00:00:00.000Z',
  );
});

test('raw Date params bind as ISO-UTC under any process TZ (41 F)', () => {
  // node-pg would format this Date as local wall + offset, which
  // PostgreSQL stores verbatim into TIMESTAMP columns (offset
  // ignored) — a +6h shift under TZ=Asia/Dhaka. ISO-UTC string
  // stores the UTC wall time; other params untouched.
  assert.deepEqual(
    prepareAuthRawParams([
      new Date('2026-12-17T19:58:41.123Z'),
      'token',
      42,
      null,
    ]),
    ['2026-12-17T19:58:41.123Z', 'token', 42, null],
  );
});

test('raw now() writes banned before any checkout', async () => {
  const db = new AuthDrizzleDb({
    connectionString: 'postgres://nobody@127.0.0.1:1/none',
    env: { AUTH_DRIZZLE_DATABASE_ENABLED: 'true' },
  });
  for (const sql of [
    'UPDATE "session" SET "updatedAt" = now()',
    'INSERT INTO "user" ("createdAt") VALUES (CURRENT_TIMESTAMP)',
    'SELECT clock_timestamp()',
  ]) {
    await assert.rejects(() => db.rawQuery(sql), RawNowWriteBannedError, sql);
  }
  assert.equal(db.stats().poolCreated, false);
});

function fakePrisma(calls: string[]): ServiceTablesPrisma {
  const row = {
    id: 'x',
    codeHash: 'h',
    userId: 'u',
    organizationId: 'o',
    returnTo: 'https://example.test/',
    expiresAt: new Date(),
    usedAt: new Date(),
    consumedIp: null,
    consumedUserAgent: null,
    createdAt: new Date(),
  };
  return {
    socialHandoff: {
      create: async () => (calls.push('social.create'), row),
      updateMany: async () => (calls.push('social.updateMany'), { count: 1 }),
      findUnique: async () => (calls.push('social.findUnique'), row),
      deleteMany: async () => (calls.push('social.deleteMany'), { count: 0 }),
    },
    impersonationHandoff: {
      create: async () => {
        throw new Error('unused');
      },
      updateMany: async () => ({ count: 0 }),
      findUnique: async () => null,
      deleteMany: async () => ({ count: 0 }),
    },
    loginLockout: {
      findUnique: async () => null,
      upsert: async (args) => (
        calls.push('lockout.upsert'),
        { ...args.create, updatedAt: new Date() }
      ),
      deleteMany: async () => ({ count: 0 }),
    },
  } as ServiceTablesPrisma;
}

test('closures dispatch to Prisma while OFF (authDb untouched)', async () => {
  const calls: string[] = [];
  const deps = { prisma: fakePrisma(calls), authDb: null, env: {} };
  const claim = await claimSocialHandoff(deps, {
    codeHash: 'h',
    now: new Date(),
    consumedIp: null,
    consumedUserAgent: null,
  });
  assert.equal(claim.count, 1);
  await upsertLoginLockout(deps, {
    email: 'a@example.test',
    failedAttempts: 1,
    lockoutUntil: null,
  });
  assert.deepEqual(calls, [
    'social.updateMany',
    'social.findUnique',
    'lockout.upsert',
  ]);
});

test('closure flag ON without authDb fails closed, never silent Prisma', async () => {
  const calls: string[] = [];
  await assert.rejects(
    () =>
      claimSocialHandoff(
        {
          prisma: fakePrisma(calls),
          authDb: null,
          env: {
            AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
            AUTH_DRIZZLE_CLOSURE_AUTH_SOCIAL_HANDOFF: 'true',
          },
        },
        { codeHash: 'h', now: new Date(), consumedIp: null, consumedUserAgent: null },
      ),
    /refusing silent Prisma fallback/,
  );
  assert.deepEqual(calls, []);
});

test('adapter seam: OFF selects Prisma, ON without db throws', () => {
  const prisma = {} as Parameters<typeof selectAuthDatabaseAdapter>[0]['prisma'];
  const adapter = selectAuthDatabaseAdapter({ prisma, authDb: null, env: {} });
  assert.equal(typeof adapter, 'function');
  assert.throws(
    () =>
      selectAuthDatabaseAdapter({
        prisma,
        authDb: null,
        env: {
          AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
          AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER: 'true',
        },
      }),
    /refusing silent Prisma fallback/,
  );
});

test('census pin: 0 src delegate sites, 0 service-owned (33 D + 34 E + 35 D + 36 D residue)', () => {
  const srcDir = join(process.cwd(), 'src');
  const delegateRe =
    /\b(?:prisma|tx)\.(user|member|organization|socialHandoff|account|impersonationHandoff|session|loginLockout|twoFactor|verification|organizationRole|invitation)\.(findFirst|findMany|findUnique|count|aggregate|groupBy|create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/g;
  let total = 0;
  let serviceOwned = 0;
  for (const file of readdirSync(srcDir)) {
    if (!file.endsWith('.ts')) continue;
    const text = readFileSync(join(srcDir, file), 'utf8');
    for (const match of text.matchAll(delegateRe)) {
      total += 1;
      if (
        ['socialHandoff', 'impersonationHandoff', 'loginLockout'].includes(
          match[1],
        )
      ) {
        serviceOwned += 1;
      }
    }
  }
  // AUTH-SPIKE-A census was 76/14; packet 33 D wired 14 service-owned
  // sites, packet 34 E wired 14 direct reads (auth.direct-reads),
  // packet 35 D wired 20 internal-route sites (internal-ops reads +
  // guarded writes), packet 36 D wired the last 28 (internal
  // create/update whole-ops 17 under auth.internal-writes +
  // org-limits 11 under auth.org-limits). Top-level src/ now holds
  // 0 direct delegates; Prisma legs live only inside src/database/
  // dual-path closures (+ adapter seam + health OFF leg).
  assert.equal(total, 0);
  assert.equal(serviceOwned, 0);
});

test('prep code contains no raw now() writes', () => {
  const dbDir = join(process.cwd(), 'src', 'database');
  for (const file of readdirSync(dbDir)) {
    if (!file.endsWith('.ts')) continue;
    const text = readFileSync(join(dbDir, file), 'utf8')
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    // The ban regex itself and its error strings are the only
    // permitted mentions; strip string literals before checking.
    const code = text
      .replace(/^const RAW_NOW_RE = .*$/m, '') // the ban pattern itself
      .replace(/'[^']*'|"[^"]*"|`[^`]*`/g, "''");
    assert.ok(
      !/\b(now|clock_timestamp)\s*\(|current_timestamp/i.test(code),
      file,
    );
    assert.ok(!/sql\.raw\s*\(/.test(code), `${file}: sql.raw banned`);
  }
});
