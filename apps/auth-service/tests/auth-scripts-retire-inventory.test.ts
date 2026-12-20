// Packet 40 batch F: scripts-56 retire inventory pin (no DB).
//
// Locks docs/SCRIPTS-56-RETIRE-INVENTORY.md +
// docs/prep/scripts-retire/MANIFEST.sha256 against the tree so the
// DEC-26 archive is exact: every script file listed + hashed, 56
// delegate census unchanged, and the reference map true (src/package/
// auth Dockerfile clean; migration-runner + CI job are the retire-
// together companions the 33 D census missed). Any drift fails here
// and forces a deliberate inventory update. Run both TZ.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';

const ROOT = process.cwd();
const REPO = join(ROOT, '..', '..');
const read = (p: string) => readFileSync(p, 'utf8');

function manifestEntries(): Map<string, string> {
  const text = read(join(ROOT, 'docs/prep/scripts-retire/MANIFEST.sha256'));
  const map = new Map<string, string>();
  for (const line of text.trim().split('\n')) {
    const m = line.match(/^([0-9a-f]{64})  (.+)$/);
    assert.ok(m, `manifest line malformed: ${line}`);
    map.set(m[2], m[1]);
  }
  return map;
}

test('retire manifest: exact file set + sha256 of current bytes', () => {
  const expected = [
    ...readdirSync(join(ROOT, 'scripts'))
      .filter((f) => f.endsWith('.ts'))
      .map((f) => `scripts/${f}`),
    ...readdirSync(join(ROOT, 'scripts/lib'))
      .filter((f) => f.endsWith('.ts'))
      .map((f) => `scripts/lib/${f}`),
    'scripts/tsconfig.json',
    'tests/migration-scripts.test.ts',
  ].sort();
  const manifest = manifestEntries();
  assert.deepEqual([...manifest.keys()].sort(), expected);
  assert.equal(manifest.size, 17);
  for (const [file, hash] of manifest) {
    const actual = createHash('sha256')
      .update(readFileSync(join(ROOT, file)))
      .digest('hex');
    assert.equal(actual, hash, `${file} changed; re-inventory before retire`);
  }
});

test('retire inventory doc names every file + retire-together companions', () => {
  const doc = read(join(ROOT, 'docs/SCRIPTS-56-RETIRE-INVENTORY.md'));
  for (const file of manifestEntries().keys()) {
    assert.ok(doc.includes(basename(file)), `inventory missing ${file}`);
  }
  for (const needle of [
    '56 delegate',
    'apps/migration-runner/',
    'build-migration-runner',
    'Boss confirm',
    'MANIFEST.sha256',
    'Do not convert',
    'DEC-26',
  ]) {
    assert.ok(doc.includes(needle), `inventory missing: ${needle}`);
  }
});

test('reference map: src/package/auth-runner clean, migration-runner wired', () => {
  for (const file of readdirSync(join(ROOT, 'src'))) {
    if (file.endsWith('.ts')) {
      // Import-level pin (a comment in auth-options.ts names script 01
      // as history; that is not a dependency).
      assert.ok(
        !/from\s+['"][^'"]*scripts\//.test(read(join(ROOT, 'src', file))),
        `src/${file} must not import scripts/`,
      );
    }
  }
  const pkg = JSON.parse(read(join(ROOT, 'package.json'))) as {
    scripts: Record<string, string>;
  };
  for (const [name, cmd] of Object.entries(pkg.scripts)) {
    assert.ok(!cmd.includes('scripts/'), `package script ${name} -> scripts/`);
  }
  const dockerfile = read(join(ROOT, 'Dockerfile'));
  const runner = dockerfile.slice(dockerfile.indexOf('AS runner'));
  assert.ok(!runner.includes('scripts'), 'auth runner must not copy scripts/');
  // The companions that MUST retire in the same DEC-26 change:
  const mrDocker = read(join(REPO, 'apps/migration-runner/Dockerfile'));
  assert.ok(mrDocker.includes('COPY apps/auth-service/scripts'));
  const entry = read(join(REPO, 'apps/migration-runner/entrypoint.sh'));
  for (const s of [
    '01-migrate-tenant-users.ts',
    '02-migrate-operators.ts',
    '03-link-back.ts',
  ]) {
    assert.ok(entry.includes(s), `entrypoint runs ${s}`);
  }
  assert.ok(!entry.includes('04-migrate-presets.ts"'), '04 excluded from runner');
  const ci = read(join(REPO, '.github/workflows/ci.yml'));
  assert.ok(ci.includes('build-migration-runner:'));
  const compose = read(join(REPO, 'docker-compose.yml'));
  assert.ok(!compose.includes('migration-runner'), 'no compose service to retire');
});

test('scripts delegate census still 56 (retire, no new sites)', () => {
  const expected: Record<string, number> = {
    '01-migrate-tenant-users.ts': 24,
    '02-migrate-operators.ts': 12,
    '03-link-back.ts': 9,
    '04-migrate-presets.ts': 5,
    '05-backfill-phone-numbers.ts': 4,
    '05b-phone-conflict-report.ts': 2,
    '05c-merge-phone-conflict-reports.ts': 0,
    'seed-rehearsal-fixtures.ts': 0,
    'verify-rehearsal.ts': 0,
  };
  let total = 0;
  for (const [file, n] of Object.entries(expected)) {
    const counted = [
      ...read(join(ROOT, 'scripts', file)).matchAll(
        /\b(?:auth|tenant|platform|tx)\.[a-zA-Z]+\.(?:findFirst|findMany|findUnique|count|create|update|updateMany|delete|deleteMany|upsert)\s*\(/g,
      ),
    ].length;
    assert.equal(counted, n, file);
    total += counted;
  }
  assert.equal(total, 56);
});
