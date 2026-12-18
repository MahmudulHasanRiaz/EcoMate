import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { parseInboxChannelApps } from '../channel-apps.client';
import { InboxChannelsService } from '../inbox-channels.service';
import {
  InboxConnectIntentPresenceDrizzleRepository,
  selectInboxConnectIntentPresence,
} from '../inbox-connect-intent-presence-drizzle.repository';

/**
 * Packet61-C unit: 'inbox.connect-intent-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * connectIntent findMany leg); enabled-but-unwired
 * throws on the probe; stored token ciphertext never a
 * projection, presence booleans in SQL only; probe
 * converts while channel/feature/entity asserts, apps
 * config and OAuth legs stay on their existing legs.
 * Real-DB equivalence + isolation + sentinel is the
 * packet61c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-61C-SECRET';
const REGISTRY = {
  'inbox.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'inbox.connect-intent-presence': {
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
const ON = () => makeFlags(['inbox.connect-intent-presence']);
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
    repo: new InboxConnectIntentPresenceDrizzleRepository(database as never),
    database,
    calls,
    options,
    tenants,
  };
}

/** Every token mention must be presence-only. */
function expectSecretsNeverProjected(sql: string) {
  expect(sql).toContain('AS "hasAccessToken"');
  expect(sql).toContain('AS "hasRefreshToken"');
  expect(sql).not.toContain('AS "accessTokenEnc"');
  expect(sql).not.toContain('AS "refreshTokenEnc"');
  const stripped = sql
    .replace(
      /\(c\."accessTokenEnc" IS NOT NULL AND c\."accessTokenEnc" <> ''\)/g,
      '',
    )
    .replace(
      /\(c\."refreshTokenEnc" IS NOT NULL AND c\."refreshTokenEnc" <> ''\)/g,
      '',
    );
  expect(stripped).not.toContain('accessTokenEnc');
  expect(stripped).not.toContain('refreshTokenEnc');
  expect(stripped).not.toContain('credentialRef');
  expect(stripped).not.toContain('scopes');
}

const ENTITY = {
  id: 'ent-1',
  name: 'Page One',
  platform: 'facebook',
  username: null,
  phone: null,
  link: null,
  isActive: true,
  logoUrl: 'https://x/logo.png',
};
const SQL_ROW = {
  id: 'conn-1',
  channel: 'MESSENGER',
  status: 'CONNECTED',
  externalAccountId: '222',
  displayName: 'Page One',
  salesChannelEntityId: 'ent-1',
  metadata: { profilePictureUrl: 'https://x/y.png' },
  lastError: null,
  connectedAt: new Date('2026-11-30T10:00:00.000Z'),
  hasAccessToken: true,
  hasRefreshToken: false,
  entity__id: ENTITY.id,
  entity__name: ENTITY.name,
  entity__platform: ENTITY.platform,
  entity__username: null,
  entity__phone: null,
  entity__link: null,
  entity__isActive: true,
  entity__logoUrl: ENTITY.logoUrl,
};

describe('packet61-C connect-intent-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectInboxConnectIntentPresence(repo, OFF())).toBeNull();
      expect(selectInboxConnectIntentPresence(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectInboxConnectIntentPresence(repo, ON())).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectInboxConnectIntentPresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() => selectInboxConnectIntentPresence(undefined, ON())).toThrow(
        /connect-intent-presence.*not wired/,
      );
    });
  });
});

describe('packet61-C connect-intent-presence SQL shape', () => {
  it('one read-only tx, tenant_id=$1, channelView fields+presence only', async () => {
    const { repo, calls, options, tenants } = makeRepo([[SQL_ROW]]);
    const rows = await repo.findChannelConnections(TENANT, 'MESSENGER');
    expect(rows).toEqual([
      {
        id: 'conn-1',
        channel: 'MESSENGER',
        status: 'CONNECTED',
        externalAccountId: '222',
        displayName: 'Page One',
        salesChannelEntityId: 'ent-1',
        metadata: { profilePictureUrl: 'https://x/y.png' },
        lastError: null,
        connectedAt: new Date('2026-11-30T10:00:00.000Z'),
        hasAccessToken: true,
        hasRefreshToken: false,
        salesChannelEntity: ENTITY,
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT c.id, c.channel, c.status,');
    expect(calls[0].sql).toContain('FROM "InboxChannelConnection" c');
    expect(calls[0].sql).toContain(
      'LEFT JOIN "SalesChannelEntity" e ON e.id = c."salesChannelEntityId" AND e.tenant_id = $1',
    );
    expect(calls[0].sql).toContain(
      'WHERE c.tenant_id = $1 AND c.channel = $2',
    );
    expect(calls[0].sql).toContain('ORDER BY c."createdAt" ASC, c.id ASC');
    expect(calls[0].params).toEqual([TENANT, 'MESSENGER']);
    expectSecretsNeverProjected(calls[0].sql);
  });

  it('no accounts = []; empty tokens + no entity = presence false, entity null', async () => {
    const { repo } = makeRepo([
      [],
      [
        {
          ...SQL_ROW,
          id: 'conn-2',
          status: 'DISCONNECTED',
          salesChannelEntityId: null,
          metadata: null,
          connectedAt: null,
          hasAccessToken: false,
          hasRefreshToken: false,
          entity__id: null,
          entity__name: null,
          entity__platform: null,
          entity__isActive: null,
          entity__logoUrl: null,
        },
      ],
    ]);
    await expect(
      repo.findChannelConnections(TENANT, 'INSTAGRAM'),
    ).resolves.toEqual([]);
    const rows = await repo.findChannelConnections(TENANT, 'MESSENGER');
    expect(rows[0].hasAccessToken).toBe(false);
    expect(rows[0].hasRefreshToken).toBe(false);
    expect(rows[0].salesChannelEntity).toBeNull();
    expect(rows[0].connectedAt).toBeNull();
  });
});

describe('packet61-C service parity', () => {
  function service(prisma: unknown, database: unknown, flags: unknown) {
    return new InboxChannelsService(
      prisma as never,
      { getApps: async () => parseInboxChannelApps(null) } as never,
      {} as never,
      { publish: jest.fn() } as never,
      { canUse: () => true } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      database as never,
      flags as never,
    );
  }
  const inTenant = <T>(fn: () => Promise<T>) =>
    runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

  it('flag OFF = exact Prisma findMany leg, sentinel absent from view', async () => {
    const findMany = jest.fn(async () => [
      {
        id: 'conn-1',
        channel: 'MESSENGER',
        status: 'CONNECTED',
        externalAccountId: '222',
        displayName: 'Page One',
        salesChannelEntityId: 'ent-1',
        metadata: null,
        lastError: null,
        connectedAt: new Date('2026-11-30T10:00:00.000Z'),
        accessTokenEnc: `enc:${SENTINEL}`,
        refreshTokenEnc: `enc:${SENTINEL}-R`,
        salesChannelEntity: ENTITY,
      },
    ]);
    const { database, calls } = makeRepo();
    const svc = service(
      { inboxChannelConnection: { findMany } },
      database,
      OFF(),
    );
    const out: any = await inTenant(() => svc.connectIntent('MESSENGER'));
    expect(findMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT, channel: 'MESSENGER' },
      orderBy: { createdAt: 'asc' },
      include: {
        salesChannelEntity: {
          select: {
            id: true, name: true, platform: true, username: true,
            phone: true, link: true, isActive: true, logoUrl: true,
          },
        },
      },
    });
    expect(out.oauthConfigured).toBe(false);
    expect(out.connectUrl).toBeNull();
    expect(out.connectedCount).toBe(1);
    expect(out.accounts).toHaveLength(1);
    expect(out.accounts[0].connectionId).toBe('conn-1');
    expect(out.accounts[0].salesChannelEntity).toEqual(ENTITY);
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON: probe SQL, Prisma findMany untouched, same view', async () => {
    const findMany = jest.fn(async () => {
      throw new Error('Prisma probe must not run when flag ON');
    });
    const { database, calls } = makeRepo([[SQL_ROW]]);
    const svc = service(
      { inboxChannelConnection: { findMany } },
      database,
      ON(),
    );
    const out: any = await inTenant(() => svc.connectIntent('MESSENGER'));
    expect(calls).toHaveLength(1);
    expectSecretsNeverProjected(calls[0].sql);
    expect(findMany).not.toHaveBeenCalled();
    expect(out.oauthConfigured).toBe(false);
    expect(out.connectUrl).toBeNull();
    expect(out.connectedCount).toBe(1);
    expect(out.accounts[0].connectionId).toBe('conn-1');
    expect(out.accounts[0].profilePictureUrl).toBe('https://x/y.png');
    expect(out.accounts[0].salesChannelEntity).toEqual(ENTITY);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
    expect(JSON.stringify(out)).not.toContain('hasAccessToken');
  });

  it('flag ON no accounts = NOT_CONFIGURED view, Prisma untouched', async () => {
    const { database, calls } = makeRepo([[]]);
    const boom = new Proxy(
      {},
      {
        get: () => {
          throw new Error('Prisma must not be touched on the probe leg');
        },
      },
    );
    const svc = service(boom, database, ON());
    const out: any = await inTenant(() => svc.connectIntent('INSTAGRAM'));
    expect(calls).toHaveLength(1);
    expect(out.status).toBe('NOT_CONFIGURED');
    expect(out.accounts).toEqual([]);
    expect(out.connectedCount).toBe(0);
    expect(out.connectUrl).toBeNull();
  });
});
