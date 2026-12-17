// Packet 32 batch C: auth.adapter seam wired into createAuth,
// flag OFF by default. Unit proof only — no DB connection is made
// in either state (Prisma/Drizzle pools are lazy; dummy DSN).
// Golden equivalence + session preservation remain staging gates
// before any flag ON (DEC-4/DEC-18); run auth-drizzle-golden under
// TZ=UTC and TZ=Asia/Dhaka for the embedded-PG proof.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAuth } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { closePrisma } from '../src/prisma.js';

const ENV_KEYS = [
  'AUTH_DB_URL',
  'BETTER_AUTH_SECRET',
  'AUTH_MAIL_MODE',
  'AUTH_SMS_MODE',
  'AUTH_PLATFORM_API_URL',
  'AUTH_INTERNAL_SERVICE_SECRET',
  'AUTH_DRIZZLE_DATABASE_ENABLED',
  'AUTH_DRIZZLE_CLOSURES',
  'AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER',
] as const;

async function bootWith(env: Record<string, string | undefined>) {
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    AUTH_DB_URL: 'postgresql://postgres@127.0.0.1:1/ecomate_auth',
    BETTER_AUTH_SECRET: 'test-secret-for-wiring-tests-0123456789abcdef',
    AUTH_MAIL_MODE: 'test',
    AUTH_SMS_MODE: 'test',
    AUTH_PLATFORM_API_URL: '',
    AUTH_INTERNAL_SERVICE_SECRET: '',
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

async function teardown(
  booted: Awaited<ReturnType<typeof createAuth>>,
): Promise<void> {
  booted.oauthRefresher.stop();
  await booted.authDb?.close();
  await closePrisma();
}

test('wiring pin: auth.ts selects via seam, no direct prismaAdapter', () => {
  const src = readFileSync(join(process.cwd(), 'src', 'auth.ts'), 'utf8');
  assert.match(src, /selectAuthDatabaseAdapter\(\{/);
  assert.ok(!/prismaAdapter\s*\(/.test(src), 'direct prismaAdapter banned');
  // Per-process snapshot (packet 33 D): flags read once, frozen env
  // handed to the adapter seam and every service-table closure.
  assert.match(src, /const drizzleFlags = readAuthDrizzleFlags\(\);/);
  assert.match(src, /snapshotAuthDrizzleEnv\(drizzleFlags\)/);
  assert.equal((src.match(/readAuthDrizzleFlags\(\)/g) ?? []).length, 1);
});

test('flag OFF (default): authDb null, instance builds on Prisma path', async () => {
  const booted = await bootWith({});
  try {
    assert.equal(booted.authDb, null);
    assert.equal(typeof booted.auth.handler, 'function');
  } finally {
    await teardown(booted);
  }
});

test('garbled flag fails to Prisma: authDb null', async () => {
  const booted = await bootWith({
    AUTH_DRIZZLE_DATABASE_ENABLED: 'TRUE',
    AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER: '1',
  });
  try {
    assert.equal(booted.authDb, null);
  } finally {
    await teardown(booted);
  }
});

test('master ON, closure OFF: still Prisma, no Drizzle facade', async () => {
  const booted = await bootWith({ AUTH_DRIZZLE_DATABASE_ENABLED: 'true' });
  try {
    assert.equal(booted.authDb, null);
  } finally {
    await teardown(booted);
  }
});

test('flag ON: facade constructed, pool lazy with 0 connections', async () => {
  const booted = await bootWith({
    AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
    AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER: 'true',
  });
  try {
    assert.ok(booted.authDb);
    assert.equal(typeof booted.auth.handler, 'function');
    const stats = booted.authDb.stats();
    // Adapter construction creates the Pool object; nothing connects
    // until first query, so totalCount stays 0 against the dummy DSN.
    assert.equal(stats.totalCount, 0);
    assert.ok(stats.poolMax >= 1 && stats.poolMax <= 10);
  } finally {
    await teardown(booted);
  }
});
