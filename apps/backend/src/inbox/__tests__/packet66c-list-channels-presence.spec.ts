import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { parseInboxChannelApps } from '../channel-apps.client';
import { InboxChannelsService } from '../inbox-channels.service';
import {
  InboxListChannelsPresenceDrizzleRepository,
  selectInboxListChannelsPresence,
} from '../inbox-list-channels-presence-drizzle.repository';

/**
 * Packet66-C unit: 'inbox.list-channels-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact
 * pre-packet listChannels findMany leg); enabled-but-
 * unwired throws on the list leg; stored token
 * ciphertext never a projection on the view leg,
 * presence booleans in SQL only; heal/backfill
 * secret-use legs stay Prisma, re-fetching ciphertext
 * only for presence-eligible rows. Real-DB
 * equivalence + isolation + sentinel is the
 * packet66c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-66C-SECRET';
const REGISTRY = Object.fromEntries(
  ['inbox.reads', 'inbox.list-channels-presence'].map((key) => [
    key,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);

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
const ON = () => makeFlags(['inbox.list-channels-presence']);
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
    repo: new InboxListChannelsPresenceDrizzleRepository(database as never),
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
const FRESH_PICTURE = {
  profilePictureUrl: 'https://x/y.png',
  profilePictureFetchedAt: new Date().toISOString(),
};
const SQL_ROW = {
  id: 'conn-1',
  channel: 'MESSENGER',
  status: 'CONNECTED',
  externalAccountId: '222',
  displayName: 'Page One',
  salesChannelEntityId: 'ent-1',
  metadata: FRESH_PICTURE,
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

describe('packet66-C list-channels-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectInboxListChannelsPresence(repo, OFF())).toBeNull();
      expect(selectInboxListChannelsPresence(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectInboxListChannelsPresence(repo, ON())).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectInboxListChannelsPresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() => selectInboxListChannelsPresence(undefined, ON())).toThrow(
        /list-channels-presence.*not wired/,
      );
    });
  });
});

describe('packet66-C list-channels-presence SQL shape', () => {
  it('one read-only tx, tenant_id=$1, channelView fields+presence only', async () => {
    const { repo, calls, options, tenants } = makeRepo([[SQL_ROW]]);
    const rows = await repo.findChannelConnections(TENANT);
    expect(rows).toEqual([
      {
        id: 'conn-1',
        channel: 'MESSENGER',
        status: 'CONNECTED',
        externalAccountId: '222',
        displayName: 'Page One',
        salesChannelEntityId: 'ent-1',
        metadata: FRESH_PICTURE,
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
    expect(calls[0].sql).toContain('WHERE c.tenant_id = $1');
    expect(calls[0].sql).toContain(
      'ORDER BY c.channel ASC, c."createdAt" ASC, c.id ASC',
    );
    expect(calls[0].params).toEqual([TENANT]);
    expectSecretsNeverProjected(calls[0].sql);
  });

  it('no connections = []; empty tokens + no entity = presence false, entity null', async () => {
    const { repo } = makeRepo([
      [],
      [
        {
          ...SQL_ROW,
          id: 'conn-2',
          channel: 'WHATSAPP',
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
    await expect(repo.findChannelConnections(TENANT)).resolves.toEqual([]);
    const rows = await repo.findChannelConnections(TENANT);
    expect(rows[0].hasAccessToken).toBe(false);
    expect(rows[0].hasRefreshToken).toBe(false);
    expect(rows[0].salesChannelEntity).toBeNull();
    expect(rows[0].connectedAt).toBeNull();
  });
});

describe('packet66-C service parity (listChannels)', () => {
  function service(
    prisma: unknown,
    database: unknown,
    flags: unknown,
    profilePictures?: unknown,
  ) {
    const svc = new InboxChannelsService(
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
      profilePictures as never,
      database as never,
      flags as never,
    );
    const heal = jest
      .spyOn(svc, 'healMetaWebhookSubscriptions')
      .mockResolvedValue(0);
    return { svc, heal };
  }
  const inTenant = <T>(fn: () => Promise<T>) =>
    runWithTenant({ tenantId: TENANT, slug: 't' }, fn);
  const prismaRow = {
    id: 'conn-1',
    channel: 'MESSENGER',
    status: 'CONNECTED',
    externalAccountId: '222',
    displayName: 'Page One',
    salesChannelEntityId: 'ent-1',
    metadata: FRESH_PICTURE,
    lastError: null,
    connectedAt: new Date('2026-11-30T10:00:00.000Z'),
    accessTokenEnc: `enc:${SENTINEL}`,
    refreshTokenEnc: `enc:${SENTINEL}-R`,
    salesChannelEntity: { ...ENTITY },
  };

  it('flag OFF = exact Prisma findMany leg, heal gets full rows, sentinel absent from views', async () => {
    const findMany = jest.fn(async (args: any) =>
      args?.where?.channel === 'WEBSITE' ? [] : [prismaRow],
    );
    const findFirst = jest.fn(async () => null);
    const { database, calls } = makeRepo();
    const { svc, heal } = service(
      { inboxChannelConnection: { findMany, findFirst } },
      database,
      OFF(),
    );
    const views: any[] = await inTenant(() => svc.listChannels());
    expect(findMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT },
      orderBy: [{ channel: 'asc' }, { createdAt: 'asc' }],
      include: {
        salesChannelEntity: {
          select: {
            id: true, name: true, platform: true, username: true,
            phone: true, link: true, isActive: true, logoUrl: true,
          },
        },
      },
    });
    expect(heal).toHaveBeenCalledTimes(1);
    expect(heal.mock.calls[0][1]).toEqual([prismaRow]);
    expect(calls).toHaveLength(0);
    const messenger = views.find((v) => v.channel === 'MESSENGER');
    expect(messenger).toMatchObject({
      status: 'CONNECTED',
      isConnected: true,
      connectionId: 'conn-1',
      profilePictureUrl: 'https://x/y.png',
    });
    expect(JSON.stringify(views)).not.toContain(SENTINEL);
  });

  it('flag ON: presence SQL views; heal secret leg re-fetches only candidates via Prisma select', async () => {
    const secretRow = {
      id: 'conn-1',
      channel: 'MESSENGER',
      status: 'CONNECTED',
      externalAccountId: '222',
      accessTokenEnc: `enc:${SENTINEL}`,
      lastError: null,
    };
    const findMany = jest.fn(async () => [secretRow]);
    const findFirst = jest.fn(async () => null);
    const { database, calls } = makeRepo([[SQL_ROW]]);
    const { svc, heal } = service(
      { inboxChannelConnection: { findMany, findFirst } },
      database,
      ON(),
    );
    const views: any[] = await inTenant(() => svc.listChannels());
    // Heal chain is fire-and-forget; let it settle.
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(1);
    expectSecretsNeverProjected(calls[0].sql);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT, id: { in: ['conn-1'] } },
      orderBy: [{ channel: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        channel: true,
        status: true,
        externalAccountId: true,
        accessTokenEnc: true,
        lastError: true,
      },
    });
    expect(heal).toHaveBeenCalledTimes(1);
    expect(heal.mock.calls[0][1]).toEqual([secretRow]);
    const messenger = views.find((v) => v.channel === 'MESSENGER');
    expect(messenger).toMatchObject({
      status: 'CONNECTED',
      isConnected: true,
      connectionId: 'conn-1',
      profilePictureUrl: 'https://x/y.png',
    });
    expect(JSON.stringify(views)).not.toContain(SENTINEL);
    expect(JSON.stringify(views)).not.toContain('hasAccessToken');
  });

  it('flag ON no heal/backfill candidates = zero Prisma connection queries', async () => {
    const findMany = jest.fn(async () => {
      throw new Error('Prisma must not run with no candidates');
    });
    const findFirst = jest.fn(async () => null);
    const disconnected = {
      ...SQL_ROW,
      status: 'DISCONNECTED',
      hasAccessToken: false,
    };
    const { database, calls } = makeRepo([[disconnected]]);
    const backfill = jest.fn(async () => new Map());
    const { svc, heal } = service(
      { inboxChannelConnection: { findMany, findFirst } },
      database,
      ON(),
      { backfill },
    );
    const views: any[] = await inTenant(() => svc.listChannels());
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(1);
    expect(findMany).not.toHaveBeenCalled();
    expect(heal).not.toHaveBeenCalled();
    expect(backfill).not.toHaveBeenCalled();
    expect(
      views.find((v) => v.channel === 'MESSENGER'),
    ).toMatchObject({ status: 'DISCONNECTED', isConnected: false });
    expect(JSON.stringify(views)).not.toContain(SENTINEL);
  });

  it('flag ON picture-due row: backfill secret leg re-fetches only due rows, picture lands in view', async () => {
    const dueRow = { ...SQL_ROW, metadata: null };
    const secretRow = {
      id: 'conn-1',
      channel: 'MESSENGER',
      status: 'CONNECTED',
      externalAccountId: '222',
      accessTokenEnc: `enc:${SENTINEL}`,
      salesChannelEntityId: 'ent-1',
      metadata: null,
    };
    const findMany = jest.fn(async (args: any) =>
      args?.select?.salesChannelEntityId ? [secretRow] : [secretRow],
    );
    const findFirst = jest.fn(async () => null);
    const { database } = makeRepo([[dueRow]]);
    const backfill = jest.fn(
      async () => new Map([['conn-1', 'https://x/new.png']]),
    );
    const { svc } = service(
      { inboxChannelConnection: { findMany, findFirst } },
      database,
      ON(),
      { backfill },
    );
    const views: any[] = await inTenant(() => svc.listChannels());
    const backfillCall = findMany.mock.calls.find(
      (c: any[]) => c[0]?.select?.salesChannelEntityId,
    );
    expect(backfillCall?.[0]).toEqual({
      where: { tenantId: TENANT, id: { in: ['conn-1'] } },
      orderBy: [{ channel: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        channel: true,
        status: true,
        externalAccountId: true,
        accessTokenEnc: true,
        salesChannelEntityId: true,
        metadata: true,
      },
    });
    expect(backfill).toHaveBeenCalledTimes(1);
    expect(backfill.mock.calls[0][0]).toEqual([secretRow]);
    expect(
      views.find((v) => v.channel === 'MESSENGER')?.profilePictureUrl,
    ).toBe('https://x/new.png');
    expect(JSON.stringify(views)).not.toContain(SENTINEL);
  });

  it('flag ON fresh picture = backfill leg not fetched (heal candidate still is)', async () => {
    const findMany = jest.fn(async () => [
      {
        id: 'conn-1',
        channel: 'MESSENGER',
        status: 'CONNECTED',
        externalAccountId: '222',
        accessTokenEnc: `enc:${SENTINEL}`,
        lastError: null,
      },
    ]);
    const findFirst = jest.fn(async () => null);
    const { database } = makeRepo([[SQL_ROW]]);
    const backfill = jest.fn(async () => new Map());
    const { svc } = service(
      { inboxChannelConnection: { findMany, findFirst } },
      database,
      ON(),
      { backfill },
    );
    await inTenant(() => svc.listChannels());
    expect(backfill).not.toHaveBeenCalled();
    // Only the heal candidate fetch ran.
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].select).not.toHaveProperty(
      'salesChannelEntityId',
    );
  });
});
