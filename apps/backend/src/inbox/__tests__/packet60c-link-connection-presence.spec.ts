import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { InboxChannelsService } from '../inbox-channels.service';
import {
  InboxLinkConnectionPresenceDrizzleRepository,
  selectInboxLinkConnectionPresence,
} from '../inbox-link-connection-presence-drizzle.repository';

/**
 * Packet60-C unit: 'inbox.link-connection-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * linkConnectionEntity probe leg); enabled-but-unwired
 * throws on the probe; stored token ciphertext never a
 * projection, presence booleans in SQL only; probe
 * converts while entity assert / clash / update / audit
 * stay on their existing legs. Real-DB equivalence +
 * isolation + sentinel is the packet60c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-60C-SECRET';
const REGISTRY = {
  // audit leg checks 'inbox.writes' (stays OFF here).
  'inbox.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'inbox.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'inbox.residue-ops': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'inbox.link-connection-presence': {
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
const ON = () => makeFlags(['inbox.link-connection-presence']);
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
    repo: new InboxLinkConnectionPresenceDrizzleRepository(database as never),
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
}

describe('packet60-C link-connection-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectInboxLinkConnectionPresence(repo, OFF())).toBeNull();
      expect(selectInboxLinkConnectionPresence(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectInboxLinkConnectionPresence(repo, ON())).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectInboxLinkConnectionPresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() => selectInboxLinkConnectionPresence(undefined, ON())).toThrow(
        /link-connection-presence.*not wired/,
      );
    });
  });
});

describe('packet60-C link-connection-presence SQL shape', () => {
  it('one read-only tx, tenant_id=$1, id/channel/status/metadata+presence only', async () => {
    const { repo, calls, options, tenants } = makeRepo([
      [
        {
          id: 'conn-1',
          channel: 'MESSENGER',
          status: 'CONNECTED',
          metadata: { profilePictureUrl: 'https://x/y.png' },
          hasAccessToken: true,
          hasRefreshToken: false,
        },
      ],
    ]);
    const row = await repo.findConnectionExistence(TENANT, 'conn-1');
    expect(row).toEqual({
      id: 'conn-1',
      channel: 'MESSENGER',
      status: 'CONNECTED',
      metadata: { profilePictureUrl: 'https://x/y.png' },
      hasAccessToken: true,
      hasRefreshToken: false,
    });
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT c.id, c.channel, c.status,');
    expect(calls[0].sql).toContain('FROM "InboxChannelConnection" c');
    expect(calls[0].sql).toContain('WHERE c.tenant_id = $1 AND c.id = $2');
    expect(calls[0].params).toEqual([TENANT, 'conn-1']);
    expectSecretsNeverProjected(calls[0].sql);
  });

  it('missing connection = null; empty tokens = presence false', async () => {
    const { repo } = makeRepo([
      [],
      [
        {
          id: 'conn-2',
          channel: 'WHATSAPP',
          status: 'DISCONNECTED',
          metadata: null,
          hasAccessToken: false,
          hasRefreshToken: false,
        },
      ],
    ]);
    await expect(
      repo.findConnectionExistence(TENANT, 'nope'),
    ).resolves.toBeNull();
    await expect(
      repo.findConnectionExistence(TENANT, 'conn-2'),
    ).resolves.toEqual({
      id: 'conn-2',
      channel: 'WHATSAPP',
      status: 'DISCONNECTED',
      metadata: null,
      hasAccessToken: false,
      hasRefreshToken: false,
    });
  });
});

describe('packet60-C service parity', () => {
  function service(prisma: unknown, database: unknown, flags: unknown) {
    const svc = new InboxChannelsService(
      prisma as never,
      {} as never,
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
    return svc;
  }
  const inTenant = <T>(fn: () => Promise<T>) =>
    runWithTenant({ tenantId: TENANT, slug: 't' }, fn);
  const updatedRow = {
    id: 'conn-1',
    channel: 'MESSENGER',
    status: 'CONNECTED',
    externalAccountId: '222',
    displayName: 'Page One',
    metadata: null,
    salesChannelEntityId: null,
    salesChannelEntity: null,
  };

  it('flag OFF unlink = exact Prisma legs, sentinel absent from view', async () => {
    const findFirst = jest.fn(async () => ({
      ...updatedRow,
      accessTokenEnc: `enc:${SENTINEL}`,
      refreshTokenEnc: `enc:${SENTINEL}-R`,
    }));
    const update = jest.fn(async () => updatedRow);
    const auditCreate = jest.fn(async () => ({}));
    const { database, calls } = makeRepo();
    const svc = service(
      {
        inboxChannelConnection: { findFirst, update },
        inboxAuditLog: { create: auditCreate },
      },
      database,
      OFF(),
    );
    const out: any = await inTenant(() =>
      svc.linkConnectionEntity('conn-1', null, 'user-1'),
    );
    expect(findFirst).toHaveBeenCalledWith({
      where: { tenantId: TENANT, id: 'conn-1' },
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'conn-1' },
      data: { salesChannelEntityId: null },
      include: {
        salesChannelEntity: {
          select: {
            id: true, name: true, platform: true, username: true,
            phone: true, link: true, isActive: true, logoUrl: true,
          },
        },
      },
    });
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(out.connectionId).toBe('conn-1');
    expect(out.salesChannelEntityId).toBeNull();
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON link: probe SQL, Prisma probe untouched, assert/clash/update/audit unchanged', async () => {
    const entity = {
      id: 'ent-1',
      channel: 'MESSAGING',
      platform: 'facebook',
      name: 'Page One',
      username: null,
      phone: null,
      link: null,
      isActive: true,
      logoUrl: null,
    };
    const connFindFirst = jest.fn(async () => null); // clash probe only
    const update = jest.fn(async () => ({
      ...updatedRow,
      salesChannelEntityId: 'ent-1',
      salesChannelEntity: entity,
    }));
    const auditCreate = jest.fn(async () => ({}));
    const entityFindFirst = jest.fn(async () => entity);
    const { database, calls } = makeRepo([
      [
        {
          id: 'conn-1',
          channel: 'MESSENGER',
          status: 'CONNECTED',
          metadata: null,
          hasAccessToken: true,
          hasRefreshToken: true,
        },
      ],
    ]);
    const svc = service(
      {
        inboxChannelConnection: { findFirst: connFindFirst, update },
        salesChannelEntity: { findFirst: entityFindFirst },
        inboxAuditLog: { create: auditCreate },
      },
      database,
      ON(),
    );
    const out: any = await inTenant(() =>
      svc.linkConnectionEntity('conn-1', 'ent-1', 'user-1'),
    );
    expect(calls).toHaveLength(1);
    expectSecretsNeverProjected(calls[0].sql);
    // Only the clash probe hits Prisma findFirst, with its exact shape.
    expect(connFindFirst).toHaveBeenCalledTimes(1);
    expect(connFindFirst).toHaveBeenCalledWith({
      where: {
        tenantId: TENANT,
        salesChannelEntityId: 'ent-1',
        status: 'CONNECTED',
        id: { not: 'conn-1' },
      },
      select: { id: true, displayName: true },
    });
    expect(entityFindFirst).toHaveBeenCalledWith({
      where: { tenantId: TENANT, id: 'ent-1' },
    });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'conn-1' },
        data: { salesChannelEntityId: 'ent-1' },
      }),
    );
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(out.salesChannelEntityId).toBe('ent-1');
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON missing connection = 404 before any Prisma leg', async () => {
    const { database, calls } = makeRepo([[]]);
    const boom = new Proxy(
      {},
      {
        get: () => {
          throw new Error('Prisma must not be touched before the probe');
        },
      },
    );
    const svc = service(boom, database, ON());
    await expect(
      inTenant(() => svc.linkConnectionEntity('nope', null)),
    ).rejects.toThrow('Connection not found');
    expect(calls).toHaveLength(1);
  });
});
