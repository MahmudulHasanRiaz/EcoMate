import { EncryptionService } from '../common/encryption.service';
import {
  isInboxMetaConfigured,
  isInboxTikTokConfigured,
  inboxChannelAppsUrls,
  isInboxWhatsAppConfigured,
  toInboxChannelAppsPublic,
  validateInboxChannelApps,
  type InboxChannelAppsSettings,
} from './inbox-channel-apps';
import { SettingsService } from './settings.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const TEST_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ORIGINAL_ENV = { ...process.env };

const FULL: InboxChannelAppsSettings = {
  meta: {
    enabled: true,
    appId: 'meta-app-id',
    appSecret: 'meta-app-secret',
    configId: 'meta-config-id',
    verifyToken: 'meta-verify-token',
    graphVersion: 'v21.0',
  },
  whatsapp: { enabled: true, configId: 'wa-config-id' },
  tiktok: {
    enabled: true,
    clientId: 'tt-client-id',
    clientSecret: 'tt-client-secret',
    authUrl: 'https://example.com/tiktok/auth',
  },
};

function buildService(stored: Record<string, unknown> = {}) {
  const prisma = {
    platformSetting: {
      findUnique: jest.fn(async ({ where }: any) => {
        const value = stored[where.key];
        return value === undefined ? null : { key: where.key, value };
      }),
      upsert: jest.fn(async ({ where, update }: any) => {
        stored[where.key] = update.value;
        return { key: where.key, value: update.value };
      }),
    },
  } as any;
  return {
    stored,
    service: withActor(new SettingsService(new EncryptionService(), undefined, attachSqlFake(prisma) as any)),
  };
}

describe('inbox channel apps helpers', () => {
  it('a channel is configured only when enabled with every field set', () => {
    expect(isInboxMetaConfigured(FULL.meta)).toBe(true);
    expect(isInboxMetaConfigured({ ...FULL.meta, enabled: false })).toBe(
      false,
    );
    expect(isInboxMetaConfigured({ ...FULL.meta, verifyToken: '  ' })).toBe(
      false,
    );
    expect(isInboxWhatsAppConfigured(FULL.whatsapp)).toBe(true);
    expect(
      isInboxWhatsAppConfigured({ enabled: true, configId: null }),
    ).toBe(false);
    expect(isInboxTikTokConfigured(FULL.tiktok)).toBe(true);
    expect(isInboxTikTokConfigured({ ...FULL.tiktok, authUrl: null })).toBe(
      false,
    );
  });

  it('public view masks ids and secrets behind has* flags', () => {
    const pub = toInboxChannelAppsPublic(FULL);
    expect(pub.channels.messenger).toEqual({ configured: true, missing: [] });
    expect(pub.channels.whatsapp.configured).toBe(true);
    expect(pub.urls.oauthCallbacks.messenger).toContain(
      '/api/inbox/oauth/messenger/callback',
    );
    expect(pub.urls.webhooks.meta).toContain('/api/webhooks/inbox/meta');
    expect(pub).toMatchObject({
      meta: {
        enabled: true,
        hasAppId: true,
        hasAppSecret: true,
        hasConfigId: true,
        hasVerifyToken: true,
        graphVersion: 'v21.0',
        configured: true,
      },
      whatsapp: { enabled: true, hasConfigId: true, configured: true },
      tiktok: {
        enabled: true,
        hasClientId: true,
        hasClientSecret: true,
        authUrl: 'https://example.com/tiktok/auth',
        configured: true,
      },
    });
    const serialized = JSON.stringify(pub);
    for (const secret of [
      'meta-app-id',
      'meta-app-secret',
      'meta-config-id',
      'meta-verify-token',
      'wa-config-id',
      'tt-client-id',
      'tt-client-secret',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('builds exact URLs only from an https public API base', () => {
    const urls = inboxChannelAppsUrls('https://api.example.test/');
    expect(urls.publicApiBaseUrlConfigured).toBe(true);
    expect(urls.oauthCallbacks.tiktok).toBe(
      'https://api.example.test/api/inbox/oauth/tiktok/callback',
    );
    expect(urls.webhooks.whatsapp).toBe(
      'https://api.example.test/api/webhooks/inbox/whatsapp',
    );
    const unset = inboxChannelAppsUrls('');
    expect(unset.publicApiBaseUrlConfigured).toBe(false);
    expect(unset.oauthCallbacks.messenger).toBe(
      '/api/inbox/oauth/messenger/callback',
    );
  });

  it('validates enabled completeness and formats, allows disabled drafts', () => {
    expect(validateInboxChannelApps(FULL)).toBeNull();
    expect(
      validateInboxChannelApps({
        ...FULL,
        meta: { ...FULL.meta, graphVersion: '21' },
      }),
    ).toContain('graphVersion');
    expect(
      validateInboxChannelApps({
        meta: { ...FULL.meta, enabled: false, appId: null },
        whatsapp: { enabled: false, configId: null },
        tiktok: { ...FULL.tiktok, enabled: false, clientSecret: null },
      }),
    ).toBeNull();
    expect(
      validateInboxChannelApps({
        ...FULL,
        meta: { ...FULL.meta, enabled: false },
      }),
    ).toContain('WhatsApp is enabled but incomplete');
  });
});

describe('SettingsService inbox channel apps', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    process.env.APP_ENCRYPTION_KEY = TEST_KEY;
    delete process.env.SMTP_HOST;
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('defaults to all channels disabled and unstored', async () => {
    const { service } = buildService();
    await service.onModuleInit();
    expect(service.getInboxChannelApps().stored).toBe(false);
    const defaults = service.getInboxChannelAppsPublic();
    expect(defaults.channels.whatsapp.configured).toBe(false);
    expect(defaults.channels.whatsapp.missing).toContain('Meta app ID');
    expect(defaults).toMatchObject({
      meta: {
        enabled: false,
        hasAppId: false,
        hasAppSecret: false,
        hasConfigId: false,
        hasVerifyToken: false,
        graphVersion: null,
        configured: false,
      },
      whatsapp: { enabled: false, hasConfigId: false, configured: false },
      tiktok: {
        enabled: false,
        hasClientId: false,
        hasClientSecret: false,
        authUrl: null,
        configured: false,
      },
    });
    expect(service.getAll().inboxChannelApps.meta.configured).toBe(false);
  });

  it('stores secrets encrypted, returns masked public + full internal', async () => {
    const { service, stored } = buildService();
    await service.onModuleInit();

    const pub = await service.updateInboxChannelApps(FULL);
    expect(pub.meta.configured).toBe(true);
    expect(pub.whatsapp.configured).toBe(true);
    expect(pub.tiktok.configured).toBe(true);
    expect(JSON.stringify(pub)).not.toContain('meta-app-secret');

    const row = stored.inbox_channel_apps as any;
    for (const ciphertext of [
      row.meta.appSecret,
      row.meta.verifyToken,
      row.tiktok.clientSecret,
    ]) {
      expect(EncryptionService.isEncrypted(ciphertext)).toBe(true);
    }
    expect(JSON.stringify(row)).not.toContain('meta-app-secret');
    expect(JSON.stringify(row)).not.toContain('meta-verify-token');
    expect(JSON.stringify(row)).not.toContain('tt-client-secret');
    // Non-secret fields stay readable in the row.
    expect(row.meta.appId).toBe('meta-app-id');
    expect(row.meta.graphVersion).toBe('v21.0');

    const full = service.getInboxChannelApps();
    expect(full.stored).toBe(true);
    expect(full.meta.appSecret).toBe('meta-app-secret');
    expect(full.meta.verifyToken).toBe('meta-verify-token');
    expect(full.tiktok.clientSecret).toBe('tt-client-secret');
  });

  it('omitted fields keep stored values; empty string clears', async () => {
    const { service } = buildService();
    await service.onModuleInit();
    await service.updateInboxChannelApps(FULL);

    await expect(
      service.updateInboxChannelApps({ meta: { enabled: false } }),
    ).rejects.toThrow('WhatsApp is enabled but incomplete');
    const kept = await service.updateInboxChannelApps({
      meta: { enabled: false },
      whatsapp: { enabled: false },
    });
    expect(kept.meta.enabled).toBe(false);
    expect(kept.meta.hasAppSecret).toBe(true);
    expect(kept.meta.configured).toBe(false);
    expect(kept.whatsapp.configured).toBe(false);

    await expect(
      service.updateInboxChannelApps({ tiktok: { clientSecret: '' } }),
    ).rejects.toThrow('TikTok is enabled but incomplete');
    const cleared = await service.updateInboxChannelApps({
      tiktok: { enabled: false, clientSecret: '' },
    });
    expect(cleared.tiktok.hasClientSecret).toBe(false);
    expect(cleared.tiktok.configured).toBe(false);
    expect(service.getInboxChannelApps().tiktok.clientSecret).toBeNull();
  });

  it('rejects a non-URL tiktok authUrl', async () => {
    const { service } = buildService();
    await service.onModuleInit();
    await expect(
      service.updateInboxChannelApps({ tiktok: { authUrl: 'not a url' } }),
    ).rejects.toThrow('tiktok authUrl must be an https URL');
  });
});
