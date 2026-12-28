import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findLiteralViolations, poolBudget, scannableLines } from './scalability-guards.mjs';

test('literal guard flags a hardcoded secondary fallback', () => {
  const v = findLiteralViolations([
    { rel: 'rust/crates/x/src/lib.rs', text: 'let d = cfg.unwrap_or("ecomate.bd");' },
    { rel: 'apps/storefront/lib/x.ts', text: "const d = process.env.X || 'ecomate.bd';" },
  ]);
  assert.equal(v.length, 2);
});

test('literal guard ignores Rust test modules and allowlisted content', () => {
  const v = findLiteralViolations([
    {
      rel: 'rust/crates/x/src/lib.rs',
      text: 'fn f() {}\n#[cfg(test)]\nmod t { const H: &str = "shop.ecomate.bd"; }',
    },
    { rel: 'apps/landing/data/landingContent.ts', text: "email: 'sales@ecomate.bd'" },
    { rel: 'apps/storefront/lib/x.ts', text: 'const d = config.primaryDomain;' },
  ]);
  assert.equal(v.length, 0);
});

test('scannableLines cuts Rust at cfg(test)', () => {
  assert.deepEqual(scannableLines('a.rs', 'a\n#[cfg(test)]\nb'), ['a']);
  assert.deepEqual(scannableLines('a.ts', 'a\nb'), ['a', 'b']);
});

test('pool budget: compose defaults inside ceiling, replicas counted', () => {
  const compose = [
    '      PLATFORM_DRIZZLE_POOL_MAX: ${PLATFORM_DRIZZLE_POOL_MAX:-5}',
    '      AUTH_DRIZZLE_POOL_MAX: ${AUTH_DRIZZLE_POOL_MAX:-}',
  ].join('\n');
  const one = poolBudget(compose);
  assert.equal(one.total, 20 + 5 + 4);
  assert.ok(one.total <= one.ceiling);
  const scaled = poolBudget(compose, { tenantApi: 9, saasApi: 9, auth: 9 });
  assert.equal(scaled.total, 29 * 9);
  assert.ok(scaled.total > scaled.ceiling);
});
