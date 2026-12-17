// Packet 33 batch D: service-table closures wired into live callers
// (social-handoff / impersonation-handoff / impersonation-issue /
// lockout), flag OFF by default. Unit proof: OFF issues the exact
// Prisma delegate calls the sites issued before wiring; the boot
// snapshot is frozen; a service-only flag constructs the lazy
// facade (0 connections) without touching the adapter choice.
// Golden equivalence + session preservation: auth-drizzle-golden +
// auth-session-preservation under TZ=UTC and TZ=Asia/Dhaka.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAuth } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { closePrisma } from '../src/prisma.js';
import {
  readAuthDrizzleFlags,
  snapshotAuthDrizzleEnv,
} from '../src/database/flags.js';
import type {
  ServiceTableDeps,
  ServiceTablesPrisma,
} from '../src/database/service-tables.js';
import { mintSocialHandoff, socialHandoffSweeper } from '../src/social-handoff.js';
import { handoffSweeper } from '../src/impersonation-handoff.js';
import {
  checkLockout,
  clearLockout,
  recordFailedSignIn,
} from '../src/lockout.js';
import type { PrismaClient } from '../src/generated/prisma/index.js';
import type { AuthServiceConfig } from '../src/config.js';

type Call = { site: string; args: unknown };

function recordingPrisma(calls: Call[]): PrismaClient {
  const row = (extra: Record<string, unknown>) => ({
    id: 'row-1',
    usedAt: null,
    consumedIp: null,
    consumedUserAgent: null,
    createdAt: new Date('2026-12-17T00:00:00.000Z'),
    ...extra,
  });
  const fake = {
    socialHandoff: {
      create: async (args: never) => (calls.push({ site: 'social.create', args }), row({})),
      updateMany: async (args: never) => (calls.push({ site: 'social.updateMany', args }), { count: 1 }),
      findUnique: async (args: never) => (calls.push({ site: 'social.findUnique', args }), row({})),
      deleteMany: async (args: never) => (calls.push({ site: 'social.deleteMany', args }), { count: 3 }),
    },
    impersonationHandoff: {
      create: async (args: never) => (calls.push({ site: 'imp.create', args }), row({})),
      updateMany: async (args: never) => (calls.push({ site: 'imp.updateMany', args }), { count: 1 }),
      findUnique: async (args: never) => (calls.push({ site: 'imp.findUnique', args }), row({})),
      deleteMany: async (args: never) => (calls.push({ site: 'imp.deleteMany', args }), { count: 2 }),
    },
    loginLockout: {
      findUnique: async (args: never) => (calls.push({ site: 'lockout.findUnique', args }), null),
      upsert: async (args: { create: Record<string, unknown> }) => (
        calls.push({ site: 'lockout.upsert', args }),
        { ...args.create, updatedAt: new Date() }
      ),
      deleteMany: async (args: never) => (calls.push({ site: 'lockout.deleteMany', args }), { count: 1 }),
    },
  };
  return fake as unknown as PrismaClient;
}

const offDeps = (prisma: PrismaClient): ServiceTableDeps => ({
  prisma: prisma as unknown as ServiceTablesPrisma,
  authDb: null,
  env: {},
});

test('OFF: mint/sweep/lockout issue exact pre-wiring Prisma calls', async () => {
  const calls: Call[] = [];
  const prisma = recordingPrisma(calls);
  const deps = offDeps(prisma);

  const code = await mintSocialHandoff(prisma, 300, 'u1', 'org1', 'https://t.example.test/admin', deps);
  assert.match(code, /^[0-9a-f]{64}$/);
  assert.equal(await socialHandoffSweeper(prisma, deps), 3);
  assert.deepEqual(await handoffSweeper(prisma, deps), { deleted: 2 });

  assert.deepEqual(await checkLockout(prisma, '  A@Example.Test ', deps), {
    locked: false,
    lockedUntil: null,
    failedAttempts: 0,
  });
  const config = {
    lockout: { maxFailedAttempts: 4, lockoutMinutes: 15 },
  } as AuthServiceConfig;
  const after = await recordFailedSignIn(prisma, 'a@example.test', config, deps);
  assert.equal(after.failedAttempts, 1);
  await clearLockout(prisma, 'a@example.test', deps);

  assert.deepEqual(
    calls.map((c) => c.site),
    [
      'social.create',
      'social.deleteMany',
      'imp.deleteMany',
      'lockout.findUnique',
      'lockout.findUnique',
      'lockout.upsert',
      'lockout.deleteMany',
    ],
  );
  const create = calls[0].args as { data: Record<string, unknown> };
  assert.deepEqual(Object.keys(create.data).sort(), [
    'codeHash', 'expiresAt', 'organizationId', 'returnTo', 'userId',
  ]);
  assert.match(create.data.codeHash as string, /^[0-9a-f]{64}$/);
  assert.notEqual(create.data.codeHash, code, 'only the hash is stored');
  const sweep = calls[1].args as { where: { createdAt: { lt: Date } } };
  const ageDays = (Date.now() - sweep.where.createdAt.lt.getTime()) / 86_400_000;
  assert.ok(Math.abs(ageDays - 30) < 0.01, '30-day retention cutoff');
  assert.deepEqual(calls[3].args, { where: { email: 'a@example.test' } });
  assert.deepEqual(calls[5].args, {
    where: { email: 'a@example.test' },
    create: { email: 'a@example.test', failedAttempts: 1, lockoutUntil: null },
    update: { failedAttempts: 1, lockoutUntil: null },
  });
  assert.deepEqual(calls[6].args, { where: { email: 'a@example.test' } });
});

test('snapshot env: all OFF -> {}, per-closure ON frozen exactly', () => {
  assert.deepEqual(snapshotAuthDrizzleEnv(readAuthDrizzleFlags({})), {});
  const env = snapshotAuthDrizzleEnv(
    readAuthDrizzleFlags({
      AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
      AUTH_DRIZZLE_CLOSURE_AUTH_LOGIN_LOCKOUT: 'true',
    }),
  );
  assert.deepEqual(env, {
    AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
    AUTH_DRIZZLE_CLOSURE_AUTH_LOGIN_LOCKOUT: 'true',
  });
  assert.ok(Object.isFrozen(env));
  // Master ON alone snapshots to {}: nothing may construct a pool.
  assert.deepEqual(
    snapshotAuthDrizzleEnv(
      readAuthDrizzleFlags({ AUTH_DRIZZLE_DATABASE_ENABLED: 'true' }),
    ),
    {},
  );
});

test('wiring pin: no direct service-table delegates outside database/', () => {
  for (const file of [
    'social-handoff.ts',
    'impersonation-handoff.ts',
    'impersonation-issue.ts',
    'lockout.ts',
  ]) {
    const src = readFileSync(join(process.cwd(), 'src', file), 'utf8');
    assert.ok(
      !/prisma\.(socialHandoff|impersonationHandoff|loginLockout)\./.test(src),
      `${file} must route through database/service-tables`,
    );
  }
  const auth = readFileSync(join(process.cwd(), 'src', 'auth.ts'), 'utf8');
  assert.match(auth, /serviceTables/);
  const server = readFileSync(join(process.cwd(), 'src', 'server.ts'), 'utf8');
  assert.match(server, /checkLockout\(prisma, email, serviceTables\)/);
  assert.match(server, /recordFailedSignIn\(prisma, email, config, serviceTables\)/);
});

const ENV_KEYS = [
  'AUTH_DB_URL', 'BETTER_AUTH_SECRET', 'AUTH_MAIL_MODE', 'AUTH_SMS_MODE',
  'AUTH_PLATFORM_API_URL', 'AUTH_INTERNAL_SERVICE_SECRET',
  'AUTH_DRIZZLE_DATABASE_ENABLED', 'AUTH_DRIZZLE_CLOSURES',
  'AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER',
  'AUTH_DRIZZLE_CLOSURE_AUTH_SOCIAL_HANDOFF',
  'AUTH_DRIZZLE_CLOSURE_AUTH_IMPERSONATION_HANDOFF',
  'AUTH_DRIZZLE_CLOSURE_AUTH_LOGIN_LOCKOUT',
] as const;

async function bootWith(env: Record<string, string>) {
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    AUTH_DB_URL: 'postgresql://postgres@127.0.0.1:1/ecomate_auth',
    BETTER_AUTH_SECRET: 'wiring-test-secret-wiring-test-secret',
    AUTH_MAIL_MODE: 'test',
    AUTH_SMS_MODE: 'test',
    AUTH_PLATFORM_API_URL: '',
    AUTH_INTERNAL_SERVICE_SECRET: 'wiring-internal-secret',
  });
  for (const k of ENV_KEYS.slice(6)) delete process.env[k];
  Object.assign(process.env, env);
  try {
    return await createAuth(loadConfig());
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('boot OFF: authDb null, serviceTables env {} (0 new connections)', async () => {
  const booted = await bootWith({});
  try {
    assert.equal(booted.authDb, null);
    assert.equal(booted.serviceTables.authDb, null);
    assert.deepEqual(booted.serviceTables.env, {});
  } finally {
    booted.oauthRefresher.stop();
    await booted.authDb?.close();
    await closePrisma();
  }
});

test('boot service-only ON: lazy facade, adapter stays Prisma', async () => {
  const booted = await bootWith({
    AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
    AUTH_DRIZZLE_CLOSURE_AUTH_LOGIN_LOCKOUT: 'true',
  });
  try {
    assert.ok(booted.authDb, 'facade constructed for the ON closure');
    assert.equal(booted.authDb.stats().poolCreated, false);
    assert.equal(booted.authDb.stats().totalCount, 0);
    assert.deepEqual(booted.serviceTables.env, {
      AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
      AUTH_DRIZZLE_CLOSURE_AUTH_LOGIN_LOCKOUT: 'true',
    });
    assert.equal(typeof booted.auth.handler, 'function');
  } finally {
    booted.oauthRefresher.stop();
    await booted.authDb?.close();
    await closePrisma();
  }
});
