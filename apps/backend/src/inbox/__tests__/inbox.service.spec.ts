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
      aggregate: jest.fn().mockResolvedValue({ _sum: { unreadCount: 0 } }),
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
    customerProfile: { findFirst: jest.fn().mockResolvedValue(null) },
    order: {
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
    },
    orderStatus: { findMany: jest.fn().mockResolvedValue([]) },
    userProfile: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue({ id: 'user-1' }),
    },
  };
}

function makeService(prisma = mockPrisma()) {
  return { prisma, svc: new InboxService(prisma as never) };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);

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
    expect(prisma.inboxChannelConnection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: TENANT } }),
    );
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
    const arg = prisma.inboxConversation.findMany.mock.calls[0][0];
    expect(arg.where.tenantId).toBe(TENANT);
    expect(arg.where.channel).toBe('WHATSAPP');
    expect(arg.where.status).toBe('OPEN');
    expect(arg.where.assignedToUserId).toBeNull();
    expect(arg.where.OR).toEqual(
      expect.arrayContaining([
        { customerName: { contains: 'ayesha', mode: 'insensitive' } },
        { customerPhone: { contains: 'ayesha' } },
      ]),
    );
    expect(arg.take).toBe(3); // limit + 1 for nextCursor detection
    expect(result.data).toHaveLength(2);
    expect(result.nextCursor).toBeTruthy();

    // Cursor round-trips into a keyset AND clause.
    prisma.inboxConversation.findMany.mockResolvedValue([]);
    await inTenant(() =>
      svc.listConversations({ cursor: result.nextCursor as string }),
    );
    const cursorArg = prisma.inboxConversation.findMany.mock.calls[1][0];
    expect(cursorArg.where.tenantId).toBe(TENANT);
    expect(cursorArg.where.AND[0].OR).toHaveLength(2);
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
    expect(prisma.inboxConversation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: TENANT, id: 'conv-x' } }),
    );
    // A different tenant context scopes to that tenant, never TENANT.
    await runWithTenant({ tenantId: OTHER_TENANT, slug: 'other' }, () =>
      expect(svc.getConversation('conv-x')).rejects.toThrow(NotFoundException),
    );
    expect(prisma.inboxConversation.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { tenantId: OTHER_TENANT, id: 'conv-x' },
      }),
    );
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
    // Exact-phone match only, tenant-scoped.
    expect(prisma.customerProfile.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: TENANT, phone: '+8801711111111' },
      }),
    );
    expect(prisma.order.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: TENANT, customerId: 'cust-1' },
      }),
    );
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
    prisma.inboxConversation.findMany.mockResolvedValue([
      {
        assignedToUserId: 'user-1',
        createdAt: new Date('2026-12-06T10:00:00Z'),
        firstResponseAt: new Date('2026-12-06T10:30:00Z'),
      },
      {
        assignedToUserId: 'user-1',
        createdAt: new Date('2026-12-06T11:00:00Z'),
        firstResponseAt: new Date('2026-12-06T11:10:00Z'),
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
    expect(prisma.userProfile.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: TENANT, id: { in: ['user-1'] } },
      }),
    );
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
    const arg = prisma.inboxConversation.findMany.mock.calls[0][0];
    expect(arg.where.tenantId).toBe(TENANT);
    expect(arg.where.channel).toBe('MESSENGER');
    expect(arg.where.connection).toEqual({ salesChannelEntityId: 'ent-9' });
    expect(result.total).toBe(1);
    expect(result.data[0].salesChannelEntityName).toBe('Page One');
    expect(result.data[0].accountName).toBe('Page One');
    expect(result.data[0].waitingMinutes).toBeGreaterThanOrEqual(89);
    expect(result.data[0].priority).toBe('urgent');
    expect(prisma.salesChannelEntity.findFirst).toHaveBeenCalledWith({
      where: { tenantId: TENANT, id: 'ent-9' },
    });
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
    const arg = prisma.inboxConversation.findMany.mock.calls[0][0];
    expect(arg.where.status).toEqual({ in: ['OPEN', 'PENDING'] });
    expect(arg.where.unreadCount).toEqual({ gt: 0 });
    expect(arg.where.tags).toEqual({
      some: { tag: { name: { equals: 'VIP', mode: 'insensitive' } } },
    });
    expect(arg.where.lastMessageAt.gte).toEqual(new Date('2026-12-01T00:00:00.000Z'));
    expect(arg.where.lastMessageAt.lt).toEqual(new Date('2026-12-07T00:00:00.000Z'));
    expect(arg.where.customerId).toBeNull();
    expect(arg.where.AND[0].OR).toHaveLength(2);
    expect(arg.orderBy).toEqual([{ updatedAt: 'asc' }, { id: 'asc' }]);

    await inTenant(() => svc.listConversations({
      assigned: 'me', currentUserId: 'user-7', sort: 'unread', unread: 'true',
    }));
    const arg2 = prisma.inboxConversation.findMany.mock.calls[1][0];
    expect(arg2.where.assignedToUserId).toBe('user-7');
    expect(arg2.orderBy[0]).toEqual({ unreadCount: 'desc' });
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
    expect(prisma.inboxConversation.updateMany.mock.calls[2][0].data).toEqual({ unreadCount: 0 });
    await expect(inTenant(() => svc.bulkConversations({
      ids: Array.from({ length: 101 }, (_, i) => `c${i}`), action: 'markRead',
    }))).rejects.toThrow(BadRequestException);
  });
});
