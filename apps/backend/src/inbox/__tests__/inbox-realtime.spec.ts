import { EventEmitter } from 'events';
import {
  attachSenderNames,
  InboxEventsService,
  realtimeMessage,
  responseTimeStats,
} from '../inbox-events.service';
import { resolveQuote } from '../inbox-message-content';
import { describeSendError, InboxRealtimeGateway } from '../inbox-realtime.gateway';
import { ForbiddenException } from '@nestjs/common';
import {
  signInboxSocketTicket,
  verifyInboxSocketTicket,
} from '../inbox-state';

const TENANT = '11111111-1111-4111-8111-111111111111';
process.env.APP_ENCRYPTION_KEY =
  process.env.APP_ENCRYPTION_KEY || 'a'.repeat(64);
delete process.env.REDIS_URL;
delete process.env.REDIS_HOST;

describe('describeSendError', () => {
  it('extracts code+message from object HttpExceptions', () => {
    const error = new ForbiddenException({
      statusCode: 403,
      code: 'FEATURE_NOT_INCLUDED',
      feature: 'inbox_facebook',
      message: 'Feature "inbox_facebook" is not included in your plan',
    });
    expect(describeSendError(error)).toBe(
      'FEATURE_NOT_INCLUDED: Feature "inbox_facebook" is not included in your plan',
    );
    expect(describeSendError(new Error('forbidden'))).toBe('forbidden');
  });
});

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

describe('inbox redis emitter resilience', () => {
  function fakeRedis() {
    const redis: any = new EventEmitter();
    redis.status = 'ready';
    redis.publish = jest.fn().mockResolvedValue(1);
    redis.disconnect = jest.fn();
    return redis;
  }
  function localServer() {
    const emit = jest.fn();
    const to = jest.fn(() => ({ emit }));
    return { server: { to } as never, to, emit };
  }

  it('retries emitter init after a failed first attempt instead of latching', () => {
    jest.useFakeTimers();
    try {
      const redis = fakeRedis();
      const factory = jest
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('redis down at boot');
        })
        .mockReturnValue(redis);
      const events = new InboxEventsService(factory as never, 30_000);
      const local = localServer();
      events.attachServer(local.server);

      events.publish({ type: 'inbox.updated', tenantId: TENANT, conversationId: 'c1' });
      expect(local.emit).toHaveBeenCalledTimes(1); // local fallback
      expect(redis.publish).not.toHaveBeenCalled();

      // Inside the retry interval: no hammering, still local.
      events.publish({ type: 'inbox.updated', tenantId: TENANT, conversationId: 'c1' });
      expect(factory).toHaveBeenCalledTimes(1);
      expect(local.emit).toHaveBeenCalledTimes(2);

      jest.setSystemTime(Date.now() + 31_000);
      events.publish({ type: 'inbox.updated', tenantId: TENANT, conversationId: 'c1' });
      expect(factory).toHaveBeenCalledTimes(2);
      expect(redis.publish).toHaveBeenCalledTimes(1); // cross-replica again
      expect(local.emit).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('falls back to local and retries after an emitter connection error', () => {
    jest.useFakeTimers();
    try {
      const first = fakeRedis();
      const second = fakeRedis();
      const factory = jest
        .fn()
        .mockReturnValueOnce(first)
        .mockReturnValue(second);
      const events = new InboxEventsService(factory as never, 30_000);
      const local = localServer();
      events.attachServer(local.server);

      events.publish({ type: 'inbox.updated', tenantId: TENANT, conversationId: 'c1' });
      expect(first.publish).toHaveBeenCalledTimes(1);
      expect(local.emit).not.toHaveBeenCalled();

      first.emit('error', new Error('connection lost'));
      expect(first.disconnect).toHaveBeenCalled();

      // Dead emitter must not silently swallow the next event.
      events.publish({ type: 'inbox.updated', tenantId: TENANT, conversationId: 'c1' });
      expect(local.emit).toHaveBeenCalledTimes(1);

      jest.setSystemTime(Date.now() + 31_000);
      events.publish({ type: 'inbox.updated', tenantId: TENANT, conversationId: 'c1' });
      expect(second.publish).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('broadcastViewer initializes the emitter instead of local-only', () => {
    const redis = fakeRedis();
    const factory = jest.fn().mockReturnValue(redis);
    const events = new InboxEventsService(factory as never, 30_000);
    const local = localServer();
    events.attachServer(local.server);
    events.broadcastViewer(TENANT, 'c1', null);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(redis.publish).toHaveBeenCalledTimes(1);
    expect(local.emit).not.toHaveBeenCalled();
  });
});

describe('message author attribution', () => {
  // Fake tenant DatabaseService routing tx.query by table, recording
  // every (sql, params) so tenant scoping stays asserted.
  function fakeDatabase(routes: {
    staff?: unknown[];
    conversations?: unknown[];
    message?: unknown[];
    author?: unknown[];
    conversation?: unknown[];
  }) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const database = {
      withTenant: async (
        _tenantId: string,
        fn: (tx: {
          query: (sql: string, params: unknown[]) => Promise<unknown[]>;
        }) => Promise<unknown>,
      ) =>
        fn({
          query: async (sql: string, params: unknown[]) => {
            calls.push({ sql, params });
            if (sql.includes('FROM "InboxMessage"')) return routes.message ?? [];
            if (sql.includes('FROM "User"')) {
              return sql.includes('ANY($2::text[])')
                ? (routes.staff ?? [])
                : (routes.author ?? []);
            }
            if (sql.includes('FROM "InboxConversation"')) {
              return sql.includes('ANY($2::text[])')
                ? (routes.conversations ?? [])
                : (routes.conversation ?? []);
            }
            return [];
          },
        }),
    };
    return { database: database as never, calls };
  }

  it('names staff replies and the customer by their real names', async () => {
    const { database, calls } = fakeDatabase({
      staff: [{ id: 'u1', firstName: 'Ayesha', lastName: 'Khan' }],
      conversations: [
        { id: 'c1', customerName: 'Riaz' },
        { id: 'c2', customerName: null },
      ],
    });
    const named = await attachSenderNames(database, TENANT, [
      { id: 'm1', conversationId: 'c1', direction: 'OUTBOUND', senderUserId: 'u1' },
      { id: 'm2', conversationId: 'c1', direction: 'INBOUND', senderUserId: null },
      { id: 'm3', conversationId: 'c1', direction: 'INTERNAL_NOTE', senderUserId: 'u1' },
      { id: 'm4', conversationId: 'c2', direction: 'INBOUND', senderUserId: null },
      { id: 'm5', conversationId: 'c-gone', direction: 'INBOUND', senderUserId: null },
    ] as never);
    // Identity collapse: UserProfile has no role column — selecting it
    // throws at runtime; staff senderRole is null (UI shows 'Staff').
    expect(named[0]).toMatchObject({ senderName: 'Ayesha Khan', senderRole: null });
    const staffCall = calls.find((c) => c.sql.includes('FROM "User"'));
    expect(staffCall?.sql).toContain('u.tenant_id = $1');
    expect(staffCall?.params).toEqual([TENANT, ['u1']]);
    expect(named[1]).toMatchObject({ senderName: 'Riaz', senderRole: 'customer' });
    expect(named[2].senderName).toBe('Ayesha Khan');
    // Null customerName and a missing conversation both fall back.
    expect(named[3].senderName).toBe('Customer');
    expect(named[4].senderName).toBe('Customer');
    // ONE tenant-scoped IN query for all distinct conversations.
    const conversationCalls = calls.filter((c) =>
      c.sql.includes('FROM "InboxConversation"'),
    );
    expect(conversationCalls).toHaveLength(1);
    expect(conversationCalls[0].sql).toContain('c.tenant_id = $1');
    expect(conversationCalls[0].params).toEqual([
      TENANT,
      ['c1', 'c2', 'c-gone'],
    ]);
  });

  it('falls back to Staff / Customer when the author is unknown', async () => {
    const { database } = fakeDatabase({ staff: [], conversations: [] });
    const named = await attachSenderNames(database, TENANT, [
      { id: 'm1', conversationId: 'c1', direction: 'OUTBOUND', senderUserId: 'gone' },
      { id: 'm2', conversationId: 'c1', direction: 'INBOUND', senderUserId: null },
    ] as never);
    expect(named[0].senderName).toBe('Staff');
    expect(named[1].senderName).toBe('Customer');
  });

  it('realtimeMessage passes sender name and role through to the wire', () => {
    expect(
      realtimeMessage({
        id: 'm1',
        conversationId: 'c1',
        direction: 'OUTBOUND',
        body: 'hi',
        status: 'SENT',
        senderUserId: 'u1',
        senderName: 'Ayesha Khan',
        senderRole: 'admin',
        createdAt: new Date(),
      }),
    ).toEqual(
      expect.objectContaining({ senderName: 'Ayesha Khan', senderRole: 'admin' }),
    );
  });

  it('realtimeMessage carries lastError for FAILED sends', () => {
    expect(
      realtimeMessage({
        id: 'm1',
        conversationId: 'c1',
        direction: 'OUTBOUND',
        body: 'hi',
        status: 'FAILED',
        lastError: 'Outside the 24-hour messaging window',
        createdAt: new Date(),
      }),
    ).toEqual(
      expect.objectContaining({
        status: 'FAILED',
        lastError: 'Outside the 24-hour messaging window',
      }),
    );
    expect(
      realtimeMessage({
        id: 'm2',
        conversationId: 'c1',
        direction: 'OUTBOUND',
        body: 'hi',
        status: 'SENT',
        createdAt: new Date(),
      }).lastError,
    ).toBeNull();
  });

  it('resolveQuote labels a quoted staff reply with the staff name', async () => {
    const { database } = fakeDatabase({
      message: [
        {
          id: 'q1',
          body: 'old reply',
          direction: 'OUTBOUND',
          senderUserId: 'u1',
          deletedAt: null,
        },
      ],
      author: [{ firstName: 'Ayesha', lastName: 'Khan' }],
    });
    const quote = await resolveQuote(database, {
      tenantId: TENANT,
      conversationId: 'c1',
      replyToMessageId: 'q1',
      publicMessage: true,
    });
    expect(quote.quotedSenderLabel).toBe('Ayesha Khan');
  });

  it('resolveQuote labels a quoted customer message with the customer name', async () => {
    const { database } = fakeDatabase({
      message: [
        {
          id: 'q2',
          body: 'hello',
          direction: 'INBOUND',
          senderUserId: null,
          deletedAt: null,
        },
      ],
      conversation: [{ customerName: 'Riaz' }],
    });
    const quote = await resolveQuote(database, {
      tenantId: TENANT,
      conversationId: 'c1',
      replyToMessageId: 'q2',
      publicMessage: true,
    });
    expect(quote.quotedSenderLabel).toBe('Riaz');
  });
});

describe('responseTimeStats', () => {
  const at = (iso: string) => new Date(iso);
  it('measures customer message to first staff reply; notes never count', () => {
    expect(
      responseTimeStats([
        { direction: 'INBOUND', createdAt: at('2026-12-07T10:00:00Z') },
        { direction: 'INBOUND', createdAt: at('2026-12-07T10:02:00Z') },
        { direction: 'INTERNAL_NOTE', createdAt: at('2026-12-07T10:03:00Z') },
        { direction: 'OUTBOUND', createdAt: at('2026-12-07T10:05:00Z') },
        { direction: 'INBOUND', createdAt: at('2026-12-07T11:00:00Z') },
        { direction: 'OUTBOUND', createdAt: at('2026-12-07T11:01:00Z') },
      ]),
    ).toEqual({
      count: 2,
      averageMs: 180_000,
      fastestMs: 60_000,
      slowestMs: 300_000,
      pendingMs: null,
    });
  });

  it('reports the pending wait when the latest message is unanswered', () => {
    expect(
      responseTimeStats(
        [
          { direction: 'INBOUND', createdAt: at('2026-12-07T10:00:00Z') },
          { direction: 'OUTBOUND', createdAt: at('2026-12-07T10:01:00Z') },
          { direction: 'INBOUND', createdAt: at('2026-12-07T10:10:00Z') },
        ],
        at('2026-12-07T10:20:00Z'),
      ),
    ).toEqual(
      expect.objectContaining({ count: 1, pendingMs: 600_000 }),
    );
  });

  it('returns null when no staff reply has ever been measured', () => {
    expect(
      responseTimeStats([{ direction: 'INBOUND', createdAt: at('2026-12-07T10:00:00Z') }]),
    ).toBeNull();
    expect(responseTimeStats([])).toBeNull();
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

  it('admin catalog-only send reaches postMessage (not empty_message)', async () => {
    const { gateway, inbox } = makeGateway();
    const socket = socketFor(
      signInboxSocketTicket({
        tenantId: TENANT,
        actor: 'admin',
        userId: 'u1',
        permissions: ['view_inbox', 'create_inbox'],
      }),
    );
    let middleware: any;
    gateway.afterInit({ use: (fn: any) => (middleware = fn) } as never);
    middleware(socket, jest.fn());
    socket.data.joinedConversationId = 'c1';
    const ack = await gateway.sendMessage(socket, {
      body: '',
      catalogProductIds: ['p1', 'p2'],
    });
    expect(ack.ok).toBe(true);
    expect(inbox.postMessage).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({
        body: '',
        direction: 'OUTBOUND',
        catalogProductIds: ['p1', 'p2'],
      }),
      'u1',
    );
    // Truly empty (and visitor catalog-only) stays empty_message.
    const empty = await gateway.sendMessage(socket, {
      body: '  ',
      catalogProductIds: [],
    });
    expect(empty).toEqual({ ok: false, error: 'empty_message' });
    const visitorSocket = socketFor(
      signInboxSocketTicket({ tenantId: TENANT, actor: 'visitor', conversationId: 'c1' }),
    );
    middleware(visitorSocket, jest.fn());
    const visitorAck = await gateway.sendMessage(visitorSocket, {
      body: '',
      catalogProductIds: ['p1'],
    });
    expect(visitorAck).toEqual({ ok: false, error: 'empty_message' });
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
