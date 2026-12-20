// Drizzle-only wiring (Prisma removal): createAuth always builds the
// scoped AuthDrizzleDb facade + Better Auth Drizzle adapter; there
// is no flag, seam, or Prisma fallback. Unit proof only — no DB
// connection is made (pool is lazy; dummy DSN).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAuth } from '../src/auth.js';
import { loadConfig } from '../src/config.js';

async function boot() {
  const saved = { ...process.env };
  Object.assign(process.env, {
    AUTH_DB_URL: 'postgresql://postgres@127.0.0.1:1/ecomate_auth',
    BETTER_AUTH_SECRET: 'test-secret-for-wiring-tests-0123456789abcdef',
    AUTH_MAIL_MODE: 'test',
    AUTH_SMS_MODE: 'test',
    AUTH_PLATFORM_API_URL: '',
    AUTH_INTERNAL_SERVICE_SECRET: 'test-internal-secret',
  });
  try {
    return await createAuth(loadConfig());
  } finally {
    process.env = saved;
  }
}

test('wiring pin: auth.ts uses the Drizzle adapter, no Prisma seam', () => {
  const src = readFileSync(join(process.cwd(), 'src', 'auth.ts'), 'utf8');
  assert.match(src, /createBetterAuthAdapter\(\)/);
  assert.ok(!/prismaAdapter\s*\(/.test(src), 'prismaAdapter banned');
  assert.ok(!/selectAuthDatabaseAdapter/.test(src), 'adapter seam deleted');
  assert.ok(!/readAuthDrizzleFlags/.test(src), 'closure flags deleted');
  for (const gone of ['prisma.ts', 'database/adapter-seam.ts', 'database/flags.ts']) {
    assert.ok(!existsSync(join(process.cwd(), 'src', gone)), `${gone} deleted`);
  }
});

test('boot: facade constructed, pool lazy with 0 connections', async () => {
  const booted = await boot();
  try {
    assert.ok(booted.authDb);
    assert.equal(booted.serviceTables.authDb, booted.authDb);
    assert.equal(typeof booted.auth.handler, 'function');
    const stats = booted.authDb.stats();
    assert.equal(stats.totalCount, 0);
    assert.ok(stats.poolMax >= 1 && stats.poolMax <= 10);
  } finally {
    booted.oauthRefresher.stop();
    await booted.authDb.close();
  }
});
