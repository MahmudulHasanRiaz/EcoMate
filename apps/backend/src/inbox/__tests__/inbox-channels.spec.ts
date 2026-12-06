import { createHmac } from 'crypto';
import { InboxChannelsService } from '../inbox-channels.service';
import {
  signInboxState,
  verifyHmacSha256Hex,
  verifyInboxState,
  signVisitorToken,
  verifyVisitorToken,
} from '../inbox-state';
import { parseInboxChannelApps, metaConfigured, whatsappConfigured } from '../channel-apps.client';
import { runWithTenant } from '../../tenancy/tenant-context';

const TENANT = '11111111-1111-4111-8111-111111111111';

process.env.APP_ENCRYPTION_KEY =
  process.env.APP_ENCRYPTION_KEY || 'a'.repeat(64);

function makeService(features: string[], connection: unknown = null) {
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
    inboxAuditLog: { create: jest.fn().mockResolvedValue({}) },
    customerPhone: { findFirst: jest.fn().mockResolvedValue(null) },
    customerProfile: { findFirst: jest.fn().mockResolvedValue(null) },
    order: { findFirst: jest.fn().mockResolvedValue(null) },
    salesChannelEntity: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockImplementation(async ({ data }: any) => ({
        id: `ent-${data.name}`, ...data,
      })),
    },
  };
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
  const svc = new InboxChannelsService(
    prisma,
    apps,
    encryption,
    events,
    entitlements,
  );
  return { svc, prisma, apps, events };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 'test', status: 'ACTIVE' }, fn);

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
    const { svc } = makeService(['admin_unified_inbox']);
    await inTenant(async () => {
      expect(await svc.websiteChatEnabled(TENANT)).toBe(false);
      await expect(svc.setWebsite('CONNECTED')).rejects.toThrow(/Storefront/);
    });
  });
  it('default ON when inbox + storefront, no row yet', async () => {
    const { svc } = makeService(['admin_unified_inbox', 'storefront']);
    await inTenant(async () => {
      expect(await svc.websiteChatEnabled(TENANT)).toBe(true);
    });
  });
  it('tenant off wins over default ON', async () => {
    const { svc } = makeService(['admin_unified_inbox', 'storefront'], {
      id: 'c1',
      channel: 'WEBSITE',
      status: 'DISCONNECTED',
    });
    await inTenant(async () => {
      expect(await svc.websiteChatEnabled(TENANT)).toBe(false);
    });
  });

  it('conversational start requires and normalizes phone; name is optional profile', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'storefront']);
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
        where: { id: 'conv-1' }, data: { customerName: 'Ayesha' },
      });
    });
  });
  it('known phone greets by name and never re-asks; only first name returned', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'storefront']);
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
      // Tenant-scoped, name/id select only — no address/order fields read.
      const lookup = prisma.customerPhone.findFirst.mock.calls[0][0];
      expect(lookup.where.tenantId).toBe(TENANT);
      expect(JSON.stringify(lookup.select)).not.toMatch(/address|email|order/i);
    });
  });
  it('unknown phone returns no known name so the optional step still shows', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox', 'storefront']);
    prisma.inboxConversation.findFirst.mockResolvedValue(null);
    await inTenant(async () => {
      const started: any = await svc.startVisitorConversation({ phone: '01812345678' });
      expect(started.knownName).toBeNull();
      expect(prisma.order.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ tenantId: TENANT }),
        }),
      );
    });
  });
  it('connect intent is honest when platform app unconfigured', async () => {
    const { svc } = makeService(['admin_unified_inbox']);
    await inTenant(async () => {
      const intent: any = await svc.connectIntent('MESSENGER');
      expect(intent.oauthConfigured).toBe(false);
      expect(intent.connectUrl).toBeNull();
    });
  });
});

describe('webhook ingestion idempotency', () => {
  it('duplicate provider event is ignored', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox']);
    prisma.inboxWebhookEvent.findFirst.mockResolvedValue({ id: 'seen' });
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
  it('status never moves backwards', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox']);
    prisma.inboxMessage.findFirst.mockResolvedValue({
      id: 'm1',
      status: 'READ',
      conversationId: 'conv-1',
    });
    await inTenant(async () => {
      await svc.ingestStatus('wamid.1', 'DELIVERED');
      expect(prisma.inboxMessage.update).not.toHaveBeenCalled();
    });
  });
});

describe('sales channel entity link (Boss correction)', () => {
  it('oauth state carries the selected entity', () => {
    const token = signInboxState(TENANT, 'MESSENGER', 'ent-9');
    expect(verifyInboxState(token)?.salesChannelEntityId).toBe('ent-9');
  });

  it('connect intent validates entity platform + tenant, never blocks on connected accounts', async () => {
    const { svc, prisma } = makeService(['admin_unified_inbox']);
    prisma.salesChannelEntity.findFirst.mockResolvedValue({
      id: 'ent-9', tenantId: TENANT, channel: 'MESSAGING', platform: 'instagram', name: 'IG',
    });
    await expect(inTenant(() => svc.connectIntent('MESSENGER', 'ent-9')))
      .rejects.toThrow(/not a facebook/);
    expect(prisma.salesChannelEntity.findFirst).toHaveBeenCalledWith({
      where: { tenantId: TENANT, id: 'ent-9' },
    });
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
    const { svc, prisma } = makeService(['admin_unified_inbox']);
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
    const { svc, prisma } = makeService(['admin_unified_inbox'], {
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
    const { svc, prisma } = makeService(['admin_unified_inbox']);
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
