import {
  isSafeMarketingOAuthReturnTo,
  signMarketingOAuthState,
  verifyMarketingOAuthState,
} from './marketing-oauth-state';
import {
  marketingProviderConfigured,
  parseMarketingOAuthApps,
} from './marketing-oauth-apps.client';
import {
  buildAuthorizeUrl,
  exchangeCode,
  listProviderAdAccounts,
  refreshProviderToken,
} from './marketing-oauth.providers';

const SECRET = 'test-state-secret';

const apps = parseMarketingOAuthApps({
  stored: true,
  facebook: { enabled: true, appId: 'meta-app', appSecret: 'meta-secret' },
  google_ads: {
    enabled: true,
    clientId: 'g-client',
    clientSecret: 'g-secret',
    developerToken: 'dev-token',
  },
  tiktok: { enabled: false, appId: 'tt-app', secret: 'tt-secret' },
});

function jsonResponse(body: any, ok = true, status = 200) {
  return { ok, status, json: async () => body } as Response;
}

describe('marketing OAuth state', () => {
  it('round-trips tenant+user+provider', () => {
    const token = signMarketingOAuthState(
      { provider: 'google_ads', tenantId: 't-1', userId: 'u-1' },
      SECRET,
    );
    const payload = verifyMarketingOAuthState(token, SECRET);
    expect(payload?.tenantId).toBe('t-1');
    expect(payload?.userId).toBe('u-1');
    expect(payload?.provider).toBe('google_ads');
  });

  it('rejects tampered, expired and wrong-secret state', () => {
    const token = signMarketingOAuthState(
      { provider: 'facebook', tenantId: 't-1', userId: 'u-1' },
      SECRET,
      Date.now() - 16 * 60 * 1000,
    );
    expect(verifyMarketingOAuthState(token, SECRET)).toBeNull();
    const fresh = signMarketingOAuthState(
      { provider: 'facebook', tenantId: 't-1', userId: 'u-1' },
      SECRET,
    );
    expect(verifyMarketingOAuthState(fresh, 'other-secret')).toBeNull();
    expect(verifyMarketingOAuthState(fresh + 'x', SECRET)).toBeNull();
    expect(verifyMarketingOAuthState('', SECRET)).toBeNull();
  });

  it('carries a validated returnTo; unsafe returnTo voids the state', () => {
    const ok = signMarketingOAuthState(
      {
        provider: 'facebook',
        tenantId: 't-1',
        userId: 'u-1',
        returnTo: 'https://shop.example.com/admin/marketing/connections',
      },
      SECRET,
    );
    expect(verifyMarketingOAuthState(ok, SECRET)?.returnTo).toContain(
      'shop.example.com',
    );
    const bad = signMarketingOAuthState(
      {
        provider: 'facebook',
        tenantId: 't-1',
        userId: 'u-1',
        returnTo: 'javascript:alert(1)',
      },
      SECRET,
    );
    expect(verifyMarketingOAuthState(bad, SECRET)).toBeNull();
    expect(isSafeMarketingOAuthReturnTo('https://a.example/x')).toBe(true);
    expect(isSafeMarketingOAuthReturnTo('http://a.example/x')).toBe(false);
    expect(isSafeMarketingOAuthReturnTo('http://localhost:5173/x')).toBe(true);
    expect(isSafeMarketingOAuthReturnTo('/relative/path')).toBe(false);
    expect(isSafeMarketingOAuthReturnTo('https://user:pw@a.example/x')).toBe(
      false,
    );
  });
});

describe('per-provider config gating', () => {
  it('each platform is independently enable/disable-able', () => {
    expect(marketingProviderConfigured(apps, 'facebook')).toBe(true);
    expect(marketingProviderConfigured(apps, 'google_ads')).toBe(true);
    // TikTok has credentials but is disabled → not configured (hidden).
    expect(marketingProviderConfigured(apps, 'tiktok')).toBe(false);
  });

  it('google without developer token is not configured', () => {
    const noDev = parseMarketingOAuthApps({
      google_ads: { enabled: true, clientId: 'a', clientSecret: 'b' },
    });
    expect(marketingProviderConfigured(noDev, 'google_ads')).toBe(false);
  });

  it('parses the platform internal shape (meta/google/tiktok, appSecret)', () => {
    // Exact shape of GET /internal/settings/marketing-attribution-apps.
    const platform = parseMarketingOAuthApps({
      meta: { enabled: true, appId: 'm-id', appSecret: 'm-secret' },
      google: {
        enabled: true,
        clientId: 'g-id',
        clientSecret: 'g-secret',
        developerToken: 'dev',
        loginCustomerId: '123-456-7890',
      },
      tiktok: { enabled: true, appId: 'tt-id', appSecret: 'tt-secret' },
      stored: true,
    });
    expect(platform.stored).toBe(true);
    expect(marketingProviderConfigured(platform, 'facebook')).toBe(true);
    expect(marketingProviderConfigured(platform, 'google_ads')).toBe(true);
    expect(marketingProviderConfigured(platform, 'tiktok')).toBe(true);
    expect(platform.google_ads.loginCustomerId).toBe('1234567890');
    expect(platform.tiktok.secret).toBe('tt-secret');
  });

  it('empty/garbage console payload configures nothing', () => {
    const empty = parseMarketingOAuthApps(null);
    expect(marketingProviderConfigured(empty, 'facebook')).toBe(false);
    expect(marketingProviderConfigured(empty, 'google_ads')).toBe(false);
    expect(marketingProviderConfigured(empty, 'tiktok')).toBe(false);
  });
});

describe('authorize URLs', () => {
  it('meta requests ads scopes; config_id replaces scope', () => {
    const url = new URL(
      buildAuthorizeUrl('facebook', apps, 'https://api.example/cb', 'st'),
    );
    expect(url.searchParams.get('scope')).toBe('ads_read,ads_management');
    expect(url.searchParams.get('state')).toBe('st');

    const withConfig = parseMarketingOAuthApps({
      facebook: {
        enabled: true,
        appId: 'a',
        appSecret: 'b',
        configId: 'cfg-1',
      },
    });
    const url2 = new URL(
      buildAuthorizeUrl('facebook', withConfig, 'https://api.example/cb', 'st'),
    );
    expect(url2.searchParams.get('config_id')).toBe('cfg-1');
    expect(url2.searchParams.get('scope')).toBeNull();
  });

  it('google forces offline consent for a refresh token', () => {
    const url = new URL(
      buildAuthorizeUrl('google_ads', apps, 'https://api.example/cb', 'st'),
    );
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('scope')).toContain('auth/adwords');
  });

  it('tiktok uses console authUrl and stamps state+redirect', () => {
    const tt = parseMarketingOAuthApps({
      tiktok: {
        enabled: true,
        appId: 'tt',
        secret: 's',
        authUrl: 'https://business-api.tiktok.com/portal/auth?app_id=tt',
      },
    });
    const url = new URL(
      buildAuthorizeUrl('tiktok', tt, 'https://api.example/cb', 'st'),
    );
    expect(url.searchParams.get('state')).toBe('st');
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.example/cb');
  });
});

describe('code exchange', () => {
  it('meta: code → short → long-lived token + provider user', async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: 'short', expires_in: 3600 }))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'long', expires_in: 5184000 }))
      .mockResolvedValueOnce(jsonResponse({ id: 'fb-user-1', name: 'Boss' }));
    const tokens = await exchangeCode(
      'facebook',
      apps,
      'code-1',
      'https://api.example/cb',
      fetchFn as any,
    );
    expect(tokens.accessToken).toBe('long');
    expect(tokens.expiresIn).toBe(5184000);
    expect(tokens.providerUserId).toBe('fb-user-1');
  });

  it('google: refuses a token set without refresh token', async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValue(jsonResponse({ access_token: 'at', expires_in: 3600 }));
    await expect(
      exchangeCode('google_ads', apps, 'code', 'https://api.example/cb', fetchFn as any),
    ).rejects.toThrow(/refresh token/);
  });

  it('tiktok: long-term token + advertiser ids, no expiry', async () => {
    const tt = parseMarketingOAuthApps({
      tiktok: { enabled: true, appId: 'tt', secret: 's' },
    });
    const fetchFn = jest.fn().mockResolvedValue(
      jsonResponse({
        code: 0,
        data: { access_token: 'tt-token', advertiser_ids: ['123', '456'] },
      }),
    );
    const tokens = await exchangeCode(
      'tiktok',
      tt,
      'auth-code',
      'https://api.example/cb',
      fetchFn as any,
    );
    expect(tokens.accessToken).toBe('tt-token');
    expect(tokens.expiresIn).toBeNull();
    expect(tokens.advertiserIds).toEqual(['123', '456']);
  });
});

describe('list + refresh', () => {
  it('google: listAccessibleCustomers then per-customer GAQL detail', async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ resourceNames: ['customers/111', 'customers/222'] }),
      )
      .mockResolvedValueOnce(
        jsonResponse([
          {
            results: [
              {
                customer: {
                  id: '111',
                  descriptiveName: 'Shop A',
                  currencyCode: 'BDT',
                  timeZone: 'Asia/Dhaka',
                  status: 'ENABLED',
                },
              },
            ],
          },
        ]),
      )
      .mockRejectedValueOnce(new Error('inaccessible'));
    const accounts = await listProviderAdAccounts(
      'google_ads',
      apps,
      'at',
      {},
      fetchFn as any,
    );
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      providerAccountId: '111',
      currency: 'BDT',
    });
    const [, init] = fetchFn.mock.calls[0];
    expect(init.headers['developer-token']).toBe('dev-token');
  });

  it('google refresh keeps old refresh token when Google omits it', async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValue(jsonResponse({ access_token: 'at2', expires_in: 3600 }));
    const refreshed = await refreshProviderToken(
      'google_ads',
      apps,
      { accessToken: 'at1', refreshToken: 'rt1' },
      fetchFn as any,
    );
    expect(refreshed).toEqual({
      accessToken: 'at2',
      refreshToken: 'rt1',
      expiresIn: 3600,
    });
  });

  it('tiktok long-term token refresh is a no-op (null)', async () => {
    const tt = parseMarketingOAuthApps({
      tiktok: { enabled: true, appId: 'tt', secret: 's' },
    });
    const fetchFn = jest.fn();
    const refreshed = await refreshProviderToken(
      'tiktok',
      tt,
      { accessToken: 'x', refreshToken: null },
      fetchFn as any,
    );
    expect(refreshed).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
