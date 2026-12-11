// Startup-migration wiring guard.
//
// Regression (2026-11-29 redeploy, 12/13): the image shipped a Prisma
// client selecting the new `user.phoneNumber` / `phoneNumberVerified`
// columns (20261129031500) and the `social_handoff` table
// (20261129120000), but nothing in the stack ever applied those two
// migrations — the auth service had no migrate step, unlike backend and
// platform-api. Every GET /internal/users/by-email then threw P2022
// (column does not exist) → HTTP 500 → the platform-api seed failed its
// central-user lookup and crash-looped, while /health (SELECT 1) stayed
// green. startup.sh must therefore apply migrations before the server
// starts, and the Dockerfile must actually run startup.sh — this spec
// fails the build if either half of that wiring is ever dropped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string =>
  readFileSync(join(APP_ROOT, rel), 'utf8');

test('startup.sh applies migrations before starting the server', () => {
  assert.ok(existsSync(join(APP_ROOT, 'startup.sh')), 'startup.sh missing');
  const script = read('startup.sh');
  const migrateAt = script.indexOf('prisma migrate deploy');
  assert.ok(migrateAt >= 0, 'startup.sh must run prisma migrate deploy');
  const startAt = script.indexOf('node dist/index.js');
  assert.ok(startAt > migrateAt, 'migrations must run BEFORE the server starts');
  assert.match(
    script,
    /AUTH_DB_URL/,
    'startup.sh must fail closed when AUTH_DB_URL is unset',
  );
  assert.ok(
    script.includes('set -e'),
    'startup.sh must abort on a failed migration (set -e)',
  );
});

test('Dockerfile runs startup.sh (not the server directly)', () => {
  const dockerfile = read('Dockerfile');
  assert.match(
    dockerfile,
    /COPY apps\/auth-service\/startup\.sh \.\/startup\.sh/,
    'Dockerfile must copy startup.sh into the runner image',
  );
  assert.match(
    dockerfile,
    /CMD \["\.\/startup\.sh"\]/,
    'Dockerfile CMD must run startup.sh',
  );
  assert.ok(
    !dockerfile.includes('CMD ["node", "dist/index.js"]'),
    'Dockerfile must not start the server without the migration step',
  );
});

test('migrate deploy reads the same AUTH_DB_URL the runtime uses', () => {
  const config = read('prisma.config.ts');
  assert.match(
    config,
    /url: process\.env\['AUTH_DB_URL'\]/,
    'prisma.config.ts datasource must be AUTH_DB_URL',
  );
});
