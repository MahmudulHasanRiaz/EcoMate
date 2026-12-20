import { attachSqlFake, withSqlWriteFallback } from './sql-fake';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ChannelProfilePictureService } from '../channel-profile-picture.service';
import { InboxChannelsService } from '../inbox-channels.service';
import { InboxService } from '../inbox.service';
import { signVisitorToken } from '../inbox-state';

/**
 * Packet35-C dual-path unit tests ('inbox.thread-mutate',
 * flag OFF default): Prisma legs flag-OFF, tenant-scoped
 * SQL flag-ON, no secret columns, enabled-but-unwired
 * throws. Golden embedded-PG proof:
 * packet35c-inbox-thread-mutate.golden.spec.ts (DEC-22).
 */
process.env.OAUTH_STATE_SECRET ??= 'packet35c-test-secret';
const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const entry = { owner: 'drizzle-migration', description: 't', expiry: 't' };
const REGISTRY = {
  'inbox.thread-mutate': entry,
  'inbox.reads': entry,
  'inbox.writes': entry,
  'inbox.claim-outbox': entry,
  'inbox.webhook-ingest': entry,
  'inbox.reaction-record': entry,
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'inbox.thread-mutate',
  });
const disabled = () => makeFlags({});
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const convRow = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_ID,
  id: 'conv-1',
  connectionId: 'conn-1',
  channel: 'WEBSITE',
  externalThreadId: 'visitor-1',
  customerId: null,
  customerName: 'Karim',
  customerPhone: null,
  status: 'OPEN',
  assignedToUserId: null,
  unreadCount: 1,
  lastMessageAt: null,
  lastMessagePreview: 'hi',
  firstResponseAt: null,
  resolvedAt: null,
  customerReadThroughAt: null,
  staffReadThroughAt: null,
  createdAt: new Date('2026-12-17T00:00:00Z'),
  updatedAt: new Date('2026-12-17T00:00:00Z'),
  ...over,
});
const msgRow = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_ID,
  id: 'msg-1',
  conversationId: 'conv-1',
  direction: 'INBOUND',
  body: 'edited',
  senderUserId: null,
  replyToMessageId: null,
  quotedBody: null,
  quotedDirection: null,
  quotedSenderLabel: null,
  externalMessageId: null,
  status: 'RECEIVED',
  attempts: 0,
  lastError: null,
  metadata: null,
  mediaStatus: 'ACTIVE',
  mediaExpiredAt: null,
  editedAt: new Date('2026-12-17T01:00:00Z'),
  deletedAt: null,
  createdAt: new Date('2026-12-17T00:00:00Z'),
  updatedAt: new Date('2026-12-17T01:00:00Z'),
  ...over,
});

function makeChannels(opts: {
  flags: ClosureFlagsService;
  database?: unknown;
  bare?: boolean;
}) {
  const prisma: any = {
    inboxConversation: {
      findFirst: jest.fn().mockResolvedValue(convRow()),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue(convRow()),
      create: jest.fn(),
    },
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
    inboxMessage: {
      findFirst: jest.fn().mockResolvedValue(msgRow()),
      update: jest.fn().mockResolvedValue(msgRow()),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    inboxChannelConnection: {
      upsert: jest.fn().mockResolvedValue({ id: 'conn-website' }),
      findFirst: jest.fn().mockResolvedValue({ status: 'CONNECTED' }),
    },
    inboxMessageReaction: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const svc = new InboxChannelsService( (opts.bare ? undefined : attachSqlFake(prisma)) as never,
    { getApps: jest.fn() } as never,
    { encrypt: (v: string) => v, decrypt: (v: string) => v } as never,
    { publish: jest.fn(), publishMessage: jest.fn() } as never,
    { canUse: () => true } as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (opts.database ? withSqlWriteFallback(opts.database, prisma) : undefined) as never,
    opts.flags);
  return { svc: svc as any, prisma };
}

const fakeDb = (rows: unknown[][]) => {
  const query = jest.fn();
  for (const r of rows) query.mockResolvedValueOnce(r);
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { query, withTenant, database: { withTenant } };
};


describe('packet35-C inbox thread-mutate', () => {
  it('flag OFF: visitorMarkRead still serves SQL legs', async () => {
    const { svc, prisma } = makeChannels({ flags: disabled() });
    prisma.inboxConversation.findFirst.mockResolvedValue({ id: 'conv-1' });
    prisma.inboxMessage.findFirst.mockResolvedValue({
      id: 'msg-9',
      createdAt: new Date('2026-12-17T02:00:00Z'),
    });
    const res = await inTenant(() => svc.visitorMarkRead('conv-1'));
    expect(res).toEqual({ ok: true });
    expect(prisma.inboxMessage.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        tenantId: TENANT_ID,
        conversationId: 'conv-1',
      }),
      data: expect.objectContaining({ status: 'READ' }),
    });
    expect(prisma.__sqlCalls.length).toBeGreaterThan(0);
  });

  it('flag ON: visitorMarkRead is one bounded tx, Prisma untouched, no secrets', async () => {
    const latestAt = new Date('2026-12-17T02:00:00Z');
    const { query, database } = fakeDb([
      [{ id: 'conv-1' }],
      [{ id: 'msg-9', createdAt: latestAt }],
      [{ id: 'msg-9' }],
      [{ id: 'conv-1' }],
    ]);
    const { svc, prisma } = makeChannels({ flags: enabled(), database });
    const res = await inTenant(() => svc.visitorMarkRead('conv-1'));
    expect(res).toEqual({ ok: true });
    expect(prisma.inboxMessage.updateMany).not.toHaveBeenCalled();
    expect(prisma.inboxConversation.findFirst).not.toHaveBeenCalled();
    const sqls = query.mock.calls.map((c) => String(c[0]));
    expect(sqls[0]).toMatch(/FOR UPDATE/);
    expect(sqls[2]).toMatch(/status = 'READ'/);
    expect(sqls[2]).toMatch(/\(m\."createdAt", m\.id\) <=/);
    expect(sqls[3]).toMatch(/GREATEST/);
    for (const sql of sqls) {
      expect(sql).toMatch(/tenant_id = \$1/);
      expect(sql).not.toMatch(/accessTokenEnc|refreshTokenEnc|credentialRef/);
    }
  });

  it('flag ON: visitorEdit mutates + refreshes preview in one tx', async () => {
    const { svc, prisma } = makeChannels({ flags: enabled() });
    const token = signVisitorToken(TENANT_ID, 'conv-1', 'visitor-1');
    const res = await inTenant(() =>
      svc.visitorEdit('conv-1', token, 'msg-1', 'edited'),
    );
    expect(res.body).toBe('edited');
    const sqls = prisma.__sqlCalls.map((c: any) => c.sql);
    expect(sqls.some((s: string) => /FROM "InboxConversation" c/.test(s))).toBe(true);
    expect(sqls.some((s: string) => /FOR UPDATE/.test(s))).toBe(true);
    const upd = sqls.find((s: string) => /UPDATE "InboxMessage"/.test(s))!;
    expect(upd).toMatch(/m\.direction = 'INBOUND'/);
    expect(upd).toMatch(/m\."deletedAt" IS NULL/);
    expect(sqls.some((s: string) => /"lastMessagePreview"/.test(s))).toBe(true);
  });

  it('flag ON: markSeen local stamp is SQL before any provider leg', async () => {
    const { query, database } = fakeDb([[convRow()], [{ id: 'conv-1' }]]);
    const { svc, prisma } = makeChannels({ flags: enabled(), database });
    const res = await inTenant(() => svc.markSeen('conv-1'));
    expect(res.providerDelivered).toBe(true); // WEBSITE row
    expect(prisma.inboxConversation.update).not.toHaveBeenCalled();
    const stampSql = String(query.mock.calls[1][0]);
    expect(stampSql).toMatch(/"unreadCount" = 0/);
    expect(stampSql).toMatch(/c\.tenant_id = \$1 AND c\.id = \$2/);
  });

  it('flag ON: ensureWebsiteConnection inserts-or-returns, never flips status', async () => {
    const { svc, prisma } = makeChannels({ flags: enabled() });
    prisma.inboxChannelConnection.findFirst.mockResolvedValue(null);
    prisma.inboxChannelConnection.upsert.mockResolvedValue({
      tenantId: TENANT_ID,
      id: 'conn-website',
      channel: 'WEBSITE',
      status: 'DISCONNECTED',
      externalAccountId: 'website',
      displayName: 'Website chat',
    });
    const conn = await inTenant(() =>
      svc.ensureWebsiteConnection(TENANT_ID),
    );
    expect(conn.status).toBe('CONNECTED');
    const insertSql = prisma.__sqlCalls
      .map((c: any) => c.sql)
      .find((s: string) => s.includes('ON CONFLICT'))!;
    expect(insertSql).toMatch(/ON CONFLICT \(tenant_id, channel, "externalAccountId"\)/);
    expect(insertSql).toMatch(/DO NOTHING/);
    expect(insertSql).not.toMatch(/DO UPDATE/);
  });

  it('flag ON: staff editMessage mutates atomically via SQL', async () => {
    const prisma: any = {
      inboxConversation: {
        findFirst: jest.fn().mockResolvedValue({ id: 'conv-1', channel: 'WEBSITE' }),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({ id: 'conv-1', channel: 'WEBSITE' }),
      },
      inboxMessage: {
        findFirst: jest.fn().mockResolvedValue(msgRow({ direction: 'OUTBOUND', senderUserId: 'user-1' })),
        update: jest.fn().mockResolvedValue(msgRow({ direction: 'OUTBOUND', senderUserId: 'user-1' })),
      },
      userProfile: { findMany: jest.fn().mockResolvedValue([]) },
      inboxMessageReaction: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const svc: any = new InboxService( attachSqlFake(prisma) as never,
      undefined,
      { publish: jest.fn() } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      enabled());
    const res = await inTenant(() =>
      svc.editMessage('conv-1', 'msg-1', { body: 'edited' }, 'user-1'),
    );
    expect(res.body).toBe('edited');
    const updateSql = prisma.__sqlCalls
      .map((c: any) => c.sql)
      .find((s: string) => /UPDATE "InboxMessage"/.test(s))!;
    expect(updateSql).toMatch(/m\.direction <> 'INBOUND'/);
    expect(updateSql).toMatch(/"senderUserId"/);
  });

  it('profile picture: entity logo is conditional SQL flag ON and OFF', async () => {
    const { query, database } = fakeDb([[{ id: 'ent-1' }]]);
    const prisma: any = {
      salesChannelEntity: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      inboxChannelConnection: { update: jest.fn(), findMany: jest.fn() },
    };
    const on = new ChannelProfilePictureService( attachSqlFake(prisma) as never,
      {} as never,
      {} as never,
      withSqlWriteFallback(database, prisma) as never,
      enabled());
    await on.applyToEntity('ent-1', 'https://cdn/x.png', 'https://cdn/old.png', TENANT_ID);
    const sql = query.mock.calls
      .map((c: any[]) => String(c[0]))
      .find((s: string) => s.includes('"logoUrl"'))!;
    expect(sql).toMatch(/e\.tenant_id = \$1 AND e\.id = \$2/);
    expect(sql).toMatch(/e\."logoUrl" IS NULL OR e\."logoUrl" = ''/);

    const off = new ChannelProfilePictureService( attachSqlFake(prisma) as never,
      {} as never,
      {} as never,
      withSqlWriteFallback(database, prisma) as never,
      disabled());
    await off.applyToEntity('ent-1', 'https://cdn/x.png', null, TENANT_ID);
    expect(prisma.salesChannelEntity.updateMany).toHaveBeenCalled();
  });

  it('enabled but DatabaseService unwired throws, never silent Prisma', async () => {
    const { svc } = makeChannels({ flags: enabled(), bare: true });
    await expect(
      inTenant(() => svc.visitorMarkRead('conv-1')),
    ).rejects.toThrow(/inbox\.thread-mutate.*not wired/);
  });
});
