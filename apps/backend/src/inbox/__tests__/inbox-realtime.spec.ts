import { InboxEventsService, realtimeMessage } from '../inbox-events.service';
import { InboxRealtimeGateway } from '../inbox-realtime.gateway';
import {
  signInboxSocketTicket,
  verifyInboxSocketTicket,
} from '../inbox-state';

const TENANT = '11111111-1111-4111-8111-111111111111';
process.env.APP_ENCRYPTION_KEY =
  process.env.APP_ENCRYPTION_KEY || 'a'.repeat(64);
delete process.env.REDIS_URL;
delete process.env.REDIS_HOST;

describe('inbox socket tickets', () => {
  it('round-trips admin and visitor tickets, rejects tampering', () => {
    const admin = signInboxSocketTicket({
      tenantId: TENANT,
      actor: 'admin',
      userId: 'u1',
      permissions: ['view_inbox', 'create_inbox'],
    });
    expect(verifyInboxSocketTicket(admin)?.userId).toBe('u1');
    const visitor = signInboxSocketTicket({
      tenantId: TENANT,
      actor: 'visitor',
      conversationId: 'c1',
    });
    expect(verifyInboxSocketTicket(visitor)?.conversationId).toBe('c1');
    expect(verifyInboxSocketTicket(`${visitor}x`)).toBeNull();
    expect(verifyInboxSocketTicket('garbage')).toBeNull();
  });
});

describe('inbox realtime event routing', () => {
  it('never routes internal notes to the visitor conversation room', () => {
    const events = new InboxEventsService();
    const emit = jest.fn();
    const to = jest.fn(() => ({ emit }));
    events.attachServer({ to } as never);
    events.publishMessage({
      tenantId: TENANT,
      message: {
        id: 'm1',
        conversationId: 'c1',
        direction: 'INTERNAL_NOTE',
        body: 'secret',
        status: 'RECORDED',
        createdAt: new Date(),
      },
    });
    expect(to).toHaveBeenCalledWith([`tenant:${TENANT}:admin`]);
    expect(to).not.toHaveBeenCalledWith([`tenant:${TENANT}:conversation:c1`]);
  });

  it('sanitizes message payloads and exposes clientMessageId', () => {
    expect(
      realtimeMessage({
        id: 'm1',
        conversationId: 'c1',
        direction: 'INBOUND',
        body: 'hi',
        status: 'RECEIVED',
        metadata: { clientMessageId: 'client-123', secret: 'no' },
        createdAt: new Date('2026-12-06T00:00:00Z'),
      }),
    ).toEqual(
      expect.objectContaining({ clientMessageId: 'client-123', body: 'hi' }),
    );
  });
});

describe('inbox realtime gateway', () => {
  function makeGateway() {
    const events: any = {
      attachServer: jest.fn(),
      publish: jest.fn(),
      publishMessage: jest.fn(),
      tryAcquireViewer: jest.fn().mockReturnValue({ ok: true }),
      forceAcquireViewer: jest.fn().mockReturnValue(null),
      viewerFor: jest.fn().mockReturnValue(null),
      broadcastViewer: jest.fn(),
      heartbeatViewer: jest.fn().mockReturnValue(true),
      releaseViewer: jest.fn().mockReturnValue(true),
      pruneViewers: jest.fn().mockReturnValue([]),
    };
    const inbox: any = {
      assertConversation: jest.fn().mockResolvedValue({ id: 'c1' }),
      staffName: jest.fn().mockResolvedValue('Ayesha'),
      postMessage: jest.fn().mockResolvedValue({
        id: 'm-admin',
        conversationId: 'c1',
        direction: 'OUTBOUND',
        body: 'reply',
        status: 'SENT',
        createdAt: new Date(),
      }),
      updateConversation: jest.fn().mockResolvedValue({}),
    };
    const channels: any = {
      visitorSendByTicket: jest.fn().mockResolvedValue({
        id: 'm-visitor',
        conversationId: 'c1',
        direction: 'INBOUND',
        body: 'hello',
        status: 'RECEIVED',
        createdAt: new Date(),
      }),
      visitorMarkRead: jest.fn().mockResolvedValue({ ok: true }),
      messagesAfter: jest.fn().mockResolvedValue({
        items: [
          {
            id: 'm2',
            conversationId: 'c1',
            direction: 'OUTBOUND',
            body: 'missed',
            status: 'SENT',
            createdAt: new Date(),
          },
        ],
        nextCursor: null,
      }),
    };
    return {
      gateway: new InboxRealtimeGateway(events, inbox, channels),
      events,
      inbox,
      channels,
    };
  }

  function socketFor(ticket: string) {
    return {
      id: 'sock-1',
      data: {},
      handshake: { auth: { ticket }, headers: { host: 'shop.example.com', origin: 'https://shop.example.com' } },
      join: jest.fn().mockResolvedValue(undefined),
      leave: jest.fn().mockResolvedValue(undefined),
      emit: jest.fn(),
      to: jest.fn(() => ({ emit: jest.fn() })),
      disconnect: jest.fn(),
    } as any;
  }

  it('authenticates only signed tickets and same-host origins', () => {
    const { gateway } = makeGateway();
    let middleware: any;
    gateway.afterInit({ use: (fn: any) => (middleware = fn) } as never);
    const ticket = signInboxSocketTicket({
      tenantId: TENANT,
      actor: 'visitor',
      conversationId: 'c1',
    });
    const ok = jest.fn();
    middleware(socketFor(ticket), ok);
    expect(ok).toHaveBeenCalledWith();
    const bad = jest.fn();
    middleware(socketFor('bad'), bad);
    expect(bad.mock.calls[0][0]).toBeInstanceOf(Error);
    const cross = socketFor(ticket);
    cross.handshake.headers.origin = 'https://evil.example.com';
    const denied = jest.fn();
    middleware(cross, denied);
    expect(denied.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  it('visitor send ack is scoped to the ticket conversation', async () => {
    const { gateway, channels } = makeGateway();
    const socket = socketFor(
      signInboxSocketTicket({ tenantId: TENANT, actor: 'visitor', conversationId: 'c1' }),
    );
    let middleware: any;
    gateway.afterInit({ use: (fn: any) => (middleware = fn) } as never);
    middleware(socket, jest.fn());
    const ack = await gateway.sendMessage(socket, {
      body: 'hello',
      clientMessageId: 'client-123',
      conversationId: 'other-tenant-conversation',
    });
    expect(ack.ok).toBe(true);
    expect(channels.visitorSendByTicket).toHaveBeenCalledWith(
      'c1',
      'hello',
      'client-123',
      { replyToMessageId: undefined, attachment: undefined },
    );
  });

  it('admin send requires create_inbox in the ticket', async () => {
    const { gateway, inbox } = makeGateway();
    const socket = socketFor(
      signInboxSocketTicket({
        tenantId: TENANT,
        actor: 'admin',
        userId: 'u1',
        permissions: ['view_inbox'],
      }),
    );
    let middleware: any;
    gateway.afterInit({ use: (fn: any) => (middleware = fn) } as never);
    middleware(socket, jest.fn());
    socket.data.joinedConversationId = 'c1';
    const ack = await gateway.sendMessage(socket, { body: 'reply' });
    expect(ack.ok).toBe(false);
    expect(inbox.postMessage).not.toHaveBeenCalled();
  });

  it('resume returns missed messages after the cursor', async () => {
    const { gateway, channels } = makeGateway();
    const socket = socketFor(
      signInboxSocketTicket({ tenantId: TENANT, actor: 'visitor', conversationId: 'c1' }),
    );
    let middleware: any;
    gateway.afterInit({ use: (fn: any) => (middleware = fn) } as never);
    middleware(socket, jest.fn());
    const result = await gateway.resume(socket, {
      cursor: '2026-12-06T00:00:00.000Z|m1',
    });
    expect(result.ok).toBe(true);
    expect(result.messages).toHaveLength(1);
    expect(channels.messagesAfter).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'c1', publicOnly: true }),
    );
  });
});

describe('inbox realtime rich payloads', () => {
  it('carries quote, attachment and catalog on the wire message', () => {
    expect(
      realtimeMessage({
        id: 'm1',
        conversationId: 'c1',
        direction: 'OUTBOUND',
        body: 'Here is the catalog',
        status: 'SENT',
        replyToMessageId: 'm0',
        quotedBody: 'Do you have this in red?',
        quotedDirection: 'INBOUND',
        quotedSenderLabel: 'Customer',
        metadata: {
          clientMessageId: 'client-9',
          attachment: { kind: 'image', url: 'https://cdn.example.com/p.jpg' },
          catalog: {
            products: [
              { productId: 'p1', name: 'Panjabi', price: 1200, url: '/product/panjabi' },
            ],
          },
        },
        createdAt: new Date('2026-12-07T00:00:00Z'),
      }),
    ).toEqual(
      expect.objectContaining({
        replyToMessageId: 'm0',
        quoted: expect.objectContaining({
          messageId: 'm0',
          body: 'Do you have this in red?',
          senderLabel: 'Customer',
        }),
        attachment: expect.objectContaining({ kind: 'image' }),
        catalog: expect.objectContaining({
          products: [expect.objectContaining({ productId: 'p1', price: 1200 })],
        }),
      }),
    );
  });
});

describe('inbox presence lock (one viewer per conversation)', () => {
  it('refuses a second staff member, allows the same one back, frees on release', () => {
    const events = new InboxEventsService();
    expect(events.tryAcquireViewer('t1', 'c1', 'u1', 'Ayesha')).toEqual({ ok: true });
    const refused = events.tryAcquireViewer('t1', 'c1', 'u2', 'Rahim');
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.viewer).toEqual(
      expect.objectContaining({ userId: 'u1', name: 'Ayesha' }),
    );
    expect(events.tryAcquireViewer('t1', 'c1', 'u1', 'Ayesha')).toEqual({ ok: true });
    expect(events.viewerFor('t1', 'c1')).toEqual(
      expect.objectContaining({ userId: 'u1', name: 'Ayesha' }),
    );
    expect(events.releaseViewer('t1', 'c1', 'u2')).toBe(false);
    expect(events.releaseViewer('t1', 'c1', 'u1')).toBe(true);
    expect(events.viewerFor('t1', 'c1')).toBeNull();
    expect(events.tryAcquireViewer('t1', 'c1', 'u2', 'Rahim')).toEqual({ ok: true });
  });

  it('force-acquire evicts the previous viewer', () => {
    const events = new InboxEventsService();
    events.tryAcquireViewer('t1', 'c1', 'u1', 'Ayesha');
    const evicted = events.forceAcquireViewer('t1', 'c1', 'u2', 'Rahim');
    expect(evicted).toEqual(expect.objectContaining({ userId: 'u1' }));
    expect(events.viewerFor('t1', 'c1')).toEqual(
      expect.objectContaining({ userId: 'u2', name: 'Rahim' }),
    );
  });

  it('stale locks (no heartbeat) are pruned and free the conversation', () => {
    jest.useFakeTimers();
    try {
      const events = new InboxEventsService();
      events.tryAcquireViewer('t1', 'c1', 'u1', 'Ayesha');
      jest.setSystemTime(Date.now() + 46_000);
      expect(events.viewerFor('t1', 'c1')).toBeNull();
      expect(events.pruneViewers()).toEqual([]);
      events.tryAcquireViewer('t1', 'c1', 'u1', 'Ayesha');
      jest.setSystemTime(Date.now() + 46_000);
      expect(events.pruneViewers()).toEqual([
        { tenantId: 't1', conversationId: 'c1' },
      ]);
      expect(events.tryAcquireViewer('t1', 'c1', 'u2', 'Rahim')).toEqual({ ok: true });
    } finally {
      jest.useRealTimers();
    }
  });
});
