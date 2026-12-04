// Roadmap §0.2 item 2 regression guard: `AUTH_TENANT_PRIMARY_DOMAIN`
// must ship with an EMPTY default everywhere it is declared —
// docker-compose, the Portainer stack env templates, and the .env
// examples — and in code. Registry-first resolution is the truth; an
// unset fallback must yield the safe `503
// tenant_primary_domain_unconfigured` (behaviour covered in
// impersonation-base-domain.test.ts), never a wrong hardcoded host
// (live bug 2026-12-04: `features-test-store.faah.net` NXDOMAIN because
// compose defaulted the fallback to `faah.net`).
//
// Note: `DEFAULT_ALLOWED_HOSTS` / `DEFAULT_TRUSTED_HOSTS` legitimately
// contain `faah.net` (host allowlists, not the tenant fallback) — the
// guards below deliberately scope to the AUTH_TENANT_PRIMARY_DOMAIN
// declarations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { loadConfig } from '../src/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');

test('config: unset AUTH_TENANT_PRIMARY_DOMAIN yields an empty fallback, never a hardcoded host', () => {
  const config = loadConfig({
    AUTH_DB_URL: 'postgresql://unit-test',
    AUTH_TENANT_PRIMARY_DOMAIN: undefined,
  });
  assert.equal(config.tenantPrimaryDomain, '');

  const staged = loadConfig({
    AUTH_DB_URL: 'postgresql://unit-test',
    AUTH_TENANT_PRIMARY_DOMAIN: 'staging.faah.net',
  });
  assert.equal(staged.tenantPrimaryDomain, 'staging.faah.net');
});

test('config source: tenantPrimaryDomain assignment carries no faah.net default', async () => {
  const src = await readFile(
    path.join(repoRoot, 'apps', 'auth-service', 'src', 'config.ts'),
    'utf8',
  );
  const assignment = src.match(
    /tenantPrimaryDomain:\s*\n\s*env\.AUTH_TENANT_PRIMARY_DOMAIN[\s\S]*?''/,
  );
  assert.ok(assignment, 'loadConfig tenantPrimaryDomain assignment found');
  assert.doesNotMatch(
    assignment[0],
    /faah\.net/,
    'no faah.net in the fallback expression',
  );
});

test('docker-compose: AUTH_TENANT_PRIMARY_DOMAIN defaults to empty', async () => {
  const compose = await readFile(path.join(repoRoot, 'docker-compose.yml'), 'utf8');
  const lines = compose
    .split('\n')
    .filter((l) => l.trim().startsWith('AUTH_TENANT_PRIMARY_DOMAIN:'));
  assert.equal(lines.length, 1, 'compose declares AUTH_TENANT_PRIMARY_DOMAIN exactly once');
  assert.equal(
    lines[0].trim(),
    'AUTH_TENANT_PRIMARY_DOMAIN: ${AUTH_TENANT_PRIMARY_DOMAIN:-}',
    'compose default must be empty (registry-first, safe 503 fallback)',
  );
});

test('portainer stack: AUTH_TENANT_PRIMARY_DOMAIN template default is empty', async () => {
  const raw = await readFile(
    path.join(repoRoot, 'portainer', 'portainer-stack.json'),
    'utf8',
  );
  const stack = JSON.parse(raw) as {
    env?: Array<{ name?: string; default?: string }>;
  };
  const entry = (stack.env ?? []).find(
    (e) => e.name === 'AUTH_TENANT_PRIMARY_DOMAIN',
  );
  assert.ok(entry, 'portainer stack declares AUTH_TENANT_PRIMARY_DOMAIN');
  assert.equal(entry.default, '', 'portainer default must be empty');
});

for (const envExample of ['.env.example', 'apps/auth-service/.env.example']) {
  test(`${envExample}: AUTH_TENANT_PRIMARY_DOMAIN ships empty (staging override documented)`, async () => {
    const content = await readFile(path.join(repoRoot, envExample), 'utf8');
    const line = content
      .split('\n')
      .find((l) => l.startsWith('AUTH_TENANT_PRIMARY_DOMAIN='));
    assert.ok(line, 'example env declares AUTH_TENANT_PRIMARY_DOMAIN');
    assert.equal(
      line.slice('AUTH_TENANT_PRIMARY_DOMAIN='.length).trim(),
      '',
      'example env value must be empty',
    );
    assert.match(
      content,
      /staging\.faah\.net/,
      'staging stack-env override note kept in the docs comment',
    );
  });
}
