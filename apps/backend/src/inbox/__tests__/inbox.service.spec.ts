import { attachSqlFake, installTenantContext } from './sql-fake';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { InboxService } from '../inbox.service';
import { runWithTenant } from '../../tenancy/tenant-context';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';

function mockPrisma() {
  return {
    inboxChannelConnection: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      upsert: jest
        .fn()
        .mockImplementation(async ({ create, update }: any) => ({
          id: 'conn-1',
          externalAccountId: null,
          displayName: null,
          lastError: null,
          connectedAt: null,
          ...create,
          ...update,
        })),
    },
    inboxConversation: {
      groupBy: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({
        _sum: { unreadCount: 0 },
        _min: { createdAt: null },
        _max: { createdAt: null },
        _count: { _all: 0 },
      }),
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest
        .fn()
        .mockImplementation(async ({ where, data }: any) => ({
          id: where.id,
          tags: [],
          ...data,
        })),
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
    inboxMessage: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      create: jest
        .fn()
        .mockImplementation(async ({ data }: any) => ({
          id: 'msg-1',
          createdAt: new Date('2026-12-06T10:00:00Z'),
          ...data,
        })),
    },
    inboxTag: {
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest
        .fn()
        .mockImplementation(async ({ create }: any) => ({
          id: 'tag-1',
          color: '#6B7280',
          ...create,
        })),
    },
    inboxConversationTag: {
      upsert: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    inboxSavedReply: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue({ id: 'sr-1' }),
      create: jest
        .fn()
        .mockImplementation(async ({ data }: any) => ({ id: 'sr-1', ...data })),
      update: jest
        .fn()
        .mockImplementation(async ({ where, data }: any) => ({
          id: where.id,
          ...data,
        })),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    inboxAutoReplyRule: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest
        .fn()
        .mockImplementation(async ({ data }: any) => ({ id: 'ar-1', ...data })),
      update: jest
        .fn()
        .mockImplementation(async ({ where, data }: any) => ({
          id: where.id,
          ...data,
        })),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    salesChannelEntity: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'ent-1', ...data })),
    },
    customerProfile: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest
        .fn()
        .mockImplementation(async ({ data }: any) => ({ id: 'cust-new', ...data })),
      update: jest
        .fn()
        .mockImplementation(async ({ where, data }: any) => ({ id: where.id, ...data })),
    },
    customerPhone: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest
        .fn()
        .mockImplementation(async ({ data }: any) => ({ id: 'cp-1', ...data })),
    },
    customerAddress: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest
        .fn()
        .mockImplementation(async ({ data }: any) => ({ id: 'ca-1', ...data })),
    },
    order: {
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      aggregate: jest.fn().mockResolvedValue({
        _sum: { total: 0 },
        _min: { createdAt: null },
        _max: { createdAt: null },
      }),
    },
    payment: { findFirst: jest.fn().mockResolvedValue(null) },
    product: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    productVariantAttributeValue: { findMany: jest.fn().mockResolvedValue([]) },
    orderStatus: { findMany: jest.fn().mockResolvedValue([]) },
    userProfile: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue({ id: 'user-1' }),
    },
    // Response-time badge (list, sql fragment via $queryRaw) + staff
    // first-response aggregate ($queryRawUnsafe).
    $queryRaw: jest.fn().mockResolvedValue([]),
    $queryRawUnsafe: jest.fn().mockResolvedValue([]),
  };
}

function makeService(
  prisma = mockPrisma(),
  extras: {
    channels?: unknown;
    events?: unknown;
    sendQueue?: unknown;
    sendEnqueue?: unknown;
  } = {},
) {
  (prisma as any).user = (prisma as any).userProfile;
  return {
    prisma,
    svc: new InboxService( attachSqlFake(prisma as never) as never,
      extras.channels as never,
      extras.events as never,
      extras.sendQueue as never,
      undefined,
      extras.sendEnqueue as never),
  };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);

const sqlCalls = (prisma: any) => prisma.__sqlCalls as Array<{ sql: string; params: unknown[] }>;

installTenantContext(TENANT);

describe('InboxService channels', () => {
  it('lists all five channels as NOT_CONFIGURED when nothing is connected', async () => {
    const { prisma, svc } = makeService();
    const channels = await inTenant(() => svc.listChannels());
    expect(channels.map((c) => c.channel)).toEqual([
      'MESSENGER',
      'INSTAGRAM',
      'WHATSAPP',
      'TIKTOK',
      'WEBSITE',
    ]);
    for (const c of channels) {
      expect(c.status).toBe('NOT_CONFIGURED');
      expect(c.isConnected).toBe(false);
      expect(c).not.toHaveProperty('credentialRef');
    }
    expect(
      sqlCalls(prisma).some(
        (c) => c.sql.includes('FROM "InboxChannelConnection"') && c.params[0] === TENANT,
      ),
    ).toBe(true);
  });

  it('reflects a real connection row and never exposes credentialRef', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxChannelConnection.findMany.mockResolvedValue([
      {
        id: 'conn-9',
        channel: 'WEBSITE',
        status: 'CONNECTED',
        externalAccountId: null,
        displayName: 'Website chat',
        credentialRef: 'secret-ref',
        lastError: null,
        connectedAt: new Date(),
      },
    ]);
    const channels = await inTenant(() => svc.listChannels());
    const website = channels.find((c) => c.channel === 'WEBSITE');
    expect(website?.isConnected).toBe(true);
    expect(JSON.stringify(channels)).not.toContain('secret-ref');
  });

  it('enable/disable website upserts a tenant-scoped WEBSITE connection', async () => {
    const { prisma, svc } = makeService();
    const enabled = await inTenant(() => svc.enableWebsite());
    expect(enabled.status).toBe('CONNECTED');
    expect(enabled.isConnected).toBe(true);
    expect(prisma.inboxChannelConnection.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId_channel_externalAccountId: {
            tenantId: TENANT,
            channel: 'WEBSITE',
            externalAccountId: 'website',
          },
        },
        create: expect.objectContaining({
          tenantId: TENANT,
          channel: 'WEBSITE',
          status: 'CONNECTED',
        }),
      }),
    );
    const disabled = await inTenant(() => svc.disableWebsite());
    expect(disabled.status).toBe('DISCONNECTED');
    expect(disabled.isConnected).toBe(false);
  });

  it('connect-intent is honest: no OAuth, no URL, never fake-connected', async () => {
    const { svc } = makeService();
    const intent = await inTenant(() => svc.connectIntent('WHATSAPP'));
    expect(intent.status).toBe('NOT_CONFIGURED');
    expect(intent.isConnected).toBe(false);
    expect(intent.oauthConfigured).toBe(false);
    expect(intent.connectUrl).toBeNull();
  });

  it('connect-intent rejects WEBSITE (toggle instead) and unknown channels', async () => {
    const { svc } = makeService();
    await expect(inTenant(() => svc.connectIntent('WEBSITE'))).rejects.toThrow(
      BadRequestException,
    );
    await expect(inTenant(() => svc.connectIntent('EMAIL'))).rejects.toThrow(
      BadRequestException,
    );
  });
});

describe('InboxService conversations', () => {
  it('filters + searches + paginates server-side with tenant scoping', async () => {
    const { prisma, svc } = makeService();
    const rows = [1, 2, 3].map((n) => ({
      id: `conv-${n}`,
      updatedAt: new Date(`2026-12-06T1${n}:00:00Z`),
      tags: [],
    }));
    prisma.inboxConversation.findMany.mockResolvedValue(rows);
    const result = await inTenant(() =>
      svc.listConversations({
        search: 'ayesha',
        channel: 'WHATSAPP',
        status: 'OPEN',
        assigned: 'unassigned',
        limit: 2,
      }),
    );
    const listCall = sqlCalls(prisma).find(
      (c) => c.sql.includes('FROM "InboxConversation" c') && /LIMIT \$\d+/.test(c.sql),
    )!;
    expect(listCall.params[0]).toBe(TENANT);
    expect(listCall.params).toContain('WHATSAPP');
    expect(listCall.params).toContain('OPEN');
    expect(listCall.sql).toContain('c."assignedToUserId" IS NULL');
    expect(listCall.sql).toContain('c."customerName" ILIKE');
    expect(listCall.sql).toContain('c."customerPhone" LIKE');
    expect(listCall.params).toContain('%ayesha%');
    expect(listCall.params[listCall.params.length - 1]).toBe(3); // limit + 1
    expect(result.data).toHaveLength(2);
    expect(result.nextCursor).toBeTruthy();
    // Response-time badge: ONE SQL aggregate for the page (no 2000-row
    // message fetch grouped in JS), tenant-scoped, null when the
    // aggregate returns no row for a conversation.
    expect(prisma.inboxMessage.findMany).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const [statsSql, statsTenant, statsIds] = prisma.$queryRaw.mock.calls[0];
    expect(statsTenant).toBe(TENANT);
    expect(statsIds).toEqual(['conv-1', 'conv-2']);
    expect(statsSql).toContain('tenant_id = $1::uuid');
    expect(statsSql).toContain('LIMIT 2000');
    expect(result.data[0].responseTime).toBeNull();
    expect(result.data[1].responseTime).toBeNull();

    // Cursor round-trips into a keyset AND clause.
    prisma.inboxConversation.findMany.mockResolvedValue([]);
    await inTenant(() =>
      svc.listConversations({ cursor: result.nextCursor as string }),
    );
    const cursorCall = sqlCalls(prisma).filter(
      (c) => c.sql.includes('FROM "InboxConversation" c') && /LIMIT \$\d+/.test(c.sql),
    )[1];
    expect(cursorCall.params[0]).toBe(TENANT);
    expect(cursorCall.sql).toContain('c."updatedAt" <');
    expect(cursorCall.sql).toContain('c.id <');
  });

  it('maps response-time aggregate rows onto list rows (waiting + no-reply stay exact)', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findMany.mockResolvedValue(
      [1, 2, 3].map((n) => ({
        id: `conv-${n}`,
        updatedAt: new Date(`2026-12-06T1${n}:00:00Z`),
        tags: [],
      })),
    );
    // conv-1: two completed segments, not waiting. conv-2: one
    // completed segment + still waiting (pendingMs). conv-3: no
    // completed segment -> aggregate returns no row -> null, even if
    // the customer is waiting (JS behaviour preserved).
    prisma.$queryRaw.mockResolvedValue([
      {
        conversationId: 'conv-1',
        count: 2,
        averageMs: 180000,
        fastestMs: '60000',
        slowestMs: '300000',
        pendingMs: null,
      },
      {
        conversationId: 'conv-2',
        count: 1,
        averageMs: 60000,
        fastestMs: 60000,
        slowestMs: 60000,
        pendingMs: '600000',
      },
    ]);
    const result = await inTenant(() => svc.listConversations({ limit: 3 }));
    expect(result.data.map((row: any) => row.responseTime)).toEqual([
      {
        count: 2,
        averageMs: 180000,
        fastestMs: 60000,
        slowestMs: 300000,
        pendingMs: null,
      },
      {
        count: 1,
        averageMs: 60000,
        fastestMs: 60000,
        slowestMs: 60000,
        pendingMs: 600000,
      },
      null,
    ]);
  });

  it('rejects invalid channel/status/cursor', async () => {
    const { svc } = makeService();
    await expect(
      inTenant(() => svc.listConversations({ channel: 'EMAIL' })),
    ).rejects.toThrow(BadRequestException);
    await expect(
      inTenant(() => svc.listConversations({ status: 'CLOSED' })),
    ).rejects.toThrow(BadRequestException);
    await expect(
      inTenant(() => svc.listConversations({ cursor: 'not-a-cursor' })),
    ).rejects.toThrow(BadRequestException);
  });

  it('getConversation is tenant-scoped (cross-tenant id reads as not found)', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue(null);
    await expect(inTenant(() => svc.getConversation('conv-x'))).rejects.toThrow(
      NotFoundException,
    );
    expect(
      sqlCalls(prisma).some(
        (c) => c.sql.includes('FROM "InboxConversation"') && c.params.includes(TENANT) && c.params.includes('conv-x'),
      ),
    ).toBe(true);
    // A different tenant context scopes to that tenant, never TENANT.
    await runWithTenant({ tenantId: OTHER_TENANT, slug: 'other' }, () =>
      expect(svc.getConversation('conv-x')).rejects.toThrow(NotFoundException),
    );
    const convCalls = sqlCalls(prisma).filter(
      (c) => c.sql.includes('FROM "InboxConversation"') && c.params.includes('conv-x'),
    );
    expect(convCalls[convCalls.length - 1].params).toContain(OTHER_TENANT);
  });

  it('updateConversation resolves with resolvedAt and rejects empty updates', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue({ id: 'conv-1' });
    const updated = await inTenant(() =>
      svc.updateConversation('conv-1', { status: 'RESOLVED' }),
    );
    expect(updated.status).toBe('RESOLVED');
    expect(prisma.inboxConversation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'RESOLVED',
          resolvedAt: expect.any(Date),
        }),
      }),
    );
    await expect(
      inTenant(() => svc.updateConversation('conv-1', {})),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('InboxService messages', () => {
  const conversation = {
    id: 'conv-1',
    channel: 'WHATSAPP',
    firstResponseAt: null,
  };

  it('blocks outbound reply with 409 when the channel is not connected', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue(conversation);
    prisma.inboxChannelConnection.findFirst.mockResolvedValue(null);
    await expect(
      inTenant(() =>
        svc.postMessage('conv-1', { direction: 'OUTBOUND', body: 'Hello' }),
      ),
    ).rejects.toThrow(ConflictException);
    expect(prisma.inboxMessage.create).not.toHaveBeenCalled();
  });

  it('disconnected Page history lists/opens with DISCONNECTED status, no status filter', async () => {
    const { prisma, svc } = makeService();
    const row = {
      id: 'conv-1', channel: 'MESSENGER', status: 'OPEN', unreadCount: 0,
      updatedAt: new Date(), lastMessageAt: new Date(), tags: [],
      connection: {
        id: 'conn-1', channel: 'MESSENGER', status: 'DISCONNECTED',
        externalAccountId: 'page-1', displayName: 'Page One',
        salesChannelEntityId: 'ent-1', salesChannelEntity: null,
      },
    };
    prisma.inboxConversation.findMany.mockResolvedValue([row]);
    const list: any = await inTenant(() => svc.listConversations({}));
    const listCall = sqlCalls(prisma).find(
      (c) => c.sql.includes('FROM "InboxConversation" c') && /LIMIT \$\d+/.test(c.sql),
    )!;
    expect(listCall.params[0]).toBe(TENANT);
    expect(listCall.sql).not.toContain('conn.status =');
    expect(listCall.sql).not.toContain('c.status =');
    expect(list.data[0].connectionStatus).toBe('DISCONNECTED');
    expect(list.data[0].connectionExternalAccountId).toBe('page-1');
    prisma.inboxConversation.findFirst.mockResolvedValue(row);
    const detail: any = await inTenant(() => svc.getConversation('conv-1'));
    expect(detail.connectionStatus).toBe('DISCONNECTED');
  });

  it('disconnected Page reply rejects with the exact reconnect reason, never queued', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue({
      ...conversation, channel: 'MESSENGER', connectionId: 'conn-1',
    });
    prisma.inboxChannelConnection.findFirst.mockResolvedValue({
      id: 'conn-1', status: 'DISCONNECTED',
    });
    await expect(
      inTenant(() =>
        svc.postMessage('conv-1', { direction: 'OUTBOUND', body: 'Hello' }),
      ),
    ).rejects.toThrow(
      'This Page is disconnected. Reconnect the Page to continue this conversation.',
    );
    expect(prisma.inboxMessage.create).not.toHaveBeenCalled();
  });

  it('always allows an internal note, even when disconnected', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue(conversation);
    const note = await inTenant(() =>
      svc.postMessage(
        'conv-1',
        { direction: 'INTERNAL_NOTE', body: 'Called twice' },
        'user-1',
      ),
    );
    expect(note.status).toBe('RECORDED');
    expect(prisma.inboxMessage.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: TENANT,
        conversationId: 'conv-1',
        direction: 'INTERNAL_NOTE',
        senderUserId: 'user-1',
      }),
    });
    // Notes do not touch preview/first-response.
    expect(prisma.inboxConversation.update).not.toHaveBeenCalled();
  });

  it('records website replies as SENT and stamps first response', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue({
      ...conversation,
      channel: 'WEBSITE',
    });
    prisma.inboxChannelConnection.findFirst.mockResolvedValue({
      status: 'CONNECTED',
    });
    const msg = await inTenant(() =>
      svc.postMessage('conv-1', { direction: 'OUTBOUND', body: 'Hi there' }),
    );
    expect(msg.status).toBe('SENT');
    expect(prisma.inboxConversation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          lastMessagePreview: 'Hi there',
          firstResponseAt: expect.any(Date),
        }),
      }),
    );
  });

  it('records external-channel replies as QUEUED, never fake SENT', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue(conversation);
    prisma.inboxChannelConnection.findFirst.mockResolvedValue({
      status: 'CONNECTED',
    });
    const msg = await inTenant(() =>
      svc.postMessage('conv-1', { direction: 'OUTBOUND', body: 'Hello' }),
    );
    expect(msg.status).toBe('QUEUED');
  });

  it('enqueues to BullMQ only for non-canary tenants (default)', async () => {
    const sendQueue = { add: jest.fn().mockResolvedValue({}) };
    const sendEnqueue = {
      usesGoSender: jest.fn().mockReturnValue(false),
      enqueueGoSend: jest.fn(),
    };
    const { prisma, svc } = makeService(mockPrisma(), {
      sendQueue,
      sendEnqueue,
    });
    prisma.inboxConversation.findFirst.mockResolvedValue(conversation);
    prisma.inboxChannelConnection.findFirst.mockResolvedValue({
      status: 'CONNECTED',
    });
    const posted: any = await inTenant(() =>
      svc.postMessage('conv-1', { direction: 'OUTBOUND', body: 'Hello' }, 'user-1'),
    );
    expect(sendQueue.add).toHaveBeenCalledWith(
      'send',
      { tenantId: TENANT, messageId: posted.id },
      expect.objectContaining({ jobId: `inbox-send-${posted.id}`, attempts: 5 }),
    );
    expect(sendEnqueue.enqueueGoSend).not.toHaveBeenCalled();
  });

  it('enqueues to the Go queue only for canary tenants, never both', async () => {
    const sendQueue = { add: jest.fn() };
    const sendEnqueue = {
      usesGoSender: jest.fn().mockReturnValue(true),
      enqueueGoSend: jest.fn().mockResolvedValue({ enqueued: true }),
    };
    const { prisma, svc } = makeService(mockPrisma(), {
      sendQueue,
      sendEnqueue,
    });
    prisma.inboxConversation.findFirst.mockResolvedValue(conversation);
    prisma.inboxChannelConnection.findFirst.mockResolvedValue({
      status: 'CONNECTED',
    });
    const posted: any = await inTenant(() =>
      svc.postMessage('conv-1', { direction: 'OUTBOUND', body: 'Hello' }, 'user-1'),
    );
    expect(sendEnqueue.enqueueGoSend).toHaveBeenCalledWith({
      tenantId: TENANT,
      messageId: posted.id,
      userId: 'user-1',
    });
    expect(sendQueue.add).not.toHaveBeenCalled();
  });
});

describe('InboxService saved replies + auto-reply rules', () => {
  it('validates saved reply title/body and scopes create to the tenant', async () => {
    const { prisma, svc } = makeService();
    await expect(
      inTenant(() => svc.createSavedReply({ title: ' ', body: 'x' })),
    ).rejects.toThrow(BadRequestException);
    await expect(
      inTenant(() => svc.createSavedReply({ title: 'x', body: ' ' })),
    ).rejects.toThrow(BadRequestException);
    const created = await inTenant(() =>
      svc.createSavedReply({ title: 'Greeting', body: 'Assalamu alaikum' }),
    );
    expect(created.channel).toBeNull();
    expect(prisma.inboxSavedReply.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ tenantId: TENANT, isActive: true }),
    });
  });

  it('auto-reply rules default disabled and need keywords to enable', async () => {
    const { svc } = makeService();
    const rule = await inTenant(() =>
      svc.createAutoReplyRule({ name: 'Price', replyBody: 'See the shop page' }),
    );
    expect(rule.isEnabled).toBe(false);
    await expect(
      inTenant(() =>
        svc.createAutoReplyRule({
          name: 'Price',
          replyBody: 'x',
          isEnabled: true,
          triggerKeywords: [],
        }),
      ),
    ).rejects.toThrow(BadRequestException);
    const enabled = await inTenant(() =>
      svc.createAutoReplyRule({
        name: 'Price',
        replyBody: 'x',
        isEnabled: true,
        triggerKeywords: [' Price ', 'price', 'dam'],
      }),
    );
    expect(enabled.triggerKeywords).toEqual(['price', 'dam']);
  });
});

describe('InboxService customer summary + overview + performance', () => {
  it('matches by exact phone and computes delivered/returned ratios', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      customerId: null,
      customerPhone: '+8801711111111',
      tags: [],
    });
    prisma.customerProfile.findFirst.mockResolvedValue({
      id: 'cust-1',
      name: 'Ayesha Khan',
      phone: '+8801711111111',
    });
    prisma.order.groupBy.mockResolvedValue([
      { statusId: 's-delivered', _count: { _all: 3 } },
      { statusId: 's-returned', _count: { _all: 1 } },
      { statusId: 's-cancelled', _count: { _all: 1 } },
      { statusId: 's-pending', _count: { _all: 1 } },
    ]);
    prisma.orderStatus.findMany.mockResolvedValue([
      { id: 's-delivered', name: 'Delivered' },
      { id: 's-returned', name: 'Returned' },
      { id: 's-cancelled', name: 'Cancelled' },
      { id: 's-pending', name: 'Pending' },
    ]);
    prisma.order.findMany.mockResolvedValue([
      {
        id: 'ord-1',
        displayId: '1001',
        total: 500,
        paymentStatus: 'PAYMENT_PENDING',
        createdAt: new Date(),
        status: { name: 'Delivered' },
      },
    ]);

    const result = await inTenant(() => svc.getConversation('conv-1'));
    // Phone matched on all stored forms; orders matched by customerId
    // OR any order phone column in any stored form.
    const variants = ['+8801711111111', '8801711111111', '01711111111'];
    expect(
      sqlCalls(prisma).some(
        (c) => c.sql.includes('FROM "CustomerProfile"') && JSON.stringify(c.params).includes(JSON.stringify(variants)),
      ),
    ).toBe(true);
    const groupCall = sqlCalls(prisma).find(
      (c) => c.sql.includes('FROM "Order"') && c.sql.includes('GROUP BY'),
    )!;
    expect(groupCall.sql).toContain('"guestPhone" = ANY');
    expect(groupCall.params).toContain('cust-1');
    expect(JSON.stringify(groupCall.params)).toContain(JSON.stringify(variants));
    const summary = result.customerSummary;
    expect(summary.matched).toBe(true);
    expect(summary.totalOrders).toBe(6);
    expect(summary.delivered).toBe(3);
    expect(summary.deliveredRatio).toBe(0.5);
    expect(summary.returnedCancelledFailed).toBe(2);
    expect(summary.returnedCancelledFailedRatio).toBe(0.3333);
    expect(summary.byStatus).toEqual({
      Delivered: 3,
      Returned: 1,
      Cancelled: 1,
      Pending: 1,
    });
    expect(summary.recentOrders[0].status).toBe('Delivered');
  });

  it('overview aggregates counts by status/channel with unread + awaiting', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.groupBy
      .mockResolvedValueOnce([
        { status: 'OPEN', _count: { _all: 4 } },
        { status: 'RESOLVED', _count: { _all: 2 } },
      ])
      .mockResolvedValueOnce([{ channel: 'WEBSITE', _count: { _all: 6 } }])
      .mockResolvedValueOnce([
        { connectionId: 'conn-1', _count: { _all: 6 }, _sum: { unreadCount: 9 } },
      ]);
    prisma.inboxConversation.aggregate.mockResolvedValue({
      _sum: { unreadCount: 9 },
    });
    prisma.inboxConversation.count
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(5);
    const overview = await inTenant(() => svc.overview('user-1'));
    expect(overview).toEqual({
      total: 6,
      byStatus: { OPEN: 4, PENDING: 0, RESOLVED: 2 },
      byChannel: {
        MESSENGER: 0,
        INSTAGRAM: 0,
        WHATSAPP: 0,
        TIKTOK: 0,
        WEBSITE: 6,
      },
      byConnection: [{ connectionId: 'conn-1', total: 6, unreadTotal: 9 }],
      unreadTotal: 9,
      awaitingReply: 3,
      unassigned: 1,
      queues: {
        all: 6, unread: 2, unassigned: 1, mine: 5, waiting: 3,
        open: 4, pending: 0, resolved: 2,
      },
    });
  });

  it('staff performance averages first response where data exists', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.groupBy.mockResolvedValue([
      { assignedToUserId: 'user-1', status: 'OPEN', _count: { _all: 2 } },
      { assignedToUserId: 'user-1', status: 'RESOLVED', _count: { _all: 3 } },
    ]);
    // SQL aggregate row for the same fixture the JS version averaged:
    // first responses at +30min and +10min -> avg 20min over 2 samples.
    // (AVG may arrive as a numeric string from Postgres.)
    prisma.$queryRawUnsafe.mockResolvedValue([
      {
        assignedToUserId: 'user-1',
        firstResponseCount: 2,
        avgFirstResponseMs: '1200000.000000000000',
      },
    ]);
    prisma.userProfile.findMany.mockResolvedValue([
      { id: 'user-1', firstName: 'Rahim', lastName: 'Uddin' },
    ]);
    const perf = await inTenant(() => svc.staffPerformance());
    expect(perf).toEqual([
      {
        userId: 'user-1',
        name: 'Rahim Uddin',
        assigned: 5,
        open: 2,
        pending: 0,
        resolved: 3,
        avgFirstResponseMinutes: 20,
        firstResponseSampleSize: 2,
      },
    ]);
    expect(
      sqlCalls(prisma).some(
        (c) => c.sql.includes('FROM "User"') && JSON.stringify(c.params).includes('"user-1"'),
      ),
    ).toBe(true);
    // No unbounded conversation read: one grouped aggregate instead.
    expect(prisma.inboxConversation.findMany).not.toHaveBeenCalled();
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    const [perfSql, perfTenant] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(perfTenant).toBe(TENANT);
    expect(perfSql).toContain('tenant_id = $1::uuid');
    expect(perfSql).toContain('AVG(EXTRACT(EPOCH FROM ("firstResponseAt" - "createdAt"))');
    expect(perfSql).toContain('GROUP BY "assignedToUserId"');
  });

  it('staff performance: no first responses -> null average, zero sample', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.groupBy.mockResolvedValue([
      { assignedToUserId: 'user-2', status: 'OPEN', _count: { _all: 1 } },
    ]);
    prisma.$queryRawUnsafe.mockResolvedValue([]);
    prisma.userProfile.findMany.mockResolvedValue([
      { id: 'user-2', firstName: 'No', lastName: 'Reply' },
    ]);
    const perf = await inTenant(() => svc.staffPerformance());
    expect(perf).toEqual([
      {
        userId: 'user-2',
        name: 'No Reply',
        assigned: 1,
        open: 1,
        pending: 0,
        resolved: 0,
        avgFirstResponseMinutes: null,
        firstResponseSampleSize: 0,
      },
    ]);
  });

  it('tag add/remove are tenant-scoped; removing a missing tag 404s', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue({ id: 'conv-1' });
    const tag = await inTenant(() =>
      svc.addConversationTag('conv-1', { name: 'VIP' }),
    );
    expect(tag.name).toBe('VIP');
    expect(prisma.inboxTag.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_name: { tenantId: TENANT, name: 'VIP' } },
      }),
    );
    prisma.inboxConversationTag.deleteMany.mockResolvedValue({ count: 0 });
    await expect(
      inTenant(() => svc.removeConversationTag('conv-1', 'tag-x')),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.inboxConversationTag.deleteMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT, conversationId: 'conv-1', tagId: 'tag-x' },
    });
  });
});

describe('InboxService entity/account filters + queues + bulk', () => {
  it('entity filter from All channels derives channel and scopes by entity', async () => {
    const { prisma, svc } = makeService();
    prisma.salesChannelEntity.findFirst.mockResolvedValue({
      id: 'ent-9', tenantId: TENANT, channel: 'MESSAGING', platform: 'facebook', name: 'Page One',
    });
    prisma.inboxConversation.count.mockResolvedValue(1);
    prisma.inboxConversation.findMany.mockResolvedValue([{
      id: 'conv-1', channel: 'MESSENGER', status: 'OPEN', unreadCount: 2,
      assignedToUserId: null, lastMessageAt: new Date(Date.now() - 90 * 60000),
      updatedAt: new Date(), createdAt: new Date(), tags: [],
      connection: {
        id: 'conn-1', displayName: 'Page One', salesChannelEntityId: 'ent-9',
        salesChannelEntity: { id: 'ent-9', name: 'Page One' },
      },
    }]);
    const result = await inTenant(() =>
      svc.listConversations({ salesChannelEntityId: 'ent-9' }),
    );
    const listCall = sqlCalls(prisma).find(
      (c) => c.sql.includes('FROM "InboxConversation" c') && /LIMIT \$\d+/.test(c.sql),
    )!;
    expect(listCall.params[0]).toBe(TENANT);
    expect(listCall.params).toContain('MESSENGER');
    expect(listCall.sql).toContain('"salesChannelEntityId" =');
    expect(listCall.params).toContain('ent-9');
    expect(result.total).toBe(1);
    expect(result.data[0].salesChannelEntityName).toBe('Page One');
    expect(result.data[0].accountName).toBe('Page One');
    expect(result.data[0].waitingMinutes).toBeGreaterThanOrEqual(89);
    expect(result.data[0].priority).toBe('urgent');
    expect(
      sqlCalls(prisma).some(
        (c) => c.sql.includes('FROM "SalesChannelEntity"') && c.params.includes(TENANT) && c.params.includes('ent-9'),
      ),
    ).toBe(true);
  });

  it('rejects channel/entity mismatch and unknown entity (tenant isolation)', async () => {
    const { prisma, svc } = makeService();
    prisma.salesChannelEntity.findFirst.mockResolvedValue({
      id: 'ent-9', channel: 'MESSAGING', platform: 'instagram', name: 'IG One',
    });
    await expect(inTenant(() =>
      svc.listConversations({ channel: 'MESSENGER', entityId: 'ent-9' }),
    )).rejects.toThrow(BadRequestException);
    prisma.salesChannelEntity.findFirst.mockResolvedValue(null);
    await expect(inTenant(() =>
      svc.listConversations({ entityId: 'other-tenant-ent' }),
    )).rejects.toThrow(NotFoundException);
  });

  it('queue/tag/date/order-state/sort compose into indexed where + orderBy', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.count.mockResolvedValue(0);
    await inTenant(() => svc.listConversations({
      queue: 'waiting', tag: 'VIP', activityFrom: '2026-12-01',
      activityTo: '2026-12-06', orderState: 'no_orders',
      customerState: 'unmatched', sort: 'waiting',
    }));
    const listCalls = () =>
      sqlCalls(prisma).filter(
        (c) => c.sql.includes('FROM "InboxConversation" c') && /LIMIT \$\d+/.test(c.sql),
      );
    const arg = listCalls()[0];
    expect(arg.sql).toContain('c.status IN');
    expect(arg.params).toContain('OPEN');
    expect(arg.params).toContain('PENDING');
    expect(arg.sql).toContain('c."unreadCount" >');
    expect(arg.sql).toContain('t.name ILIKE');
    expect(arg.params).toContain('VIP');
    expect(arg.params).toContain('2026-12-01T00:00:00.000Z');
    expect(arg.params).toContain('2026-12-07T00:00:00.000Z');
    expect(arg.sql).toContain('c."customerId" IS NULL');
    expect(arg.sql).toContain('NOT EXISTS');
    expect(arg.sql).toContain('ORDER BY c."updatedAt" ASC');

    await inTenant(() => svc.listConversations({
      assigned: 'me', currentUserId: 'user-7', sort: 'unread', unread: 'true',
    }));
    const arg2 = listCalls()[1];
    expect(arg2.sql).toContain('c."assignedToUserId" =');
    expect(arg2.params).toContain('user-7');
    expect(arg2.sql).toContain('ORDER BY c."unreadCount" DESC');
    await expect(inTenant(() =>
      svc.listConversations({ queue: 'mine' }),
    )).rejects.toThrow(BadRequestException);
    await expect(inTenant(() =>
      svc.listConversations({ sort: 'random' }),
    )).rejects.toThrow(BadRequestException);
  });

  it('bulk assign/status/markRead are tenant-scoped and capped', async () => {
    const { prisma, svc } = makeService();
    const assigned = await inTenant(() => svc.bulkConversations({
      ids: ['c1', 'c2', 'c1'], action: 'assign', assignedToUserId: 'user-1',
    }));
    expect(assigned).toEqual({ updated: 2, requested: 2 });
    expect(prisma.inboxConversation.updateMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT, id: { in: ['c1', 'c2'] } },
      data: { assignedToUserId: 'user-1' },
    });
    await inTenant(() => svc.bulkConversations({
      ids: ['c1'], action: 'status', status: 'RESOLVED',
    }));
    expect(prisma.inboxConversation.updateMany.mock.calls[1][0].data.status).toBe('RESOLVED');
    await inTenant(() => svc.bulkConversations({ ids: ['c1'], action: 'markRead' }));
    expect(prisma.inboxConversation.updateMany.mock.calls[2][0].data).toEqual({ unreadCount: 0, staffReadThroughAt: expect.any(Date) });
    await expect(inTenant(() => svc.bulkConversations({
      ids: Array.from({ length: 101 }, (_, i) => `c${i}`), action: 'markRead',
    }))).rejects.toThrow(BadRequestException);
  });
});

describe('InboxService phone-variant customer summary (Boss 2026-12-07)', () => {
  it('finds guest orders stored under a legacy phone form (0160… vs +880…)', async () => {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      customerId: null,
      customerPhone: '+8801601701567',
      tags: [],
    });
    // No profile row at all: the customer only has guest orders.
    prisma.customerPhone.findFirst.mockResolvedValue(null);
    prisma.customerProfile.findFirst.mockResolvedValue(null);
    prisma.order.groupBy.mockResolvedValue([
      { statusId: 's-delivered', _count: { _all: 2 } },
    ]);
    prisma.orderStatus.findMany.mockResolvedValue([
      { id: 's-delivered', name: 'Delivered' },
    ]);
    prisma.order.findMany.mockResolvedValue([
      {
        id: 'ord-9',
        displayId: '1042',
        total: 1200,
        paymentStatus: 'PAID',
        createdAt: new Date('2026-12-01T10:00:00Z'),
        shippingAddress: { address: 'House 12, Road 5, Dhanmondi, Dhaka' },
        status: { name: 'Delivered' },
      },
    ]);
    prisma.order.aggregate.mockResolvedValue({
      _sum: { total: 2400 },
      _min: { createdAt: new Date('2026-11-20T10:00:00Z') },
      _max: { createdAt: new Date('2026-12-01T10:00:00Z') },
    });

    const result = await inTenant(() => svc.getConversation('conv-1'));
    // The guestPhone column must be searched in every stored form.
    const groupCall = sqlCalls(prisma).find(
      (c) => c.sql.includes('FROM "Order"') && c.sql.includes('GROUP BY'),
    )!;
    expect(groupCall.sql).toContain('guestPhone');
    expect(JSON.stringify(groupCall.params)).toContain('01601701567');
    expect(JSON.stringify(groupCall.params)).toContain('8801601701567');
    const summary = result.customerSummary;
    expect(summary.matched).toBe(false);
    expect(summary.totalOrders).toBe(2);
    expect(summary.totalSpent).toBe(2400);
    expect(summary.address).toBe('House 12, Road 5, Dhanmondi, Dhaka');
    expect(summary.recentOrders[0].displayId).toBe('1042');
  });
});

describe('InboxService reply quotes + auto-assign', () => {
  const channels = {
    // Per-channel micro granted in these reply tests (slice C).
    assertChannelFeature: jest.fn(),
    websiteChatEnabled: jest.fn().mockResolvedValue(true),
    cleanClientMessageId: jest.fn((v: string) => v),
    findByClientMessageId: jest.fn().mockResolvedValue(null),
  };
  const events = { publishMessage: jest.fn() };

  function websiteConversation(overrides: Record<string, unknown> = {}) {
    return {
      id: 'conv-1',
      channel: 'WEBSITE',
      connectionId: 'conn-1',
      assignedToUserId: null,
      firstResponseAt: null,
      ...overrides,
    };
  }

  it('stores a quote snapshot and rejects quoting an internal note in a public reply', async () => {
    const { prisma, svc } = makeService(mockPrisma(), { channels, events });
    prisma.inboxConversation.findFirst.mockResolvedValue(websiteConversation());
    prisma.inboxChannelConnection.findFirst.mockResolvedValue({ status: 'CONNECTED' });
    prisma.inboxMessage.findFirst.mockResolvedValue({
      id: 'msg-0',
      body: 'Do you have this in red?',
      direction: 'INBOUND',
    });
    const msg = await inTenant(() =>
      svc.postMessage(
        'conv-1',
        { direction: 'OUTBOUND', body: 'Yes, we do.', replyToMessageId: 'msg-0' },
        'user-1',
      ),
    );
    expect(msg.replyToMessageId).toBe('msg-0');
    expect(msg.quotedBody).toBe('Do you have this in red?');
    expect(msg.quotedDirection).toBe('INBOUND');

    prisma.inboxMessage.findFirst.mockResolvedValue({
      id: 'msg-note',
      body: 'Secret note',
      direction: 'INTERNAL_NOTE',
    });
    await expect(
      inTenant(() =>
        svc.postMessage(
          'conv-1',
          { direction: 'OUTBOUND', body: 'Hi', replyToMessageId: 'msg-note' },
          'user-1',
        ),
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects quoting a message from another conversation', async () => {
    const { prisma, svc } = makeService(mockPrisma(), { channels, events });
    prisma.inboxConversation.findFirst.mockResolvedValue(websiteConversation());
    prisma.inboxChannelConnection.findFirst.mockResolvedValue({ status: 'CONNECTED' });
    prisma.inboxMessage.findFirst.mockResolvedValue(null);
    await expect(
      inTenant(() =>
        svc.postMessage(
          'conv-1',
          { direction: 'OUTBOUND', body: 'Hi', replyToMessageId: 'msg-other' },
          'user-1',
        ),
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('first staff reply auto-assigns an unassigned conversation; never reassigns', async () => {
    const { prisma, svc } = makeService(mockPrisma(), { channels, events });
    prisma.inboxConversation.findFirst.mockResolvedValue(websiteConversation());
    prisma.inboxChannelConnection.findFirst.mockResolvedValue({ status: 'CONNECTED' });
    await inTenant(() =>
      svc.postMessage('conv-1', { direction: 'OUTBOUND', body: 'Hello' }, 'user-1'),
    );
    expect(prisma.inboxConversation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ assignedToUserId: 'user-1' }),
      }),
    );

    const { prisma: prisma2, svc: svc2 } = makeService(mockPrisma(), { channels, events });
    prisma2.inboxConversation.findFirst.mockResolvedValue(
      websiteConversation({ assignedToUserId: 'user-9' }),
    );
    prisma2.inboxChannelConnection.findFirst.mockResolvedValue({ status: 'CONNECTED' });
    await inTenant(() =>
      svc2.postMessage('conv-1', { direction: 'OUTBOUND', body: 'Hello again' }, 'user-1'),
    );
    expect(prisma2.inboxConversation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.not.objectContaining({ assignedToUserId: 'user-1' }),
      }),
    );
  });

  it('sends a catalog as a server-resolved snapshot, never client prices', async () => {
    const { prisma, svc } = makeService(mockPrisma(), { channels, events });
    prisma.inboxConversation.findFirst.mockResolvedValue(websiteConversation());
    prisma.inboxChannelConnection.findFirst.mockResolvedValue({ status: 'CONNECTED' });
    prisma.product.findMany.mockResolvedValue([
      {
        id: 'prod-1',
        name: 'Panjabi',
        slug: 'panjabi',
        effectivePrice: 1500,
        salePrice: 1200,
        basePrice: 1500,
        images: [{ url: 'https://cdn.example.com/p.jpg' }],
        variants: [
          { id: 'var-1', price: 1200, salePrice: 1100, image: null },
        ],
      },
    ]);
    const msg = await inTenant(() =>
      svc.postMessage(
        'conv-1',
        { direction: 'OUTBOUND', body: '', catalogProductIds: ['prod-1'] },
        'user-1',
      ),
    );
    const metadata = msg.metadata as { catalog: { products: Array<Record<string, unknown>> } };
    expect(metadata.catalog.products[0].name).toBe('Panjabi');
    expect(metadata.catalog.products[0].price).toBe(1200);
    expect(metadata.catalog.products[0].url).toBe('/product/panjabi');
    expect(metadata.catalog.products[0].variants?.[0].price).toBe(1100);
  });
});

describe('InboxService one-click collect', () => {
  const conversation = {
    id: 'conv-1',
    channel: 'WEBSITE',
    customerId: 'cust-1',
    customerPhone: '+8801601701567',
    customerName: 'Riaz',
  };
  const profile = {
    id: 'cust-1',
    name: 'Riaz',
    phone: '+8801601701567',
    email: null,
    dateOfBirth: null,
    company: null,
  };
  function collectSetup(overrides: { profile?: any; messageBody?: string } = {}) {
    const { prisma, svc } = makeService();
    prisma.inboxConversation.findFirst.mockResolvedValue(conversation);
    prisma.customerProfile.findFirst.mockResolvedValue(overrides.profile ?? profile);
    prisma.inboxMessage.findFirst.mockResolvedValue({
      body: overrides.messageBody ?? 'Reach me at riaz@example.com or 01712345678',
    });
    return { prisma, svc };
  }
  const collect = (svc: any, dto: any) =>
    inTenant(() => svc.collectFromMessage('conv-1', dto, 'staff-1'));

  it('saves an email onto the profile and audits the write', async () => {
    const channels: any = { audit: jest.fn().mockResolvedValue(undefined) };
    const { prisma, svc } = collectSetup();
    const result = await collect(
      new (svc.constructor as any)(prisma, channels, {}),
      { kind: 'email', value: 'Riaz@Example.com', messageId: 'm1' },
    );
    expect(prisma.customerProfile.update).toHaveBeenCalledWith({
      where: { id: 'cust-1', tenantId: TENANT },
      data: { email: 'riaz@example.com' },
    });
    expect(channels.audit).toHaveBeenCalledWith(
      TENANT,
      'collect_customer_email',
      'WEBSITE',
      null,
      'staff-1',
    );
    expect(result.duplicate).toBe(false);
    expect(result.value).toBe('riaz@example.com');
  });

  it('reports duplicate email with no write and no audit', async () => {
    const channels: any = { audit: jest.fn() };
    const { prisma, svc } = collectSetup({ profile: { ...profile, email: 'riaz@example.com' } });
    const result = await collect(
      new (svc.constructor as any)(prisma, channels, {}),
      { kind: 'email', value: 'riaz@example.com', messageId: 'm1' },
    );
    expect(result.duplicate).toBe(true);
    expect(prisma.customerProfile.update).not.toHaveBeenCalled();
    expect(channels.audit).not.toHaveBeenCalled();
  });

  it('saves a second phone as secondary, never as primary', async () => {
    const { prisma, svc } = collectSetup({ messageBody: 'My second number is 01812345678' });
    const result = await collect(svc, { kind: 'phone', value: '01812345678', messageId: 'm1' });
    expect(result.value).toBe('+8801812345678');
    expect(prisma.customerPhone.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        customerProfileId: 'cust-1',
        phone: '+8801812345678',
        source: 'secondary',
      }),
    });
    expect(prisma.customerProfile.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ phone: expect.anything() }) }),
    );
  });

  it('refuses a phone that belongs to another customer', async () => {
    const { prisma, svc } = collectSetup({ messageBody: 'Call me on 01912345678' });
    prisma.customerPhone.findFirst.mockResolvedValue({ customerProfileId: 'cust-9' });
    await expect(
      collect(svc, { kind: 'phone', value: '01912345678', messageId: 'm1' }),
    ).rejects.toThrow(ConflictException);
  });

  it('rejects a value that is not in the cited message', async () => {
    const { svc } = collectSetup();
    await expect(
      collect(svc, { kind: 'email', value: 'other@example.com', messageId: 'm1' }),
    ).rejects.toThrow(/not in the message/);
  });

  it('saves birthday (ISO) and company from the message', async () => {
    const { prisma, svc } = collectSetup({
      messageBody: 'Birthday: 12 Jan 1990. Company: Panjabi Club',
    });
    const birthday = await collect(svc, {
      kind: 'birthday',
      value: '1990-01-12',
      messageId: 'm1',
      sourceText: '12 Jan 1990',
    });
    expect(birthday.value).toBe('1990-01-12');
    expect(prisma.customerProfile.update).toHaveBeenCalledWith({
      where: { id: 'cust-1', tenantId: TENANT },
      data: { dateOfBirth: new Date('1990-01-12T00:00:00.000Z') },
    });
    const company = await collect(svc, {
      kind: 'company',
      value: 'Panjabi Club',
      messageId: 'm1',
    });
    expect(company.duplicate).toBe(false);
    expect(prisma.customerProfile.update).toHaveBeenCalledWith({
      where: { id: 'cust-1', tenantId: TENANT },
      data: { company: 'Panjabi Club' },
    });
    await expect(
      collect(svc, { kind: 'birthday', value: '12 Jan 1990', messageId: 'm1' }),
    ).rejects.toThrow(/valid birthday/);
  });

  it('verifies order, payment and product without writing anything', async () => {
    const { prisma, svc } = collectSetup({
      messageBody: 'Order ORD-261207-0001, TrxID: 9HX7K2M4QW, SKU: PANJABI-RED-L',
    });
    prisma.order.findFirst.mockResolvedValue({
      id: 'o1',
      displayId: 'ORD-261207-0001',
      total: 2400,
      paymentStatus: 'PAID',
    });
    const order = await collect(svc, { kind: 'order', value: 'ORD-261207-0001', messageId: 'm1' });
    expect(order.match).toEqual(
      expect.objectContaining({ orderId: 'o1', displayId: 'ORD-261207-0001', total: 2400 }),
    );
    prisma.payment.findFirst.mockResolvedValue({
      id: 'pay-1',
      orderId: 'o1',
      amount: 2400,
      gatewayCode: 'bkash',
      status: 'PAID',
      order: { id: 'o1', displayId: 'ORD-261207-0001' },
    });
    const payment = await collect(svc, { kind: 'payment', value: '9HX7K2M4QW', messageId: 'm1' });
    expect(payment.match).toEqual(
      expect.objectContaining({ displayId: 'ORD-261207-0001', gatewayCode: 'bkash' }),
    );
    prisma.product.findFirst.mockResolvedValue({
      id: 'p1',
      name: 'Panjabi',
      slug: 'panjabi',
      salePrice: 1200,
      basePrice: 1200,
      effectivePrice: 1200,
      images: ['https://cdn.example.com/p.jpg'],
    });
    const product = await collect(svc, { kind: 'product', value: 'PANJABI-RED-L', messageId: 'm1' });
    expect(product.match).toEqual(
      expect.objectContaining({ productId: 'p1', price: 1200, url: '/product/panjabi' }),
    );
    expect(prisma.customerProfile.update).not.toHaveBeenCalled();
    expect(prisma.customerPhone.create).not.toHaveBeenCalled();
    expect(prisma.customerAddress.create).not.toHaveBeenCalled();
  });

  it('returns no match (not a guess) for unknown order/payment/product', async () => {
    const { svc } = collectSetup({
      messageBody: 'Order ORD-261207-9999, TrxID: NOPE123456, SKU: NOPE-1',
    });
    expect((await collect(svc, { kind: 'order', value: 'ORD-261207-9999', messageId: 'm1' })).match).toBeNull();
    expect((await collect(svc, { kind: 'payment', value: 'NOPE123456', messageId: 'm1' })).match).toBeNull();
    expect((await collect(svc, { kind: 'product', value: 'NOPE-1', messageId: 'm1' })).match).toBeNull();
  });
});
