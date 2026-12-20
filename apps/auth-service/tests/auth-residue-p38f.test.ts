// Prisma-removal residue census (no DB).
//
// Runtime is Drizzle-only: 0 delegate sites anywhere in src/, no
// Prisma imports, no prisma.ts / adapter-seam / flags modules, no
// boot migrate step. scripts/ delegate census is unchanged (those
// one-off migration scripts retire separately; do not convert).
// This pin fails if a Prisma site reappears in src/.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = process.cwd();
const MODELS =
  'user|member|organization|organizationRole|invitation|session|account|verification|twoFactor|socialHandoff|impersonationHandoff|loginLockout';
const OPS =
  'findFirst|findMany|findUnique|count|aggregate|groupBy|create|createMany|update|updateMany|upsert|delete|deleteMany';

function countMatches(text: string, re: RegExp): number {
  return [...text.matchAll(re)].length;
}

function srcFiles(): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(ROOT, 'src'), { recursive: true })) {
    const rel = String(entry);
    if (rel.endsWith('.ts')) files.push(join(ROOT, 'src', rel));
  }
  return files;
}

test('residue: 0 Prisma delegate sites in src/', () => {
  let total = 0;
  for (const file of srcFiles()) {
    total += countMatches(
      readFileSync(file, 'utf8'),
      new RegExp(
        `\\b(?:prisma|tx|deps\\.prisma)\\.(?:${MODELS})\\.(?:${OPS})\\s*\\(`,
        'g',
      ),
    );
  }
  assert.equal(total, 0, 'Prisma delegates must stay 0');
});

test('residue: no Prisma imports or modules in src/', () => {
  for (const file of srcFiles()) {
    const text = readFileSync(file, 'utf8');
    assert.ok(
      !/from\s+['"][^'"]*prisma/.test(text),
      `${file} must not import Prisma`,
    );
    assert.ok(!/new PrismaClient\(/.test(text), file);
    assert.ok(!/prismaAdapter\s*\(/.test(text), file);
  }
  for (const gone of [
    'src/prisma.ts',
    'src/database/adapter-seam.ts',
    'src/database/flags.ts',
    'src/generated',
    'prisma/schema.prisma',
  ]) {
    assert.ok(!existsSync(join(ROOT, gone)), `${gone} deleted`);
  }
});

test('residue: 17 internalAdapter sites (BA adapter-internal CRUD)', () => {
  let total = 0;
  for (const file of readdirSync(join(ROOT, 'src'))) {
    if (!file.endsWith('.ts')) continue;
    const text = readFileSync(join(ROOT, 'src', file), 'utf8');
    for (const line of text.split('\n')) {
      if (line.trimStart().startsWith('//')) continue;
      total += countMatches(line, /internalAdapter\.[a-zA-Z]+\(/g);
    }
  }
  assert.equal(total, 17);
});

test('residue: boot has no migrate step; health probes Drizzle pool', () => {
  const startup = readFileSync(join(ROOT, 'startup.sh'), 'utf8')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n');
  assert.equal(countMatches(startup, /prisma migrate deploy/g), 0);
  const server = readFileSync(join(ROOT, 'src', 'server.ts'), 'utf8');
  assert.match(server, /authDb\.rawQuery\('SELECT 1'\)/);
  assert.ok(!/prisma\.\$queryRaw/.test(server));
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
    const counted = countMatches(
      text,
      /\b(?:auth|tenant|platform|tx)\.[a-zA-Z]+\.(?:findFirst|findMany|findUnique|count|create|update|updateMany|delete|deleteMany|upsert)\s*\(/g,
    );
    assert.equal(counted, n, file);
    total += counted;
  }
  assert.equal(total, 56);
});
