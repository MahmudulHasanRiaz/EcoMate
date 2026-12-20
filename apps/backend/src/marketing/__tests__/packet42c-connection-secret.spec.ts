import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  MarketingConnectionSecretDrizzleRepository,
  marketingDrizzleConnectionSecret,
} from '../marketing-connection-secret-drizzle.repository';

/**
 * Packet42-C unit: 'marketing.connection-secret' selection + SQL
 * shape. Flag OFF / context-less = Prisma (selector null);
 * enabled-but-unwired throws; token columns are write-only —
 * no SELECT/RETURNING names them, ciphertext travels only as a
 * bound parameter, sentinel appears in no result/query text.
 * Real-DB equivalence + isolation is the packet42c golden spec.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-CIPHERTEXT-42c';
const D = new Date('2026-12-01T10:00:00.000Z');
const REGISTRY = {
  'marketing.connection-secret': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const connRow = {
  tenantId: TENANT,
  id: 'conn-1',
  platformId: 'plat-1',
  providerUserId: 'user-1',
  providerBusinessId: null,
  tokenType: null,
  tokenExpiry: null,
  status: 'connected',
  lastSyncAt: null,
  lastError: null,
  createdAt: D,
  updatedAt: D,
  platformRowId: 'plat-1',
  platformName: 'Facebook',
  platformSlug: 'facebook',
  platformStatus: 'active',
  platformCreatedAt: D,
};

function makeFlags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'marketing.connection-secret',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function makeRepo(responder: (sql: string) => unknown[]) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const db = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: { query: (s: string, p?: unknown[]) => Promise<unknown[]> }) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string, params: unknown[] = []) => {
          queries.push({ sql, params });
          return responder(sql);
        },
      }),
  };
  return {
    repo: new MarketingConnectionSecretDrizzleRepository(db as never),
    queries,
  };
}

function expectSecretFree(queries: { sql: string }[], result: unknown) {
  for (const { sql } of queries) {
    expect(sql).not.toContain(SENTINEL);
    const selected = sql.split(/RETURNING|FROM/i)[0];
    if (/^\s*SELECT/i.test(sql)) {
      expect(sql).not.toMatch(/accessTokenEnc|refreshTokenEnc/);
    }
    if (/RETURNING/i.test(sql)) {
      expect(sql.split(/RETURNING/i)[1]).not.toMatch(
        /accessTokenEnc|refreshTokenEnc/,
      );
    }
    void selected;
  }
  expect(JSON.stringify(result)).not.toContain(SENTINEL);
  expect(JSON.stringify(result)).not.toMatch(/accessTokenEnc|refreshTokenEnc/);
}

describe('packet42-C marketing.connection-secret selection', () => {
  it('context-less throws (no Prisma fallback)', () => {
    const { repo } = makeRepo(() => []);
    // Flag OFF still selects SQL (unconditional); context-less throws.
    expect(
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        marketingDrizzleConnectionSecret(makeFlags(false), repo),
      ),
    ).not.toBeNull();
    expect(() => marketingDrizzleConnectionSecret(makeFlags(true), repo)).toThrow(/Tenant context/);
    expect(() => marketingDrizzleConnectionSecret(undefined, repo)).toThrow(/Tenant context/);
  });

  it('enabled but unwired throws instead of falling back', () => {
    expect(() =>
      runWithTenant({ tenantId: TENANT, slug: 't' }, () =>
        marketingDrizzleConnectionSecret(makeFlags(true), undefined),
      ),
    ).toThrow(/not wired/);
  });
});

describe('packet42-C marketing.connection-secret SQL shape', () => {
  it('create: tenant $1, ciphertext param-only, sanitized shape + _count', async () => {
    const { repo, queries } = makeRepo((sql) =>
      sql.includes('INSERT INTO "MarketingConnection"')
        ? [connRow]
        : sql.includes('FROM "MarketingPlatform"')
          ? [connRow]
          : [],
    );
    const result = await repo.createConnection(TENANT, {
      platformId: 'plat-1',
      providerSlug: 'facebook',
      providerUserId: 'user-1',
      accessTokenEnc: SENTINEL,
      refreshTokenEnc: null,
      tokenExpiry: null,
      actorId: 'actor-1',
    });
    expect(queries[0].params[0]).toBe(TENANT);
    expect(queries[0].params).toContain(SENTINEL);
    expect(queries[2].params).toContain('connection.create');
    expect(result).toMatchObject({
      id: 'conn-1',
      status: 'connected',
      platform: { slug: 'facebook' },
      _count: { adAccounts: 0 },
    });
    expectSecretFree(queries, result);
  });

  it('update: present-key SET only, tenant-scoped, audit in same tx', async () => {
    const { repo, queries } = makeRepo((sql) =>
      sql.startsWith('UPDATE') ? [connRow] : [],
    );
    const result = await repo.updateConnection(
      TENANT,
      'conn-1',
      { accessTokenEnc: SENTINEL },
      'actor-1',
    );
    expect(queries[0].sql).toContain('c.tenant_id = $1');
    expect(queries[0].sql).toContain('"accessTokenEnc" = $3');
    expect(queries[0].sql).not.toContain('providerUserId" =');
    expect(queries[0].params).toEqual([TENANT, 'conn-1', SENTINEL]);
    expect(queries).toHaveLength(2);
    expectSecretFree(queries, result);
  });

  it('update of vanished row is P2025', async () => {
    const { repo } = makeRepo(() => []);
    await expect(
      repo.updateConnection(TENANT, 'gone', { providerUserId: 'x' }),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('remove: missing / has-activity / deleted outcomes, guarded delete', async () => {
    const missing = makeRepo(() => []);
    await expect(
      missing.repo.removeConnection(TENANT, 'gone'),
    ).resolves.toEqual({ outcome: 'missing' });

    const busy = makeRepo(() => [{ id: 'conn-1', adAccountCount: 2 }]);
    await expect(busy.repo.removeConnection(TENANT, 'conn-1')).resolves.toEqual(
      { outcome: 'has-activity' },
    );
    expect(busy.queries).toHaveLength(1);

    const free = makeRepo((sql) =>
      sql.startsWith('DELETE') ? [{ id: 'conn-1' }] : sql.includes('COUNT') ? [{ id: 'conn-1', adAccountCount: 0 }] : [],
    );
    await expect(free.repo.removeConnection(TENANT, 'conn-1')).resolves.toEqual(
      { outcome: 'deleted' },
    );
    const del = free.queries.find((q) => q.sql.startsWith('DELETE'));
    expect(del?.sql).toContain('c.tenant_id = $1');
    expect(del?.sql).toContain('NOT EXISTS');
    expectSecretFree(free.queries, { outcome: 'deleted' });
  });

  it('probe selects no secret column', async () => {
    const { repo, queries } = makeRepo(() => [
      { id: 'conn-1', platformSlug: 'facebook' },
    ]);
    await expect(repo.probeConnection(TENANT, 'conn-1')).resolves.toEqual({
      id: 'conn-1',
      platformSlug: 'facebook',
    });
    expect(queries[0].sql).toContain('c.tenant_id = $1');
    expectSecretFree(queries, null);
  });
});
