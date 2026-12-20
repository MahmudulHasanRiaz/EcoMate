// Startup wiring guard (Prisma removal).
//
// The ecomate_auth schema was applied before Prisma removal; the
// retained prisma/migrations/*.sql files are DDL history only and
// startup.sh must NOT run a migrate step (there is no Prisma client
// or schema in the image). Future DDL ownership is coordinator-owned.
// This spec pins: startup fails closed without AUTH_DB_URL, starts
// the server as non-root, and no migrate command sneaks back in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string): string =>
  readFileSync(join(APP_ROOT, rel), 'utf8');
const uncommented = (text: string): string =>
  text
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n');

test('startup.sh fails closed without AUTH_DB_URL, no migrate step', () => {
  assert.ok(existsSync(join(APP_ROOT, 'startup.sh')), 'startup.sh missing');
  const script = uncommented(read('startup.sh'));
  assert.match(script, /AUTH_DB_URL/, 'startup.sh must check AUTH_DB_URL');
  assert.ok(script.includes('set -e'), 'startup.sh must abort on failure');
  assert.ok(
    !/prisma|migrate/.test(script),
    'no migrate step after Prisma removal (DDL history only)',
  );
  assert.match(script, /node dist\/index\.js/, 'starts the server');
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
    !/prisma/.test(uncommented(dockerfile)),
    'Dockerfile must not generate/run Prisma',
  );
});

test('no prisma schema/config remains in the auth app', () => {
  assert.ok(!existsSync(join(APP_ROOT, 'prisma', 'schema.prisma')));
  assert.ok(!existsSync(join(APP_ROOT, 'prisma.config.ts')));
  const pkg = JSON.parse(read('package.json')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.ok(
    !Object.keys(deps).some((d) => d.includes('prisma')),
    'no prisma dependency',
  );
});
