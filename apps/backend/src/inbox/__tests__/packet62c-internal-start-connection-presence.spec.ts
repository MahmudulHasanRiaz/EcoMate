import { attachSqlFake, withSqlWriteFallback } from './sql-fake';
import { ConflictException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { InboxInternalController } from '../inbox-internal.controller';
import {
  InboxInternalStartConnectionPresenceDrizzleRepository,
  selectInboxInternalStartConnectionPresence,
} from '../inbox-internal-start-connection-presence-drizzle.repository';

/**
 * Packet62-C unit: 'inbox.internal-start-connection-presence'
 * selection + SQL shape + controller parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * startConversation findFirst legs); enabled-but-unwired
 * throws on the probe; stored token ciphertext never a
 * projection, presence booleans in SQL only; probe converts
 * while operator-profile mapping and conversation
 * find-or-create/reopen stay Prisma. Real-DB equivalence +
 * isolation + sentinel is the packet62c golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-62C-SECRET';
const HEADERS = {
  'x-system-tenant-id': TENANT,
  'x-operator-id': 'central-operator-1',
  'x-operator-name': 'Support Lead',
  'x-operator-role': 'admin',
};
const REGISTRY = {
  'inbox.internal-start-connection-presence': {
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
const ON = () => makeFlags(['inbox.internal-start-connection-presence']);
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
    repo: new InboxInternalStartConnectionPresenceDrizzleRepository(
      database as never,
    ),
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
      /\("accessTokenEnc" IS NOT NULL AND "accessTokenEnc" <> ''\)/g,
      '',
    )
    .replace(
      /\("refreshTokenEnc" IS NOT NULL AND "refreshTokenEnc" <> ''\)/g,
      '',
    );
  expect(stripped).not.toContain('accessTokenEnc');
  expect(stripped).not.toContain('refreshTokenEnc');
  expect(stripped).not.toContain('credentialRef');
  expect(stripped).not.toContain('scopes');
}

const SQL_ROW = {
  id: 'conn-wa-1',
  channel: 'WHATSAPP',
  status: 'CONNECTED',
  hasAccessToken: true,
  hasRefreshToken: false,
};


describe('packet62-C internal-start-connection-presence selector', () => {
  it('flag OFF still selects SQL , even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(
        selectInboxInternalStartConnectionPresence(repo, OFF()),
      ).not.toBeNull();
      expect(
        selectInboxInternalStartConnectionPresence(repo, undefined),
      ).not.toBeNull();
    });
  });

  it('context-less throws (no Prisma fallback)', () => {
    const { repo } = makeRepo();
    expect(() => selectInboxInternalStartConnectionPresence(repo, ON())).toThrow(/Tenant context/);
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectInboxInternalStartConnectionPresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() =>
        selectInboxInternalStartConnectionPresence(undefined, ON()),
      ).toThrow(/internal-start-connection-presence.*not wired/);
    });
  });
});

describe('packet62-C internal-start-connection-presence SQL shape', () => {
  it('earliest probe: one read-only tx, tenant_id=$1, presence only', async () => {
    const { repo, calls, options, tenants } = makeRepo([[SQL_ROW]]);
    const row = await repo.findConnectedWhatsAppConnection(TENANT);
    expect(row).toEqual(SQL_ROW);
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT id, channel, status,');
    expect(calls[0].sql).toContain('FROM "InboxChannelConnection"');
    expect(calls[0].sql).toContain(
      "WHERE tenant_id = $1 AND channel = 'WHATSAPP' AND status = 'CONNECTED' AND ($2::text IS NULL OR id = $2)",
    );
    expect(calls[0].sql).toContain(
      'ORDER BY "createdAt" ASC, id ASC LIMIT 1',
    );
    expect(calls[0].params).toEqual([TENANT, null]);
    expectSecretsNeverProjected(calls[0].sql);
  });

  it('by-id probe binds $2; no row = null; empty tokens = presence false', async () => {
    const { repo, calls } = makeRepo([
      [],
      [{ ...SQL_ROW, hasAccessToken: false, hasRefreshToken: false }],
    ]);
    await expect(
      repo.findConnectedWhatsAppConnection(TENANT, 'conn-missing'),
    ).resolves.toBeNull();
    expect(calls[0].params).toEqual([TENANT, 'conn-missing']);
    const row = await repo.findConnectedWhatsAppConnection(
      TENANT,
      'conn-wa-1',
    );
    expect(row?.hasAccessToken).toBe(false);
    expect(row?.hasRefreshToken).toBe(false);
    expect(calls[1].params).toEqual([TENANT, 'conn-wa-1']);
  });
});

describe('packet62-C controller parity', () => {
  function controller(prisma: unknown, database: unknown, flags: unknown) {
    return new InboxInternalController(
      {} as never,
      {} as never,
      attachSqlFake(prisma as never) as never,
      withSqlWriteFallback(database, prisma as never) as never,
      flags as never);
  }
  function prismaWith(connectionFindFirst: jest.Mock) {
    const userProfile = {
        findFirst: jest.fn(async () => ({
          id: 'profile-1',
          firstName: 'Support',
          lastName: 'Lead',
          status: 'active',
        })),
        create: jest.fn(async ({ data }: any) => ({ id: 'profile-1', ...data })),
        update: jest.fn(async ({ data }: any) => ({ id: 'profile-1', firstName: 'Support', lastName: 'Lead', status: 'active', ...data })),
      };
    return {
      userProfile,
      user: userProfile,
      inboxChannelConnection: { findFirst: connectionFindFirst },
      inboxConversation: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => ({
          id: 'conv-1',
          status: 'OPEN',
          assignedToUserId: data.assignedToUserId,
          ...data,
        })),
        update: jest.fn(async ({ data }: any) => ({ id: 'conv-1', ...data })),
      },
    };
  }

  it('flag OFF = SQL probe legs (earliest + by-id)', async () => {
    const findFirst = jest.fn(async () => ({
      id: 'conn-wa-1',
      channel: 'WHATSAPP',
      status: 'CONNECTED',
      accessTokenEnc: `enc:${SENTINEL}`,
      refreshTokenEnc: `enc:${SENTINEL}-R`,
    }));
    const prisma = prismaWith(findFirst);
    const { database, calls } = makeRepo();
    const ctl = controller(prisma, database, OFF());
    const out: any = await ctl.startConversation(HEADERS, {
      phone: '01712345678',
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(out).toMatchObject({
      conversationId: expect.any(String),
      channel: 'WHATSAPP',
      connectionId: 'conn-wa-1',
      created: true,
    });
    expect(JSON.stringify(out)).not.toContain(SENTINEL);

    const out2: any = await ctl.startConversation(HEADERS, {
      phone: '01712345678',
      connectionId: 'conn-wa-1',
    });
    expect(
      calls.some((c) => c.params?.includes('conn-wa-1')),
    ).toBe(true);
    expect(out2.connectionId).toBe('conn-wa-1');
    expect(JSON.stringify(out2)).not.toContain(SENTINEL);
  });

  it('flag ON: probe SQL, Prisma connection leg untouched, same result', async () => {
    const findFirst = jest.fn(async () => {
      return { id: 'conn-wa-1', channel: 'WHATSAPP', status: 'CONNECTED' };
    });
    const prisma = prismaWith(findFirst);
    const { database, calls } = makeRepo([[SQL_ROW]]);
    const ctl = controller(prisma, database, ON());
    const out: any = await ctl.startConversation(HEADERS, {
      phone: '01712345678',
      connectionId: 'conn-wa-1',
    });
    const probe = calls.find((c) => c.sql.includes('hasAccessToken'))!;
    expect(probe.params).toEqual([TENANT, 'conn-wa-1']);
    expectSecretsNeverProjected(probe.sql);
    expect(findFirst).not.toHaveBeenCalled();
    expect(prisma.inboxConversation.create).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({
      conversationId: expect.any(String),
      channel: 'WHATSAPP',
      connectionId: 'conn-wa-1',
      created: true,
    });
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
    expect(JSON.stringify(out)).not.toContain('hasAccessToken');
  });

  it('flag ON no connected WhatsApp = same 409, conversation untouched', async () => {
    const findFirst = jest.fn(async () => {
      return null;
    });
    const prisma = prismaWith(findFirst);
    const { database, calls } = makeRepo([[]]);
    const ctl = controller(prisma, database, ON());
    await expect(
      ctl.startConversation(HEADERS, { phone: '01712345678' }),
    ).rejects.toThrow(ConflictException);
    await expect(
      ctl.startConversation(HEADERS, { phone: '01712345678' }),
    ).rejects.toThrow(/WhatsApp is not connected for EcoMate Support/);
    expect(findFirst).not.toHaveBeenCalled();
    expect(prisma.inboxConversation.create).not.toHaveBeenCalled();
  });
});
