#!/usr/bin/env node
/**
 * Drizzle drift gate — PREP (packet 7, branch feat/drizzle-migration only).
 * Design: prisma-migration/schema-draft/DRIFT-CHECK-DESIGN.md (Gate A/B).
 * This script implements the no-DB subset runnable today:
 *  1. Exact version pins (DEC-23: no ^, no @rc, no latest).
 *  2. SQL-first bans in converted code: sql.raw(, db.query. relational,
 *     new Pool outside database module.
 *  3. Registry <-> env companions completeness (change-completeness):
 *     every closure key has DRIZZLE_CLOSURE_<KEY>(+_TENANTS) in
 *     docker-compose.yml, .env.example, apps/backend/.env.example,
 *     portainer/portainer-stack.json.
 * Gate A generate-and-diff + Gate B catalog diff land when the real
 * per-domain schema + migration folder exist (adoption sequence §7);
 * until then this gate must not claim schema/catalog equivalence.
 * Exit 1 on any failure; prints each failure line.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const failures = [];
const read = (p) => readFileSync(join(root, p), 'utf8');

// 1. Pins
for (const pkgPath of ['apps/backend/package.json', 'apps/platform-api/package.json', 'apps/auth-service/package.json']) {
  const pkg = JSON.parse(read(pkgPath));
  for (const [name, ver] of Object.entries({
    ...pkg.dependencies,
    ...pkg.devDependencies,
  })) {
    if (/drizzle/.test(name) && !/^\d+\.\d+\.\d+$/.test(ver)) {
      failures.push(`pin: ${pkgPath} ${name}@${ver} not exact (DEC-23)`);
    }
  }
}

// 2. SQL-first bans in backend src (database module owns the pool)
const banned = [
  { re: /sql\.raw\(/, label: 'sql.raw(' },
  { re: /\bdb\.query\./, label: 'db.query. relational' },
];
function walk(dir) {
  for (const e of readdirSync(join(root, dir))) {
    const p = join(dir, e);
    if (statSync(join(root, p)).isDirectory()) walk(p);
    else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) {
      const src = read(p);
      for (const b of banned)
        if (b.re.test(src)) failures.push(`sql-first: ${p} contains ${b.label}`);
      // Legacy Prisma pools: known, deleted at L3 cutover (backend
      // per-tenant manager; platform Prisma service adapter pool).
      const legacyPool =
        p.endsWith('tenancy/tenant-prisma.manager.ts') ||
        p.endsWith('platform-api/src/prisma/prisma.service.ts') ||
        p.endsWith('auth-service/src/prisma.ts');
      if (/new Pool\(/.test(src) && !p.includes('src/database/') && !legacyPool)
        failures.push(`pool: ${p} creates a Pool outside database module`);
    }
  }
}
walk('apps/backend/src');
walk('apps/platform-api/src');
walk('apps/auth-service/src');

// 3. Registry <-> env companions
const registry = read(
  'apps/backend/src/database/flags/closure-flags.registry.ts',
);
const keys = [...registry.matchAll(/'([a-z0-9.-]+)':\s*\{/g)].map((m) => m[1]);
const envFiles = [
  'docker-compose.yml',
  '.env.example',
  'apps/backend/.env.example',
  'portainer/portainer-stack.json',
];
for (const key of keys) {
  const env = 'DRIZZLE_CLOSURE_' + key.toUpperCase().replace(/[.-]/g, '_');
  for (const f of envFiles) {
    const content = read(f);
    if (!content.includes(env))
      failures.push(`env: ${env} missing in ${f}`);
    if (!content.includes(env + '_TENANTS'))
      failures.push(`env: ${env}_TENANTS missing in ${f}`);
  }
}

// 3b. Platform registry <-> env companions (P1/P2; no tenant cohort)
const platformRegistry = read(
  'apps/platform-api/src/database/flags/closure-flags.registry.ts',
);
const platformKeys = [
  ...platformRegistry.matchAll(/'([a-z0-9.-]+)':\s*\{/g),
].map((m) => m[1]);
const platformEnvFiles = [
  'docker-compose.yml',
  '.env.example',
  'apps/platform-api/.env.example',
  'portainer/portainer-stack.json',
];
for (const key of platformKeys) {
  const env =
    'PLATFORM_DRIZZLE_CLOSURE_' + key.toUpperCase().replace(/[.-]/g, '_');
  for (const f of platformEnvFiles) {
    const content = read(f);
    if (!content.includes(env))
      failures.push(`env: ${env} missing in ${f}`);
    if (content.includes(env + '_TENANTS'))
      failures.push(`env: ${env}_TENANTS present in ${f} (platform has no tenant cohort)`);
  }
}
for (const master of ['PLATFORM_DRIZZLE_DATABASE_ENABLED', 'PLATFORM_DRIZZLE_CLOSURES']) {
  for (const f of platformEnvFiles) {
    if (!read(f).includes(master))
      failures.push(`env: ${master} missing in ${f}`);
  }
}

if (failures.length) {
  console.error(`drizzle-drift-check: ${failures.length} failure(s)`);
  for (const f of failures) console.error(' - ' + f);
  process.exit(1);
}
console.log(
  `drizzle-drift-check: OK (${keys.length} backend + ${platformKeys.length} platform closures, pins exact, SQL-first clean, env complete)`,
);
