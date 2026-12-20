import { EncryptionService } from '../common/encryption.service';
import {
  isMarketingGoogleConfigured,
  isMarketingMetaConfigured,
  isMarketingTikTokConfigured,
  marketingAttributionAppsUrls,
  toMarketingAttributionAppsPublic,
  validateMarketingAttributionApps,
  type MarketingAttributionAppsSettings,
} from './marketing-attribution-apps';
import { SettingsService } from './settings.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const TEST_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ORIGINAL_ENV = { ...process.env };

const FULL: MarketingAttributionAppsSettings = {
  meta: {
    enabled: true,
    appId: 'meta-ads-app-id',
    appSecret: 'meta-ads-app-secret',
  },
  google: {
    enabled: true,
    clientId: 'google-client-id',
    clientSecret: 'google-client-secret',
    developerToken: 'google-developer-token',
    loginCustomerId: '123-456-7890',
  },
  tiktok: {
    enabled: true,
    appId: 'tiktok-ads-app-id',
    appSecret: 'tiktok-ads-app-secret',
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

describe('marketing attribution apps helpers', () => {
  it('a provider is configured only when enabled with every required field set', () => {
    expect(isMarketingMetaConfigured(FULL.meta)).toBe(true);
    expect(isMarketingMetaConfigured({ ...FULL.meta, enabled: false })).toBe(
      false,
    );
    expect(isMarketingMetaConfigured({ ...FULL.meta, appSecret: '  ' })).toBe(
      false,
    );
    expect(isMarketingGoogleConfigured(FULL.google)).toBe(true);
    // The Ads API needs the developer token on every request.
    expect(
      isMarketingGoogleConfigured({ ...FULL.google, developerToken: null }),
    ).toBe(false);
    // loginCustomerId is optional, but must be well-formed when set.
    expect(
      isMarketingGoogleConfigured({ ...FULL.google, loginCustomerId: null }),
    ).toBe(true);
    expect(
      isMarketingGoogleConfigured({ ...FULL.google, loginCustomerId: 'abc' }),
    ).toBe(false);
    expect(isMarketingTikTokConfigured(FULL.tiktok)).toBe(true);
    expect(
      isMarketingTikTokConfigured({ ...FULL.tiktok, enabled: false }),
    ).toBe(false);
  });

  it('public view masks ids and secrets behind has* flags', () => {
    const pub = toMarketingAttributionAppsPublic(FULL);
    expect(pub).toMatchObject({
      meta: {
        enabled: true,
        hasAppId: true,
        hasAppSecret: true,
        configured: true,
        missing: [],
      },
      google: {
        enabled: true,
        hasClientId: true,
        hasClientSecret: true,
        hasDeveloperToken: true,
        hasLoginCustomerId: true,
        configured: true,
        missing: [],
      },
      tiktok: {
        enabled: true,
        hasAppId: true,
        hasAppSecret: true,
        configured: true,
        missing: [],
      },
    });
    const serialized = JSON.stringify(pub);
    for (const secret of [
      'meta-ads-app-id',
      'meta-ads-app-secret',
      'google-client-id',
      'google-client-secret',
      'google-developer-token',
      '123-456-7890',
      'tiktok-ads-app-id',
      'tiktok-ads-app-secret',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('builds exact redirect URIs only from an https public API base', () => {
    const urls = marketingAttributionAppsUrls('https://api.example.test/');
    expect(urls.publicApiBaseUrlConfigured).toBe(true);
    expect(urls.oauthCallbacks).toEqual({
      meta: 'https://api.example.test/api/marketing-attribution/oauth/meta/callback',
      google:
        'https://api.example.test/api/marketing-attribution/oauth/google/callback',
      tiktok:
        'https://api.example.test/api/marketing-attribution/oauth/tiktok/callback',
    });
    const unset = marketingAttributionAppsUrls('');
    expect(unset.publicApiBaseUrlConfigured).toBe(false);
    expect(unset.oauthCallbacks.meta).toBe(
      '/api/marketing-attribution/oauth/meta/callback',
    );
    const insecure = marketingAttributionAppsUrls('http://api.example.test');
    expect(insecure.publicApiBaseUrlConfigured).toBe(false);
  });

  it('validates enabled completeness per provider, allows disabled drafts', () => {
    expect(validateMarketingAttributionApps(FULL)).toBeNull();
    // One provider enabled+complete, the others disabled drafts: valid.
    expect(
      validateMarketingAttributionApps({
        meta: FULL.meta,
        google: { ...FULL.google, enabled: false, clientSecret: null },
        tiktok: { enabled: false, appId: null, appSecret: null },
      }),
    ).toBeNull();
    // Enabled but incomplete is rejected, naming only that provider.
    expect(
      validateMarketingAttributionApps({
        ...FULL,
        google: { ...FULL.google, developerToken: null },
      }),
    ).toContain('google is enabled but incomplete');
    expect(
      validateMarketingAttributionApps({
        ...FULL,
        google: { ...FULL.google, loginCustomerId: 'not-an-id' },
      }),
    ).toContain('loginCustomerId');
    expect(
      validateMarketingAttributionApps({
        ...FULL,
        meta: { ...FULL.meta, appSecret: 'short' },
      }),
    ).toContain('meta appSecret must be at least 8 characters');
  });
});

describe('SettingsService marketing attribution apps', () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    process.env.APP_ENCRYPTION_KEY = TEST_KEY;
    delete process.env.SMTP_HOST;
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('defaults to all providers disabled and unstored', async () => {
    const { service } = buildService();
    await service.onModuleInit();
    expect(service.getMarketingAttributionApps().stored).toBe(false);
    const defaults = service.getMarketingAttributionAppsPublic();
    expect(defaults.meta.configured).toBe(false);
    expect(defaults.meta.missing).toContain('Meta app ID');
    expect(defaults.google.missing).toContain(
      'Google Ads developer token',
    );
    expect(defaults.tiktok.configured).toBe(false);
    expect(
      service.getAll().marketingAttributionApps.google.configured,
    ).toBe(false);
  });

  it('stores secrets encrypted, returns masked public + full internal', async () => {
    const { service, stored } = buildService();
    await service.onModuleInit();

    const pub = await service.updateMarketingAttributionApps(FULL);
    expect(pub.meta.configured).toBe(true);
    expect(pub.google.configured).toBe(true);
    expect(pub.tiktok.configured).toBe(true);
    expect(JSON.stringify(pub)).not.toContain('meta-ads-app-secret');
    expect(JSON.stringify(pub)).not.toContain('google-developer-token');

    const row = stored.marketing_attribution_apps as any;
    for (const ciphertext of [
      row.meta.appSecret,
      row.google.clientSecret,
      row.google.developerToken,
      row.tiktok.appSecret,
    ]) {
      expect(EncryptionService.isEncrypted(ciphertext)).toBe(true);
    }
    const rowJson = JSON.stringify(row);
    for (const secret of [
      'meta-ads-app-secret',
      'google-client-secret',
      'google-developer-token',
      'tiktok-ads-app-secret',
    ]) {
      expect(rowJson).not.toContain(secret);
    }
    // Non-secret fields stay readable in the row.
    expect(row.meta.appId).toBe('meta-ads-app-id');
    expect(row.google.loginCustomerId).toBe('123-456-7890');

    const full = service.getMarketingAttributionApps();
    expect(full.stored).toBe(true);
    expect(full.meta.appSecret).toBe('meta-ads-app-secret');
    expect(full.google.clientSecret).toBe('google-client-secret');
    expect(full.google.developerToken).toBe('google-developer-token');
    expect(full.tiktok.appSecret).toBe('tiktok-ads-app-secret');
  });

  it('providers toggle independently; omitted fields keep, empty clears', async () => {
    const { service } = buildService();
    await service.onModuleInit();
    await service.updateMarketingAttributionApps(FULL);

    // Disabling Meta alone leaves Google/TikTok configured.
    const kept = await service.updateMarketingAttributionApps({
      meta: { enabled: false },
    });
    expect(kept.meta.enabled).toBe(false);
    expect(kept.meta.hasAppSecret).toBe(true);
    expect(kept.meta.configured).toBe(false);
    expect(kept.google.configured).toBe(true);
    expect(kept.tiktok.configured).toBe(true);

    // Clearing a secret while enabled is rejected for that provider.
    await expect(
      service.updateMarketingAttributionApps({
        tiktok: { appSecret: '' },
      }),
    ).rejects.toThrow('tiktok is enabled but incomplete');
    const cleared = await service.updateMarketingAttributionApps({
      tiktok: { enabled: false, appSecret: '' },
    });
    expect(cleared.tiktok.hasAppSecret).toBe(false);
    expect(cleared.google.configured).toBe(true);
    expect(service.getMarketingAttributionApps().tiktok.appSecret).toBeNull();
  });

  it('an undecryptable secret disables only that provider on load', async () => {
    const { service, stored } = buildService();
    await service.onModuleInit();
    await service.updateMarketingAttributionApps(FULL);

    // Simulate a rotated APP_ENCRYPTION_KEY: fresh service, other key.
    process.env.APP_ENCRYPTION_KEY =
      'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    const { service: reloaded } = buildService(stored);
    await reloaded.onModuleInit();
    const pub = reloaded.getMarketingAttributionAppsPublic();
    expect(pub.meta.enabled).toBe(false);
    expect(pub.meta.configured).toBe(false);
    expect(pub.google.enabled).toBe(false);
    expect(pub.tiktok.enabled).toBe(false);
    expect(reloaded.getMarketingAttributionApps().meta.appSecret).toBeNull();
  });
});
