// Packet 38 batch F: remaining auth residue census pin (no DB).
//
// After packets 33 D / 34 E / 35 D / 36 D every top-level src/
// delegate is dual-path behind 7 closures, all flags OFF by default,
// fail-to-Prisma exact. What remains is classified, not converted:
//  - 68 Prisma fallback legs inside src/database/* closures (the OFF
//    path itself; they die at DEC-26, not before flip proof),
//  - 17 internalAdapter app sites (adapter-internal BA CRUD behind
//    the single auth.adapter seam; no separate closure),
//  - adapter seam + /health OFF leg + getPrisma constructor +
//    boot `prisma migrate deploy` (DDL owner until DEC-18 swap),
//  - scripts/ 56 delegate sites (retire at DEC-26, do not convert;
//    census doc DRIZZLE-SERVICE-TABLES-AND-SCRIPTS-CENSUS.md).
// This pin fails if a new Prisma site appears outside its class, so
// residue can only shrink deliberately. Run both TZ (flags/TZ
// contract is process-TZ independent by construction).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AUTH_DRIZZLE_CLOSURES,
  readAuthDrizzleFlags,
} from '../src/database/flags.js';

const ROOT = process.cwd();
const MODELS =
  'user|member|organization|organizationRole|invitation|session|account|verification|twoFactor|socialHandoff|impersonationHandoff|loginLockout';
const OPS =
  'findFirst|findMany|findUnique|count|aggregate|groupBy|create|createMany|update|updateMany|upsert|delete|deleteMany';

function countMatches(text: string, re: RegExp): number {
  return [...text.matchAll(re)].length;
}

function delegateCount(text: string, receivers: string): number {
  return countMatches(
    text,
    new RegExp(`\\b(?:${receivers})\\.(?:${MODELS})\\.(?:${OPS})\\s*\\(`, 'g'),
  );
}

function readSrc(file: string): string {
  return readFileSync(join(ROOT, 'src', file), 'utf8');
}

test('residue: 0 top-level src delegates; 68 Prisma legs only in database closures', () => {
  let topLevel = 0;
  for (const file of readdirSync(join(ROOT, 'src'))) {
    if (!file.endsWith('.ts')) continue;
    topLevel += delegateCount(readSrc(file), 'prisma|tx|deps\\.prisma');
  }
  assert.equal(topLevel, 0, 'top-level src delegates must stay 0');

  const perFile: Record<string, number> = {};
  let total = 0;
  for (const file of readdirSync(join(ROOT, 'src', 'database'))) {
    if (!file.endsWith('.ts')) continue;
    const n = delegateCount(
      readFileSync(join(ROOT, 'src', 'database', file), 'utf8'),
      'prisma|tx|deps\\.prisma',
    );
    if (n > 0) perFile[file] = n;
    total += n;
  }
  // OFF legs per closure file: service tables 11 (social 4 +
  // impersonation 4 + lockout 3 shapes), direct-reads 10,
  // internal-ops 35, org-ops 12. Any change = deliberate recount.
  assert.deepEqual(perFile, {
    'direct-reads.ts': 10,
    'internal-ops.ts': 35,
    'org-ops.ts': 12,
    'service-tables.ts': 11,
  });
  assert.equal(total, 68);
});

test('residue: 17 internalAdapter sites behind auth.adapter seam', () => {
  let total = 0;
  for (const file of readdirSync(join(ROOT, 'src'))) {
    if (!file.endsWith('.ts')) continue;
    for (const line of readSrc(file).split('\n')) {
      if (line.trimStart().startsWith('//')) continue;
      total += countMatches(line, /internalAdapter\.[a-zA-Z]+\(/g);
    }
  }
  assert.equal(total, 17);
});

test('residue: seam/health/boot Prisma pins (DDL owner unchanged)', () => {
  const seam = readFileSync(join(ROOT, 'src', 'database', 'adapter-seam.ts'), 'utf8');
  assert.equal(countMatches(seam, /prismaAdapter\(/g), 1, 'single adapter seam');
  const server = readSrc('server.ts');
  assert.equal(
    countMatches(server, /prisma\.\$queryRaw/g),
    1,
    'health OFF leg only; ON probes Drizzle pool',
  );
  const prismaTs = readSrc('prisma.ts');
  assert.equal(countMatches(prismaTs, /new PrismaClient\(/g), 1);
  const startup = readFileSync(join(ROOT, 'startup.sh'), 'utf8')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n');
  assert.equal(
    countMatches(startup, /prisma migrate deploy/g),
    1,
    'boot DDL owner = Prisma until DEC-18 swap',
  );
  // $transaction whole-ops stay inside closures, never top-level.
  let txTop = 0;
  for (const file of readdirSync(join(ROOT, 'src'))) {
    if (file.endsWith('.ts')) txTop += countMatches(readSrc(file), /\$transaction\(/g);
  }
  assert.equal(txTop, 0);
});

test('residue: scripts 56 retire census unchanged, no new sites', () => {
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
    const text = readFileSync(join(ROOT, 'scripts', file), 'utf8');
    // Script receivers include tenant/platform models outside the
    // auth model list, so count the census-doc way: any
    // receiver.model.op( with the three client names + tx.
    const counted = countMatches(
      text,
      /\b(?:auth|tenant|platform|tx)\.[a-zA-Z]+\.(?:findFirst|findMany|findUnique|count|create|update|updateMany|delete|deleteMany|upsert)\s*\(/g,
    );
    assert.equal(counted, n, file);
    total += counted;
  }
  assert.equal(total, 56);
  const linkBack = readFileSync(join(ROOT, 'scripts', '03-link-back.ts'), 'utf8');
  assert.equal(countMatches(linkBack, /\$executeRawUnsafe\(/g), 1);
  assert.equal(countMatches(linkBack, /\$transaction\(/g), 1);
});

test('residue: 7 closures, default + garbled env = all OFF exact Prisma', () => {
  assert.deepEqual([...AUTH_DRIZZLE_CLOSURES], [
    'auth.adapter',
    'auth.social-handoff',
    'auth.impersonation-handoff',
    'auth.login-lockout',
    'auth.direct-reads',
    'auth.internal-writes',
    'auth.org-limits',
  ]);
  for (const env of [
    {},
    { AUTH_DRIZZLE_DATABASE_ENABLED: 'yes' },
    { AUTH_DRIZZLE_DATABASE_ENABLED: 'TRUE' },
    { AUTH_DRIZZLE_CLOSURES: 'auth.adapter' },
    {
      AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
      AUTH_DRIZZLE_CLOSURES: 'auth.unknown',
    },
  ]) {
    const flags = readAuthDrizzleFlags(env);
    assert.ok(
      AUTH_DRIZZLE_CLOSURES.every((c) => flags.closures[c] === false),
      JSON.stringify(env),
    );
  }
});
