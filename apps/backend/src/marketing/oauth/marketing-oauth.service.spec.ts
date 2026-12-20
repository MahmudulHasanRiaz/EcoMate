import { attachSqlFake, installTenantContext } from '../__tests__/sql-fake';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { MarketingOAuthService } from './marketing-oauth.service';
import { signMarketingOAuthState } from './marketing-oauth-state';
import { parseMarketingOAuthApps } from './marketing-oauth-apps.client';
import { runWithTenant } from '../../tenancy/tenant-context';

jest.mock('./marketing-oauth.providers', () => {
  const actual = jest.requireActual('./marketing-oauth.providers');
  return {
    ...actual,
    exchangeCode: jest.fn(),
    listProviderAdAccounts: jest.fn(),
  };
});
// eslint-disable-next-line @typescript-eslint/no-require-imports
const providers = require('./marketing-oauth.providers');

const apps = parseMarketingOAuthApps({
  stored: true,
  facebook: { enabled: true, appId: 'meta-app', appSecret: 'meta-secret' },
  google_ads: {
    enabled: true,
    clientId: 'g',
    clientSecret: 'gs',
    developerToken: 'dev',
  },
  tiktok: { enabled: false, appId: 'tt', secret: 'tts' },
});

function makeService(
  features: string[] = ['attribution_meta', 'attribution_google', 'attribution_tiktok'],
) {
  const prisma: any = {
    marketingPlatform: {
      findFirst: jest.fn().mockResolvedValue({ id: 'plat-fb', slug: 'facebook' }),
    },
    marketingConnection: {
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    marketingAuditLog: { create: jest.fn().mockResolvedValue({}) },
    adAccount: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
  };
  const encryption: any = {
    encrypt: jest.fn((v: string) => `enc:${v}`),
    decrypt: jest.fn((v: string) => v.replace(/^enc:/, '')),
  };
  const platforms: any = { ensureDefaults: jest.fn().mockResolvedValue(undefined) };
  const appsClient: any = {
    getApps: jest.fn().mockResolvedValue(apps),
    requireProvider: jest.fn(async (provider: string) => {
      const { marketingProviderConfigured } = jest.requireActual(
        './marketing-oauth-apps.client',
      );
      if (!marketingProviderConfigured(apps, provider)) {
        throw new BadRequestException('not configured');
      }
      return apps;
    }),
    availability: jest.fn(),
  };
  const entitlements: any = {
    canUse: (key: string) => features.includes(key),
  };
  const service = new MarketingOAuthService( attachSqlFake(prisma) as never,
    encryption,
    platforms,
    appsClient,
    entitlements, attachSqlFake(prisma) as never);
  return { service, prisma, encryption };
}

installTenantContext();

describe('MarketingOAuthService', () => {
  const OLD_ENV = process.env;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...OLD_ENV,
      PUBLIC_API_BASE_URL: 'https://api.example.com',
      OAUTH_STATE_SECRET: 'spec-secret',
    };
  });
  afterAll(() => {
    process.env = OLD_ENV;
  });

  it('authorize fails closed for a disabled provider (hidden when unconfigured)', async () => {
    const { service } = makeService();
    await runWithTenant({ tenantId: 't-1', slug: 'shop' }, async () => {
      await expect(service.authorizeUrl('tiktok', 'u-1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      const { authorizeUrl } = await service.authorizeUrl('facebook', 'u-1');
      expect(authorizeUrl).toContain('facebook.com');
      expect(authorizeUrl).toContain('state=');
    });
  });

  it('redirect URI is the console-displayed marketing-attribution path; aliases accepted', async () => {
    const { service } = makeService();
    expect(service.redirectUri('facebook')).toBe(
      'https://api.example.com/api/marketing-attribution/oauth/meta/callback',
    );
    expect(service.redirectUri('google_ads')).toBe(
      'https://api.example.com/api/marketing-attribution/oauth/google/callback',
    );
    expect(service.redirectUri('tiktok')).toBe(
      'https://api.example.com/api/marketing-attribution/oauth/tiktok/callback',
    );
    await runWithTenant({ tenantId: 't-1', slug: 'shop' }, async () => {
      const res = await service.authorizeUrl(
        'meta',
        'u-1',
        undefined,
        'https://shop.example.com/admin/marketing/connections',
      );
      expect(res.provider).toBe('facebook');
      expect(res.url).toBe(res.authorizeUrl);
      await expect(
        service.authorizeUrl('facebook', 'u-1', undefined, '/relative'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  it('callback rejects forged state with generic 401', async () => {
    const { service } = makeService();
    await expect(
      service.handleCallback('facebook', { code: 'x', state: 'forged.sig' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(providers.exchangeCode).not.toHaveBeenCalled();
  });

  it('callback stores tokens ENCRYPTED, creates no ad accounts yet', async () => {
    const { service, prisma } = makeService();
    providers.exchangeCode.mockResolvedValue({
      accessToken: 'live-token',
      refreshToken: null,
      expiresIn: 5184000,
      providerUserId: 'fb-1',
      providerBusinessId: null,
      tokenType: 'oauth-meta-long-lived',
    });
    providers.listProviderAdAccounts.mockResolvedValue([
      { providerAccountId: 'act_1', name: 'A', currency: 'BDT', timezone: 'Asia/Dhaka', status: 'ACTIVE' },
    ]);
    prisma.marketingConnection.findFirst.mockResolvedValue(null);
    prisma.marketingConnection.create.mockImplementation(async ({ data }: any) => ({
      ...data,
      id: 'conn-1',
    }));
    const state = signMarketingOAuthState({
      provider: 'facebook',
      tenantId: 't-1',
      userId: 'u-1',
    });
    const result = await service.handleCallback('facebook', {
      code: 'code-1',
      state,
    });
    expect(result).toMatchObject({
      provider: 'facebook',
      availableAccounts: 1,
    });
    expect(result.connectionId).toEqual(expect.any(String));
    const createArgs = prisma.marketingConnection.create.mock.calls[0][0];
    expect(createArgs.data.accessTokenEnc).toBe('enc:live-token');
    expect(JSON.stringify(createArgs)).not.toContain('"live-token"');
    expect(prisma.adAccount.create).not.toHaveBeenCalled();
  });

  it('select connects only provider-verified accounts, skips elsewhere/no-currency/unknown', async () => {
    const { service, prisma } = makeService();
    prisma.marketingConnection.findFirst.mockResolvedValue({
      id: 'conn-1',
      status: 'connected',
      accessTokenEnc: 'enc:live-token',
      platform: { slug: 'facebook' },
    });
    providers.listProviderAdAccounts.mockResolvedValue([
      { providerAccountId: 'act_1', name: 'A', currency: 'BDT', timezone: 'Asia/Dhaka', status: 'ACTIVE' },
      { providerAccountId: 'act_2', name: 'B', currency: null, timezone: null, status: 'ACTIVE' },
      { providerAccountId: 'act_3', name: 'C', currency: 'USD', timezone: null, status: 'ACTIVE' },
    ]);
    prisma.adAccount.findFirst.mockImplementation(async ({ where }: any) =>
      where.providerAccountId === 'act_3'
        ? {
            id: 'existing',
            connectionId: 'other-conn',
            isActive: true,
            status: 'ACTIVE',
            connection: { status: 'connected' },
          }
        : null,
    );
    prisma.adAccount.create.mockImplementation(async ({ data }: any) => ({
      id: 'acc-1',
      ...data,
    }));

    const res = await service.selectAdAccounts(
      'conn-1',
      ['act_1', 'act_2', 'act_3', 'act_nope'],
      'u-1',
    );
    expect(res.connected).toHaveLength(1);
    expect(res.connected[0]).toMatchObject({
      providerAccountId: 'act_1',
      currency: 'BDT',
      connectionId: 'conn-1',
    });
    expect(res.skipped.map((s) => s.providerAccountId).sort()).toEqual([
      'act_2',
      'act_3',
      'act_nope',
    ]);
    expect(res.skipped.find((s) => s.providerAccountId === 'act_3')).toMatchObject({
      reason: 'already connected',
      existingState: 'connected',
    });
    expect(res.reEnabled).toEqual([]);
  });

  it('re-enables a disconnected existing account on the same row, no duplicate', async () => {
    const { service, prisma } = makeService();
    prisma.marketingConnection.findFirst.mockResolvedValue({
      id: 'conn-2',
      status: 'connected',
      accessTokenEnc: 'enc:live-token',
      platform: { slug: 'facebook' },
    });
    providers.listProviderAdAccounts.mockResolvedValue([
      { providerAccountId: 'act_old', name: 'Old', currency: 'BDT', timezone: 'Asia/Dhaka', status: 'ACTIVE' },
    ]);
    prisma.adAccount.findFirst.mockResolvedValue({
      id: 'acc-old',
      connectionId: 'conn-dead',
      isActive: false,
      status: 'DISCONNECTED',
      currency: 'BDT',
      connection: { status: 'disconnected' },
    });
    prisma.adAccount.update.mockImplementation(async ({ where, data }: any) => ({
      id: where.id,
      ...data,
    }));
    const res = await service.selectAdAccounts('conn-2', ['act_old'], 'u-1');
    expect(prisma.adAccount.create).not.toHaveBeenCalled();
    expect(res.reEnabled).toHaveLength(1);
    expect(res.connected[0]).toMatchObject({
      id: 'acc-old',
      connectionId: 'conn-2',
      isActive: true,
    });
    expect(res.skipped).toEqual([]);
  });

  it('pending annotates connected vs disconnected existing accounts', async () => {
    const { service, prisma } = makeService();
    prisma.marketingConnection.findFirst.mockResolvedValue({
      id: 'conn-2',
      status: 'connected',
      accessTokenEnc: 'enc:live-token',
      platform: { slug: 'facebook' },
    });
    providers.listProviderAdAccounts.mockResolvedValue([
      { providerAccountId: 'act_live', name: 'Live', currency: 'BDT', timezone: null, status: 'ACTIVE' },
      { providerAccountId: 'act_old', name: 'Old', currency: 'BDT', timezone: null, status: 'ACTIVE' },
      { providerAccountId: 'act_new', name: 'New', currency: 'BDT', timezone: null, status: 'ACTIVE' },
    ]);
    prisma.adAccount.findMany.mockResolvedValue([
      { providerAccountId: 'act_live', connectionId: 'other', isActive: true, status: 'ACTIVE', connection: { status: 'connected' } },
      { providerAccountId: 'act_old', connectionId: 'dead', isActive: false, status: 'DISCONNECTED', connection: { status: 'disconnected' } },
    ]);
    const res = await service.pendingAdAccounts('conn-2');
    const byId = Object.fromEntries(res.accounts.map((a: any) => [a.providerAccountId, a]));
    expect(byId['act_live']).toMatchObject({ existingState: 'connected', alreadyConnected: true, canReEnable: false });
    expect(byId['act_old']).toMatchObject({ existingState: 'disconnected', alreadyConnected: false, canReEnable: true });
    expect(byId['act_new']).toMatchObject({ existingState: 'new', alreadyConnected: false, canReEnable: false });
  });

  it('authorize is denied per provider without its attribution micro', async () => {
    const { service } = makeService(['attribution_google']);
    await runWithTenant({ tenantId: 't-1', slug: 'shop' }, async () => {
      await expect(service.authorizeUrl('facebook', 'u-1')).rejects.toThrow(
        /attribution_meta/,
      );
      await expect(service.authorizeUrl('meta', 'u-1')).rejects.toThrow(
        /attribution_meta/,
      );
      const res = await service.authorizeUrl('google_ads', 'u-1');
      expect(res.provider).toBe('google_ads');
    });
  });
});
