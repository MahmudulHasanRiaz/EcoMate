import { attachSqlFake, withSqlWriteFallback } from './sql-fake';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { MarketingConnectionsService } from '../marketing-connections.service';
import {
  MarketingRemoveConnectionPresenceDrizzleRepository,
  selectMarketingRemoveConnectionPresence,
} from '../marketing-remove-connection-presence-drizzle.repository';

/**
 * Packet58-C unit: 'marketing.remove-connection-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * remove findFirst leg); enabled-but-unwired throws on
 * the probe leg only (after the connection-secret
 * precedence check); token ciphertext never a
 * projection, presence booleans in SQL only; probe
 * converts while the Prisma delete/audit legs and the
 * disconnect delegation stay unchanged, a missing
 * connection still throws the same NotFound before any
 * of them, and 'marketing.connection-secret' whole-op
 * remove keeps precedence. Real-DB equivalence +
 * isolation + sentinel is the packet58c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-58C-CIPHERTEXT';
const REGISTRY = {
  // Precedence key checked before the probe on remove.
  'marketing.connection-secret': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'marketing.remove-connection-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // Packet63-C disconnect probe key (OFF in this harness;
  // disconnect delegation keeps its Prisma leg here).
  'marketing.disconnect-connection-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};

function makeFlags(closures: string[]) {
  return new ClosureFlagsService({
    env: (closures.length
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: closures.join(','),
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const ON = () => makeFlags(['marketing.remove-connection-presence']);
const OFF = () => makeFlags([]);

/** Fake withTenant: each query shifts the next queued row set. */
function makeRepo(queue: unknown[][] = []) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const options: unknown[] = [];
  const tenants: string[] = [];
  const database = {
    withTenant: async (
      tenantId: string,
      fn: (tx: {
        query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      tenants.push(tenantId);
      options.push(opts);
      return fn({
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          return queue.length > 0 ? queue.shift()! : [];
        },
      });
    },
  };
  return {
    repo: new MarketingRemoveConnectionPresenceDrizzleRepository(
      database as never,
    ),
    database,
    calls,
    options,
    tenants,
  };
}

/** Every token-column mention must be presence-only. */
function expectSecretNeverProjected(sql: string) {
  expect(sql).toContain('AS "hasAccessToken"');
  expect(sql).toContain('AS "hasRefreshToken"');
  expect(sql).not.toContain('AS "accessTokenEnc"');
  expect(sql).not.toContain('AS "refreshTokenEnc"');
  const stripped = sql
    .replace(
      /\(c\."accessTokenEnc" IS NOT NULL AND c\."accessTokenEnc" <> ''\) AS "hasAccessToken"/,
      'AS "hasAccessToken"',
    )
    .replace(
      /\(c\."refreshTokenEnc" IS NOT NULL AND c\."refreshTokenEnc" <> ''\) AS "hasRefreshToken"/,
      'AS "hasRefreshToken"',
    );
  expect(stripped).not.toContain('accessTokenEnc');
  expect(stripped).not.toContain('refreshTokenEnc');
}


describe('packet58-C remove-connection-presence selector', () => {
  it('flag OFF still selects SQL , even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectMarketingRemoveConnectionPresence(repo, OFF())).not.toBeNull();
      expect(
        selectMarketingRemoveConnectionPresence(repo, undefined),
      ).not.toBeNull();
    });
  });

  it('context-less throws (no Prisma fallback)', () => {
    const { repo } = makeRepo();
    expect(() => selectMarketingRemoveConnectionPresence(repo, ON())).toThrow(/Tenant context/);
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectMarketingRemoveConnectionPresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectMarketingRemoveConnectionPresence(undefined, ON()),
      ).toThrow(/remove-connection-presence.*not wired/);
    });
  });
});

describe('packet58-C remove-connection-presence SQL shape', () => {
  it('one read-only tx, tenant_id=$1, id+presence+count only', async () => {
    const { repo, calls, options, tenants } = makeRepo([
      [
        {
          id: 'conn-1',
          hasAccessToken: true,
          hasRefreshToken: false,
          adAccountCount: 0,
        },
      ],
    ]);
    const row = await repo.findConnectionExistence(TENANT, 'conn-1');
    expect(row).toEqual({
      id: 'conn-1',
      hasAccessToken: true,
      hasRefreshToken: false,
      adAccountCount: 0,
    });
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT c.id,');
    expect(calls[0].sql).toContain('FROM "MarketingConnection" c');
    expect(calls[0].sql).toContain('WHERE c.tenant_id = $1 AND c.id = $2');
    expect(calls[0].sql).toContain('AS "adAccountCount"');
    expect(calls[0].params).toEqual([TENANT, 'conn-1']);
    expectSecretNeverProjected(calls[0].sql);
  });

  it('missing connection = null; disconnected tokens = presence false', async () => {
    const { repo } = makeRepo([
      [],
      [
        {
          id: 'conn-1',
          hasAccessToken: false,
          hasRefreshToken: false,
          adAccountCount: 2,
        },
      ],
    ]);
    await expect(
      repo.findConnectionExistence(TENANT, 'conn-x'),
    ).resolves.toBeNull();
    await expect(
      repo.findConnectionExistence(TENANT, 'conn-1'),
    ).resolves.toEqual({
      id: 'conn-1',
      hasAccessToken: false,
      hasRefreshToken: false,
      adAccountCount: 2,
    });
  });
});

describe('packet58-C service parity', () => {
  function service(prisma: unknown, database: unknown, flags: unknown) {
    return new MarketingConnectionsService( attachSqlFake(prisma as never) as never,
      { encrypt: (s: string) => s, decrypt: (s: string) => s } as never,
      { ensureDefaults: async () => undefined } as never,
      { hasAdapter: () => true, getAdapter: () => ({}) } as never,
      undefined,
      { canUse: () => true } as never, withSqlWriteFallback(database, prisma as never) as never,
      flags as never);
  }
  const inTenant = <T>(fn: () => Promise<T>) =>
    runWithTenant({ tenantId: TENANT, slug: 't' }, fn);
  const probeRow = (adAccountCount: number) => [
    {
      id: 'conn-1',
      hasAccessToken: true,
      hasRefreshToken: true,
      adAccountCount,
    },
  ];

  it('flag OFF remove = SQL probe/delete/audit legs', async () => {
    const findFirst = jest.fn(async () => ({
      id: 'conn-1',
      accessTokenEnc: SENTINEL,
      refreshTokenEnc: SENTINEL,
      _count: { adAccounts: 0 },
    }));
    const del = jest.fn(async () => ({ id: 'conn-1' }));
    const auditCreate = jest.fn(async () => ({}));
    const { database, calls } = makeRepo();
    const svc = service(
      {
        marketingConnection: { findFirst, delete: del },
        marketingAuditLog: { create: auditCreate },
      },
      database,
      OFF(),
    );
    const out = await inTenant(() => svc.remove('conn-1', 'actor-1'));
    expect(del).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'conn-1' }),
    });
    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'connection.delete',
        entityType: 'connection',
        entityId: 'conn-1',
        actorId: 'actor-1',
      }),
    });
    expect(out).toEqual({ success: true, deleted: true, disconnected: false });
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0].sql).not.toContain('accessTokenEnc');
  });

  it('flag ON remove: probe SQL, Prisma connection read untouched, delete/audit unchanged', async () => {
    const findFirst = jest.fn(async () => {
      return { id: 'conn-1' };
    });
    const del = jest.fn(async () => ({ id: 'conn-1' }));
    const auditCreate = jest.fn(async () => ({}));
    const { database, calls } = makeRepo([probeRow(0)]);
    const svc = service(
      {
        marketingConnection: { findFirst, delete: del },
        marketingAuditLog: { create: auditCreate },
      },
      database,
      ON(),
    );
    const out = await inTenant(() => svc.remove('conn-1', 'actor-1'));
    expect(findFirst).not.toHaveBeenCalled();
    expect(calls[0].params).toEqual([TENANT, 'conn-1']);
    expect(calls[0].sql).not.toContain('accessTokenEnc');
    expect(del).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'conn-1' }),
    });
    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'connection.delete',
        entityType: 'connection',
        entityId: 'conn-1',
        actorId: 'actor-1',
      }),
    });
    expect(out).toEqual({ success: true, deleted: true, disconnected: false });
  });

  it('flag ON missing connection = same NotFound before delete/audit/disconnect', async () => {
    const del = jest.fn(async () => ({}));
    const auditCreate = jest.fn(async () => ({}));
    const { database, calls } = makeRepo([[]]);
    const svc = service(
      {
        marketingConnection: {
          findFirst: jest.fn(async () => null),
          delete: del,
        },
        marketingAuditLog: { create: auditCreate },
      },
      database,
      ON(),
    );
    await expect(inTenant(() => svc.remove('conn-x'))).rejects.toThrow(
      'Connection not found',
    );
    expect(calls).toHaveLength(1);
    expect(del).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('flag OFF missing connection = same NotFound via SQL probe', async () => {
    const findFirst = jest.fn(async () => null);
    const del = jest.fn(async () => ({}));
    const { database, calls } = makeRepo();
    const svc = service(
      {
        marketingConnection: { findFirst, delete: del },
        marketingAuditLog: { create: jest.fn(async () => ({})) },
      },
      database,
      OFF(),
    );
    await expect(inTenant(() => svc.remove('conn-x'))).rejects.toThrow(
      'Connection not found',
    );
    expect(calls).toHaveLength(1);
    expect(del).not.toHaveBeenCalled();
  });

  it('flag ON has-activity: probe count delegates to SQL disconnect', async () => {
    // disconnect() leg: findFirst include platform, token wipe
    // update, adAccount updateMany, audit, sanitize.
    const findFirst = jest.fn(async () => ({
      id: 'conn-1',
      accessTokenEnc: SENTINEL,
      refreshTokenEnc: SENTINEL,
      platform: { slug: 'facebook' },
    }));
    const update = jest.fn(async () => ({
      id: 'conn-1',
      status: 'disconnected',
      accessTokenEnc: '',
      refreshTokenEnc: null,
    }));
    const del = jest.fn(async () => ({}));
    const updateMany = jest.fn(async () => ({ count: 2 }));
    const auditCreate = jest.fn(async () => ({}));
    const { database, calls } = makeRepo([probeRow(2)]);
    const svc = service(
      {
        marketingConnection: { findFirst, update, delete: del },
        adAccount: { updateMany },
        marketingAuditLog: { create: auditCreate },
      },
      database,
      ON(),
    );
    const out: any = await inTenant(() => svc.remove('conn-1', 'actor-1'));
    expect(calls.length).toBeGreaterThan(1);
    expect(calls[0].sql).not.toContain('accessTokenEnc');
    expect(update).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'conn-1' }),
      data: expect.objectContaining({
        status: 'disconnected',
        accessTokenEnc: '',
        refreshTokenEnc: null,
        tokenExpiry: null,
      }),
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ connectionId: 'conn-1' }),
      data: expect.objectContaining({ isActive: false }),
    });
    expect(del).not.toHaveBeenCalled();
    expect(out.success).toBe(true);
    expect(out.deleted).toBe(false);
    expect(out.disconnected).toBe(true);
    expect(out.connection).toEqual(expect.objectContaining({ id: 'conn-1', status: 'disconnected' }));
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('connection-secret precedence: whole-op remove wins, presence probe never consulted', async () => {
    const del = jest.fn(async () => ({}));
    // connection-secret removeConnection: probe (count 0) ->
    // delete -> audit, all SQL on the same fake withTenant.
    const { database, calls } = makeRepo([
      [{ id: 'conn-1', adAccountCount: 0 }],
      [{ id: 'conn-1' }],
      [],
    ]);
    const svc = service(
      {
        marketingConnection: {
          findFirst: jest.fn(async () => null),
          delete: del,
        },
        marketingAuditLog: { create: jest.fn(async () => ({})) },
      },
      database,
      makeFlags([
        'marketing.connection-secret',
        'marketing.remove-connection-presence',
      ]),
    );
    const out = await inTenant(() => svc.remove('conn-1', 'actor-1'));
    expect(out).toEqual({ success: true, deleted: true, disconnected: false });
    expect(del).not.toHaveBeenCalled();
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.sql).not.toContain('hasAccessToken');
      expect(call.sql).not.toContain('accessTokenEnc');
    }
  });
});
