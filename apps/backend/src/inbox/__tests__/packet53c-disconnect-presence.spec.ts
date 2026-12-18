import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { InboxChannelsService } from '../inbox-channels.service';
import {
  InboxDisconnectPresenceDrizzleRepository,
  selectInboxDisconnectPresence,
} from '../inbox-disconnect-presence-drizzle.repository';

/**
 * Packet53-C unit: 'inbox.disconnect-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * disconnect findFirst leg); enabled-but-unwired throws
 * on the gate; stored token ciphertext never a
 * projection, presence booleans in SQL only; gate
 * converts while token-nulling update / binding release
 * / audit / publish stay on their existing legs, and a
 * WEBSITE row still delegates to setWebsite. Real-DB
 * equivalence + isolation + sentinel is the packet53c
 * golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-53C-SECRET';
const REGISTRY = {
  // audit/setWebsite legs check 'inbox.writes' (stays OFF here).
  'inbox.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'inbox.disconnect-presence': {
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
const ON = () => makeFlags(['inbox.disconnect-presence']);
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
    repo: new InboxDisconnectPresenceDrizzleRepository(database as never),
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

describe('packet53-C disconnect-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectInboxDisconnectPresence(repo, OFF())).toBeNull();
      expect(selectInboxDisconnectPresence(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectInboxDisconnectPresence(repo, ON())).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectInboxDisconnectPresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() => selectInboxDisconnectPresence(undefined, ON())).toThrow(
        /disconnect-presence.*not wired/,
      );
    });
  });
});

describe('packet53-C disconnect-presence SQL shape', () => {
  it('one read-only tx, tenant_id=$1, id/channel/account+presence only', async () => {
    const { repo, calls, options, tenants } = makeRepo([
      [
        {
          id: 'conn-1',
          channel: 'MESSENGER',
          externalAccountId: '222',
          hasAccessToken: true,
          hasRefreshToken: false,
        },
      ],
    ]);
    const row = await repo.findConnectionExistence(TENANT, 'conn-1');
    expect(row).toEqual({
      id: 'conn-1',
      channel: 'MESSENGER',
      externalAccountId: '222',
      hasAccessToken: true,
      hasRefreshToken: false,
    });
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT c.id, c.channel,');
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
          externalAccountId: null,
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
      externalAccountId: null,
      hasAccessToken: false,
      hasRefreshToken: false,
    });
  });
});

describe('packet53-C service parity', () => {
  function service(prisma: unknown, database: unknown, flags: unknown) {
    const apps = { releaseBinding: jest.fn(async () => true) };
    const events = { publish: jest.fn() };
    const svc = new InboxChannelsService(
      prisma as never,
      apps as never,
      {} as never,
      events as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      database as never,
      flags as never,
    );
    return { svc, apps, events };
  }
  const inTenant = <T>(fn: () => Promise<T>) =>
    runWithTenant({ tenantId: TENANT, slug: 't' }, fn);
  const gateRow = [
    {
      id: 'conn-1',
      channel: 'MESSENGER',
      externalAccountId: '222',
      hasAccessToken: true,
      hasRefreshToken: true,
    },
  ];
  const legs = () => ({
    update: jest.fn(async () => ({})),
    auditCreate: jest.fn(async () => ({})),
  });

  it('flag OFF disconnect = exact Prisma legs, sentinel absent', async () => {
    const full = {
      id: 'conn-1',
      channel: 'MESSENGER',
      externalAccountId: '222',
      accessTokenEnc: `enc:${SENTINEL}`,
      refreshTokenEnc: `enc:${SENTINEL}-R`,
    };
    const findFirst = jest.fn(async () => full);
    const { update, auditCreate } = legs();
    const { database, calls } = makeRepo();
    const { svc, apps, events } = service(
      {
        inboxChannelConnection: { findFirst, update },
        inboxAuditLog: { create: auditCreate },
      },
      database,
      OFF(),
    );
    const out: any = await inTenant(() => svc.disconnect('conn-1', 'user-1'));
    expect(findFirst).toHaveBeenCalledWith({
      where: { tenantId: TENANT, id: 'conn-1' },
    });
    expect(out).toEqual({ disconnected: true, connectionId: 'conn-1' });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'conn-1' },
      data: {
        status: 'DISCONNECTED',
        accessTokenEnc: null,
        refreshTokenEnc: null,
        tokenExpiresAt: null,
        connectedAt: null,
      },
    });
    expect(apps.releaseBinding).toHaveBeenCalledWith({
      channel: 'MESSENGER',
      externalAccountId: '222',
      tenantId: TENANT,
    });
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(events.publish).toHaveBeenCalledWith({
      type: 'inbox.updated',
      tenantId: TENANT,
      channel: 'MESSENGER',
    });
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON disconnect: gate SQL, Prisma findFirst untouched, legs unchanged', async () => {
    const findFirst = jest.fn(async () => {
      throw new Error('Prisma connection read must not run on gate path');
    });
    const { update, auditCreate } = legs();
    const { database, calls } = makeRepo([gateRow]);
    const { svc, apps, events } = service(
      {
        inboxChannelConnection: { findFirst, update },
        inboxAuditLog: { create: auditCreate },
      },
      database,
      ON(),
    );
    const out: any = await inTenant(() => svc.disconnect('conn-1', 'user-1'));
    expect(out).toEqual({ disconnected: true, connectionId: 'conn-1' });
    expect(findFirst).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expectSecretsNeverProjected(calls[0].sql);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'conn-1' },
      data: expect.objectContaining({
        status: 'DISCONNECTED',
        accessTokenEnc: null,
        refreshTokenEnc: null,
      }),
    });
    expect(apps.releaseBinding).toHaveBeenCalledWith({
      channel: 'MESSENGER',
      externalAccountId: '222',
      tenantId: TENANT,
    });
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(events.publish).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });

  it('flag ON missing connection = 404 before any Prisma leg', async () => {
    const { database, calls } = makeRepo([[]]);
    const boom = new Proxy(
      {},
      {
        get: () => {
          throw new Error('Prisma must not be touched before the gate');
        },
      },
    );
    const { svc, apps, events } = service(boom, database, ON());
    await expect(inTenant(() => svc.disconnect('nope'))).rejects.toThrow(
      'Connection not found',
    );
    expect(calls).toHaveLength(1);
    expect(apps.releaseBinding).not.toHaveBeenCalled();
    expect(events.publish).not.toHaveBeenCalled();
  });

  it('flag ON WEBSITE row still delegates to setWebsite (Prisma upsert leg)', async () => {
    const upsert = jest.fn(async () => ({
      id: 'conn-web',
      channel: 'WEBSITE',
      status: 'DISCONNECTED',
      externalAccountId: 'website',
    }));
    const findFirst = jest.fn(async () => {
      throw new Error('Prisma connection read must not run on gate path');
    });
    const { database, calls } = makeRepo([
      [
        {
          id: 'conn-web',
          channel: 'WEBSITE',
          externalAccountId: 'website',
          hasAccessToken: false,
          hasRefreshToken: false,
        },
      ],
    ]);
    const { svc } = service(
      {
        inboxChannelConnection: { findFirst, upsert },
        inboxAuditLog: { create: jest.fn(async () => ({})) },
      },
      database,
      ON(),
    );
    const out: any = await inTenant(() => svc.disconnect('conn-web'));
    expect(calls).toHaveLength(1);
    expectSecretsNeverProjected(calls[0].sql);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(out.channel).toBe('WEBSITE');
    expect(out.status).toBe('DISCONNECTED');
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });
});
