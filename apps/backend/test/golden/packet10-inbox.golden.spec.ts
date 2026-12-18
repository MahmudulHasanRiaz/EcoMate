import { InboxDrizzleRepository } from '../../src/inbox/inbox-drizzle.repository';
import { assertZeroDiff } from './canonical';
import {
  bootPacket10,
  expectRlsPosture,
  TENANT_A,
  TENANT_B,
  W,
  type Packet10Db,
} from './packet10-harness';

/**
 * Golden equivalence + isolation, packet10 owed golden:
 * 'inbox.reads' (35 Prisma sites). Every public method on
 * real embedded PG: overview aggregates, keyset conversation
 * list (all sorts/cursor/filters incl. escaped search),
 * detail/thread/messages keyset page + delta, reactions,
 * sender names, tags/saved/auto-reply, staff rows/performance,
 * entities, media existence. Credential columns seeded with
 * sentinel values and asserted absent from every result.
 * B tenant carries same-id conversation/connection/message.
 */

const TABLES = [
  'InboxAutoReplyRule', 'InboxChannelConnection', 'InboxConversation',
  'InboxConversationTag', 'InboxMessage', 'InboxMessageReaction',
  'InboxSavedReply', 'InboxTag', 'Media', 'Order',
  'SalesChannelEntity', 'User',
];

let h: Packet10Db;
let repo: InboxDrizzleRepository;

const T = (s: string) => `2026-02-05 ${s}`;

async function seedAll(): Promise<void> {
  await h.seed(TENANT_A, 'SalesChannelEntity', [
    { id: 'ent-a1', channel: 'MESSAGING', platform: 'FACEBOOK', name: 'ZAMMAM Page', username: 'zammam', phone: '+8801700000000', isActive: true, sortOrder: 1, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'ent-a2', channel: 'MESSAGING', platform: 'INSTAGRAM', name: 'IG Shop', username: 'igshop', isActive: true, sortOrder: 2, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'ent-web', channel: 'WEBSITE', platform: null, name: 'Web', isActive: true, sortOrder: 3, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'SalesChannelEntity', [
    { id: 'ent-a1', channel: 'MESSAGING', platform: 'FACEBOOK', name: 'B Page', username: 'bpage', isActive: true, sortOrder: 1, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'InboxChannelConnection', [
    { id: 'conn-a1', channel: 'MESSENGER', status: 'CONNECTED', externalAccountId: 'page-1', displayName: 'ZAMMAM Page', salesChannelEntityId: 'ent-a1', credentialRef: 'SECRET-REF', accessTokenEnc: 'SECRET-TOKEN', refreshTokenEnc: 'SECRET-REFRESH', scopes: ['SECRET-SCOPE'], metadata: {}, connectedAt: W('2026-01-01'), createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'conn-a2', channel: 'INSTAGRAM', status: 'CONNECTED', externalAccountId: 'ig-1', displayName: 'IG Shop', salesChannelEntityId: 'ent-a2', accessTokenEnc: 'SECRET-2', metadata: {}, connectedAt: W('2026-01-01'), createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'InboxChannelConnection', [
    { id: 'conn-a1', channel: 'WHATSAPP', status: 'CONNECTED', externalAccountId: 'wa-b', displayName: 'B Conn', salesChannelEntityId: 'ent-a1', accessTokenEnc: 'SECRET-B', metadata: {}, connectedAt: W('2026-01-01'), createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  const conv = (id: string, extra: Record<string, unknown>) => ({
    id, connectionId: 'conn-a1', channel: 'MESSENGER',
    externalThreadId: `thread-${id}`, customerId: null, customerName: null,
    customerPhone: null, status: 'OPEN', assignedToUserId: null,
    unreadCount: 0, lastMessageAt: T('10:00:00'), lastMessagePreview: 'hi',
    createdAt: T('09:00:00'), updatedAt: T('10:00:00'), ...extra,
  });
  await h.seed(TENANT_A, 'InboxConversation', [
    conv('conv-a1', { customerId: 'cust-a1', customerName: 'রহিম 100%_x', customerPhone: '+8801711111111', assignedToUserId: 'user-a1', unreadCount: 3, lastMessagePreview: 'দাম কত?', firstResponseAt: T('09:30:00'), customerReadThroughAt: T('09:15:00'), staffReadThroughAt: T('09:45:00'), updatedAt: T('12:00:00') }),
    conv('conv-a2', { channel: 'INSTAGRAM', connectionId: 'conn-a2', customerName: 'Karim', status: 'PENDING', unreadCount: 1, updatedAt: T('11:00:00'), createdAt: T('08:00:00') }),
    conv('conv-a3', { customerId: 'cust-a2', customerName: 'Selina', status: 'RESOLVED', assignedToUserId: 'user-a1', unreadCount: 0, resolvedAt: T('13:00:00'), updatedAt: T('13:00:00'), createdAt: T('07:00:00'), firstResponseAt: T('07:20:00') }),
    conv('conv-a4', { connectionId: 'conn-gone', customerName: 'NoConn', status: 'OPEN', unreadCount: 5, updatedAt: T('10:30:00'), createdAt: T('10:00:00') }),
  ]);
  await h.seed(TENANT_B, 'InboxConversation', [
    conv('conv-a1', { channel: 'WHATSAPP', customerName: 'B Customer', unreadCount: 99, updatedAt: T('23:00:00') }),
  ]);
  await h.seed(TENANT_A, 'InboxTag', [
    { id: 'tag-a1', name: 'VIP', color: '#f00', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'tag-a2', name: 'urgent', color: '#00f', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'InboxTag', [
    { id: 'tag-a1', name: 'BTag', color: '#0f0', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'InboxConversationTag', [
    { conversationId: 'conv-a1', tagId: 'tag-a2', createdAt: T('09:05:00') },
    { conversationId: 'conv-a1', tagId: 'tag-a1', createdAt: T('09:06:00') },
    { conversationId: 'conv-a2', tagId: 'tag-gone', createdAt: T('09:07:00') },
  ]);
  await h.seed(TENANT_B, 'InboxConversationTag', [
    { conversationId: 'conv-a1', tagId: 'tag-a1', createdAt: T('09:05:00') },
  ]);
  const msg = (id: string, conversationId: string, direction: string, at: string, extra: Record<string, unknown> = {}) => ({
    id, conversationId, direction, body: `body-${id}`, status: 'SENT',
    attempts: 0, metadata: { k: id }, mediaStatus: 'NONE',
    createdAt: at, updatedAt: at, ...extra,
  });
  await h.seed(TENANT_A, 'InboxMessage', [
    msg('msg-a1', 'conv-a1', 'INBOUND', T('09:00:00'), { body: 'আসসালামু আলাইকুম' }),
    msg('msg-a2', 'conv-a1', 'OUTBOUND', T('09:30:00'), { senderUserId: 'user-a1' }),
    msg('msg-a3', 'conv-a1', 'INBOUND', T('10:00:00')),
    msg('msg-a4', 'conv-a1', 'INTERNAL_NOTE', T('10:00:00'), { senderUserId: 'user-a1' }),
    msg('msg-a5', 'conv-a1', 'OUTBOUND', T('11:00:00'), { senderUserId: 'user-gone' }),
    msg('msg-b2', 'conv-a2', 'INBOUND', T('08:30:00')),
  ]);
  await h.seed(TENANT_B, 'InboxMessage', [
    msg('msg-a1', 'conv-a1', 'INBOUND', T('09:00:00'), { body: 'B body' }),
  ]);
  await h.seed(TENANT_A, 'InboxMessageReaction', [
    { id: 'react-a1', messageId: 'msg-a1', actorType: 'CUSTOMER', actorKey: 'cust', emoji: '❤️', createdAt: T('09:10:00'), updatedAt: T('09:10:00') },
    { id: 'react-a2', messageId: 'msg-a1', actorType: 'STAFF', actorKey: 'user-a1', actorUserId: 'user-a1', emoji: '👍', createdAt: T('09:11:00'), updatedAt: T('09:11:00') },
  ]);
  await h.seed(TENANT_B, 'InboxMessageReaction', [
    { id: 'react-b1', messageId: 'msg-a1', actorType: 'CUSTOMER', actorKey: 'b', emoji: '😡', createdAt: T('09:10:00'), updatedAt: T('09:10:00') },
  ]);
  await h.seed(TENANT_A, 'User', [
    { id: 'user-a1', firstName: 'Arif', lastName: 'Hossain', email: 'a@x.test', betterAuthUserId: 'ba-a1', status: 'active', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'user-a2', firstName: 'Bina', lastName: 'Roy', email: 'b@x.test', betterAuthUserId: null, status: 'active', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'user-off', firstName: 'Off', lastName: 'User', email: 'off@x.test', status: 'inactive', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'User', [
    { id: 'user-a1', firstName: 'B', lastName: 'Staff', email: 'bs@x.test', status: 'active', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'InboxSavedReply', [
    { id: 'sr-a1', title: 'Greeting', body: 'Hello', channel: 'MESSENGER', isActive: true, createdByUserId: 'user-a1', createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
    { id: 'sr-a2', title: 'Any channel', body: 'Hi', channel: null, isActive: true, createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
    { id: 'sr-a3', title: 'Old', body: 'Bye', channel: 'MESSENGER', isActive: false, createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
  ]);
  await h.seed(TENANT_A, 'InboxAutoReplyRule', [
    { id: 'rule-a1', name: 'Price', triggerKeywords: ['দাম', 'price'], replyBody: 'দাম ১৫০০ টাকা', channel: 'MESSENGER', isEnabled: true, createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
  ]);
  await h.seed(TENANT_A, 'Media', [
    { id: 'media-a1', filename: 'a.jpg', url: '/a.jpg', mimeType: 'image/jpeg', size: 10, processingStatus: 'READY', createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
  ]);
  await h.seed(TENANT_B, 'Media', [
    { id: 'media-b1', filename: 'b.jpg', url: '/b.jpg', mimeType: 'image/jpeg', size: 10, processingStatus: 'READY', createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
  ]);
  await h.seed(TENANT_A, 'Order', [
    { id: 'ord-a1', displayId: 'ORD-1', kind: 'SALE', customerId: 'cust-a1', total: '100.00', createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
  ]);
}

beforeAll(async () => {
  h = await bootPacket10('packet10-inbox-schema.sql', 'packet10-inbox');
  repo = new InboxDrizzleRepository(h.db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await h?.stop();
}, 60_000);

const noSecrets = (v: unknown) =>
  expect(JSON.stringify(v)).not.toContain('SECRET');

describe('inbox.reads golden', () => {
  it('overview aggregates exact; B unread excluded', async () => {
    const o = await repo.overview(TENANT_A, 'user-a1');
    expect(o.byStatusRows).toEqual([
      { status: 'OPEN', _count: { _all: 2 } },
      { status: 'PENDING', _count: { _all: 1 } },
      { status: 'RESOLVED', _count: { _all: 1 } },
    ]);
    expect(o.byChannelRows).toEqual([
      { channel: 'INSTAGRAM', _count: { _all: 1 } },
      { channel: 'MESSENGER', _count: { _all: 3 } },
    ]);
    expect(o.unread._sum.unreadCount).toBe(9);
    expect(o.awaitingReply).toBe(3);
    expect(o.unassigned).toBe(2);
    expect(o.unreadConversations).toBe(3);
    expect(o.mine).toBe(1);
    expect(o.byConnectionRows.map((r) => r.connectionId))
      .toEqual(['conn-a1', 'conn-a2', 'conn-gone']);
    const old = await h.oldQuery(
      TENANT_A,
      `SELECT status, count(*)::int AS total FROM "InboxConversation"
       GROUP BY status ORDER BY status`,
      [],
    );
    assertZeroDiff('overview byStatus', old.map((r) => ({
      status: r.status, _count: { _all: r.total },
    })), o.byStatusRows);
    const bo = await repo.overview(TENANT_B);
    expect(bo.unread._sum.unreadCount).toBe(99);
    expect(bo.mine).toBe(0);
  });

  it('entity/connection validation reads + isolation', async () => {
    expect(await repo.entityForList(TENANT_A, 'ent-a1'))
      .toEqual({ id: 'ent-a1', channel: 'MESSAGING', platform: 'FACEBOOK' });
    expect(await repo.entityForList(TENANT_B, 'ent-a1'))
      .toEqual({ id: 'ent-a1', channel: 'MESSAGING', platform: 'FACEBOOK' });
    expect(await repo.entityForList(TENANT_A, 'nope')).toBeNull();
    expect(await repo.connectionForList(TENANT_A, 'conn-a1'))
      .toEqual({ id: 'conn-a1', channel: 'MESSENGER' });
    expect(await repo.connectionForList(TENANT_B, 'conn-a1'))
      .toEqual({ id: 'conn-a1', channel: 'WHATSAPP' });
    noSecrets(await repo.connectionForList(TENANT_A, 'conn-a1'));
  });

  it('listConversations sorts/cursor/filters/search-escape/tags/connection', async () => {
    const newest = await repo.listConversations(TENANT_A, { sort: 'newest' }, 10);
    expect(newest.total).toBe(4);
    expect(newest.rows.map((r) => r.id))
      .toEqual(['conv-a3', 'conv-a1', 'conv-a2', 'conv-a4']);
    const a1 = newest.rows.find((r) => r.id === 'conv-a1')!;
    expect(a1.customerName).toBe('রহিম 100%_x');
    expect(a1.tags.map((t) => t.tagId)).toEqual(['tag-a1', 'tag-a2']);
    expect(a1.tags[0].tag?.name).toBe('VIP');
    expect(a1.connection?.displayName).toBe('ZAMMAM Page');
    expect(a1.connection?.salesChannelEntity?.name).toBe('ZAMMAM Page');
    const a4 = newest.rows.find((r) => r.id === 'conv-a4')!;
    expect(a4.connection).toBeNull();
    const a2 = newest.rows.find((r) => r.id === 'conv-a2')!;
    expect(a2.tags[0].tag).toBeNull();
    noSecrets(newest);

    const oldest = await repo.listConversations(TENANT_A, { sort: 'oldest' }, 10);
    expect(oldest.rows.map((r) => r.id))
      .toEqual(['conv-a3', 'conv-a2', 'conv-a1', 'conv-a4']);
    const unread = await repo.listConversations(TENANT_A, { sort: 'unread' }, 10);
    expect(unread.rows.map((r) => r.id))
      .toEqual(['conv-a4', 'conv-a1', 'conv-a2', 'conv-a3']);
    const waiting = await repo.listConversations(TENANT_A, { sort: 'waiting' }, 10);
    expect(waiting.rows.map((r) => r.id))
      .toEqual(['conv-a4', 'conv-a2', 'conv-a1', 'conv-a3']);

    // Keyset cursor: page after conv-a1 in newest order.
    const page = await repo.listConversations(TENANT_A, {
      sort: 'newest',
      cursor: { at: new Date('2026-02-05T12:00:00.000Z'), id: 'conv-a1', unreadCount: 3 },
    }, 10);
    expect(page.rows.map((r) => r.id)).toEqual(['conv-a2', 'conv-a4']);
    expect(page.total).toBe(4);

    const byTag = await repo.listConversations(TENANT_A, { sort: 'newest', tagName: 'vip' }, 10);
    expect(byTag.rows.map((r) => r.id)).toEqual(['conv-a1']);
    const byTagId = await repo.listConversations(TENANT_A, { sort: 'newest', tagId: 'tag-a2' }, 10);
    expect(byTagId.total).toBe(1);
    const hasOrders = await repo.listConversations(TENANT_A, { sort: 'newest', orderState: 'has_orders' }, 10);
    expect(hasOrders.rows.map((r) => r.id)).toEqual(['conv-a1']);
    const noOrders = await repo.listConversations(TENANT_A, { sort: 'newest', orderState: 'no_orders' }, 10);
    expect(noOrders.total).toBe(3);
    const matched = await repo.listConversations(TENANT_A, { sort: 'newest', customerState: 'matched' }, 10);
    expect(matched.total).toBe(2);
    const unassigned = await repo.listConversations(TENANT_A, { sort: 'newest', assignedToUserId: null }, 10);
    expect(unassigned.total).toBe(2);
    const entity = await repo.listConversations(TENANT_A, { sort: 'newest', entityId: 'ent-a2' }, 10);
    expect(entity.rows.map((r) => r.id)).toEqual(['conv-a2']);
    // Escaped search: literal %_ must match, wildcard widening must not.
    const literal = await repo.listConversations(TENANT_A, { sort: 'newest', search: '100%_x' }, 10);
    expect(literal.rows.map((r) => r.id)).toEqual(['conv-a1']);
    const widened = await repo.listConversations(TENANT_A, { sort: 'newest', search: '100%y' }, 10);
    expect(widened.total).toBe(0);
    const bangla = await repo.listConversations(TENANT_A, { sort: 'newest', search: 'দাম' }, 10);
    expect(bangla.rows.map((r) => r.id)).toEqual(['conv-a1']);

    const bList = await repo.listConversations(TENANT_B, { sort: 'newest' }, 10);
    expect(bList.total).toBe(1);
    expect(bList.rows[0].customerName).toBe('B Customer');
    expect(bList.rows[0].tags[0].tag?.name).toBe('BTag');
    noSecrets(bList);
  });

  it('responseTimeStats latency + pending; empty input', async () => {
    expect((await repo.responseTimeStats(TENANT_A, [])).size).toBe(0);
    const stats = await repo.responseTimeStats(
      TENANT_A, ['conv-a1'], new Date('2026-02-05T12:00:00.000Z'),
    );
    const s = stats.get('conv-a1')!;
    // Segments: inbound 09:00 -> outbound 09:30 (30m);
    // inbound 10:00 (+note) -> outbound 11:00 (60m).
    expect(s.count).toBe(2);
    expect(s.fastestMs).toBe(30 * 60 * 1000);
    expect(s.slowestMs).toBe(60 * 60 * 1000);
    expect(s.averageMs).toBe(45 * 60 * 1000);
    const bStats = await repo.responseTimeStats(
      TENANT_B, ['conv-a1'], new Date('2026-02-05T12:00:00.000Z'),
    );
    expect(bStats.size).toBe(0);
  });

  it('conversationDetail/thread/exists + cross-tenant body isolation', async () => {
    const detail = await repo.conversationDetail(TENANT_A, 'conv-a1', 3);
    expect(detail.conversation?.customerName).toBe('রহিম 100%_x');
    expect(detail.messageCount).toBe(5);
    expect(detail.messagesDesc.map((m) => m.id))
      .toEqual(['msg-a5', 'msg-a4', 'msg-a3']);
    noSecrets(detail);
    expect(await repo.conversationDetail(TENANT_A, 'nope', 3))
      .toEqual({ conversation: null, messagesDesc: [], messageCount: 0 });
    const bDetail = await repo.conversationDetail(TENANT_B, 'conv-a1', 10);
    expect(bDetail.messageCount).toBe(1);
    expect(bDetail.messagesDesc[0].body).toBe('B body');

    expect(await repo.conversationExists(TENANT_A, 'conv-a1')).toEqual({ id: 'conv-a1' });
    expect(await repo.conversationExists(TENANT_A, 'conv-b-only')).toBeNull();
    const thread = await repo.threadMessagesDesc(TENANT_A, 'conv-a1', 2);
    expect(thread.map((m) => m.id)).toEqual(['msg-a5', 'msg-a4']);
    expect(thread[0].metadata).toEqual({ k: 'msg-a5' });
  });

  it('reactions + sender names fallbacks', async () => {
    const reactions = await repo.reactionsForMessages(TENANT_A, ['msg-a1']);
    expect(reactions.map((r) => r.emoji)).toEqual(['❤️', '👍']);
    expect(await repo.reactionsForMessages(TENANT_A, [])).toEqual([]);
    const bReactions = await repo.reactionsForMessages(TENANT_B, ['msg-a1']);
    expect(bReactions.map((r) => r.emoji)).toEqual(['😡']);

    const named = await repo.attachSenderNames(TENANT_A, [
      { conversationId: 'conv-a1', direction: 'INBOUND', senderUserId: null },
      { conversationId: 'conv-a1', direction: 'OUTBOUND', senderUserId: 'user-a1' },
      { conversationId: 'conv-a1', direction: 'OUTBOUND', senderUserId: 'user-gone' },
      { conversationId: 'conv-gone', direction: 'INBOUND', senderUserId: null },
    ]);
    expect(named.map((n) => [n.senderName, n.senderRole])).toEqual([
      ['রহিম 100%_x', 'customer'],
      ['Arif Hossain', null],
      ['Staff', null],
      ['Customer', 'customer'],
    ]);
  });

  it('tags/saved replies/auto-reply/staff rows', async () => {
    expect((await repo.listTags(TENANT_A)).map((t) => t.name))
      .toEqual(['VIP', 'urgent']);
    expect((await repo.listTags(TENANT_B)).map((t) => t.name)).toEqual(['BTag']);
    expect((await repo.listSavedReplies(TENANT_A)).map((s) => s.id))
      .toEqual(['sr-a2', 'sr-a1', 'sr-a3']);
    expect((await repo.listSavedReplies(TENANT_A, 'MESSENGER')).map((s) => s.id))
      .toEqual(['sr-a2', 'sr-a1', 'sr-a3']);
    expect((await repo.listSavedReplies(TENANT_A, 'WHATSAPP')).map((s) => s.id))
      .toEqual(['sr-a2']);
    const rules = await repo.listAutoReplyRules(TENANT_A);
    expect(rules[0].triggerKeywords).toEqual(['দাম', 'price']);
    expect(await repo.listAutoReplyRules(TENANT_B)).toEqual([]);
    expect(await repo.staffNameRow(TENANT_A, 'user-a1'))
      .toEqual({ firstName: 'Arif', lastName: 'Hossain' });
    expect(await repo.staffNameRow(TENANT_B, 'user-a1'))
      .toEqual({ firstName: 'B', lastName: 'Staff' });
    expect((await repo.staffCandidateUsers(TENANT_A)).map((u) => u.id))
      .toEqual(['user-a1', 'user-a2']);
    expect(await repo.userNames(TENANT_A, ['user-a2', 'user-gone']))
      .toEqual([{ id: 'user-a2', firstName: 'Bina', lastName: 'Roy' }]);
  });

  it('staffPerformanceRows counts + first-response avg', async () => {
    const perf = await repo.staffPerformanceRows(TENANT_A);
    expect(perf.counts).toEqual([
      { assignedToUserId: 'user-a1', status: 'OPEN', _count: { _all: 1 } },
      { assignedToUserId: 'user-a1', status: 'RESOLVED', _count: { _all: 1 } },
    ]);
    expect(perf.responded).toHaveLength(1);
    expect(perf.responded[0].firstResponseCount).toBe(2);
    // conv-a1: 30m, conv-a3: 20m -> avg 25m.
    expect(Number(perf.responded[0].avgFirstResponseMs)).toBe(25 * 60 * 1000);
    expect((await repo.staffPerformanceRows(TENANT_B)).counts).toEqual([]);
  });

  it('listEntities platform filter + connections, no secrets', async () => {
    const all = await repo.listEntities(TENANT_A, null);
    expect(all.entities.map((e) => e.id)).toEqual(['ent-a1', 'ent-a2']);
    expect(all.connections.map((c) => c.id)).toEqual(['conn-a1', 'conn-a2']);
    noSecrets(all);
    const fb = await repo.listEntities(TENANT_A, 'FACEBOOK');
    expect(fb.entities.map((e) => e.id)).toEqual(['ent-a1']);
    const bAll = await repo.listEntities(TENANT_B, null);
    expect(bAll.entities[0].name).toBe('B Page');
    expect(bAll.connections[0].displayName).toBe('B Conn');
    noSecrets(bAll);
  });

  it('messagePage keyset + publicOnly + watermarks; messagesAfter delta', async () => {
    const page = await repo.messagePage(TENANT_A, 'conv-a1', null, false, 2);
    expect(page.rows.map((m) => m.id)).toEqual(['msg-a5', 'msg-a4', 'msg-a3']);
    expect(page.conversation?.customerReadThroughAt?.toISOString())
      .toBe('2026-02-05T09:15:00.000Z');
    const cursorPage = await repo.messagePage(
      TENANT_A, 'conv-a1',
      { at: new Date('2026-02-05T10:00:00.000Z'), id: 'msg-a4' },
      false, 10,
    );
    expect(cursorPage.rows.map((m) => m.id)).toEqual(['msg-a3', 'msg-a2', 'msg-a1']);
    expect(cursorPage.rows[2].reactions.map((r) => r.emoji)).toEqual(['❤️', '👍']);
    const publicPage = await repo.messagePage(TENANT_A, 'conv-a1', null, true, 10);
    expect(publicPage.rows.map((m) => m.id))
      .toEqual(['msg-a5', 'msg-a3', 'msg-a2', 'msg-a1']);
    const missing = await repo.messagePage(TENANT_A, 'conv-gone', null, false, 10);
    expect(missing.rows).toEqual([]);
    expect(missing.conversation).toBeNull();

    const delta = await repo.messagesAfter(TENANT_A, {
      conversationId: 'conv-a1',
      cursor: { at: new Date('2026-02-05T10:00:00.000Z'), id: 'msg-a3' },
      limit: 10,
    });
    // Strictly after (10:00,msg-a3): same-timestamp msg-a4 kept, cursor not replayed.
    expect(delta.map((m) => m.id)).toEqual(['msg-a4', 'msg-a5']);
    const deltaPublic = await repo.messagesAfter(TENANT_A, {
      conversationId: 'conv-a1', publicOnly: true, cursor: null, limit: 10,
    });
    expect(deltaPublic.map((m) => m.id))
      .toEqual(['msg-a1', 'msg-a2', 'msg-a3', 'msg-a5']);
    const bDelta = await repo.messagesAfter(TENANT_B, {
      conversationId: 'conv-a1', cursor: null, limit: 10,
    });
    expect(bDelta.map((m) => m.body)).toEqual(['B body']);
  });

  it('existingMediaIds own only', async () => {
    expect(await repo.existingMediaIds(TENANT_A, ['media-a1', 'media-b1', 'nope']))
      .toEqual([{ id: 'media-a1' }]);
    expect(await repo.existingMediaIds(TENANT_A, [])).toEqual([]);
  });

  it('catalog RLS posture + no-GUC sees 0', async () => {
    await expectRlsPosture(h, TABLES, 'InboxConversation');
  });
});
