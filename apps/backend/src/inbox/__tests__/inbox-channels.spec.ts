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
      update: jest.fn().mockResolvedValue({}),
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
  const events: any = { publish: jest.fn() };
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
      meta: { enabled: true, appId: '1', appSecret: 's' },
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
