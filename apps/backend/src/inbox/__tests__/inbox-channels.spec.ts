import { attachSqlFake, installTenantContext } from './sql-fake';
import { createHmac } from 'crypto';
import {
  InboxChannelsService,
  voiceAttachmentFormat,
  voiceSendError,
} from '../inbox-channels.service';
import {
  signInboxState,
  verifyHmacSha256Hex,
  verifyInboxState,
  signVisitorToken,
  verifyVisitorToken,
} from '../inbox-state';
import { parseInboxChannelApps, metaConfigured, whatsappConfigured } from '../channel-apps.client';
import { __resetChatMediaRateLimitsForTests } from '../chat-media';
import { runWithTenant } from '../../tenancy/tenant-context';
import { probeVoiceCodecs } from '../voice-transcode';

const TENANT = '11111111-1111-4111-8111-111111111111';

process.env.APP_ENCRYPTION_KEY =
  process.env.APP_ENCRYPTION_KEY || 'a'.repeat(64);

function makeService(
  features: string[],
  connection: unknown = null,
  deps: { media?: any; orders?: any } = {},
) {
  const prisma: any = {
    inboxChannelConnection: {
      findFirst: jest.fn().mockResolvedValue(connection),
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn().mockImplementation(async ({ create, update }: any) => ({
        id: 'conn-1',
        ...create,
        ...update,
      })),
      update: jest.fn().mockImplementation(async ({ where, data }: any) => ({
        id: where.id, channel: 'MESSENGER', status: 'CONNECTED', ...data,
        salesChannelEntity: data.salesChannelEntityId
          ? { id: data.salesChannelEntityId, name: 'Page One', platform: 'facebook' }
          : null,
      })),
    },
    inboxConversation: {
      upsert: jest.fn().mockResolvedValue({ id: 'conv-1' }),
      create: jest.fn().mockResolvedValue({ id: 'conv-1' }),
      findFirst: jest.fn().mockResolvedValue({ id: 'conv-1', channel: 'WEBSITE' }),
      // attachSenderNames: one IN query for customer names.
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    inboxMessage: {
      create: jest.fn().mockImplementation(async ({ data }: any) => ({
        id: 'msg-1',
        createdAt: new Date(),
        ...data,
      })),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    inboxWebhookEvent: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
    },
    media: { findMany: jest.fn().mockResolvedValue([]) },
    inboxAuditLog: { create: jest.fn().mockResolvedValue({}) },
    customerPhone: { findFirst: jest.fn().mockResolvedValue(null) },
    customerProfile: { findFirst: jest.fn().mockResolvedValue(null) },
    order: { findFirst: jest.fn().mockResolvedValue(null) },
    product: { findMany: jest.fn().mockResolvedValue([]) },
    productVariant: { findFirst: jest.fn().mockResolvedValue(null) },
    salesChannelEntity: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockImplementation(async ({ data }: any) => ({
        ...data, id: `ent-${data.name}`,
      })),
    },
  };
  prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));
  const apps: any = {
    getApps: jest.fn().mockResolvedValue(parseInboxChannelApps(null)),
    claimBinding: jest.fn().mockResolvedValue(true),
    releaseBinding: jest.fn().mockResolvedValue(true),
    resolveBinding: jest.fn().mockResolvedValue(null),
  };
  const encryption: any = {
    encrypt: (v: string) => `enc:${v}`,
    decrypt: (v: string) => v.replace(/^enc:/, ''),
  };
  const events: any = { publish: jest.fn(), publishMessage: jest.fn() };
  const entitlements: any = {
    canUse: (key: string) => features.includes(key),
  };
  const svc = new InboxChannelsService( attachSqlFake(prisma) as never,
    apps,
    encryption,
    events,
    entitlements,
    deps.media,
    deps.orders);
  return { svc, prisma, apps, events };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 'test', status: 'ACTIVE' }, fn);

installTenantContext(TENANT);

describe('inbox signed tokens', () => {
  it('round-trips oauth state and rejects tampering', () => {
    const token = signInboxState(TENANT, 'MESSENGER');
    expect(verifyInboxState(token)?.tenantId).toBe(TENANT);
    expect(verifyInboxState(`${token}x`)).toBeNull();
    expect(verifyInboxState('garbage')).toBeNull();
  });
  it('round-trips visitor token', () => {
    const token = signVisitorToken(TENANT, 'conv-1', 'visitor-1');
    expect(verifyVisitorToken(token)?.conversationId).toBe('conv-1');
    expect(verifyInboxState(token)).toBeNull();
  });
  it('verifies Meta HMAC over raw body', () => {
    const raw = Buffer.from('{"a":1}');
    const sig = createHmac('sha256', 'secret').update(raw).digest('hex');
    expect(verifyHmacSha256Hex(raw, 'secret', sig)).toBe(true);
    expect(verifyHmacSha256Hex(raw, 'secret', 'deadbeef')).toBe(false);
    expect(verifyHmacSha256Hex(raw, '', sig)).toBe(false);
  });
});

describe('whatsapp central connect page script', () => {
  it('serves syntactically valid inline JS (template-literal escapes intact)', async () => {
    const { svc, apps } = makeService(['admin_unified_inbox', 'inbox_whatsapp']);
    apps.getApps.mockResolvedValue(
      parseInboxChannelApps({
        stored: true,
        meta: { enabled: true, appId: '1', appSecret: 'secret-value', configId: '2', verifyToken: 'verify-value', graphVersion: 'v24.0' },
        whatsapp: { enabled: true, configId: '3' },
      }),
    );
    const html = await svc.whatsappConnectPage(signInboxState(TENANT, 'WHATSAPP'));
    const inline = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(inline).not.toBeNull();
    // Compile-only check (node --check equivalent): a real newline
    // emitted inside a JS string by the TS template literal throws here.
    expect(() => new Function(inline![1])).not.toThrow();
    expect(inline![1]).toContain("diag.join('\\n')");
  });
});

describe('channel app config parsing', () => {
  it('unconfigured by default, fail closed', () => {
    const apps = parseInboxChannelApps(null);
    expect(metaConfigured(apps)).toBe(false);
    expect(whatsappConfigured(apps)).toBe(false);
  });
  it('whatsapp needs meta app + embedded signup config', () => {
    const apps = parseInboxChannelApps({
      stored: true,
      meta: { enabled: true, appId: '1', appSecret: 'secret-value', configId: '2', verifyToken: 'verify-value', graphVersion: 'v21.0' },
      whatsapp: { enabled: true, configId: null },
    });
    expect(metaConfigured(apps)).toBe(true);
    expect(whatsappConfigured(apps)).toBe(false);
  });
});

describe('website live chat dependency (Boss 2026-12-06)', () => {
  it('inbox without storefront cannot activate', async () => {
    const { svc } = makeService(['admin_unified_inbox', 'inbox_website_chat']);
    await inTenant(async () => {
      expect(await svc.websiteChatEnabled(TENANT)).toBe(false);
      await expect(svc.setWebsite('CONNECTED')).rejects.toThrow(/Storefront/);
    });
  });
  it('inbox + storefront without storefront_live_chat cannot activate', async () => {
    const { svc } = makeService(['admin_unified_inbox', 'storefront']);
    await inTenant(async () => {
      expect(await svc.websiteChatEnabled(TENANT)).toBe(false);
    });
  });
  it('default ON when inbox + storefront + live chat, no row yet', async () => {
    const { svc } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat']);
    await inTenant(async () => {
      expect(await svc.websiteChatEnabled(TENANT)).toBe(true);
    });
  });
  it('tenant off wins over default ON', async () => {
    const { svc } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat'], {
      id: 'c1',
      channel: 'WEBSITE',
      status: 'DISCONNECTED',
    });
    await inTenant(async () => {
      expect(await svc.websiteChatEnabled(TENANT)).toBe(false);
    });
  });

  it('conversational start requires and normalizes phone; name is optional profile', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat']);
    await inTenant(async () => {
      await expect(svc.startVisitorConversation({})).rejects.toThrow(/mobile number/);
      await expect(svc.startVisitorConversation({ phone: '01212345678' })).rejects.toThrow(/mobile number/);
      const started = await svc.startVisitorConversation({ phone: '01712345678' });
      expect(started.conversationId).toBe('conv-1');
      expect(prisma.inboxConversation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ customerPhone: '+8801712345678', customerName: null }),
      });
      const profile = await svc.updateVisitorProfile('conv-1', started.visitorToken, { name: ' Ayesha ' });
      expect(profile.customerName).toBe('Ayesha');
      expect(prisma.inboxConversation.update).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'conv-1' }), data: expect.objectContaining({ customerName: 'Ayesha' }),
      });
    });
  });
  it('known phone greets by name and never re-asks; only first name returned', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat']);
    prisma.customerPhone.findFirst.mockResolvedValue({
      customerProfile: { id: 'cust-1', name: 'Ayesha Rahman' },
    });
    await inTenant(async () => {
      const started: any = await svc.startVisitorConversation({ phone: '01712345678' });
      expect(started.knownName).toBe('Ayesha');
      expect(Object.keys(started).sort()).toEqual(
        ['conversationId', 'knownName', 'visitorToken'],
      );
      expect(prisma.inboxConversation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          customerId: 'cust-1',
          customerName: 'Ayesha Rahman',
          customerPhone: '+8801712345678',
        }),
      });
      const lookupSql = prisma.__sqlCalls.map((c: any) => c.sql).join('\n');
      expect(lookupSql).toContain('CustomerPhone');
      expect(lookupSql).not.toMatch(/address|email/i);
    });
  });
  it('unknown phone returns no known name so the optional step still shows', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat']);
    prisma.inboxConversation.findFirst.mockResolvedValue(null);
    await inTenant(async () => {
      const started: any = await svc.startVisitorConversation({ phone: '01812345678' });
      expect(started.knownName).toBeNull();
      expect(
        prisma.__sqlCalls.some((c: any) => c.sql.includes('"Order"')),
      ).toBe(true);
    });
  });
  it('connect intent is honest when platform app unconfigured', async () => {
    const { svc } = makeService(['admin_unified_inbox', 'inbox_facebook']);
    await inTenant(async () => {
      const intent: any = await svc.connectIntent('MESSENGER');
      expect(intent.oauthConfigured).toBe(false);
      expect(intent.connectUrl).toBeNull();
    });
  });
});

describe('webhook ingestion idempotency', () => {
  it('duplicate provider event is ignored', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'inbox_facebook']);
    prisma.inboxWebhookEvent.findFirst.mockResolvedValue({ id: 'seen' });
    prisma.inboxMessage.findFirst.mockResolvedValue({ id: 'msg-1' });
    await inTenant(async () => {
      const ok = await svc.ingestInbound({
        channel: 'WHATSAPP',
        connectionId: 'conn-1',
        externalThreadId: '8801',
        externalMessageId: 'wamid.1',
        body: 'hi',
        providerEventId: 'WHATSAPP:wamid.1',
      });
      expect(ok).toBe(false);
      expect(prisma.inboxMessage.create).not.toHaveBeenCalled();
    });
  });
  it('status never moves backwards (atomic rank guard in the UPDATE)', async () => {
    const { svc, prisma, events } = makeService(['admin_unified_inbox', 'inbox_facebook']);
    prisma.inboxMessage.updateMany.mockResolvedValue({ count: 0 });
    await inTenant(async () => {
      await svc.ingestStatus('wamid.1', 'DELIVERED');
      const call = prisma.__sqlCalls.find((c: any) =>
        c.sql.includes('UPDATE "InboxMessage"'),
      )!;
      expect(call.params).toContain(TENANT);
      expect(call.params).toContain('wamid.1');
      const allowed = call.params.find((x: any) => Array.isArray(x)) as string[];
      // READ (rank 3) must not be an allowed source for DELIVERED (2).
      expect(allowed).not.toContain('READ');
      expect(allowed).toContain('SENT');
      expect(events.publishMessage).not.toHaveBeenCalled();
    });
  });
  it('ledger row without message is healed, not dropped as duplicate', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'inbox_facebook']);
    prisma.inboxWebhookEvent.findFirst.mockResolvedValue({ id: 'seen' });
    prisma.inboxMessage.findFirst.mockResolvedValue(null);
    await inTenant(async () => {
      const ok = await svc.ingestInbound({
        channel: 'WHATSAPP',
        connectionId: 'conn-1',
        externalThreadId: '8801',
        externalMessageId: 'wamid.2',
        body: 'hi again',
        providerEventId: 'WHATSAPP:wamid.2',
      });
      expect(ok).toBe(true);
      expect(prisma.inboxMessage.create).toHaveBeenCalled();
      expect(prisma.inboxWebhookEvent.create).not.toHaveBeenCalled();
    });
  });
  it('non-unique ingest error throws (webhook 5xx retry), never acked as duplicate', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'inbox_facebook']);
    prisma.inboxMessage.create.mockRejectedValue(new Error('db down'));
    await inTenant(async () => {
      await expect(
        svc.ingestInbound({
          channel: 'WHATSAPP',
          connectionId: 'conn-1',
          externalThreadId: '8801',
          externalMessageId: 'wamid.3',
          body: 'hi',
          providerEventId: 'WHATSAPP:wamid.3',
        }),
      ).rejects.toThrow('db down');
    });
  });
  it('unique violation is a duplicate (false), id-less event is dropped', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'inbox_facebook']);
    prisma.inboxMessage.create.mockRejectedValue(
      Object.assign(new Error('unique'), { code: 'P2002' }),
    );
    await inTenant(async () => {
      const base = {
        channel: 'WHATSAPP' as const,
        connectionId: 'conn-1',
        externalThreadId: '8801',
        body: 'hi',
      };
      expect(
        await svc.ingestInbound({
          ...base,
          externalMessageId: 'wamid.4',
          providerEventId: 'WHATSAPP:wamid.4',
        }),
      ).toBe(false);
      expect(
        await svc.ingestInbound({
          ...base,
          externalMessageId: '',
          providerEventId: 'WHATSAPP:',
        }),
      ).toBe(false);
    });
  });
});

describe('sales channel entity link (Boss correction)', () => {
  it('oauth state carries the selected entity', () => {
    const token = signInboxState(TENANT, 'MESSENGER', 'ent-9');
    expect(verifyInboxState(token)?.salesChannelEntityId).toBe('ent-9');
  });

  it('connect intent validates entity platform + tenant, never blocks on connected accounts', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'inbox_facebook']);
    prisma.salesChannelEntity.findFirst.mockResolvedValue({
      id: 'ent-9', tenantId: TENANT, channel: 'MESSAGING', platform: 'instagram', name: 'IG',
    });
    await expect(inTenant(() => svc.connectIntent('MESSENGER', 'ent-9')))
      .rejects.toThrow(/not a facebook/);
    expect(
      prisma.__sqlCalls.some(
        (c: any) => c.sql.includes('SalesChannelEntity') && c.params.includes('ent-9'),
      ),
    ).toBe(true);
    prisma.salesChannelEntity.findFirst.mockResolvedValue({
      id: 'ent-1', tenantId: TENANT, channel: 'MESSAGING', platform: 'facebook', name: 'Page One',
    });
    prisma.inboxChannelConnection.findMany.mockResolvedValue([
      { id: 'conn-1', channel: 'MESSENGER', status: 'CONNECTED', displayName: 'Page One', salesChannelEntityId: 'ent-1' },
      { id: 'conn-2', channel: 'MESSENGER', status: 'CONNECTED', displayName: 'Page Two', salesChannelEntityId: 'ent-2' },
    ]);
    const intent: any = await inTenant(() => svc.connectIntent('MESSENGER', 'ent-1'));
    expect(intent.connectedCount).toBe(2);
    expect(intent.accounts).toHaveLength(2);
    expect(intent.salesChannelEntityId).toBe('ent-1');
  });

  it('lists entities with per-account link state and creates listed entities', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'inbox_facebook', 'inbox_whatsapp']);
    prisma.salesChannelEntity.findMany.mockResolvedValue([
      { id: 'ent-1', channel: 'MESSAGING', platform: 'facebook', name: 'Page One' },
      { id: 'ent-2', channel: 'MESSAGING', platform: 'facebook', name: 'Page Two' },
    ]);
    prisma.inboxChannelConnection.findMany.mockResolvedValue([
      { id: 'conn-1', channel: 'MESSENGER', status: 'CONNECTED', displayName: 'Page One', externalAccountId: '111', salesChannelEntityId: 'ent-1' },
    ]);
    const entities: any[] = await inTenant(() => svc.listEntities('MESSENGER'));
    expect(entities[0].linkedConnectionId).toBe('conn-1');
    expect(entities[0].inboxChannel).toBe('MESSENGER');
    expect(entities[1].linkedConnectionId).toBeNull();
    const created: any = await inTenant(() => svc.createEntity({
      channel: 'WHATSAPP', name: 'Shop WA', phone: '+8801700000000',
    } as never));
    expect(created.platform).toBe('whatsapp');
    expect(prisma.salesChannelEntity.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tenantId: TENANT, channel: 'MESSAGING', platform: 'whatsapp' }),
      }),
    );
    await expect(inTenant(() => svc.createEntity({
      channel: 'WHATSAPP', name: 'No number',
    } as never))).rejects.toThrow(/WhatsApp number/);
  });

  it('links one account to an entity; connected clash is specific, disconnect is per account', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'inbox_facebook'], {
      id: 'conn-2', channel: 'MESSENGER', status: 'CONNECTED', displayName: 'Page Two',
    });
    prisma.salesChannelEntity.findFirst.mockResolvedValue({
      id: 'ent-1', channel: 'MESSAGING', platform: 'facebook', name: 'Page One',
    });
    // findFirst is used for connection first, then clash check.
    prisma.inboxChannelConnection.findFirst
      .mockResolvedValueOnce({ id: 'conn-2', channel: 'MESSENGER', status: 'CONNECTED', displayName: 'Page Two' })
      .mockResolvedValueOnce({ id: 'conn-1', displayName: 'Page One' });
    await expect(inTenant(() => svc.linkConnectionEntity('conn-2', 'ent-1')))
      .rejects.toThrow(/already linked to connected account Page One/);
    prisma.inboxChannelConnection.findFirst
      .mockResolvedValueOnce({ id: 'conn-2', channel: 'MESSENGER', status: 'CONNECTED', displayName: 'Page Two' })
      .mockResolvedValueOnce(null);
    const linked: any = await inTenant(() => svc.linkConnectionEntity('conn-2', 'ent-1'));
    expect(linked.salesChannelEntityId).toBe('ent-1');
    expect(linked.salesChannelEntity.name).toBe('Page One');
  });
});

describe('resolveEntityForAccount', () => {
  const account = {
    externalAccountId: '222', displayName: 'Page Two',
    accessToken: 'x', scopes: [], metadata: {},
  };
  it('selected entity links the single granted account; multi-account mismatch creates its own', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'inbox_facebook']);
    prisma.salesChannelEntity.findFirst.mockResolvedValue({
      id: 'ent-1', channel: 'MESSAGING', platform: 'facebook', name: 'Page One',
    });
    const single = await inTenant(() =>
      (svc as never as { resolveEntityForAccount: (...a: unknown[]) => Promise<string> })
        .resolveEntityForAccount(TENANT, 'MESSENGER', account, 'ent-1', 1),
    );
    expect(single).toBe('ent-1');
    prisma.salesChannelEntity.findMany.mockResolvedValue([]);
    const multi = await inTenant(() =>
      (svc as never as { resolveEntityForAccount: (...a: unknown[]) => Promise<string> })
        .resolveEntityForAccount(TENANT, 'MESSENGER', account, 'ent-1', 2),
    );
    expect(multi).toBe('ent-Page Two');
    expect(prisma.salesChannelEntity.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: TENANT, channel: 'MESSAGING', platform: 'facebook', name: 'Page Two',
        }),
      }),
    );
  });
});

describe('disconnect / reconnect relink (Boss 2026-12-16)', () => {
  it('reconnect same account ID reuses existing entity, never duplicates', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'inbox_facebook']);
    prisma.inboxChannelConnection.findFirst.mockResolvedValue({
      salesChannelEntityId: 'ent-existing',
    });
    // Duplicate-name entities would make name matching ambiguous.
    prisma.salesChannelEntity.findMany.mockResolvedValue([
      { id: 'ent-a', name: 'Page Two' },
      { id: 'ent-b', name: 'Page Two' },
    ]);
    const resolved = await inTenant(() =>
      (svc as never as { resolveEntityForAccount: (...a: unknown[]) => Promise<string> })
        .resolveEntityForAccount(TENANT, 'MESSENGER', {
          externalAccountId: '222', displayName: 'Page Two',
          accessToken: 'x', scopes: [], metadata: {},
        }, undefined, 1),
    );
    expect(resolved).toBe('ent-existing');
    expect(prisma.salesChannelEntity.create).not.toHaveBeenCalled();
    expect(
      prisma.__sqlCalls.some(
        (c: any) =>
          c.sql.includes('InboxChannelConnection') && c.params.includes('222'),
      ),
    ).toBe(true);
  });

  it('disconnect keeps history rows, clears tokens, publishes update', async () => {
    const { svc, prisma, apps, events } = makeService(
      ['admin_unified_inbox', 'inbox_facebook'],
      { id: 'conn-1', channel: 'MESSENGER', externalAccountId: '222', status: 'CONNECTED' },
    );
    const result: any = await inTenant(() => svc.disconnect('conn-1', 'user-1'));
    expect(result).toEqual({ disconnected: true, connectionId: 'conn-1' });
    expect(prisma.inboxChannelConnection.update).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'conn-1' }),
      data: expect.objectContaining({
        status: 'DISCONNECTED', accessTokenEnc: null, refreshTokenEnc: null,
      }),
    });
    expect(apps.releaseBinding).toHaveBeenCalled();
    expect(events.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'inbox.updated', tenantId: TENANT }),
    );
    // No conversation/message deletion anywhere in disconnect.
    expect(prisma.inboxConversation.update).not.toHaveBeenCalled();
  });
});

describe('visitor reply, media and catalog order', () => {
  const token = () => signVisitorToken(TENANT, 'conv-1', 'visitor-1');

  it('visitor can quote an admin message; quoting an internal note is refused', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat']);
    prisma.inboxMessage.findFirst.mockResolvedValue({
      id: 'm0',
      tenantId: TENANT,
      conversationId: 'conv-1',
      direction: 'OUTBOUND',
      body: 'Do you need help with sizing?',
      createdAt: new Date(),
    });
    await inTenant(async () => {
      const msg: any = await svc.visitorSendByTicket('conv-1', 'Yes, size L please', undefined, {
        replyToMessageId: 'm0',
      });
      expect(prisma.inboxMessage.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          replyToMessageId: 'm0',
          quotedBody: 'Do you need help with sizing?',
          quotedDirection: 'OUTBOUND',
        }),
      });
      expect(msg.direction).toBe('INBOUND');
    });
    prisma.inboxMessage.findFirst.mockResolvedValue({
      id: 'm-note',
      tenantId: TENANT,
      conversationId: 'conv-1',
      direction: 'INTERNAL_NOTE',
      body: 'slow customer',
      createdAt: new Date(),
    });
    await inTenant(async () => {
      await expect(
        svc.visitorSendByTicket('conv-1', 'hello again', undefined, {
          replyToMessageId: 'm-note',
        }),
      ).rejects.toThrow(/Internal notes cannot be quoted/);
      // The rejected send never created a message.
      expect(prisma.inboxMessage.create).toHaveBeenCalledTimes(1);
    });
  });

  it('visitor image upload is token-bound, magic-byte checked, stored via MediaService', async () => {
    const media: any = {
      ingestFromMulter: jest.fn().mockResolvedValue({
        id: 'media-1',
        url: 'https://cdn.example.com/m/p.png',
        mimeType: 'image/png',
        size: 8,
        filename: 'p.png',
      }),
    };
    const { svc } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat'], null, { media });
    await inTenant(async () => {
      const attachment = await svc.visitorUpload('conv-1', token(), {
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        mimetype: 'image/png',
        filename: 'p.png',
        size: 8,
      });
      expect(attachment).toEqual(
        expect.objectContaining({
          kind: 'image',
          url: 'https://cdn.example.com/m/p.png',
          mediaId: 'media-1',
          status: 'ok',
        }),
      );
      await expect(
        svc.visitorUpload('conv-1', token(), {
          buffer: Buffer.from('not a png'),
          mimetype: 'image/png',
          filename: 'p.png',
          size: 9,
        }),
      ).rejects.toThrow(/Invalid file signature/);
      // Documents are supported now: a PDF with bad magic bytes is
      // rejected on signature, a real PDF is accepted as kind 'file'.
      await expect(
        svc.visitorUpload('conv-1', token(), {
          buffer: Buffer.from('x'),
          mimetype: 'application/pdf',
          filename: 'p.pdf',
          size: 1,
        }),
      ).rejects.toThrow(/Invalid file signature/);
      const pdf = Buffer.from('%PDF-1.7 fake');
      const doc = await svc.visitorUpload('conv-1', token(), {
        buffer: pdf,
        mimetype: 'application/pdf',
        filename: 'p.pdf',
        size: pdf.length,
      });
      expect(doc.kind).toBe('file');
    });
  });

  it('visitor video over 10 MB / 60 s is rejected with the channel fallback', async () => {
    const media: any = {
      ingestFromMulter: jest.fn().mockResolvedValue({
        id: 'media-v',
        url: 'https://cdn.example.com/m/v.mp4',
        mimeType: 'video/mp4',
        size: 100,
        filename: 'v.mp4',
      }),
    };
    const { svc } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat'], null, { media });
    const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    await inTenant(async () => {
      await expect(
        svc.visitorUpload('conv-1', token(), {
          buffer: mp4,
          mimetype: 'video/mp4',
          filename: 'v.mp4',
          size: 10 * 1024 * 1024 + 1,
        }),
      ).rejects.toThrow(/Messenger or WhatsApp/);
      await expect(
        svc.visitorUpload('conv-1', token(), {
          buffer: mp4,
          mimetype: 'video/mp4',
          filename: 'v.mp4',
          size: 100,
          durationSeconds: 61,
        }),
      ).rejects.toThrow(/60 seconds or shorter/);
      // A short, small video is accepted.
      const ok = await svc.visitorUpload('conv-1', token(), {
        buffer: mp4,
        mimetype: 'video/mp4',
        filename: 'v.mp4',
        size: 100,
        durationSeconds: 30,
      });
      expect(ok.kind).toBe('video');
      expect(media.ingestFromMulter).toHaveBeenCalledTimes(1);
    });
  });

  it('visitor voice upload is accepted up to 2 minutes and rate-limited per conversation', async () => {
    __resetChatMediaRateLimitsForTests();
    const media: any = {
      ingestFromMulter: jest.fn().mockResolvedValue({
        id: 'media-voice',
        url: 'https://cdn.example.com/m/v.m4a',
        mimeType: 'audio/mp4',
        size: 8,
        filename: 'v.m4a',
      }),
    };
    const { svc } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat'], null, { media });
    // MP4/AAC voice (Safari) is stored as-is ONLY when ffprobe proves
    // AAC (Boss 2026-12-17) — fake ftyp bytes no longer pass, so use
    // a real AAC M4A. Without ffmpeg/ffprobe the upload fails clear
    // (fail-safe transcode), which is the honest expectation there.
    const { execFileSync } = await import('child_process');
    let webm: Buffer;
    try {
      webm = execFileSync(
        'ffmpeg',
        ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
         '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac',
         '-profile:a', 'aac_low', '-movflags', 'frag_keyframe+empty_moov',
         '-f', 'mp4', 'pipe:1'],
        { maxBuffer: 5 * 1024 * 1024 },
      );
      execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    } catch {
      await inTenant(async () => {
        await expect(
          svc.visitorUpload('conv-1', token(), {
            buffer: Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
            mimetype: 'audio/mp4',
            filename: 'v.m4a',
            size: 8,
            durationSeconds: 45,
          }),
        ).rejects.toThrow(/could not be converted/);
      });
      __resetChatMediaRateLimitsForTests();
      return;
    }
    await inTenant(async () => {
      await expect(
        svc.visitorUpload('conv-1', token(), {
          buffer: webm,
          mimetype: 'audio/mp4',
          filename: 'v.m4a',
          size: webm.length,
          durationSeconds: 121,
        }),
      ).rejects.toThrow(/2 minutes or shorter/);
      const ok = await svc.visitorUpload('conv-1', token(), {
        buffer: webm,
        mimetype: 'audio/mp4',
        filename: 'v.m4a',
        size: webm.length,
        durationSeconds: 45,
      });
      expect(ok).toEqual(
        expect.objectContaining({ kind: 'voice', mediaId: 'media-voice', durationSeconds: 45 }),
      );
      // 9 more uploads hit the 10 / 10 min per-conversation cap.
      for (let i = 0; i < 9; i++) {
        await svc.visitorUpload('conv-1', token(), {
          buffer: webm,
          mimetype: 'audio/mp4',
          filename: 'v.m4a',
          size: webm.length,
        });
      }
      await expect(
        svc.visitorUpload('conv-1', token(), {
          buffer: webm,
          mimetype: 'audio/mp4',
          filename: 'v.m4a',
          size: webm.length,
        }),
      ).rejects.toThrow(/Too many media uploads/);
    });
    __resetChatMediaRateLimitsForTests();
  }, 30_000);

  it('Android Chrome Opus-in-MP4 voice upload is transcoded to AAC M4A (Boss 2026-12-17, IG #100)', async () => {
    __resetChatMediaRateLimitsForTests();
    const { execFileSync } = await import('child_process');
    let opusMp4: Buffer;
    try {
      opusMp4 = execFileSync(
        'ffmpeg',
        ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
         '-i', 'sine=frequency=440:duration=2', '-c:a', 'libopus',
         '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'],
        { maxBuffer: 5 * 1024 * 1024 },
      );
    } catch {
      // No ffmpeg: the upload must fail clear, never store Opus-in-MP4
      // as if Instagram could take it.
      const media: any = { ingestFromMulter: jest.fn() };
      const { svc } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat'], null, { media });
      const fake = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
      await inTenant(async () => {
        await expect(
          svc.staffUpload('conv-1', { buffer: fake, mimetype: 'audio/mp4;codecs=opus', filename: 'voice-7.m4a', size: fake.length, durationSeconds: 7 }, 'user-1'),
        ).rejects.toThrow(/could not be converted/);
      });
      expect(media.ingestFromMulter).not.toHaveBeenCalled();
      return;
    }
    // Sanity: the fixture really is the Android Chrome shape.
    await expect(probeVoiceCodecs(opusMp4)).resolves.toEqual(['opus']);
    const media: any = {
      ingestFromMulter: jest.fn().mockImplementation(async (file: any) => ({
        id: 'media-voice-aac',
        url: 'https://cdn.example.com/m/voice-7.m4a',
        mimeType: file.mimetype,
        size: file.size,
        filename: file.originalname,
      })),
    };
    const { svc } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat'], null, { media });
    await inTenant(async () => {
      // Declared-codec spelling AND bare audio/mp4 (parser-stripped)
      // must both end up stored as AAC — never Opus passthrough.
      for (const mimetype of ['audio/mp4;codecs=opus', 'audio/mp4']) {
        const ok = await svc.staffUpload(
          'conv-1',
          { buffer: opusMp4, mimetype, filename: 'voice-7.m4a', size: opusMp4.length, durationSeconds: 7 },
          'user-1',
        );
        expect(ok.kind).toBe('voice');
        expect(ok.mimeType).toBe('audio/mp4');
        expect(ok.name).toBe('voice-7.m4a');
        const stored = media.ingestFromMulter.mock.calls.at(-1)[0];
        expect(stored.mimetype).toBe('audio/mp4');
        await expect(probeVoiceCodecs(stored.buffer)).resolves.toEqual(['aac']);
        expect(voiceSendError('INSTAGRAM', { kind: 'voice', mimeType: ok.mimeType, name: ok.name })).toBeNull();
      }
    });
    __resetChatMediaRateLimitsForTests();
  }, 30_000);

  it('Chrome WebM voice upload is transcoded to M4A before storage (Boss 2026-12-16)', async () => {
    __resetChatMediaRateLimitsForTests();
    const { execFileSync } = await import('child_process');
    let webm: Buffer;
    try {
      webm = execFileSync(
        'ffmpeg',
        ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
         '-i', 'sine=frequency=440:duration=2', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'],
        { maxBuffer: 5 * 1024 * 1024 },
      );
    } catch {
      // No ffmpeg on this machine: upload must fail clear, never store
      // the WebM as if Messenger/Instagram/WhatsApp could take it.
      const media: any = { ingestFromMulter: jest.fn() };
      const { svc } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat'], null, { media });
      const fake = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00]);
      await inTenant(async () => {
        await expect(
          svc.staffUpload('conv-1', { buffer: fake, mimetype: 'audio/webm;codecs=opus', filename: 'voice-1.webm', size: fake.length, durationSeconds: 2 }, 'user-1'),
        ).rejects.toThrow(/could not be converted/);
      });
      expect(media.ingestFromMulter).not.toHaveBeenCalled();
      return;
    }
    const media: any = {
      ingestFromMulter: jest.fn().mockImplementation(async (file: any) => ({
        id: 'media-voice-m4a',
        url: 'https://cdn.example.com/m/voice-1.m4a',
        mimeType: file.mimetype,
        size: file.size,
        filename: file.originalname,
      })),
    };
    const { svc } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat'], null, { media });
    await inTenant(async () => {
      const ok = await svc.staffUpload(
        'conv-1',
        { buffer: webm, mimetype: 'audio/webm;codecs=opus', filename: 'voice-1.webm', size: webm.length, durationSeconds: 2 },
        'user-1',
      );
      expect(ok.kind).toBe('voice');
      expect(ok.mimeType).toBe('audio/mp4');
      expect(ok.name).toBe('voice-1.m4a');
      expect(ok.durationSeconds).toBe(2);
      expect(ok.sizeBytes).toBeGreaterThan(0);
      // Stored bytes are really M4A (ftyp magic), sendable on all channels.
      const stored = media.ingestFromMulter.mock.calls[0][0];
      expect(stored.buffer.subarray(4, 8).toString('ascii')).toBe('ftyp');
      expect(voiceSendError('MESSENGER', { kind: 'voice', mimeType: ok.mimeType, name: ok.name })).toBeNull();
      expect(voiceSendError('INSTAGRAM', { kind: 'voice', mimeType: ok.mimeType, name: ok.name })).toBeNull();
      expect(voiceSendError('WHATSAPP', { kind: 'voice', mimeType: ok.mimeType, name: ok.name })).toBeNull();
    });
    __resetChatMediaRateLimitsForTests();
  }, 30_000);

  it('corrupt WebM voice upload fails clear and stores nothing', async () => {
    __resetChatMediaRateLimitsForTests();
    const media: any = { ingestFromMulter: jest.fn() };
    const { svc } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat'], null, { media });
    // Magic bytes pass (EBML header) but the payload is not real audio:
    // ffmpeg must reject it and the upload must fail honest.
    const corrupt = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      Buffer.alloc(256, 0x07),
    ]);
    await inTenant(async () => {
      await expect(
        svc.staffUpload('conv-1', { buffer: corrupt, mimetype: 'audio/webm', filename: 'voice-2.webm', size: corrupt.length, durationSeconds: 3 }, 'user-1'),
      ).rejects.toThrow(/could not be converted/);
    });
    expect(media.ingestFromMulter).not.toHaveBeenCalled();
    __resetChatMediaRateLimitsForTests();
  }, 30_000);

  it('message pages mark attachments whose Media row is gone as expired', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat']);
    const at = new Date('2026-12-07T10:00:00.000Z');
    prisma.inboxMessage.findMany.mockResolvedValue([
      {
        id: 'm-gone',
        conversationId: 'conv-1',
        direction: 'INBOUND',
        body: '',
        status: 'RECEIVED',
        createdAt: at,
        metadata: {
          attachment: {
            kind: 'image',
            url: 'https://cdn.example.com/m/gone.png',
            mediaId: 'gone-1',
          },
        },
      },
      {
        id: 'm-live',
        conversationId: 'conv-1',
        direction: 'OUTBOUND',
        body: '',
        status: 'SENT',
        createdAt: at,
        metadata: {
          attachment: {
            kind: 'image',
            url: 'https://cdn.example.com/m/live.png',
            mediaId: 'live-1',
          },
        },
      },
    ]);
    prisma.media.findMany.mockResolvedValue([{ id: 'live-1' }]);
    await inTenant(async () => {
      const page = await svc.messagePage('11111111-1111-4111-8111-111111111111', 'conv-1');
      const gone = page.items.find((m: any) => m.id === 'm-gone');
      const live = page.items.find((m: any) => m.id === 'm-live');
      expect(gone?.attachment?.status).toBe('expired');
      expect(live?.attachment?.status ?? 'ok').toBe('ok');
    });
  });

  it('messagePage/visitorMessages carry reactions + readThrough watermarks', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat']);
    const at = new Date('2026-12-07T10:00:00.000Z');
    const customerReadThroughAt = new Date('2026-12-07T11:00:00.000Z');
    const staffReadThroughAt = new Date('2026-12-07T12:00:00.000Z');
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1', channel: 'WEBSITE', customerReadThroughAt, staffReadThroughAt,
    });
    prisma.inboxMessage.findMany.mockResolvedValue([
      {
        id: 'm1', conversationId: 'conv-1', direction: 'OUTBOUND', body: 'hi',
        status: 'READ', createdAt: at, metadata: {},
        reactions: [{ emoji: '❤️', actorType: 'CUSTOMER', actorKey: 'customer:visitor', actorUserId: null }],
      },
    ]);
    await inTenant(async () => {
      const page: any = await svc.messagePage(TENANT, 'conv-1');
      expect(
        prisma.__sqlCalls.some((c: any) => c.sql.includes('InboxMessageReaction')),
      ).toBe(true);
      expect(page.items[0].reactions).toEqual([
        { emoji: '❤️', actorType: 'CUSTOMER', actorKey: 'customer:visitor', actorUserId: null },
      ]);
      // Admin page: readThrough is the customer's watermark.
      expect(page.readThrough).toBe(customerReadThroughAt.toISOString());
      expect(page.customerReadThroughAt).toBe(customerReadThroughAt.toISOString());
      expect(page.staffReadThroughAt).toBe(staffReadThroughAt.toISOString());

      const visitorPage: any = await svc.visitorMessages('conv-1', token());
      expect(visitorPage.items[0].reactions).toHaveLength(1);
      // Visitor page: readThrough is staff's watermark (widget Seen).
      expect(visitorPage.readThrough).toBe(staffReadThroughAt.toISOString());
      expect(visitorPage.customerReadThroughAt).toBe(customerReadThroughAt.toISOString());
    });
  });

  it('catalog order from chat re-prices server-side and flows into EcoMate orders', async () => {
    const orders: any = {
      create: jest.fn().mockResolvedValue({ id: 'o1', displayId: 'ORD-1', total: 2200 }),
    };
    const { svc, prisma } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat'], null, { orders });
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      channel: 'WEBSITE',
      customerName: 'Riaz',
      customerPhone: '+8801601701567',
      customerId: null,
    });
    prisma.inboxMessage.findFirst.mockResolvedValue({
      id: 'm-cat',
      metadata: {
        catalog: {
          products: [
            {
              productId: 'p1',
              name: 'Panjabi',
              price: 1200,
              variants: [{ variantId: 'v1', variantName: 'Red / L', price: 1100 }],
            },
          ],
        },
      },
    });
    prisma.product.findMany.mockResolvedValue([
      { id: 'p1', salePrice: 1200, basePrice: 1200, effectivePrice: 1200 },
    ]);
    prisma.productVariant.findFirst.mockResolvedValue({ salePrice: 1100, price: 1200 });
    await inTenant(async () => {
      const result = await svc.visitorCatalogOrder('conv-1', token(), {
        messageId: 'm-cat',
        items: [{ productId: 'p1', variantId: 'v1', quantity: 2 }],
        address: 'Dhaka',
        clientOrderId: 'client-order-1',
      });
      expect(result).toEqual(
        expect.objectContaining({ orderId: 'o1', displayId: 'ORD-1', total: 2200, duplicate: false }),
      );
      expect(orders.create).toHaveBeenCalledWith(
        expect.objectContaining({
          items: [{ productId: 'p1', variantId: 'v1', quantity: 2, price: 1100 }],
          channel: 'WEBSITE',
          guestName: 'Riaz',
          guestPhone: '+8801601701567',
          paymentOptionType: 'CASH_ON_DELIVERY',
        }),
        undefined,
        undefined,
        undefined,
        // 5th positional arg: internal-only options. A catalog order is
        // placed from chat with no checkout form, so guest-checkout field
        // validation (district/thana/email etc.) is skipped server-side.
        { skipGuestCheckoutValidation: true },
      );
      const orderMessage = prisma.inboxMessage.create.mock.calls.at(-1)[0];
      expect(orderMessage.data.metadata.catalogOrder.orderId).toBe('o1');
    });
  });

  it('catalog order is idempotent on clientOrderId and rejects off-catalog items', async () => {
    const orders: any = { create: jest.fn() };
    const { svc, prisma } = makeService(['admin_unified_inbox', 'storefront', 'storefront_live_chat', 'inbox_website_chat'], null, { orders });
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1',
      channel: 'WEBSITE',
      customerName: 'Riaz',
      customerPhone: '+8801601701567',
    });
    prisma.inboxMessage.findFirst.mockResolvedValue({
      id: 'm-cat',
      metadata: { catalog: { products: [{ productId: 'p1', name: 'Panjabi', price: 1200 }] } },
    });
    prisma.order.findFirst.mockResolvedValue({ id: 'o0', displayId: 'ORD-0', total: 1200 });
    await inTenant(async () => {
      const dup = await svc.visitorCatalogOrder('conv-1', token(), {
        messageId: 'm-cat',
        items: [{ productId: 'p1', quantity: 1 }],
        clientOrderId: 'client-order-1',
      });
      expect(dup.duplicate).toBe(true);
      expect(orders.create).not.toHaveBeenCalled();
    });
    prisma.order.findFirst.mockResolvedValue(null);
    await inTenant(async () => {
      await expect(
        svc.visitorCatalogOrder('conv-1', token(), {
          messageId: 'm-cat',
          items: [{ productId: 'p9', quantity: 1 }],
        }),
      ).rejects.toThrow(/not in this catalog/);
    });
  });
});

describe('per-channel micro add-ons (packaging slice C)', () => {
  it('connect intent is denied per channel without its micro, allowed with it', async () => {
    const denied = makeService(['admin_unified_inbox', 'inbox_instagram']);
    await inTenant(async () => {
      await expect(denied.svc.connectIntent('MESSENGER')).rejects.toThrow(
        /inbox_facebook/,
      );
      await expect(denied.svc.connectIntent('WHATSAPP')).rejects.toThrow(
        /inbox_whatsapp/,
      );
      await expect(denied.svc.connectIntent('TIKTOK')).rejects.toThrow(
        /inbox_tiktok/,
      );
      const intent: any = await denied.svc.connectIntent('INSTAGRAM');
      expect(intent.oauthConfigured).toBe(false);
    });
  });

  it('website chat needs inbox_website_chat on top of inbox + storefront; disabling stays allowed', async () => {
    const { svc } = makeService(['admin_unified_inbox', 'storefront']);
    await inTenant(async () => {
      expect(await svc.websiteChatEnabled(TENANT)).toBe(false);
      await expect(svc.setWebsite('CONNECTED')).rejects.toThrow(
        /inbox_website_chat/,
      );
      const off: any = await svc.setWebsite('DISCONNECTED');
      expect(off.isConnected).toBe(false);
    });
  });

  it('entity create/link need the channel micro; unlink does not', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox'], {
      id: 'conn-1',
      channel: 'MESSENGER',
      status: 'CONNECTED',
    });
    await inTenant(async () => {
      await expect(
        svc.createEntity({ channel: 'MESSENGER', name: 'Page One' } as any),
      ).rejects.toThrow(/inbox_facebook/);
      await expect(svc.linkConnectionEntity('conn-1', 'ent-1')).rejects.toThrow(
        /inbox_facebook/,
      );
      const unlinked: any = await svc.linkConnectionEntity('conn-1', null);
      expect(unlinked.channel).toBe('MESSENGER');
      expect(prisma.inboxChannelConnection.update).toHaveBeenCalled();
    });
  });

  it('queued outbound send fails honestly without the channel micro', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox']);
    prisma.inboxMessage.findFirst.mockResolvedValue({
      id: 'msg-1',
      status: 'QUEUED',
      direction: 'OUTBOUND',
      attempts: 0,
      deletedAt: null,
      conversationId: 'conv-1',
      conversation: { id: 'conv-1', channel: 'WHATSAPP', connectionId: 'conn-1', externalThreadId: '8801' },
    });
    prisma.inboxConversation.findFirst.mockResolvedValue({
      id: 'conv-1', channel: 'WHATSAPP', connectionId: 'conn-1', externalThreadId: '8801',
    });
    await inTenant(async () => {
      expect(await svc.attemptSend('msg-1')).toBe(true);
      expect(prisma.inboxMessage.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'FAILED',
            lastError: expect.stringContaining('inbox_whatsapp'),
          }),
        }),
      );
    });
  });

  it('channel listing reports feature + inclusion per channel', async () => {
    const { svc } = makeService(['admin_unified_inbox', 'inbox_tiktok']);
    await inTenant(async () => {
      const views: any[] = await svc.listChannels();
      const byChannel = Object.fromEntries(views.map((v) => [v.channel, v]));
      expect(byChannel.TIKTOK.feature).toBe('inbox_tiktok');
      expect(byChannel.TIKTOK.featureIncluded).toBe(true);
      expect(byChannel.MESSENGER.feature).toBe('inbox_facebook');
      expect(byChannel.MESSENGER.featureIncluded).toBe(false);
      expect(byChannel.WEBSITE.feature).toBe('inbox_website_chat');
    });
  });
});

describe('voiceSendError format guard (Boss 2026-12-16)', () => {
  const voice = (extra: Record<string, unknown>) => ({ kind: 'voice', ...extra });

  it('blocks known WebM on Messenger, Instagram and WhatsApp', () => {
    for (const channel of ['MESSENGER', 'INSTAGRAM', 'WHATSAPP']) {
      expect(voiceSendError(channel, voice({ mimeType: 'audio/webm;codecs=opus' }))).toMatch(
        /does not accept WEBM/,
      );
    }
  });

  it('allows each channel\'s accepted containers', () => {
    expect(voiceSendError('MESSENGER', voice({ mimeType: 'audio/mpeg' }))).toBeNull();
    expect(voiceSendError('MESSENGER', voice({ mimeType: 'audio/ogg' }))).toBeNull();
    expect(voiceSendError('INSTAGRAM', voice({ mimeType: 'audio/mp4' }))).toBeNull();
    expect(voiceSendError('INSTAGRAM', voice({ mimeType: 'audio/x-m4a' }))).toBeNull();
    expect(voiceSendError('WHATSAPP', voice({ mimeType: 'audio/ogg;codecs=opus' }))).toBeNull();
    expect(voiceSendError('WHATSAPP', voice({ mimeType: 'audio/amr' }))).toBeNull();
    expect(voiceSendError('WEBSITE', voice({ mimeType: 'audio/webm' }))).toBeNull();
  });

  it('blocks Opus-in-MP4 on Meta/WhatsApp (Boss 2026-12-17, IG #100)', () => {
    // Android Chrome MediaRecorder: MP4 container, Opus codec. The
    // container alone looks universal — Instagram rejected it live.
    for (const channel of ['MESSENGER', 'INSTAGRAM', 'WHATSAPP']) {
      expect(
        voiceSendError(channel, voice({ mimeType: 'audio/mp4;codecs=opus' })),
      ).toMatch(/Opus-encoded/);
      expect(
        voiceSendError(channel, voice({ mimeType: 'audio/x-m4a;codecs=opus' })),
      ).toMatch(/Opus-encoded/);
    }
    // Proven-AAC spellings stay allowed; website plays anything.
    expect(
      voiceSendError('INSTAGRAM', voice({ mimeType: 'audio/mp4;codecs=mp4a.40.2' })),
    ).toBeNull();
    expect(
      voiceSendError('WEBSITE', voice({ mimeType: 'audio/mp4;codecs=opus' })),
    ).toBeNull();
  });

  it('blocks formats a channel does not accept', () => {
    expect(voiceSendError('INSTAGRAM', voice({ mimeType: 'audio/mpeg' }))).toMatch(/Instagram/);
    expect(voiceSendError('INSTAGRAM', voice({ mimeType: 'audio/ogg' }))).toMatch(/Instagram/);
    expect(voiceSendError('WHATSAPP', voice({ mimeType: 'audio/wav' }))).toMatch(/WhatsApp/);
    expect(
      voiceSendError('WHATSAPP', voice({ mimeType: 'audio/ogg;codecs=vorbis' })),
    ).toMatch(/Opus/);
  });

  it('reads format from name/URL when mime is missing; unknown is allowed', () => {
    expect(voiceSendError('MESSENGER', voice({ name: 'voice-1.webm' }))).toMatch(/WEBM/);
    expect(
      voiceSendError('WHATSAPP', voice({ url: 'https://x/uploads/voice.m4a?y=1' })),
    ).toBeNull();
    expect(voiceSendError('MESSENGER', voice({ url: 'https://x/uploads/12345' }))).toBeNull();
    expect(voiceAttachmentFormat(voice({}))).toEqual({ format: null, opus: null });
  });

  it('TikTok voice fails honestly, never as a file link', () => {
    expect(voiceSendError('TIKTOK', voice({ mimeType: 'audio/mp4' }))).toMatch(
      /cannot be sent on TikTok/,
    );
  });

  it('non-voice attachments are untouched', () => {
    expect(voiceSendError('TIKTOK', { kind: 'image', mimeType: 'image/png' })).toBeNull();
    expect(voiceSendError('MESSENGER', { kind: 'file', name: 'a.webm' })).toBeNull();
  });
});
