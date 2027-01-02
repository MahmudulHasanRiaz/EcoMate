#!/usr/bin/env node
/**
 * scalability-guards.mjs — Phase 8 static guards (fs-only, no deps).
 *
 *   node scripts/saas/scalability-guards.mjs [--json]
 *
 * 1. Domain-literal guard (Boss domain principle, 2026-12-27): the
 *    configured secondary domain is a config value, never a code
 *    default/fallback. Any `ecomate.bd` literal in code/config
 *    outside the allowlist below fails — renaming the configured
 *    secondary must stay a config-only change, and a secondary DNS
 *    outage must never take platform core / primary / custom-domain
 *    tenants with it. Test fixtures, docs and explicitly-configured
 *    env-example values are out of scope; business-contact content
 *    and operator copy naming the CURRENT assignment are allowlisted
 *    per file with a reason. Adding an allowlist entry is a domain-
 *    principle decision, not a formatting fix.
 * 2. Pool-budget guard: replicas x per-service pool max must stay
 *    inside the Postgres ceiling (ecomate-db POOL_BUDGET_CEILING
 *    240 of max_connections 300). Reads compose defaults; code
 *    defaults tenant 20 / platform 5 / auth 4 (ecomate-db).
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SECONDARY_LITERAL = 'ecomate.bd';

// Per-file allowlist: current-assignment content/copy only, never a
// default or fallback. Keep reasons honest.
const LITERAL_ALLOWLIST = new Map([
  ['apps/landing/data/landingContent.ts', 'business contact content (sales email, messenger)'],
  ['apps/landing/components/public-site/PublicSite.tsx', 'replaces business contact content with configured values'],
  ['apps/landing/app/layout.tsx', 'comment naming current landing host'],
  ['apps/landing/components/public-site/preview-html.ts', 'generated landing preview content (business contact)'],
  ['apps/admin/src/features/channels/channel-pages.tsx', 'input placeholder example'],
  ['apps/admin/vite.config.ts', 'dev comment example host'],
  ['apps/platform-admin/src/lib/bn-dict.ts', 'operator copy naming current landing host'],
  ['apps/platform-admin/src/pages/domains.tsx', 'operator copy naming current landing host'],
  ['apps/platform-admin/src/pages/settings/smtp.tsx', 'input placeholder example'],
  ['apps/storefront/components/EcoMateAttribution.tsx', 'brand attribution link'],
  ['apps/storefront/components/EcoMateCredit.tsx', 'brand attribution link (template footer credit, same as EcoMateAttribution)'],
  ['scripts/saas/export-tenant.ts', 'usage-comment example email'],
  ['scripts/saas/purge-tenant.ts', 'usage-comment example email'],
  ['scripts/saas/phase8-e2e/e9-fallback-outage.mjs', 'comment example host'],
  ['scripts/saas/phase8-e2e/lib.mjs', 'comment example hosts (config itself is env-only, fail-closed)'],
  ['.github/workflows/ci.yml', 'comment naming current hostnames'],
  ['scripts/saas/scalability-guards.mjs', 'this guard: the literal it searches for'],
  ['scripts/saas/scalability-guards.test.mjs', 'guard test fixtures'],
]);

const SCAN_DIRS = ['rust/crates', 'rust/bins', 'apps', 'scripts', '.github/workflows', 'portainer'];
const SCAN_FILES = ['docker-compose.yml'];
const CODE_EXT = /\.(rs|ts|tsx|js|mjs|yml|yaml|json)$/;
const SKIP_DIR = /(^|\/)(node_modules|target|vendor|\.next|dist)(\/|$)/;
const TEST_PATH = /(__tests__|\.test\.|\.spec\.|tests\.rs$|fixtures?)/;

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    const rel = relative(ROOT, p);
    if (SKIP_DIR.test(rel)) continue;
    if (entry.isDirectory()) walk(p, out);
    else if (CODE_EXT.test(entry.name) && !TEST_PATH.test(rel)) out.push(p);
  }
  return out;
}

/** Lines to scan: for Rust, only code before the first #[cfg(test)]. */
export function scannableLines(rel, text) {
  const lines = text.split('\n');
  if (rel.endsWith('.rs')) {
    const cut = lines.findIndex((l) => l.includes('#[cfg(test)]'));
    if (cut >= 0) return lines.slice(0, cut);
  }
  return lines;
}

export function findLiteralViolations(files) {
  const violations = [];
  for (const { rel, text } of files) {
    if (LITERAL_ALLOWLIST.has(rel)) continue;
    scannableLines(rel, text).forEach((line, i) => {
      if (line.includes(SECONDARY_LITERAL)) {
        violations.push({ file: rel, line: i + 1, text: line.trim().slice(0, 160) });
      }
    });
  }
  return violations;
}

/** Pool budget from compose defaults + ecomate-db code defaults. */
export function poolBudget(composeText, replicas = {}) {
  const num = (name, dflt) => {
    const m = new RegExp(`${name}:\\s*\\$\\{${name}:-?(\\d*)\\}`).exec(composeText);
    return m && m[1] ? Number(m[1]) : dflt;
  };
  const services = [
    { name: 'tenant-api', pool: num('TENANT_DB_POOL_MAX', 20), replicas: replicas.tenantApi ?? 1 },
    { name: 'saas-api', pool: num('PLATFORM_DRIZZLE_POOL_MAX', 5), replicas: replicas.saasApi ?? 1 },
    { name: 'auth', pool: num('AUTH_DRIZZLE_POOL_MAX', 4), replicas: replicas.auth ?? 1 },
  ];
  const total = services.reduce((sum, s) => sum + s.pool * s.replicas, 0);
  return { services, total, ceiling: 240, pgMaxConnections: 300 };
}

function main() {
  const json = process.argv.includes('--json');
  const files = [
    ...SCAN_DIRS.flatMap((d) => walk(join(ROOT, d))),
    ...SCAN_FILES.map((f) => join(ROOT, f)).filter(existsSync),
  ].map((p) => ({ rel: relative(ROOT, p), text: readFileSync(p, 'utf8') }));

  const violations = findLiteralViolations(files);
  const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
  // Replica headroom proof: how many full replica sets fit the ceiling.
  const one = poolBudget(compose);
  const maxSets = Math.floor(one.ceiling / one.total);
  const poolOk = one.total <= one.ceiling;

  const report = {
    scannedFiles: files.length,
    literalViolations: violations,
    pool: { ...one, maxReplicaSets: maxSets, ok: poolOk },
  };
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`domain-literal guard: scanned ${files.length} files, ${violations.length} violation(s)`);
    for (const v of violations) console.log(`  ${v.file}:${v.line} ${v.text}`);
    console.log(
      `pool budget: ${one.services.map((s) => `${s.name} ${s.pool}x${s.replicas}`).join(' + ')} = ${one.total} <= ceiling ${one.ceiling} (pg max ${one.pgMaxConnections}); max full replica sets ${maxSets}`,
    );
  }
  return violations.length === 0 && poolOk ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
