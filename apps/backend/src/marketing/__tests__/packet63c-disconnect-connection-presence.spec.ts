import { attachSqlFake, withSqlWriteFallback } from './sql-fake';
import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { MarketingConnectionsService } from '../marketing-connections.service';
import {
  MarketingDisconnectConnectionPresenceDrizzleRepository,
  selectMarketingDisconnectConnectionPresence,
} from '../marketing-disconnect-connection-presence-drizzle.repository';

/**
 * Packet63-C unit: 'marketing.disconnect-connection-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * disconnect findFirst leg); enabled-but-unwired throws
 * on the probe; token ciphertext never a projection,
 * presence booleans in SQL only; probe converts while
 * revocation (explicit Prisma secret select, only when
 * actually revoking), token-wipe update, ad-account
 * deactivate and audit stay Prisma. Real-DB equivalence
 * + isolation + sentinel is the packet63c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-63C-CIPHERTEXT';
const REGISTRY = {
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
const ON = () => makeFlags(['marketing.disconnect-connection-presence']);
const OFF = () => makeFlags([]);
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
    repo: new MarketingDisconnectConnectionPresenceDrizzleRepository(
      database as never,
    ),
    database,
    calls,
    options,
    tenants,
  };
}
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
const SQL_ROW = {
  id: 'conn-1',
  status: 'connected',
  platformSlug: 'facebook',
  hasAccessToken: true,
  hasRefreshToken: true,
};
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);


describe('packet63-C disconnect-connection-presence selector', () => {
  it('flag OFF still selects SQL , even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectMarketingDisconnectConnectionPresence(repo, OFF()),
      ).not.toBeNull();
      expect(
        selectMarketingDisconnectConnectionPresence(repo, undefined),
      ).not.toBeNull();
    });
  });
  it('context-less throws (no Prisma fallback)', () => {
    const { repo } = makeRepo();
    expect(() => selectMarketingDisconnectConnectionPresence(repo, ON())).toThrow(/Tenant context/);
  });
  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectMarketingDisconnectConnectionPresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectMarketingDisconnectConnectionPresence(undefined, ON()),
      ).toThrow(/disconnect-connection-presence.*not wired/);
    });
  });
});

describe('packet63-C disconnect-connection-presence SQL shape', () => {
  it('probe: one read-only tx, tenant_id=$1, presence only', async () => {
    const { repo, calls, options, tenants } = makeRepo([[SQL_ROW]]);
    const row = await repo.findConnectionExistence(TENANT, 'conn-1');
    expect(row).toEqual(SQL_ROW);
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain(
      'FROM "MarketingConnection" c LEFT JOIN "MarketingPlatform" p ON p.id = c."platformId"',
    );
    expect(calls[0].sql).toContain(
      'WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1',
    );
    expect(calls[0].params).toEqual([TENANT, 'conn-1']);
    expectSecretNeverProjected(calls[0].sql);
  });
  it('no row = null; empty tokens = presence false, slug null kept', async () => {
    const { repo } = makeRepo([
      [],
      [
        {
          ...SQL_ROW,
          platformSlug: null,
          hasAccessToken: false,
          hasRefreshToken: false,
        },
      ],
    ]);
    await expect(
      repo.findConnectionExistence(TENANT, 'conn-missing'),
    ).resolves.toBeNull();
    const row = await repo.findConnectionExistence(TENANT, 'conn-1');
    expect(row?.platformSlug).toBeNull();
    expect(row?.hasAccessToken).toBe(false);
    expect(row?.hasRefreshToken).toBe(false);
  });
});

describe('packet63-C service parity', () => {
  function prismaWith(findFirst: jest.Mock) {
    return {
      marketingConnection: {
        findFirst,
        update: jest.fn(async ({ data }: any) => ({
          id: 'conn-1',
          platformId: 'plat-fb',
          status: data.status,
          accessTokenEnc: data.accessTokenEnc,
          refreshTokenEnc: data.refreshTokenEnc,
          tokenExpiry: data.tokenExpiry,
        })),
      },
      adAccount: { updateMany: jest.fn(async () => ({ count: 1 })) },
      marketingAuditLog: { create: jest.fn(async () => ({})) },
    };
  }
  function service(prisma: any, database: any, flags: any, oauthApps?: any) {
    return new MarketingConnectionsService( attachSqlFake(prisma) as never,
      {
        encrypt: (s: string) => `enc:${s}`,
        decrypt: (s: string) => s.replace(/^enc:/, ''),
      } as never,
      { ensureDefaults: async () => undefined } as never,
      { hasAdapter: () => true, getAdapter: () => ({}) } as never,
      oauthApps,
      { canUse: () => true } as never, withSqlWriteFallback(database, prisma) as never,
      flags);
  }
  const fullRow = () => ({
    id: 'conn-1',
    platformId: 'plat-fb',
    status: 'connected',
    accessTokenEnc: `enc:${SENTINEL}`,
    refreshTokenEnc: `enc:${SENTINEL}-R`,
    platform: { id: 'plat-fb', slug: 'facebook' },
  });

  it('flag OFF = SQL probe leg, wipe/audit unchanged', async () => {
    const findFirst = jest.fn(async () => fullRow());
    const prisma = prismaWith(findFirst);
    const { database, calls } = makeRepo();
    const out: any = await inTenant(() =>
      service(prisma, database, OFF()).disconnect('conn-1', 'user-1'),
    );
    expect(calls.length).toBeGreaterThan(0);
    expectSecretNeverProjected(calls[0].sql);
    expect(prisma.marketingConnection.update).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'conn-1' }),
      data: expect.objectContaining({
        status: 'disconnected',
        accessTokenEnc: '',
        refreshTokenEnc: null,
        tokenExpiry: null,
      }),
    });
    expect(prisma.marketingAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'connection.disconnect',
        entityType: 'connection',
        entityId: 'conn-1',
        actorId: 'user-1',
        metadata: { providerRevoked: false },
      }),
    });
    expect(out.status).toBe('disconnected');
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON no OAuth apps: probe SQL, zero Prisma findFirst, same result', async () => {
    const findFirst = jest.fn(async () => {
      return { id: 'conn-1', platformId: 'plat-fb', status: 'connected', accessTokenEnc: '', refreshTokenEnc: null, platform: { id: 'plat-fb', slug: 'facebook' } };
    });
    const prisma = prismaWith(findFirst);
    const { database, calls } = makeRepo([[SQL_ROW]]);
    const out: any = await inTenant(() =>
      service(prisma, database, ON()).disconnect('conn-1', 'user-1'),
    );
    expect(calls[0].params).toEqual([TENANT, 'conn-1']);
    expectSecretNeverProjected(calls[0].sql);
    expect(findFirst).not.toHaveBeenCalled();
    expect(prisma.marketingConnection.update).toHaveBeenCalledTimes(1);
    expect(prisma.adAccount.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ connectionId: 'conn-1' }),
      data: expect.objectContaining({ isActive: false }),
    });
    expect(out.status).toBe('disconnected');
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
    expect(JSON.stringify(out)).not.toContain('hasAccessToken');
  });

  it('flag ON provider unconfigured: secret leg never reached', async () => {
    const findFirst = jest.fn(async () => {
      return { id: 'conn-1', platformId: 'plat-fb', status: 'connected', accessTokenEnc: '', refreshTokenEnc: null, platform: { id: 'plat-fb', slug: 'facebook' } };
    });
    const prisma = prismaWith(findFirst);
    const { database } = makeRepo([[SQL_ROW]]);
    const oauthApps = {
      getApps: jest.fn(async () => ({
        facebook: { enabled: false, appId: '', appSecret: '' },
      })),
    };
    const out: any = await inTenant(() =>
      service(prisma, database, ON(), oauthApps).disconnect('conn-1'),
    );
    expect(oauthApps.getApps).toHaveBeenCalledTimes(1);
    expect(findFirst).not.toHaveBeenCalled();
    expect(out.status).toBe('disconnected');
    expect(
      prisma.marketingAuditLog.create.mock.calls[0][0].data.metadata,
    ).toEqual({ providerRevoked: false });
  });

  it('flag ON revoking: explicit SQL secret select only, revoked=true', async () => {
    const findFirst = jest.fn(async () => ({
      accessTokenEnc: `enc:${SENTINEL}`,
      refreshTokenEnc: `enc:${SENTINEL}-R`,
    }));
    const prisma = prismaWith(findFirst);
    const { database, calls } = makeRepo([[SQL_ROW]]);
    const oauthApps = {
      getApps: jest.fn(async () => ({
        facebook: { enabled: true, appId: 'app-1', appSecret: 'shh' },
      })),
    };
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
      text: async () => '{"success":true}',
    } as never);
    try {
      const out: any = await inTenant(() =>
        service(prisma, database, ON(), oauthApps).disconnect('conn-1'),
      );
      expectSecretNeverProjected(calls[0].sql);
      // Secret re-fetch is now an explicit SQL select of ciphertext only.
      expect(
        calls.some(
          (c) =>
            c.sql.includes('AS "accessTokenEnc"') &&
            c.sql.includes('AS "refreshTokenEnc"'),
        ),
      ).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(
        prisma.marketingAuditLog.create.mock.calls[0][0].data.metadata,
      ).toEqual({ providerRevoked: true });
      expect(JSON.stringify(out)).not.toContain(SENTINEL);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('flag ON missing connection = same NotFound, wipe/audit untouched', async () => {
    const findFirst = jest.fn(async () => {
      return { id: 'conn-1', platformId: 'plat-fb', status: 'connected', accessTokenEnc: '', refreshTokenEnc: null, platform: { id: 'plat-fb', slug: 'facebook' } };
    });
    const prisma = prismaWith(findFirst);
    const { database } = makeRepo([[]]);
    await expect(
      inTenant(() => service(prisma, database, ON()).disconnect('conn-x')),
    ).rejects.toThrow(NotFoundException);
    expect(findFirst).not.toHaveBeenCalled();
    expect(prisma.marketingConnection.update).not.toHaveBeenCalled();
    expect(prisma.adAccount.updateMany).not.toHaveBeenCalled();
    expect(prisma.marketingAuditLog.create).not.toHaveBeenCalled();
  });
});
