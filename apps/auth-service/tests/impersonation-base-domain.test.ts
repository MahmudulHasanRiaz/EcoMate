// MUST-3 regression (live bug 2026-12-04): the console "Impersonate"
// button opened `features-test-store.faah.net` — the `staging` segment
// was missing because the auth-service config defaulted
// AUTH_TENANT_PRIMARY_DOMAIN to a hardcoded 'faah.net'.
//
// The issue handler must build the tenant handoff host from the LIVE
// platform domain config carried by the tenant-registry snapshot
// (`domains.primaryDomain` = `staging.faah.net`), falling back to the env
// value only when the registry has none, and refusing to issue an
// NXDOMAIN URL when neither is configured.
//
// Unit-level: the handler deps are stubbed (no DB / no server needed).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  handleImpersonationIssue,
  isValidHandoffBaseDomain,
} from '../src/impersonation-issue.js';
import type { TenantRegistry } from '../src/tenant-registry.js';

const SECRET = 'unit-secret';
const ORG_ID = 'org_unit_1';

function makeDeps(options: {
  configBase?: string;
  registryBase?: string | null;
  orgSlug?: string;
}) {
  const created: unknown[] = [];
  const config = {
    internalServiceSecret: SECRET,
    impersonationTtlSeconds: 900,
    secret: 'unit-encryption-secret',
    tenantPrimaryDomain: options.configBase ?? '',
  } as any;
  const auth = {
    api: {
      getSession: async () => ({
        session: { userId: 'op-1', token: 'admin-session-token' },
        user: { id: 'op-1', platformRole: 'SUPERADMIN' },
      }),
      userHasPermission: async () => ({ success: true }),
    },
  } as any;
  // Drizzle chain mock: org -> owner member -> target user selects,
  // then the handoff insert (values recorded in `created`).
  const queue: unknown[][] = [
    [{ id: ORG_ID, slug: options.orgSlug ?? 'features-test-store' }],
    [{ userId: 'target-1', role: 'owner' }],
    [{ id: 'target-1', role: 'admin_employee', banned: false }],
    [{ id: 'handoff-1' }],
  ];
  const chain = (): Record<string, unknown> => {
    const rows = queue.shift() ?? [];
    const c: Record<string, unknown> = {
      from: () => c,
      where: () => c,
      orderBy: () => c,
      limit: () => c,
      values: (v: unknown) => (created.push(v), c),
      returning: () => c,
      then: (resolve: (r: unknown[]) => void) => resolve(rows),
    };
    return c;
  };
  const db = { select: chain, insert: chain, update: chain, delete: chain };
  const serviceTables = {
    authDb: { withDrizzle: async (fn: (d: unknown) => unknown) => fn(db) },
  } as any;
  const registry =
    options.registryBase === undefined
      ? null
      : ({
          getPrimaryBaseDomain: async () => options.registryBase,
        } as unknown as TenantRegistry);
  return { deps: { auth, serviceTables, config, registry }, created };
}

function issueRequest() {
  const headers = new Headers({
    'x-platform-service-token': SECRET,
    'x-request-id': 'req-unit-1',
  });
  return {
    body: { organizationId: ORG_ID },
    headers,
    ip: '127.0.0.1',
    peerAddress: '127.0.0.1',
    requestId: 'req-unit-1',
  };
}

test('handoff URL uses the LIVE registry base (staging) — never the bare env value', async () => {
  const { deps, created } = makeDeps({
    configBase: 'faah.net',
    registryBase: 'staging.faah.net',
  });

  const result = await handleImpersonationIssue(deps, issueRequest());

  assert.equal(result.status, 200);
  const url = String((result.json as any).url);
  assert.match(
    url,
    /^https:\/\/features-test-store\.staging\.faah\.net\/api\/better-auth\/impersonation\/consume\?token=[0-9a-f]{64}$/,
  );
  // The handoff row is still written exactly once.
  assert.equal(created.length, 1);
});

test('falls back to the env base when the registry has no domain config', async () => {
  const { deps } = makeDeps({ configBase: 'faah.net', registryBase: null });

  const result = await handleImpersonationIssue(deps, issueRequest());

  assert.equal(result.status, 200);
  assert.match(
    String((result.json as any).url),
    /^https:\/\/features-test-store\.faah\.net\//,
  );
});

test('refuses to issue an NXDOMAIN URL when no base domain is configured', async () => {
  const { deps, created } = makeDeps({ configBase: '', registryBase: null });

  const result = await handleImpersonationIssue(deps, issueRequest());

  assert.equal(result.status, 503);
  assert.equal(
    (result.json as any).error,
    'tenant_primary_domain_unconfigured',
  );
  // Fail closed: no handoff row is written for an unusable URL.
  assert.equal(created.length, 0);
});

test('a single-label or malformed base domain is rejected (never a dropped segment)', () => {
  assert.equal(isValidHandoffBaseDomain('staging.faah.net'), true);
  assert.equal(isValidHandoffBaseDomain('faah.net'), true);
  assert.equal(isValidHandoffBaseDomain('faah'), false);
  assert.equal(isValidHandoffBaseDomain(''), false);
  assert.equal(isValidHandoffBaseDomain('not a host'), false);
  assert.equal(isValidHandoffBaseDomain('.faah.net'), false);
});