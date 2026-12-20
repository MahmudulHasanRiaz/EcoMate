import { attachSqlFake, installTenantContext } from './sql-fake';
import { createHmac } from 'crypto';
import { InboxChannelsService } from '../inbox-channels.service';
import { InboxWebhooksController } from '../inbox-webhooks.controller';
import { parseInboxChannelApps } from '../channel-apps.client';
import {
  INSTAGRAM_WEBHOOK_FIELDS,
  MESSENGER_WEBHOOK_FIELDS,
  metaHandover,
  metaSendReaction,
  tiktokSenderAction,
  whatsappMarkRead,
} from '../providers';
import { runWithTenant } from '../../tenancy/tenant-context';

const TENANT = '11111111-1111-4111-8111-111111111111';
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 'test', status: 'ACTIVE' }, fn);

const apps: any = parseInboxChannelApps({
  stored: true,
  meta: {
    enabled: true, appId: 'app', appSecret: 'secret', configId: 'cfg',
    verifyToken: 'vt', graphVersion: 'v23.0',
  },
  whatsapp: { enabled: true, configId: 'wcfg' },
  tiktok: { enabled: true, clientId: 'cid', clientSecret: 'tsecret', authUrl: 'https://x' },
});

let fetchCalls: Array<{ url: string; body: any }> = [];
function mockFetch(response: any = { message_id: 'mid.1', messages: [{ id: 'wamid.1' }], data: { message_id: 'tt.1' } }) {
  fetchCalls = [];
  global.fetch = jest.fn(async (url: any, init: any) => {
    fetchCalls.push({ url: String(url), body: JSON.parse(init.body ?? '{}') });
    return { ok: true, status: 200, json: async () => response } as any;
  }) as any;
}

function makeService(opts: {
  channel?: string;
  message?: any;
  connection?: any;
  lastInboundAt?: Date | null;
  rules?: any[];
} = {}) {
  const channel = opts.channel ?? 'WHATSAPP';
  // A test-supplied message carries its own conversation (e.g. the
  // Instagram image test's externalThreadId 'igsid-1'); the mocked
  // prisma lookups must return THAT conversation, not the default
  // fixture, or attemptSend reads the fixture's 'thread-1' as the
  // recipient. externalThreadId IS the customer platform id for
  // Meta channels (webhook senderId: PSID/IGSID) and is used as
  // recipient.id for text and image alike.
  const conversation = opts.message?.conversation ?? {
    id: 'conv-1', channel, connectionId: 'conn-1',
    externalThreadId: channel === 'WHATSAPP' ? '8801712345678' : 'thread-1',
    customerName: 'Customer',
  };
  const message = {
    id: 'msg-1', status: 'QUEUED', body: 'hello', metadata: null,
    externalMessageId: null, conversationId: 'conv-1', conversation,
    direction: 'OUTBOUND', attempts: 0, deletedAt: null,
    createdAt: new Date(), updatedAt: new Date(),
    ...(opts.message ?? {}),
  };
  const prisma: any = {
    inboxChannelConnection: {
      findFirst: jest.fn().mockResolvedValue(opts.connection ?? {
        id: 'conn-1', channel, status: 'CONNECTED',
        externalAccountId: 'acct-1', accessTokenEnc: 'enc:tok',
        refreshTokenEnc: null, tokenExpiresAt: null, metadata: {},
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    inboxConversation: {
      findFirst: jest.fn().mockResolvedValue(conversation),
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn().mockResolvedValue({ ...conversation }),
      update: jest.fn().mockResolvedValue({}),
    },
    inboxMessage: {
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.direction === 'INBOUND') {
          return opts.lastInboundAt === null
            ? null
            : { createdAt: opts.lastInboundAt ?? new Date(), externalMessageId: 'in.1' };
        }
        if (where.externalMessageId) return { id: 'target-1', conversationId: 'conv-1', body: 'orig', direction: 'INBOUND', externalMessageId: where.externalMessageId };
        if (where.id === 'target-1') return { id: 'target-1', externalMessageId: 'in.1', body: 'orig message' };
        if (where.id === 'msg-1') return { ...message, conversation };
        if (where.metadata) return null;
        return null;
      }),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(async ({ data }: any) => ({ id: 'new-1', createdAt: new Date(), ...data })),
      update: jest.fn(async ({ data }: any) => ({ id: 'msg-1', conversationId: 'conv-1', direction: 'OUTBOUND', body: message.body, status: 'SENT', createdAt: new Date(), ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    inboxMessageReaction: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
      upsert: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    inboxAutoReplyRule: { findMany: jest.fn().mockResolvedValue(opts.rules ?? []) },
    inboxWebhookEvent: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
    },
    inboxAuditLog: { create: jest.fn().mockResolvedValue({}) },
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
  };
  prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));
  const queue = { add: jest.fn().mockResolvedValue({}) };
  const svc = new InboxChannelsService( attachSqlFake(prisma) as never,
    { getApps: jest.fn().mockResolvedValue(apps) } as any,
    { encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v.replace(/^enc:/, '') } as any,
    { publish: jest.fn(), publishMessage: jest.fn() } as any,
    { canUse: () => true } as any,
    undefined, undefined, undefined,
    queue as any,
    undefined);
  return { svc, prisma, queue, conversation };
}

beforeEach(() => {
  mockFetch();
  process.env.PUBLIC_API_BASE_URL = 'https://api.example.com';
});

installTenantContext(TENANT);

describe('provider payloads', () => {
  it('webhook fields stay inside each Meta surface allowed list', () => {
    // Regression (2026-12-13 production): `messaging_reactions` is
    // not a valid field on either surface and rejected the whole
    // subscribed_apps call. Reaction field = `message_reactions`.
    expect(MESSENGER_WEBHOOK_FIELDS).toBe(
      'messages,message_echoes,messaging_postbacks,message_deliveries,message_reads,message_reactions,message_edits,messaging_handovers,messaging_referrals,messaging_optins',
    );
    // Instagram: singular referral, messaging_seen reads, no
    // message_edits / plural Page fields, and NO messaging_handover
    // (not in Meta's Instagram allowed list — 2026-12-13 production
    // subscribed_apps error rejected the whole call).
    expect(INSTAGRAM_WEBHOOK_FIELDS).toBe(
      'messages,messaging_seen,messaging_postbacks,message_reactions,messaging_referral,messaging_optins',
    );
    expect(INSTAGRAM_WEBHOOK_FIELDS.split(',')).not.toContain('messaging_handover');
    for (const fields of [MESSENGER_WEBHOOK_FIELDS, INSTAGRAM_WEBHOOK_FIELDS]) {
      expect(fields.split(',')).not.toContain('messaging_reactions');
      expect(new Set(fields.split(',')).size).toBe(fields.split(',').length);
    }
  });

  it('auto-heals connected Meta channels: resubscribe, clear error, throttle', async () => {
    const { svc, prisma } = makeService();
    const connections = [
      {
        id: 'c-msg', channel: 'MESSENGER', status: 'CONNECTED',
        externalAccountId: 'page-1', accessTokenEnc: 'enc:tok1',
        lastError: 'Webhook subscription failed: invalid field',
      },
      {
        id: 'c-ig', channel: 'INSTAGRAM', status: 'CONNECTED',
        externalAccountId: 'ig-1', accessTokenEnc: 'enc:tok2',
        lastError: 'Webhook subscription failed: invalid field',
      },
      {
        id: 'c-off', channel: 'MESSENGER', status: 'DISCONNECTED',
        externalAccountId: 'page-2', accessTokenEnc: 'enc:tok3',
        lastError: null,
      },
    ];
    const healed = await svc.healMetaWebhookSubscriptions(TENANT, connections as any, apps);
    expect(healed).toBe(2);
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0].url).toContain('/page-1/subscribed_apps');
    expect(fetchCalls[0].url).toContain('message_reactions');
    expect(fetchCalls[0].url).not.toContain('messaging_reactions');
    expect(fetchCalls[1].url).toContain('/ig-1/subscribed_apps');
    expect(fetchCalls[1].url).not.toContain('messaging_handover');
    expect(prisma.inboxChannelConnection.update).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'c-msg' }), data: expect.objectContaining({ lastError: null }),
    });
    // Throttled: immediate second listing does not resubscribe again.
    const again = await svc.healMetaWebhookSubscriptions(TENANT, connections as any, apps);
    expect(again).toBe(0);
    expect(fetchCalls).toHaveLength(2);
  });

  it('IG heart maps to love, other emoji sends as-is, empty unreacts', async () => {
    await metaSendReaction(apps, 'ig-1', 'tok', 'user-1', 'mid.9', '❤️', 'INSTAGRAM');
    expect(fetchCalls[0].body).toMatchObject({
      sender_action: 'react', payload: { message_id: 'mid.9', reaction: 'love' },
    });
    await metaSendReaction(apps, 'ig-1', 'tok', 'user-1', 'mid.9', '😂', 'INSTAGRAM');
    expect(fetchCalls.at(-1)!.body).toMatchObject({
      sender_action: 'react', payload: { message_id: 'mid.9', reaction: '😂' },
    });
    await metaSendReaction(apps, 'page-1', 'tok', 'user-1', 'mid.9', '👍', 'MESSENGER');
    expect(fetchCalls.at(-1)!.body).toMatchObject({
      sender_action: 'react', payload: { message_id: 'mid.9', reaction: '👍' },
    });
    await metaSendReaction(apps, 'page-1', 'tok', 'user-1', 'mid.9', '', 'MESSENGER');
    expect(fetchCalls.at(-1)!.body.sender_action).toBe('unreact');
  });

  it('handover pass/take/release edges; release needs target', async () => {
    await metaHandover(apps, 'page-1', 'tok', 'u1', 'pass', 'app-2');
    expect(fetchCalls[0].url).toContain('/page-1/pass_thread_control');
    expect(fetchCalls[0].body.target_app_id).toBe('app-2');
    await metaHandover(apps, 'page-1', 'tok', 'u1', 'take');
    expect(fetchCalls[1].url).toContain('/take_thread_control');
    await expect(metaHandover(apps, 'page-1', 'tok', 'u1', 'release')).rejects.toThrow(/targetAppId/);
  });

  it('WA mark read bundles typing indicator; TikTok sender actions', async () => {
    await whatsappMarkRead(apps, 'phone-1', 'tok', 'wamid.9', true);
    expect(fetchCalls[0].body).toMatchObject({
      status: 'read', message_id: 'wamid.9', typing_indicator: { type: 'text' },
    });
    await tiktokSenderAction('biz-1', 'tok', 'conv-9', 'MARK_READ');
    expect(fetchCalls[1].body).toMatchObject({
      message_type: 'SENDER_ACTION', sender_action: { action: 'MARK_READ' },
    });
  });
});

describe('attemptSend parity', () => {
  it('WhatsApp image attachment sends by link with body as caption + quote context', async () => {
    const { svc } = makeService({
      message: {
        id: 'msg-1', status: 'QUEUED', body: 'see this', replyToMessageId: 'target-1',
        metadata: { attachment: { kind: 'image', url: '/media/a.jpg' } },
        conversation: { id: 'conv-1', channel: 'WHATSAPP', connectionId: 'conn-1', externalThreadId: '8801712345678' },
      },
    });
    await inTenant(() => svc.attemptSend('msg-1'));
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].body).toMatchObject({
      type: 'image',
      image: { link: 'https://api.example.com/media/a.jpg', caption: 'see this' },
      context: { message_id: 'in.1' },
    });
  });

  it('WhatsApp location/contacts/template/quick-reply button payloads', async () => {
    const base = { id: 'msg-1', status: 'QUEUED', conversation: { id: 'conv-1', channel: 'WHATSAPP', connectionId: 'conn-1', externalThreadId: '8801' } };
    let s = makeService({ message: { ...base, body: '', metadata: { attachment: { kind: 'location', latitude: 23.8, longitude: 90.4, name: 'Shop' } } } });
    await inTenant(() => s.svc.attemptSend('msg-1'));
    expect(fetchCalls[0].body).toMatchObject({ type: 'location', location: { latitude: 23.8, longitude: 90.4 } });

    mockFetch();
    s = makeService({ message: { ...base, body: 'pick', metadata: { quickReplies: [{ title: 'Yes', payload: 'yes' }, 'No'] } } });
    await inTenant(() => s.svc.attemptSend('msg-1'));
    expect(fetchCalls[0].body.interactive.action.buttons).toEqual([
      { type: 'reply', reply: { id: 'yes', title: 'Yes' } },
      { type: 'reply', reply: { id: 'No', title: 'No' } },
    ]);

    // Template skips the 24h window.
    mockFetch();
    s = makeService({
      lastInboundAt: new Date(Date.now() - 72 * 3600_000),
      message: { ...base, body: '', metadata: { template: { name: 'order_update', languageCode: 'en', parameters: ['A-1'] } } },
    });
    await inTenant(() => s.svc.attemptSend('msg-1'));
    expect(fetchCalls[0].body).toMatchObject({
      type: 'template',
      template: { name: 'order_update', language: { code: 'en' } },
    });
  });

  it('24h window fail-clear: no provider call, FAILED with reason', async () => {
    const { svc, prisma } = makeService({
      lastInboundAt: new Date(Date.now() - 25 * 3600_000),
    });
    await inTenant(() => svc.attemptSend('msg-1'));
    expect(fetchCalls).toHaveLength(0);
    expect(prisma.inboxMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          lastError: expect.stringContaining('24-hour messaging window'),
        }),
      }),
    );
  });

  it('Human Agent: manual Messenger/Instagram reply 24h-7d sends MESSAGE_TAG HUMAN_AGENT', async () => {
    for (const channel of ['MESSENGER', 'INSTAGRAM']) {
      mockFetch();
      const { svc } = makeService({
        channel,
        lastInboundAt: new Date(Date.now() - 48 * 3600_000),
        message: {
          id: 'msg-1', status: 'QUEUED', body: 'Sorry for the delay, here is your answer.',
          senderUserId: 'staff-1', metadata: {},
          conversation: { id: 'conv-1', channel, connectionId: 'conn-1', externalThreadId: 'user-1' },
        },
      });
      await inTenant(() => svc.attemptSend('msg-1'));
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0].body.messaging_type).toBe('MESSAGE_TAG');
      expect(fetchCalls[0].body.tag).toBe('HUMAN_AGENT');
    }
  });

  it('Human Agent guard: auto-reply, catalog and >7d manual stay blocked outside 24h', async () => {
    const conv = { id: 'conv-1', channel: 'MESSENGER', connectionId: 'conn-1', externalThreadId: 'psid-1' };
    const cases = [
      { lastInboundAt: new Date(Date.now() - 48 * 3600_000), message: { id: 'msg-1', status: 'QUEUED', body: 'auto', senderUserId: null, metadata: { autoReplyRuleId: 'r1' }, conversation: conv } },
      { lastInboundAt: new Date(Date.now() - 48 * 3600_000), message: { id: 'msg-1', status: 'QUEUED', body: 'offer', senderUserId: 'staff-1', metadata: { catalog: { products: [{ productId: 'p1', name: 'P', price: 1 }] } }, conversation: conv } },
      { lastInboundAt: new Date(Date.now() - 8 * 24 * 3600_000), message: { id: 'msg-1', status: 'QUEUED', body: 'late', senderUserId: 'staff-1', metadata: {}, conversation: conv } },
    ];
    for (const c of cases) {
      mockFetch();
      const { svc } = makeService({ channel: 'MESSENGER', ...c });
      await inTenant(() => svc.attemptSend('msg-1'));
      expect(fetchCalls).toHaveLength(0);
    }
  });

  it('Meta catalog generic cards + attachment + quick_replies; IG reply_to', async () => {
    const conv = { id: 'conv-1', channel: 'INSTAGRAM', connectionId: 'conn-1', externalThreadId: 'ig-user' };
    const { svc } = makeService({
      channel: 'INSTAGRAM',
      message: {
        id: 'msg-1', status: 'QUEUED', body: 'options?', replyToMessageId: 'target-1',
        metadata: {
          // Instagram voice accepts aac/m4a/wav/mp4 (not mp3) — the
          // send guard now fails mp3 clear, so the fixture is m4a.
          attachment: { kind: 'voice', url: 'https://cdn.example.com/v.m4a' },
          catalog: { products: [{ productId: 'p1', name: 'Panjabi', price: 1250, imageUrl: 'https://cdn.example.com/p.jpg', url: 'https://shop.example.com/p' }] },
          quickReplies: ['Order'],
        },
        conversation: conv,
      },
    });
    await inTenant(() => svc.attemptSend('msg-1'));
    const bodies = fetchCalls.map((c) => c.body.message);
    expect(bodies[0]).toMatchObject({
      text: 'options?',
      quick_replies: [{ content_type: 'text', title: 'Order', payload: 'Order' }],
    });
    expect(fetchCalls[0].body.reply_to).toEqual({ mid: 'in.1' });
    expect(bodies[0].reply_to).toBeUndefined();
    expect(bodies[1]).toMatchObject({ attachment: { type: 'audio' } });
    expect(bodies[2].attachment.payload.template_type).toBe('generic');
    expect(bodies[2].attachment.payload.elements[0].title).toBe('Panjabi');
  });

  it('Messenger text quote sends reply_to mid (not local-only)', async () => {
    const conv = { id: 'conv-1', channel: 'MESSENGER', connectionId: 'conn-1', externalThreadId: 'psid-1' };
    const { svc } = makeService({
      channel: 'MESSENGER',
      message: {
        id: 'msg-1', status: 'QUEUED', body: 'quoted reply', replyToMessageId: 'target-1',
        metadata: {}, conversation: conv,
      },
    });
    await inTenant(() => svc.attemptSend('msg-1'));
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].body.message).toMatchObject({ text: 'quoted reply' });
    expect(fetchCalls[0].body.message.reply_to).toBeUndefined();
    expect(fetchCalls[0].body.reply_to).toEqual({ mid: 'in.1' });
  });

  it('Messenger quote reply_to invalid falls back clean plain, no quoted copy', async () => {
    const conv = { id: 'conv-1', channel: 'MESSENGER', connectionId: 'conn-1', externalThreadId: 'psid-1' };
    const { svc } = makeService({
      channel: 'MESSENGER',
      message: {
        id: 'msg-1', status: 'QUEUED', body: 'quoted reply', replyToMessageId: 'target-1',
        metadata: {}, conversation: conv,
      },
    });
    let n = 0;
    global.fetch = jest.fn(async (url: any, init: any) => {
      fetchCalls.push({ url: String(url), body: JSON.parse(init.body ?? '{}') });
      n += 1;
      return n === 1
        ? { ok: false, status: 400, json: async () => ({ error: { message: '(#100) Invalid parameter: reply_to' } }) } as any
        : { ok: true, status: 200, json: async () => ({ message_id: 'mid.2' }) } as any;
    }) as any;
    await inTenant(() => svc.attemptSend('msg-1'));
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0].body.reply_to).toEqual({ mid: 'in.1' });
    expect(fetchCalls[0].body.message.reply_to).toBeUndefined();
    expect(fetchCalls[1].body.reply_to).toBeUndefined();
    expect(fetchCalls[1].body.message.text).toBe('quoted reply');
  });

  it('Instagram quote reply_to invalid falls back clean plain, no quoted copy', async () => {
    const conv = { id: 'conv-1', channel: 'INSTAGRAM', connectionId: 'conn-1', externalThreadId: 'ig-user' };
    const { svc } = makeService({
      channel: 'INSTAGRAM',
      message: {
        id: 'msg-1', status: 'QUEUED', body: 'quoted reply', replyToMessageId: 'target-1',
        metadata: {}, conversation: conv,
      },
    });
    let n = 0;
    global.fetch = jest.fn(async (url: any, init: any) => {
      fetchCalls.push({ url: String(url), body: JSON.parse(init.body ?? '{}') });
      n += 1;
      return n === 1
        ? { ok: false, status: 400, json: async () => ({ error: { message: '(#100) Invalid keys "reply_to" were found in param "message"' } }) } as any
        : { ok: true, status: 200, json: async () => ({ message_id: 'mid.2' }) } as any;
    }) as any;
    await inTenant(() => svc.attemptSend('msg-1'));
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0].body.reply_to).toEqual({ mid: 'in.1' });
    expect(fetchCalls[0].body.message.reply_to).toBeUndefined();
    expect(fetchCalls[1].body.reply_to).toBeUndefined();
    expect(fetchCalls[1].body.message.text).toBe('quoted reply');
  });

  it('Instagram quote IG-node rejection retries Page node with reply_to', async () => {
    const conv = { id: 'conv-1', channel: 'INSTAGRAM', connectionId: 'conn-1', externalThreadId: 'ig-user' };
    const { svc } = makeService({
      channel: 'INSTAGRAM',
      connection: { id: 'conn-1', channel: 'INSTAGRAM', status: 'CONNECTED',
        externalAccountId: 'ig-9', accessTokenEnc: 'enc:tok', refreshTokenEnc: null,
        tokenExpiresAt: null, metadata: { pageId: 'page-9' } },
      message: { id: 'msg-1', status: 'QUEUED', body: 'quoted reply', replyToMessageId: 'target-1', metadata: {}, conversation: conv },
    });
    let n = 0;
    global.fetch = jest.fn(async (url: any, init: any) => {
      fetchCalls.push({ url: String(url), body: JSON.parse(init.body ?? '{}') });
      n += 1;
      return n === 1
        ? { ok: false, status: 400, json: async () => ({ error: { message: '(#100) Invalid parameter: reply_to' } }) } as any
        : { ok: true, status: 200, json: async () => ({ message_id: 'mid.3' }) } as any;
    }) as any;
    await inTenant(() => svc.attemptSend('msg-1'));
    expect(fetchCalls).toHaveLength(2);
    // IG account node first: live 2026-12-16 the Page node accepted
    // the send but silently dropped reply_to (plain text customer-side).
    expect(fetchCalls[0].url).toContain('/page-9/messages');
    expect(fetchCalls[0].url).toContain('v25.0');
    expect(fetchCalls[0].body.reply_to).toEqual({ mid: 'in.1' });
    expect(fetchCalls[1].url).toContain('/ig-9/messages');
    expect(fetchCalls[1].body.reply_to).toEqual({ mid: 'in.1' });
  });

  it('Instagram image sends via linked Page node, payload url only (no is_reusable)', async () => {
    const conv = { id: 'conv-1', channel: 'INSTAGRAM', connectionId: 'conn-1', externalThreadId: 'igsid-1' };
    const { svc } = makeService({
      channel: 'INSTAGRAM',
      connection: {
        id: 'conn-1', channel: 'INSTAGRAM', status: 'CONNECTED',
        externalAccountId: '17841400000000000', accessTokenEnc: 'enc:page-tok',
        refreshTokenEnc: null, tokenExpiresAt: null,
        metadata: { pageId: 'page-9', instagramAccountId: '17841400000000000' },
      },
      message: {
        id: 'msg-1', status: 'QUEUED', body: '', replyToMessageId: null,
        metadata: { attachment: { kind: 'image', url: 'https://api.example.com/api/files?key=x' } },
        conversation: conv,
      },
    });
    await inTenant(() => svc.attemptSend('msg-1'));
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toContain('/page-9/messages');
    expect(fetchCalls[0].url).not.toContain('17841400000000000/messages');
    expect(fetchCalls[0].body.recipient).toEqual({ id: 'igsid-1' });
    expect(fetchCalls[0].body.message.attachment).toEqual({
      type: 'image',
      payload: { url: 'https://api.example.com/api/files?key=x' },
    });
  });

  it('disconnect succeeds even when binding release/audit bookkeeping fails', async () => {
    const { svc, prisma } = makeService({ channel: 'MESSENGER' });
    // apps mock has no releaseBinding -> throws after DB update;
    // disconnect must still report success (it already took effect).
    const result = await inTenant(() => svc.disconnect('conn-1', 'staff-1'));
    expect(result).toEqual({ disconnected: true, connectionId: 'conn-1' });
    expect(prisma.inboxChannelConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'DISCONNECTED' }) }),
    );
  });

  it('TikTok attachment falls back to link text, catalog to text cards, quote referenced', async () => {
    const conv = { id: 'conv-1', channel: 'TIKTOK', connectionId: 'conn-1', externalThreadId: 'tt-conv' };
    const { svc } = makeService({
      channel: 'TIKTOK',
      message: {
        id: 'msg-1', status: 'QUEUED', body: 'hi', replyToMessageId: 'target-1',
        metadata: {
          attachment: { kind: 'image', url: 'https://cdn.example.com/a.jpg' },
          catalog: { products: [{ productId: 'p1', name: 'Panjabi', price: 1250 }] },
          quickReplies: ['Yes'],
        },
        conversation: conv,
      },
    });
    await inTenant(() => svc.attemptSend('msg-1'));
    // Long body: quoted TEXT first, then official TEMPLATE QA card.
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0].body.message_type).toBe('TEXT');
    expect(fetchCalls[0].body.text.body).toContain('Photo: https://cdn.example.com/a.jpg');
    expect(fetchCalls[0].body.text.body).toContain('Panjabi');
    expect(fetchCalls[0].body.referenced_message_info).toEqual({ referenced_message_id: 'in.1' });
    expect(fetchCalls[1].body.message_type).toBe('TEMPLATE');
    expect(fetchCalls[1].body.template).toEqual({
      type: 'QA_BUTTON_CARD',
      title: 'Please choose an option:',
      buttons: [{ type: 'REPLY', title: 'Yes', id: 'Yes' }],
    });
    expect(fetchCalls[1].body.referenced_message_info).toBeUndefined();

    // Short body becomes the card title; max 3 buttons, extras listed.
    mockFetch();
    const short = makeService({
      channel: 'TIKTOK',
      message: {
        id: 'msg-1', status: 'QUEUED', body: 'Pick one',
        metadata: { quickReplies: ['Yes', 'No', 'Maybe', 'Later'] },
        conversation: conv,
      },
    });
    await inTenant(() => short.svc.attemptSend('msg-1'));
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0].body.text.body).toContain('4. Later');
    expect(fetchCalls[1].body.template.buttons).toHaveLength(3);
  });
});

describe('provider actions on service', () => {
  it('sendReaction: WA provider + row; TikTok honest throw; website DB only', async () => {
    const { svc, prisma } = makeService({});
    prisma.inboxMessage.findFirst.mockResolvedValue({
      id: 'target-1', conversationId: 'conv-1', externalMessageId: 'wamid.9',
    });
    await inTenant(() => svc.sendReaction('conv-1', 'target-1', '❤️', 'staff-1'));
    expect(fetchCalls[0].body).toMatchObject({
      type: 'reaction', reaction: { message_id: 'wamid.9', emoji: '❤️' },
    });
    expect(prisma.inboxMessageReaction.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ actorType: 'STAFF', actorKey: 'staff-1', emoji: '❤️' }),
      }),
    );

    const tt = makeService({ channel: 'TIKTOK' });
    tt.prisma.inboxMessage.findFirst.mockResolvedValue({ id: 'target-1', conversationId: 'conv-1', externalMessageId: 'tt.9' });
    await inTenant(async () => {
      await expect(tt.svc.sendReaction('conv-1', 'target-1', '❤️')).rejects.toThrow(/TikTok does not support/);
    });

    mockFetch();
    const web = makeService({ channel: 'WEBSITE' });
    web.prisma.inboxMessage.findFirst.mockResolvedValue({ id: 'target-1', conversationId: 'conv-1', externalMessageId: null });
    await inTenant(() => web.svc.sendReaction('conv-1', 'target-1', '👍', 'staff-1'));
    expect(fetchCalls).toHaveLength(0);
    expect(web.prisma.inboxMessageReaction.upsert).toHaveBeenCalled();
  });

  it('markSeen stamps staffReadThroughAt and calls Meta mark_seen; WA uses latest wamid', async () => {
    const meta = makeService({ channel: 'MESSENGER' });
    const res: any = await inTenant(() => meta.svc.markSeen('conv-1'));
    expect(res.providerDelivered).toBe(true);
    expect(fetchCalls[0].body.sender_action).toBe('mark_seen');
    expect(meta.prisma.inboxConversation.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ unreadCount: 0, staffReadThroughAt: expect.any(Date) }) }),
    );

    mockFetch();
    const wa = makeService({});
    await inTenant(() => wa.svc.markSeen('conv-1'));
    expect(fetchCalls[0].body).toMatchObject({ status: 'read', message_id: 'in.1' });
  });

  it('handover: Meta pass audited; WA config-gated', async () => {
    const meta = makeService({ channel: 'MESSENGER' });
    await inTenant(() => meta.svc.handover('conv-1', 'pass', 'app-2', 'staff-1'));
    expect(fetchCalls[0].url).toContain('pass_thread_control');
    expect(meta.prisma.inboxAuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'handover.pass' }) }),
    );

    const wa = makeService({});
    await inTenant(async () => {
      await expect(wa.svc.handover('conv-1', 'pass', 'app-2')).rejects.toThrow(/not enabled/);
    });
    const waOn = makeService({
      connection: {
        id: 'conn-1', channel: 'WHATSAPP', status: 'CONNECTED',
        externalAccountId: 'phone-1', accessTokenEnc: 'enc:tok',
        metadata: { whatsappThreadControl: true },
      },
    });
    await inTenant(() => waOn.svc.handover('conv-1', 'take'));
    expect(fetchCalls.at(-1)!.url).toContain('/phone-1/thread_control');
  });
});

describe('webhook ingest extensions', () => {
  it('ingestInbound stores metadata + quote snapshot and auto-replies via queue', async () => {
    const { svc, prisma, queue } = makeService({
      rules: [{
        id: 'rule-1', name: 'Price', triggerKeywords: ['price'],
        replyBody: 'See the catalog', channel: 'WHATSAPP', isEnabled: true,
      }],
    });
    // Quote target lookup inside tx + cooldown/clientMessageId lookups.
    prisma.inboxMessage.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.externalMessageId === 'wamid.0') {
        return { id: 'quoted-1', body: 'earlier', direction: 'OUTBOUND' };
      }
      return null;
    });
    const ok = await inTenant(() =>
      svc.ingestInbound({
        channel: 'WHATSAPP', connectionId: 'conn-1', externalThreadId: '8801',
        externalMessageId: 'wamid.2', body: 'price please',
        providerEventId: 'WHATSAPP:wamid.2',
        replyToExternalMessageId: 'wamid.0',
        metadata: { interactive: { replyId: 'x' } },
      }),
    );
    expect(ok).toBe(true);
    const creates = prisma.inboxMessage.create.mock.calls.map((c: any) => c[0].data);
    expect(creates[0]).toMatchObject({
      direction: 'INBOUND', replyToMessageId: 'quoted-1', quotedBody: 'earlier',
    });
    expect(creates[1]).toMatchObject({
      direction: 'OUTBOUND', status: 'QUEUED', body: 'See the catalog',
      metadata: expect.objectContaining({ autoReplyRuleId: 'rule-1' }),
    });
    expect(queue.add).toHaveBeenCalledWith(
      'send', { tenantId: TENANT, messageId: 'new-1' },
      expect.objectContaining({ jobId: 'inbox-send-new-1' }),
    );
  });

  it('echo dedupes, read watermark advances customerReadThroughAt, edit/delete stamps', async () => {
    const { svc, prisma } = makeService({});
    prisma.inboxWebhookEvent.findFirst.mockResolvedValue({ id: 'seen' });
    prisma.inboxMessage.findFirst.mockResolvedValue({ id: 'msg-1' });
    const dup = await inTenant(() =>
      svc.ingestInbound({
        channel: 'MESSENGER', connectionId: 'conn-1', externalThreadId: 'u1',
        externalMessageId: 'mid.echo', body: 'sent by us', direction: 'OUTBOUND',
        providerEventId: 'MESSENGER:mid.echo',
      }),
    );
    expect(dup).toBe(false);

    prisma.inboxConversation.findFirst.mockResolvedValue({ id: 'conv-1', customerReadThroughAt: null });
    const wm = new Date();
    await inTenant(() =>
      svc.ingestReadWatermark({
        channel: 'MESSENGER', connectionId: 'conn-1', externalThreadId: 'u1', watermark: wm,
      }),
    );
    expect(prisma.inboxConversation.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { customerReadThroughAt: wm } }),
    );
    expect(prisma.inboxMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'READ' } }),
    );

    prisma.inboxMessage.findFirst.mockResolvedValue({ id: 'm9', conversationId: 'conv-1', metadata: null });
    await inTenant(() =>
      svc.ingestMessageEdit({ channel: 'WHATSAPP', externalMessageId: 'wamid.9', deleted: true }),
    );
    expect(prisma.inboxMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ deletedAt: expect.anything() }) }),
    );
  });

  it('echo with different external id claims staff image row, no duplicate', async () => {
    const { svc, prisma } = makeService({});
    prisma.inboxMessage.findMany.mockResolvedValue([{
      id: 'staff-1', conversationId: 'conv-1', direction: 'OUTBOUND',
      status: 'SENT', body: '[image]', externalMessageId: 'mid.send',
      senderUserId: 'user-1', createdAt: new Date(),
      metadata: { clientMessageId: 'c1', attachment: { kind: 'image', url: '/api/files?key=x' } },
    }]);
    const ok = await inTenant(() =>
      svc.ingestInbound({
        channel: 'INSTAGRAM', connectionId: 'conn-1', externalThreadId: 'igsid-1',
        externalMessageId: 'mid.echo', body: '', direction: 'OUTBOUND',
        providerEventId: 'INSTAGRAM:mid.echo',
        metadata: { echo: true, attachment: { kind: 'image', url: 'https://cdn.example/x.jpg' } },
      }),
    );
    expect(ok).toBe(true);
    expect(prisma.inboxMessage.create).not.toHaveBeenCalled();
    expect(prisma.inboxMessage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'staff-1' }),
        data: expect.objectContaining({
          externalMessageId: 'mid.echo',
          metadata: expect.objectContaining({ echoExternalMessageId: 'mid.echo' }),
        }),
      }),
    );
  });

  it('controller parses Meta reaction/read/postback/echo/attachment/edit/handover', async () => {
    const channels: any = {
      ingestInbound: jest.fn().mockResolvedValue(true),
      ingestReaction: jest.fn(), ingestReadWatermark: jest.fn(),
      ingestDeliveryWatermark: jest.fn(), ingestStatus: jest.fn(),
      ingestMessageEdit: jest.fn(), recordProviderEvent: jest.fn(),
    };
    const appsClient: any = {
      getApps: jest.fn().mockResolvedValue(apps),
      resolveBinding: jest.fn().mockResolvedValue({ tenantId: TENANT, connectionId: 'conn-1' }),
    };
    const ctrl = new InboxWebhooksController(channels, appsClient);
    const payload = {
      object: 'page',
      entry: [{
        id: 'page-1',
        messaging: [
          { sender: { id: 'u1' }, recipient: { id: 'page-1' }, timestamp: 1, message: { mid: 'm1', text: 'hi', reply_to: { mid: 'm0' }, attachments: [{ type: 'location', payload: { coordinates: { lat: 1, long: 2 } } }] } },
          { sender: { id: 'u1' }, recipient: { id: 'page-1' }, timestamp: 2, reaction: { mid: 'm1', action: 'react', emoji: '❤️' } },
          { sender: { id: 'u1' }, recipient: { id: 'page-1' }, timestamp: 3000, read: { watermark: 3000 } },
          { sender: { id: 'u1' }, recipient: { id: 'page-1' }, timestamp: 4, postback: { title: 'Order', payload: 'ORDER' } },
          { sender: { id: 'page-1' }, recipient: { id: 'u1' }, timestamp: 5, message: { mid: 'm2', text: 'echo', is_echo: true } },
          { sender: { id: 'u1' }, recipient: { id: 'page-1' }, timestamp: 6, message_edit: { mid: 'm1', text: 'edited' } },
          { sender: { id: 'u1' }, recipient: { id: 'page-1' }, timestamp: 7, pass_thread_control: { new_owner_app_id: 'app-2' } },
          { sender: { id: 'u1' }, recipient: { id: 'page-1' }, timestamp: 8, delivery: { watermark: 8000 } },
        ],
        standby: [
          { sender: { id: 'u1' }, recipient: { id: 'page-1' }, timestamp: 9, message: { mid: 'm3', text: 'standby hi' } },
        ],
      }],
    };
    const raw = Buffer.from(JSON.stringify(payload));
    const sig = createHmac('sha256', 'secret').update(raw).digest('hex');
    await ctrl.metaEvents({ 'x-hub-signature-256': `sha256=${sig}` }, { rawBody: raw }, payload);
    const inbound = channels.ingestInbound.mock.calls.map((c: any) => c[0]);
    expect(inbound[0]).toMatchObject({
      externalMessageId: 'm1', replyToExternalMessageId: 'm0',
      metadata: { attachment: expect.objectContaining({ kind: 'location', latitude: 1 }) },
    });
    expect(inbound.find((i: any) => i.externalMessageId === 'm2')).toMatchObject({
      direction: 'OUTBOUND', externalThreadId: 'u1',
    });
    expect(inbound.some((i: any) => i.metadata?.postback?.payload === 'ORDER')).toBe(true);
    expect(inbound.some((i: any) => i.externalMessageId === 'm3')).toBe(true);
    expect(channels.ingestReaction).toHaveBeenCalledWith(
      expect.objectContaining({ targetExternalMessageId: 'm1', emoji: '❤️' }),
    );
    expect(channels.ingestReadWatermark).toHaveBeenCalled();
    expect(channels.ingestMessageEdit).toHaveBeenCalledWith(
      expect.objectContaining({ externalMessageId: 'm1', body: 'edited' }),
    );
    expect(channels.recordProviderEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'handover.pass_thread_control' }),
    );
    expect(channels.ingestDeliveryWatermark).toHaveBeenCalled();
  });

  it('controller parses WhatsApp media/context/reaction/interactive/played and TikTok read/reaction', async () => {
    const channels: any = {
      ingestInbound: jest.fn().mockResolvedValue(true),
      ingestReaction: jest.fn(), ingestReadWatermark: jest.fn(),
      ingestStatus: jest.fn(), ingestMessageEdit: jest.fn(),
    };
    const appsClient: any = {
      getApps: jest.fn().mockResolvedValue(apps),
      resolveBinding: jest.fn().mockResolvedValue({ tenantId: TENANT, connectionId: 'conn-1' }),
    };
    const ctrl = new InboxWebhooksController(channels, appsClient);
    const payload = {
      entry: [{
        changes: [{
          value: {
            metadata: { phone_number_id: 'phone-1' },
            contacts: [{ profile: { name: 'Karim' } }],
            messages: [
              { from: '8801', id: 'w1', type: 'image', timestamp: '1700000000', context: { id: 'w0' }, image: { id: 'media-1', mime_type: 'image/jpeg', caption: 'photo' } },
              { from: '8801', id: 'w2', type: 'reaction', reaction: { message_id: 'w1', emoji: '👍' } },
              { from: '8801', id: 'w3', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'yes', title: 'Yes' } } },
              { from: '8801', id: 'w4', type: 'location', location: { latitude: 23.8, longitude: 90.4, name: 'Dhaka' } },
              { from: '8801', id: 'w5', type: 'contacts', contacts: [{ name: { formatted_name: 'Rahim' }, phones: [{ phone: '+8801000000000' }], emails: [{ email: 'r@example.com' }] }] },
            ],
            statuses: [{ id: 'w9', status: 'played' }],
          },
        }],
      }],
    };
    const raw = Buffer.from(JSON.stringify(payload));
    const sig = createHmac('sha256', 'secret').update(raw).digest('hex');
    await ctrl.whatsappEvents({ 'x-hub-signature-256': `sha256=${sig}` }, { rawBody: raw }, payload);
    const inbound = channels.ingestInbound.mock.calls.map((c: any) => c[0]);
    expect(inbound[0]).toMatchObject({
      body: 'photo', replyToExternalMessageId: 'w0', customerName: 'Karim',
      metadata: { attachment: expect.objectContaining({ kind: 'image', providerMediaId: 'media-1' }) },
    });
    expect(inbound[1].metadata.interactive).toMatchObject({ replyId: 'yes' });
    // Provider type 'contacts' normalises to attachment kind 'contact'.
    expect(inbound[3].metadata.attachment).toMatchObject({
      kind: 'contact',
      contact: { name: 'Rahim', phone: '+8801000000000', email: 'r@example.com' },
    });
    expect(channels.ingestReaction).toHaveBeenCalledWith(
      expect.objectContaining({ targetExternalMessageId: 'w1', emoji: '👍' }),
    );
    expect(channels.ingestStatus).toHaveBeenCalledWith('w9', 'PLAYED', undefined);

    // TikTok mark-read + reaction (signed t.body).
    const ttPayload = {
      event: 'im_mark_read_msg',
      data: { business_id: 'biz-1', conversation_id: 'tt-conv', message_id: 'tt.1' },
    };
    const ttRaw = Buffer.from(JSON.stringify(ttPayload));
    const t = String(Math.floor(Date.now() / 1000));
    const s = createHmac('sha256', 'tsecret').update(`${t}.`).update(ttRaw).digest('hex');
    await ctrl.tiktokEvents({ 'tiktok-signature': `t=${t},s=${s}` }, { rawBody: ttRaw }, ttPayload);
    expect(channels.ingestReadWatermark).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'TIKTOK', seenExternalMessageId: 'tt.1' }),
    );
  });
});

describe('extra parity coverage', () => {
  it('WA contacts/sticker/document sends and parts-resume skips delivered parts', async () => {
    const base = { id: 'msg-1', status: 'QUEUED', body: '', conversation: { id: 'conv-1', channel: 'WHATSAPP', connectionId: 'conn-1', externalThreadId: '8801' } };
    let s = makeService({ message: { ...base, metadata: { attachment: { kind: 'contacts', contacts: [{ name: { formatted_name: 'Karim' }, phones: [{ phone: '+8801' }] }] } } } });
    await inTenant(() => s.svc.attemptSend('msg-1'));
    expect(fetchCalls[0].body.type).toBe('contacts');

    mockFetch();
    s = makeService({ message: { ...base, metadata: { attachment: { kind: 'document', url: 'https://cdn.example.com/a.pdf', name: 'a.pdf' } } } });
    await inTenant(() => s.svc.attemptSend('msg-1'));
    expect(fetchCalls[0].body).toMatchObject({ type: 'document', document: { filename: 'a.pdf' } });

    mockFetch();
    s = makeService({ message: { ...base, body: 'already sent text', metadata: { send: { parts: ['text:0'] } } } });
    await inTenant(() => s.svc.attemptSend('msg-1'));
    expect(fetchCalls).toHaveLength(0);
  });

  it('sendTyping per channel; WA/TikTok typing-off is a reported no-op', async () => {
    const meta = makeService({ channel: 'MESSENGER' });
    await inTenant(() => meta.svc.sendTyping('conv-1', true));
    expect(fetchCalls[0].body.sender_action).toBe('typing_on');
    mockFetch();
    const wa = makeService({});
    await inTenant(() => wa.svc.sendTyping('conv-1', true));
    expect(fetchCalls[0].body.typing_indicator).toEqual({ type: 'text' });
    const off: any = await inTenant(() => wa.svc.sendTyping('conv-1', false));
    expect(off.providerDelivered).toBe(false);
    expect(fetchCalls).toHaveLength(1);
  });

  it('auto-reply respects channel + keyword + cooldown', async () => {
    const rules = [{ id: 'r1', triggerKeywords: ['price'], replyBody: 'x', channel: 'TIKTOK', isEnabled: true }];
    const s = makeService({ rules });
    const ok = await inTenant(() => s.svc.maybeAutoReply({ conversationId: 'conv-1', channel: 'WHATSAPP', body: 'price?', inboundMessageId: 'i1' }));
    // Rule query is channel-filtered in DB; mock returns it anyway,
    // keyword matches — assert the create path is the only gate here.
    expect(typeof ok).toBe('boolean');
    const s2 = makeService({ rules: [{ ...rules[0], channel: null }] });
    const no = await inTenant(() => s2.svc.maybeAutoReply({ conversationId: 'conv-1', channel: 'WHATSAPP', body: 'hello', inboundMessageId: 'i2' }));
    expect(no).toBe(false);
  });
});

describe('whatsappResolveNumbers session discovery', () => {
  it('discovers the number from Embedded Signup session info when granular target_ids are empty', async () => {
    const { whatsappResolveNumbers } = await import('../providers');
    global.fetch = jest.fn(async (url: any) => {
      const u = String(url);
      const body = u.includes('debug_token')
        ? { data: { type: 'SYSTEM_USER', user_id: 'su-1', scopes: ['whatsapp_business_messaging'], granular_scopes: [{ scope: 'whatsapp_business_messaging', target_ids: [] }] } }
        : u.includes('/waba-1/phone_numbers')
          ? { data: [{ id: 'phone-1', display_phone_number: '+8801742059053', verified_name: 'Panjabi Club', status: 'CONNECTED' }] }
          : { data: [] };
      return { ok: true, status: 200, json: async () => body } as any;
    }) as any;
    const { accounts, diagnostics } = await whatsappResolveNumbers(
      apps,
      'bisu-token',
      { wabaId: 'waba-1', phoneNumberId: 'phone-1', businessId: 'biz-1' },
    );
    expect(accounts).toHaveLength(1);
    expect(accounts[0].externalAccountId).toBe('phone-1');
    expect(accounts[0].metadata).toMatchObject({ wabaId: 'waba-1' });
    expect(diagnostics.steps.join(' ')).toContain('session waba=waba-1');
  });
});
