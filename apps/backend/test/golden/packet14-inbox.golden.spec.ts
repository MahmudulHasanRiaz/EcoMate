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
 * Golden equivalence + isolation, packet14 inbox expansion
 * (30 sites on the existing 'inbox.reads' closure): the
 * customerSummary cluster (Decimal ::text), guard/display
 * reads, websiteChatEnabled status-only, messageReactions,
 * lookupKnownVisitor. Tenant B carries same-id rows with
 * different values; credential columns seeded with SECRET
 * sentinels and asserted absent from every result.
 */

const TABLES = [
  'CustomerAddress', 'CustomerPhone', 'CustomerProfile',
  'InboxAutoReplyRule', 'InboxChannelConnection',
  'InboxConversation', 'InboxConversationTag', 'InboxMessage',
  'InboxMessageReaction', 'InboxSavedReply', 'InboxTag',
  'Media', 'Order', 'OrderStatus', 'SalesChannelEntity', 'User',
];

let h: Packet10Db;
let repo: InboxDrizzleRepository;

async function seedAll(): Promise<void> {
  for (const [tenant, tag] of [
    [TENANT_A, 'A'],
    [TENANT_B, 'B'],
  ] as const) {
    await h.seed(tenant, 'CustomerProfile', [
      {
        id: 'cust-1', name: `${tag} রহিম`, phone: '+8801711111111',
        email: `${tag.toLowerCase()}@x.test`,
        dateOfBirth: W('1990-01-02'), company: null,
        createdAt: W('2026-01-01'), updatedAt: W('2026-01-01'),
      },
    ]);
    await h.seed(tenant, 'CustomerPhone', [
      {
        id: 'phone-1', customerProfileId: 'cust-1',
        phone: '01711111111', source: 'secondary',
        createdAt: W('2026-01-01'),
      },
    ]);
    await h.seed(tenant, 'CustomerAddress', [
      {
        id: 'addr-old', customerProfileId: 'cust-1', type: 'SHIPPING',
        isDefault: false, fullName: 'R', phone: '+8801711111111',
        addressLine: `${tag} Old House`, area: 'Mirpur', thana: null,
        district: 'Dhaka', createdAt: W('2026-01-03'),
        updatedAt: W('2026-01-03'),
      },
      {
        id: 'addr-def', customerProfileId: 'cust-1', type: 'SHIPPING',
        isDefault: true, fullName: 'R', phone: '+8801711111111',
        addressLine: `${tag} Default House`, area: 'Uttara', thana: null,
        district: 'Dhaka', createdAt: W('2026-01-02'),
        updatedAt: W('2026-01-02'),
      },
    ]);
    await h.seed(tenant, 'OrderStatus', [
      { id: 'st-delivered', name: 'Delivered', createdAt: W('2026-01-01') },
      { id: 'st-returned', name: 'Returned', createdAt: W('2026-01-01') },
    ]);
    await h.seed(tenant, 'SalesChannelEntity', [
      {
        id: 'ent-1', channel: 'MESSAGING', platform: 'facebook',
        name: `${tag} Page`, username: null, link: null, phone: null,
        address: null, note: null, logoUrl: null, icon: null,
        isActive: true, sortOrder: 1,
        createdAt: W('2026-01-01'), updatedAt: W('2026-01-01'),
      },
    ]);
    await h.seed(tenant, 'InboxChannelConnection', [
      {
        id: 'conn-web', channel: 'WEBSITE',
        status: tag === 'A' ? 'CONNECTED' : 'DISCONNECTED',
        externalAccountId: 'website', displayName: 'Website chat',
        credentialRef: 'SECRET-REF', accessTokenEnc: 'SECRET-TOKEN',
        refreshTokenEnc: 'SECRET-REFRESH', scopes: ['SECRET-SCOPE'],
        metadata: {}, connectedAt: W('2026-01-01'),
        createdAt: W('2026-01-01'), updatedAt: W('2026-01-01'),
      },
    ]);
    await h.seed(tenant, 'InboxConversation', [
      {
        id: 'conv-1', connectionId: 'conn-web', channel: 'WEBSITE',
        externalThreadId: 'thread-1', customerId: 'cust-1',
        customerName: `${tag} রহিম`, customerPhone: '+8801711111111',
        status: 'OPEN', assignedToUserId: 'user-1', unreadCount: 1,
        lastMessageAt: W('2026-02-05'), lastMessagePreview: 'দাম কত?',
        customerReadThroughAt: W('2026-02-04'),
        createdAt: W('2026-02-01'), updatedAt: W('2026-02-05'),
      },
    ]);
    await h.seed(tenant, 'InboxMessage', [
      {
        id: 'msg-1', conversationId: 'conv-1', direction: 'INBOUND',
        body: `${tag} আসসালামু আলাইকুম`, status: 'RECEIVED', attempts: 0,
        metadata: { k: tag }, mediaStatus: 'ACTIVE',
        createdAt: W('2026-02-05'), updatedAt: W('2026-02-05'),
      },
    ]);
    await h.seed(tenant, 'InboxMessageReaction', [
      {
        id: 'react-1', messageId: 'msg-1', actorType: 'STAFF',
        actorKey: 'user-1', actorUserId: 'user-1', emoji: '👍',
        createdAt: W('2026-02-05'), updatedAt: W('2026-02-05'),
      },
    ]);
    await h.seed(tenant, 'User', [
      {
        id: 'user-1', firstName: tag, lastName: 'Staff',
        email: `${tag.toLowerCase()}s@x.test`, status: 'active',
        createdAt: W('2026-01-01'), updatedAt: W('2026-01-01'),
      },
      {
        id: 'user-off', firstName: 'Off', lastName: 'User',
        email: 'off@x.test', status: 'inactive',
        createdAt: W('2026-01-01'), updatedAt: W('2026-01-01'),
      },
    ]);
    await h.seed(tenant, 'InboxSavedReply', [
      {
        id: 'sr-1', title: 'Greeting', body: 'Hello', channel: null,
        isActive: true, createdAt: W('2026-01-02'),
        updatedAt: W('2026-01-02'),
      },
    ]);
    await h.seed(tenant, 'InboxAutoReplyRule', [
      {
        id: 'rule-1', name: 'Price', triggerKeywords: ['দাম', 'price'],
        replyBody: 'দাম ১৫০০ টাকা', channel: null, isEnabled: true,
        createdAt: W('2026-01-02'), updatedAt: W('2026-01-02'),
      },
    ]);
  }
  await h.seed(TENANT_A, 'Order', [
    {
      id: 'ord-1', displayId: '1001', kind: 'SALE', customerId: 'cust-1',
      statusId: 'st-delivered', total: '1500.50',
      paymentStatus: 'PAID', shippingAddress: { address: 'House 1' },
      customerPhone: '+8801711111111',
      createdAt: W('2026-02-02'), updatedAt: W('2026-02-02'),
    },
    {
      id: 'ord-2', displayId: '1002', kind: 'SALE', customerId: null,
      statusId: 'st-returned', total: '3000.00',
      paymentStatus: 'PAYMENT_PENDING', shippingAddress: {},
      guestPhone: '01711111111',
      createdAt: W('2026-02-03'), updatedAt: W('2026-02-03'),
    },
    {
      id: 'ord-other', displayId: '1003', kind: 'SALE',
      customerId: 'cust-other', statusId: 'st-delivered',
      total: '999.99', paymentStatus: 'PAID', shippingAddress: {},
      customerPhone: '+8801999999999',
      createdAt: W('2026-02-04'), updatedAt: W('2026-02-04'),
    },
  ]);
  await h.seed(TENANT_B, 'Order', [
    {
      id: 'ord-1', displayId: '2001', kind: 'SALE', customerId: 'cust-1',
      statusId: 'st-delivered', total: '77.70',
      paymentStatus: 'PAID', shippingAddress: {},
      customerPhone: '+8801711111111',
      createdAt: W('2026-02-02'), updatedAt: W('2026-02-02'),
    },
  ]);
}

beforeAll(async () => {
  h = await bootPacket10('packet14-inbox-schema.sql', 'packet14-inbox');
  repo = new InboxDrizzleRepository(h.db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await h?.stop();
}, 60_000);

const noSecrets = (v: unknown) =>
  expect(JSON.stringify(v)).not.toContain('SECRET');

describe('inbox.reads packet14 golden', () => {
  it('RLS posture on all tables incl. customer cluster', async () => {
    await expectRlsPosture(h, TABLES, 'CustomerProfile');
  });

  it('customerSummaryRows exact Decimal/grouped/address/range + isolation', async () => {
    const variants = ['+8801711111111', '01711111111', '8801711111111'];
    const rows = await repo.customerSummaryRows(TENANT_A, 'cust-1', variants);
    expect(rows).not.toBeNull();
    expect(rows!.profile?.name).toBe('A রহিম');
    expect(rows!.grouped).toEqual([
      { statusId: 'st-delivered', _count: { _all: 1 } },
      { statusId: 'st-returned', _count: { _all: 1 } },
    ]);
    expect(rows!.recentOrders.map((o) => o.id)).toEqual(['ord-2', 'ord-1']);
    expect(rows!.recentOrders[1].total.toString()).toBe('1500.5');
    expect(rows!.recentOrders[1].status.name).toBe('Delivered');
    expect(rows!.addressRow?.addressLine).toBe('A Default House');
    expect(rows!.conversationRange._count._all).toBe(1);
    expect(rows!.spentAgg._sum.total?.toString()).toBe('4500.5');
    // Old-shape (Prisma under RLS alone) zero-diff on grouped.
    const old = await h.oldQuery(
      TENANT_A,
      `SELECT "statusId", count(*)::int AS total FROM "Order"
       WHERE "customerId" = 'cust-1' OR "customerPhone" = ANY($1::text[])
          OR "guestPhone" = ANY($1::text[])
          OR "secondaryPhone" = ANY($1::text[])
       GROUP BY "statusId" ORDER BY "statusId"`,
      [variants],
    );
    assertZeroDiff(
      'customerSummary grouped',
      old.map((r) => ({
        statusId: r.statusId,
        _count: { _all: r.total },
      })),
      rows!.grouped,
    );
    // Linked-phone resolution (no customerId) finds same profile.
    const byPhone = await repo.customerSummaryRows(TENANT_A, null, variants);
    expect(byPhone!.profile?.id).toBe('cust-1');
    // Empty branch + cross-tenant isolation (B totals differ).
    expect(await repo.customerSummaryRows(TENANT_A, null, [])).toBeNull();
    const b = await repo.customerSummaryRows(TENANT_B, 'cust-1', variants);
    expect(b!.profile?.name).toBe('B রহিম');
    expect(b!.spentAgg._sum.total?.toString()).toBe('77.7');
    expect(b!.recentOrders.map((o) => o.displayId)).toEqual(['2001']);
    noSecrets(rows);
  });

  it('guard reads exact + cross-tenant', async () => {
    expect(await repo.activeUserId(TENANT_A, 'user-1')).toEqual({ id: 'user-1' });
    expect(await repo.activeUserId(TENANT_A, 'user-off')).toBeNull();
    expect(await repo.activeUserId(TENANT_A, 'nope')).toBeNull();

    const guard = await repo.conversationGuard(TENANT_A, 'conv-1');
    expect(guard?.channel).toBe('WEBSITE');
    expect(guard?.lastMessagePreview).toBe('দাম কত?');
    expect(guard?.customerReadThroughAt?.toISOString()).toBe(
      '2026-02-04T10:00:00.000Z',
    );
    expect(await repo.conversationGuard(TENANT_A, 'nope')).toBeNull();

    const row = await repo.conversationRow(TENANT_B, 'conv-1');
    expect(row?.customerName).toBe('B রহিম');
    expect(row).not.toHaveProperty('connection');
    expect(row).not.toHaveProperty('tags');

    const msg = await repo.messageRow(TENANT_A, 'conv-1', 'msg-1');
    expect(msg?.body).toBe('A আসসালামু আলাইকুম');
    expect(msg?.metadata).toEqual({ k: 'A' });
    expect(await repo.messageRow(TENANT_A, 'conv-other', 'msg-1')).toBeNull();

    expect(await repo.savedReplyId(TENANT_A, 'sr-1')).toEqual({ id: 'sr-1' });
    expect(await repo.savedReplyId(TENANT_A, 'nope')).toBeNull();

    const rule = await repo.autoReplyRuleRow(TENANT_A, 'rule-1');
    expect(rule?.triggerKeywords).toEqual(['দাম', 'price']);
    expect(rule?.isEnabled).toBe(true);

    const entity = await repo.entityRow(TENANT_A, 'ent-1');
    expect(entity?.name).toBe('A Page');
    expect((await repo.entityRow(TENANT_B, 'ent-1'))?.name).toBe('B Page');
    noSecrets([guard, row, msg, rule, entity]);
  });

  it('website status-only, reactions, known visitor + isolation', async () => {
    expect(await repo.websiteConnectionStatus(TENANT_A)).toEqual({
      status: 'CONNECTED',
    });
    expect(await repo.websiteConnectionStatus(TENANT_B)).toEqual({
      status: 'DISCONNECTED',
    });
    const reactions = await repo.messageReactions(TENANT_A, 'msg-1');
    expect(reactions).toEqual([
      {
        messageId: 'msg-1', emoji: '👍', actorType: 'STAFF',
        actorKey: 'user-1', actorUserId: 'user-1',
      },
    ]);
    const known = await repo.knownVisitorRows(TENANT_A, [
      '+8801711111111', '01711111111',
    ]);
    expect(known.linked).toEqual({ id: 'cust-1', name: 'A রহিম' });
    expect(known.profile?.id).toBe('cust-1');
    expect(known.prior?.customerName).toBe('A রহিম');
    // Latest matching order is the guest order ord-2.
    expect(known.order?.customerId).toBeNull();
    const knownB = await repo.knownVisitorRows(TENANT_B, [
      '+8801711111111', '01711111111',
    ]);
    expect(knownB.linked?.name).toBe('B রহিম');
    noSecrets([reactions, known]);
  });
});
