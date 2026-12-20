import { attachSqlFake, withSqlWriteFallback } from './sql-fake';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { InboxService } from '../inbox.service';
import { InboxChannelsService } from '../inbox-channels.service';
import {
  escapeLikePattern,
  mapConversationRow,
  mapMessageRow,
} from '../inbox-drizzle.repository';

/**
 * Dual-path read tests (packet10, products pattern). Selection
 * goes through the closure-flag system only ('inbox.reads');
 * a real ClosureFlagsService is built from env objects so the
 * matrix is the production selection logic, not a stub.
 *
 * Scope under test: overview, listConversations (keyset +
 * filters + response-time), getConversation, listMessages
 * fallback, reactions/sender names, staffName, tags/saved
 * replies/auto-reply lists, staffCandidates/Performance,
 * listEntities, messagePage, messagesAfter (delta cursor),
 * stampAttachmentStatus media lookup. Packet14 adds
 * customerSummary + guard/display reads (30 sites). Writes/
 * sends themselves and listChannels stay on Prisma even with
 * the closure enabled (asserted via tag write + listChannels).
 *
 * 'inbox.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the packet10
 * integration packet, which this batch must not touch. Every
 * test therefore passes an injected registry containing the
 * key. Fakes only for Prisma/DatabaseService: these prove
 * flag selection, SQL/parameter shape and row shape — NOT
 * golden/equivalence proof against a real DB (DEC-22); that
 * must pass before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');
const UPDATED = new Date('2026-12-02T11:30:00.000Z');

const rawConversationRow = {
  tenantId: TENANT_ID,
  id: 'conv-1',
  connectionId: 'conn-1',
  channel: 'MESSENGER',
  externalThreadId: 'thread-1',
  customerId: null,
  customerName: 'করিম 100%_\\',
  customerPhone: null,
  status: 'OPEN',
  assignedToUserId: null,
  unreadCount: 2,
  lastMessageAt: UPDATED,
  lastMessagePreview: 'hello',
  firstResponseAt: null,
  resolvedAt: null,
  customerReadThroughAt: null,
  staffReadThroughAt: UPDATED,
  createdAt: CREATED,
  updatedAt: UPDATED,
  conn__id: 'conn-1',
  conn__channel: 'MESSENGER',
  conn__displayName: 'Page One',
  conn__externalAccountId: 'page-1',
  conn__status: 'DISCONNECTED',
  conn__salesChannelEntityId: 'ent-1',
  ent__id: 'ent-1',
  ent__name: 'Entity One',
  ent__platform: 'facebook',
  ent__username: 'page.one',
  ent__phone: null,
};

const rawMessageRow = {
  tenantId: TENANT_ID,
  id: 'msg-1',
  conversationId: 'conv-1',
  direction: 'INBOUND',
  body: 'আসসালামু আলাইকুম',
  senderUserId: null,
  replyToMessageId: null,
  quotedBody: null,
  quotedDirection: null,
  quotedSenderLabel: null,
  externalMessageId: 'ext-1',
  status: 'RECEIVED',
  attempts: 0,
  lastError: null,
  metadata: null,
  mediaStatus: 'ACTIVE',
  mediaExpiredAt: null,
  editedAt: null,
  deletedAt: null,
  createdAt: CREATED,
  updatedAt: CREATED,
};

function makePrisma() {
  return {
    inboxConversation: {
      groupBy: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _sum: { unreadCount: 0 } }),
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    inboxMessage: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    inboxChannelConnection: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    salesChannelEntity: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    inboxTag: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-tag' }]),
      upsert: jest.fn().mockResolvedValue({ id: 'tag-1' }),
    },
    inboxConversationTag: { upsert: jest.fn().mockResolvedValue({}), create: jest.fn().mockResolvedValue({}) },
    inboxSavedReply: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    inboxAutoReplyRule: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ id: 'rule-1' }),
    },
    customerProfile: { findFirst: jest.fn().mockResolvedValue(null) },
    customerPhone: { findFirst: jest.fn().mockResolvedValue(null) },
    customerAddress: { findFirst: jest.fn().mockResolvedValue(null) },
    order: {
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({
        _sum: { total: null },
        _min: { createdAt: null },
        _max: { createdAt: null },
      }),
    },
    orderStatus: { findMany: jest.fn().mockResolvedValue([]) },
    inboxMessageReaction: { findMany: jest.fn().mockResolvedValue([]) },
    userProfile: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    media: { findMany: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $queryRawUnsafe: jest.fn().mockResolvedValue([]),
  };
}

/** Fake DatabaseService routing tx.query by SQL substring. */
function makeDatabase(routes: Array<[string, Record<string, unknown>[]]>) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const query = jest.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    const hit = routes.find(([needle]) => sql.includes(needle));
    return hit ? hit[1] : [];
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query, calls };
}

const REGISTERED = {
  // packet19c: write selection is consulted on write methods;
  // registry entry lands in packet19 integration.
  'inbox.writes': {
    owner: 'drizzle-migration',
    description: 'Inbox safe writes (packet19c).',
    expiry: 'Remove with the inbox Prisma write path at L3.',
  },
  'inbox.reads': {
    owner: 'drizzle-migration',
    description:
      'Inbox module read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the inbox Prisma read path at L3.',
  },
  // packet66-C: listChannels consults the presence
  // selection; never enabled in this spec (inbox.reads
  // ON alone must keep listChannels on Prisma).
  // packet36: residue selection consulted by customerSummary;
  // never enabled in this spec.
  'inbox.residue-ops': {
    owner: 'drizzle-migration',
    description: 'Inbox residue ops closure (packet36).',
    expiry: 'Remove with the inbox Prisma residue path at L3.',
  },
  'inbox.list-channels-presence': {
    owner: 'drizzle-migration',
    description: 'Inbox listChannels presence view (packet66).',
    expiry: 'Remove with the inbox Prisma list path at L3.',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'inbox.reads',
  });
}
function disabledFlags(): ClosureFlagsService {
  return makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true' });
}

function makeService(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): InboxService {
  return new InboxService(
    (database === 'bare' ? undefined : attachSqlFake(prisma as never)) as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (database && database !== 'bare'
      ? withSqlWriteFallback(database, prisma as never)
      : undefined) as never,
    flags);
}

function makeChannels(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
  entitlements?: unknown,
): InboxChannelsService {
  return new InboxChannelsService( attachSqlFake(prisma as never) as never,
    {
      getApps: jest.fn().mockResolvedValue({
        stored: false,
        meta: { enabled: false, appId: null, appSecret: null, configId: null, verifyToken: null, graphVersion: null },
        whatsapp: { enabled: false, configId: null },
        tiktok: { enabled: false, clientId: null, clientSecret: null, authUrl: null },
      }),
    } as never,
    {} as never,
    { publish: jest.fn() } as never,
    entitlements as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (database ? withSqlWriteFallback(database, prisma as never) : undefined) as never,
    flags);
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

function expectNoSecrets(calls: Array<{ sql: string }>) {
  const all = calls.map((c) => c.sql).join('\n');
  expect(all).not.toMatch(/credentialRef|accessTokenEnc|refreshTokenEnc/);
  expect(all).not.toMatch(/sql\.raw|OFFSET/i);
  for (const call of calls) {
    expect(call.sql).toContain('tenant_id');
  }
}


describe('Row mapping (exact shape, no widening)', () => {
  it('maps conversation + connection + entity, null-safe', () => {
    const row = mapConversationRow({ ...rawConversationRow });
    expect(row.customerName).toBe('করিম 100%_\\');
    expect(row.connection?.status).toBe('DISCONNECTED');
    expect(row.connection?.salesChannelEntity?.name).toBe('Entity One');
    expect(Object.keys(row)).not.toContain('credentialRef');
    const bare = mapConversationRow({
      ...rawConversationRow,
      conn__id: null,
      ent__id: null,
    });
    expect(bare.connection).toBeNull();
  });

  it('maps message, JSON null metadata stays null', () => {
    const row = mapMessageRow({ ...rawMessageRow });
    expect(row.metadata).toBeNull();
    expect(row.createdAt).toEqual(CREATED);
  });

  it('escapes LIKE metacharacters literally', () => {
    expect(escapeLikePattern('100%_\\')).toBe('100\\%\\_\\\\');
  });
});

describe('Flag selection', () => {
  it('flag off: overview + listTags still serve SQL', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = makeService(prisma, database, disabledFlags());
    await inTenant(() => svc.overview('user-1'));
    const tags = await inTenant(() => svc.listTags());
    expect(tags).toEqual([expect.objectContaining({ id: 'prisma-tag' })]);
    expect(withTenant).toHaveBeenCalled();
  });

  it('enabled but DatabaseService unwired throws, never silent Prisma', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma, 'bare', enabledFlags());
    await expect(inTenant(() => svc.listTags())).rejects.toThrow(
      /not wired into InboxModule/,
    );
    expect(prisma.inboxTag.findMany).not.toHaveBeenCalled();
  });
});

describe('Overview (Drizzle)', () => {
  it('shapes aggregates exactly, tenant-bound, no secrets', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase([
      ['GROUP BY c.status', [{ status: 'OPEN', total: '3' }, { status: 'RESOLVED', total: '1' }]],
      ['GROUP BY c.channel', [{ channel: 'MESSENGER', total: '4' }]],
      ['GROUP BY c."connectionId"', [{ connectionId: 'conn-1', total: '4', unreadSum: '5' }]],
      ['sum(c."unreadCount")::text AS "unreadSum" FROM', [{ unreadSum: '5' }]],
      ['c."assignedToUserId" = $2', [{ total: '2' }]],
      ['c."assignedToUserId" IS NULL', [{ total: '1' }]],
      ['c.status IN ($2, $3) AND c."unreadCount"', [{ total: '3' }]],
      ['c."unreadCount" > $2', [{ total: '3' }]],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const result = await inTenant(() => svc.overview('user-1'));
    expect(result.total).toBe(4);
    expect(result.byStatus).toEqual({ OPEN: 3, PENDING: 0, RESOLVED: 1 });
    expect(result.byChannel.MESSENGER).toBe(4);
    expect(result.byConnection).toEqual([
      { connectionId: 'conn-1', total: 4, unreadTotal: 5 },
    ]);
    expect(result.unreadTotal).toBe(5);
    expect(result.queues).toMatchObject({ mine: 2, unassigned: 1, waiting: 3 });
    expect(prisma.inboxConversation.groupBy).not.toHaveBeenCalled();
    expectNoSecrets(calls);
    for (const call of calls) expect(call.params?.[0]).toBe(TENANT_ID);
  });
});

describe('Conversation list (Drizzle keyset)', () => {
  it('filters + search escaped + cursor keyset + total without cursor', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase([
      ['FROM "InboxConversation" c LEFT JOIN', [{ ...rawConversationRow }]],
      ['count(*)::text AS total FROM "InboxConversation"', [{ total: '41' }]],
      ['FROM "InboxConversationTag" ct', []],
      ['WITH recent AS', []],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const cursor = Buffer.from(
      JSON.stringify({ sort: 'newest', u: UPDATED.toISOString(), id: 'conv-9', unreadCount: 0 }),
      'utf8',
    ).toString('base64url');
    const result = await inTenant(() =>
      svc.listConversations({ search: '100%_', queue: 'waiting', cursor, limit: 1 }),
    );
    expect(result.total).toBe(41);
    expect(result.data).toHaveLength(1);
    expect(result.data[0].connectionStatus).toBe('DISCONNECTED');
    expect(result.data[0].tags).toEqual([]);
    expect(result.nextCursor).toBeNull();
    const listSql = calls.find((c) => c.sql.includes('LEFT JOIN'))!;
    expect(listSql.sql).toContain('ILIKE');
    expect(listSql.sql).toContain('ESCAPE');
    expect(listSql.sql).toContain('c."updatedAt" <');
    expect(listSql.sql).toContain('c.id <');
    expect(listSql.params).toContain('%100\\%\\_%');
    const countSql = calls.find((c) => c.sql.includes('count(*)'))!;
    expect(countSql.sql).not.toContain('c.id <');
    expect(prisma.inboxConversation.findMany).not.toHaveBeenCalled();
    expectNoSecrets(calls);
  });

  it('entity validation read flips and 404s identically', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const svc = makeService(prisma, database, enabledFlags());
    await expect(
      inTenant(() => svc.listConversations({ salesChannelEntityId: 'ent-x' })),
    ).rejects.toThrow('Sales channel entity not found');
    expect(prisma.salesChannelEntity.findFirst).not.toHaveBeenCalled();
  });
});

describe('Conversation detail + thread (Drizzle)', () => {
  it('getConversation: detail, messages, sender names, reactions', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase([
      ['FROM "InboxConversation" c LEFT JOIN', [{ ...rawConversationRow }]],
      ['FROM "InboxConversationTag" ct', [{
        tenantId: TENANT_ID, conversationId: 'conv-1', tagId: 'tag-1',
        createdAt: CREATED, tag__tenantId: TENANT_ID, tag__id: 'tag-1',
        tag__name: 'VIP', tag__color: '#000000',
        tag__createdAt: CREATED, tag__updatedAt: CREATED,
      }]],
      ['FROM "InboxMessage" m WHERE m.tenant_id = $1 AND m."conversationId" = $2 ORDER BY', [{ ...rawMessageRow }]],
      ['count(*)::text AS total FROM "InboxMessage"', [{ total: '1' }]],
      ['FROM "InboxConversation" c WHERE c.tenant_id = $1 AND c.id = ANY', [{ id: 'conv-1', customerName: 'করিম' }]],
      ['FROM "InboxMessageReaction" r', [{
        messageId: 'msg-1', emoji: '👍', actorType: 'STAFF',
        actorKey: 'user-1', actorUserId: 'user-1',
      }]],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const result: any = await inTenant(() => svc.getConversation('conv-1'));
    expect(result.tags).toEqual([
      expect.objectContaining({ id: 'tag-1', name: 'VIP' }),
    ]);
    expect(result.messageCount).toBe(1);
    expect(result.messages[0].senderName).toBe('করিম');
    expect(result.messages[0].reactions).toHaveLength(1);
    // customerSummary excluded cluster: null customer => early
    // return, still the Prisma-side shape on both paths.
    expect(result.customerSummary.matched).toBe(false);
    expect(prisma.inboxConversation.findFirst).not.toHaveBeenCalled();
    expectNoSecrets(calls);
  });

  it('getConversation cross-tenant id 404s', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([]);
    const svc = makeService(prisma, database, enabledFlags());
    await expect(inTenant(() => svc.getConversation('conv-x'))).rejects.toThrow(
      'Conversation not found',
    );
  });
});

describe('Staff + config lists (Drizzle)', () => {
  it('listSavedReplies channel filter, listAutoReplyRules, staffName', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase([
      ['FROM "InboxSavedReply"', [{
        tenantId: TENANT_ID, id: 'sr-1', title: 'Hi', body: 'Hello',
        channel: null, isActive: true, createdByUserId: null,
        createdAt: CREATED, updatedAt: CREATED,
      }]],
      ['FROM "InboxAutoReplyRule"', [{
        tenantId: TENANT_ID, id: 'ar-1', name: 'Price',
        triggerKeywords: ['দাম'], replyBody: '...', channel: null,
        isEnabled: false, createdAt: CREATED, updatedAt: CREATED,
      }]],
      ['FROM "User" u WHERE u.tenant_id = $1 AND u.id = $2', [
        { firstName: 'A', lastName: 'B' },
      ]],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const replies = await inTenant(() => svc.listSavedReplies('messenger'));
    expect(replies[0].title).toBe('Hi');
    const rules = await inTenant(() => svc.listAutoReplyRules());
    expect(rules[0].triggerKeywords).toEqual(['দাম']);
    expect(await inTenant(() => svc.staffName('user-1'))).toBe('A B');
    expectNoSecrets(calls);
  });

  it('staffPerformance aggregates + names', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([
      ['GROUP BY c."assignedToUserId", c.status', [
        { assignedToUserId: 'user-1', status: 'OPEN', total: '2' },
        { assignedToUserId: 'user-1', status: 'RESOLVED', total: '3' },
      ]],
      ['"firstResponseCount"', [
        { assignedToUserId: 'user-1', firstResponseCount: 2, avgFirstResponseMs: '600000' },
      ]],
      ['FROM "User" u WHERE u.tenant_id = $1 AND u.id = ANY', [
        { id: 'user-1', firstName: 'A', lastName: 'B' },
      ]],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const result = await inTenant(() => svc.staffPerformance());
    expect(result).toEqual([{
      userId: 'user-1', name: 'A B', assigned: 5, open: 2, pending: 0,
      resolved: 3, avgFirstResponseMinutes: 10, firstResponseSampleSize: 2,
    }]);
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('packet14: tag guard read + tag writes SQL', async () => {
    const prisma = makePrisma();
    const { database, withTenant, calls } = makeDatabase([
      ['FROM "InboxConversation" c', [{
        id: 'conv-1', channel: 'MESSENGER',
        lastMessagePreview: 'hi', customerReadThroughAt: null,
      }]],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    await inTenant(() => svc.addConversationTag('conv-1', { name: 'VIP' } as never));
    expect(prisma.inboxTag.upsert).toHaveBeenCalled();
    expect(prisma.inboxConversationTag.create).toHaveBeenCalled();
    expect(prisma.inboxConversation.findFirst).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalled();
    expectNoSecrets(calls);
  });
});

describe('Channels reads (Drizzle)', () => {
  it('listEntities joins connections, no token columns', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase([
      ['FROM "SalesChannelEntity" e', [{
        tenantId: TENANT_ID, id: 'ent-1', channel: 'MESSAGING',
        platform: 'facebook', name: 'Entity One', username: null,
        link: null, phone: null, address: null, note: null,
        logoUrl: null, icon: null, isActive: true, sortOrder: 0,
        createdAt: CREATED, updatedAt: CREATED,
      }]],
      ['FROM "InboxChannelConnection" conn WHERE', [{
        id: 'conn-1', channel: 'MESSENGER', status: 'CONNECTED',
        displayName: 'Page One', externalAccountId: 'page-1',
        salesChannelEntityId: 'ent-1',
      }]],
    ]);
    const svc = makeChannels(prisma, database, enabledFlags());
    const result: any = await inTenant(() => svc.listEntities());
    expect(result[0].inboxChannel).toBe('MESSENGER');
    expect(result[0].linkedConnectionId).toBe('conn-1');
    expectNoSecrets(calls);
  });

  it('messagePage keyset + watermarks; messagesAfter delta strictly-after', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase([
      ['ORDER BY m."createdAt" DESC', [{ ...rawMessageRow }]],
      ['"customerReadThroughAt"', [{
        customerReadThroughAt: UPDATED, staffReadThroughAt: null,
      }]],
      ['FROM "InboxMessageReaction" r', []],
      ['FROM "InboxConversation" c WHERE c.tenant_id = $1 AND c.id = ANY', [
        { id: 'conv-1', customerName: 'করিম' },
      ]],
    ]);
    const svc = makeChannels(prisma, database, enabledFlags());
    const cursor = Buffer.from(`${CREATED.toISOString()}|msg-9`).toString('base64url');
    const page: any = await inTenant(() =>
      svc.messagePage(TENANT_ID, 'conv-1', cursor, 50, true),
    );
    expect(page.items).toHaveLength(1);
    expect(page.customerReadThroughAt).toBe(UPDATED.toISOString());
    expect(page.readThrough).toBeNull();
    const pageSql = calls.find((c) => c.sql.includes('ORDER BY m."createdAt" DESC'))!;
    expect(pageSql.sql).toContain('m."createdAt" <');
    expect(pageSql.sql).toContain('direction IN');

    const delta = makeDatabase([
      ['ORDER BY m."createdAt" ASC', [{ ...rawMessageRow, id: 'msg-2' }]],
      ['FROM "InboxMessageReaction" r', []],
      ['FROM "InboxConversation" c WHERE c.tenant_id = $1 AND c.id = ANY', [
        { id: 'conv-1', customerName: 'করিম' },
      ]],
    ]);
    const svc2 = makeChannels(prisma, delta.database, enabledFlags());
    const after: any = await inTenant(() =>
      svc2.messagesAfter({
        cursor: `${CREATED.toISOString()}|msg-1`,
        conversationId: 'conv-1',
        publicOnly: true,
        limit: 100,
      }),
    );
    expect(after.items).toHaveLength(1);
    expect(after.nextCursor).toBeNull();
    const deltaSql = delta.calls.find((c) => c.sql.includes('ORDER BY m."createdAt" ASC'))!;
    expect(deltaSql.sql).toContain('m."createdAt" >');
    expect(deltaSql.sql).toContain('m.id >');
    expectNoSecrets([...calls, ...delta.calls]);
  });

  it('listChannels serves presence SQL with flag on', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = makeChannels(prisma, database, enabledFlags());
    await inTenant(() => svc.listChannels());
    expect(withTenant).toHaveBeenCalled();
  });
});

describe('Packet14 expansion (Drizzle)', () => {
  it('customerSummary: profile + orders Decimal + address + range', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase([
      ['FROM "CustomerProfile" cp', [{
        id: 'cust-1', name: 'রহিম', phone: '+8801711111111',
        email: 'r@x.test', dateOfBirth: CREATED, company: null,
      }]],
      ['GROUP BY o."statusId"', [
        { statusId: 'st-delivered', total: '2' },
        { statusId: 'st-returned', total: '1' },
      ]],
      ['LEFT JOIN "OrderStatus"', [{
        id: 'ord-1', displayId: '1001', total: '1500.50',
        paymentStatus: 'PAID', createdAt: UPDATED,
        shippingAddress: { address: 'House 1', area: 'Mirpur' },
        statusName: 'Delivered',
      }]],
      ['FROM "CustomerAddress"', [{
        addressLine: 'House 9', area: 'Uttara', thana: null, district: 'Dhaka',
      }]],
      ['FROM "InboxConversation" c', [{
        minCreatedAt: CREATED, maxCreatedAt: UPDATED, total: '3',
      }]],
      ['FROM "OrderStatus" st', [
        { id: 'st-delivered', name: 'Delivered' },
        { id: 'st-returned', name: 'Returned' },
      ]],
      ['sum(o.total)::text', [{
        sumTotal: '4500.50', minCreatedAt: CREATED, maxCreatedAt: UPDATED,
      }]],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    const result: any = await inTenant(() =>
      (svc as any).customerSummary({
        customerId: 'cust-1',
        customerPhone: '+8801711111111',
      }),
    );
    expect(result.matched).toBe(true);
    expect(result.totalOrders).toBe(3);
    expect(result.byStatus).toEqual({ Delivered: 2, Returned: 1 });
    expect(result.delivered).toBe(2);
    expect(result.recentOrders[0].total.toString()).toBe('1500.5');
    expect(result.recentOrders[0].status).toBe('Delivered');
    expect(result.address).toBe('House 9, Uttara, Dhaka');
    expect(result.totalSpent).toBe(4500.5);
    expect(result.totalConversations).toBe(3);
    expect(prisma.order.groupBy).not.toHaveBeenCalled();
    expect(prisma.customerProfile.findFirst).not.toHaveBeenCalled();
    const recentSql = calls.find((c) => c.sql.includes('LEFT JOIN "OrderStatus"'))!;
    expect(recentSql.sql).toContain('o.total::text');
    expectNoSecrets(calls);
  });

  it('customerSummary empty branch + flag-off SQL', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase([]);
    const svc = makeService(prisma, database, enabledFlags());
    const empty: any = await inTenant(() =>
      (svc as any).customerSummary({ customerId: null, customerPhone: null }),
    );
    expect(empty.matched).toBe(false);
    expect(empty.totalOrders).toBe(0);
    expect(calls).toHaveLength(0);

    const prisma2 = makePrisma();
    prisma2.customerProfile.findFirst.mockResolvedValue({
      id: 'cust-1', name: 'Rahim', phone: '+8801711111111',
      email: null, dateOfBirth: null, company: null,
    });
    prisma2.inboxConversation.aggregate.mockResolvedValue({
      _min: { createdAt: CREATED },
      _max: { createdAt: UPDATED },
      _count: { _all: 1 },
    });
    const off = makeDatabase([]);
    const svc2 = makeService(prisma2, off.database, disabledFlags());
    const result: any = await inTenant(() =>
      (svc2 as any).customerSummary({
        customerId: 'cust-1',
        customerPhone: null,
      }),
    );
    expect(result.matched).toBe(true);
    expect(off.withTenant).toHaveBeenCalled();
  });

  it('guard reads + writes SQL (assert/bulk/auto-reply)', async () => {
    const prisma = makePrisma();
    (prisma.inboxConversation as any).updateMany = jest
      .fn()
      .mockResolvedValue({ count: 1 });
    const { database, calls } = makeDatabase([
      ['FROM "InboxConversation" c', [{
        id: 'conv-1', channel: 'WEBSITE',
        lastMessagePreview: 'hi', customerReadThroughAt: UPDATED,
      }]],
      ['FROM "User" u', [{ id: 'user-1' }]],
      ['FROM "InboxAutoReplyRule" a', [{
        tenantId: TENANT_ID, id: 'rule-1', name: 'Price',
        triggerKeywords: ['দাম'], replyBody: 'x', channel: null,
        isEnabled: true, createdAt: CREATED, updatedAt: UPDATED,
      }]],
    ]);
    const svc = makeService(prisma, database, enabledFlags());
    await expect(inTenant(() => svc.assertConversation('conv-1'))).resolves.toEqual({
      id: 'conv-1', channel: 'WEBSITE',
    });
    const bulk: any = await inTenant(() =>
      svc.bulkConversations({
        ids: ['conv-1'], action: 'assign', assignedToUserId: 'user-1',
      } as never),
    );
    expect(bulk.updated).toBe(1);
    expect((prisma.inboxConversation as any).updateMany).toHaveBeenCalled();
    await inTenant(() =>
      svc.updateAutoReplyRule('rule-1', { isEnabled: false } as never),
    );
    expect(prisma.inboxAutoReplyRule.update).toHaveBeenCalled();
    expect(prisma.userProfile.findFirst).not.toHaveBeenCalled();
    expect(prisma.inboxAutoReplyRule.findFirst).not.toHaveBeenCalled();
    expectNoSecrets(calls);
  });

  it('channels: website status-only, entity, reactions, known visitor', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase([
      ['FROM "InboxChannelConnection" conn', [{ status: 'DISCONNECTED' }]],
      ['FROM "SalesChannelEntity" e', [{
        tenantId: TENANT_ID, id: 'ent-1', channel: 'MESSAGING',
        platform: 'facebook', name: 'Page', username: null, link: null,
        phone: null, address: null, note: null, logoUrl: null, icon: null,
        isActive: true, sortOrder: 0, createdAt: CREATED, updatedAt: CREATED,
      }]],
      ['FROM "InboxMessageReaction" r', [{
        messageId: 'msg-1', emoji: '👍', actorType: 'STAFF',
        actorKey: 'user-1', actorUserId: 'user-1',
      }]],
      ['FROM "CustomerPhone" ph', [{ id: 'cust-9', name: 'Linked Name' }]],
      ['FROM "CustomerProfile" cp', []],
      ['FROM "InboxConversation" c', []],
      ['FROM "Order" o', []],
    ]);
    const svc = makeChannels(prisma, database, enabledFlags(), {
      canUse: () => true,
    });
    await expect(svc.websiteChatEnabled(TENANT_ID)).resolves.toBe(false);
    const entity: any = await svc.assertEntityForChannel(
      TENANT_ID, 'MESSENGER' as never, 'ent-1',
    );
    expect(entity.name).toBe('Page');
    const reactions = await (svc as any).messageReactions(TENANT_ID, 'msg-1');
    expect(reactions).toHaveLength(1);
    const known = await (svc as any).lookupKnownVisitor(
      TENANT_ID, '+8801711111111',
    );
    expect(known).toEqual({ name: 'Linked Name', customerId: 'cust-9' });
    expect(prisma.inboxChannelConnection.findFirst).not.toHaveBeenCalled();
    expect(prisma.salesChannelEntity.findFirst).not.toHaveBeenCalled();
    const websiteSql = calls.find((c) =>
      c.sql.includes('InboxChannelConnection'),
    )!;
    expect(websiteSql.sql).toContain('SELECT conn.status');
    expectNoSecrets(calls);
  });
});
