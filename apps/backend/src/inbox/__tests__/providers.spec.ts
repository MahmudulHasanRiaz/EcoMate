import { InboxChannelApps } from '../channel-apps.client';
import { metaAuthorizeUrl, tiktokAuthorizeUrl } from '../providers';

const apps: InboxChannelApps = {
  stored: true,
  meta: {
    enabled: true,
    appId: 'meta-app-id',
    appSecret: null,
    configId: 'meta-config-id',
    verifyToken: 'verify',
    graphVersion: 'v23.0',
  },
  whatsapp: { enabled: true, configId: 'wa-config-id' },
  tiktok: {
    enabled: true,
    clientId: 'tiktok-client-key',
    clientSecret: null,
    authUrl: 'https://www.tiktok.com/v2/auth/authorize/',
  },
};

describe('inbox OAuth authorize URLs', () => {
  it('TikTok carries client_key, scope and response_type=code', () => {
    const url = new URL(
      tiktokAuthorizeUrl(
        apps,
        'https://api.example.com/api/inbox/oauth/tiktok/callback',
        'state-1',
      ),
    );
    expect(url.origin + url.pathname).toBe(
      'https://www.tiktok.com/v2/auth/authorize/',
    );
    expect(url.searchParams.get('client_key')).toBe('tiktok-client-key');
    expect(url.searchParams.get('scope')).toBe('user.info.basic');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://api.example.com/api/inbox/oauth/tiktok/callback',
    );
    expect(url.searchParams.get('state')).toBe('state-1');
  });

  it('TikTok overwrites stale params already on the configured base URL', () => {
    const stale: InboxChannelApps = {
      ...apps,
      tiktok: {
        ...apps.tiktok,
        authUrl:
          'https://www.tiktok.com/v2/auth/authorize/?client_key=old&scope=video.list&response_type=token',
      },
    };
    const url = new URL(tiktokAuthorizeUrl(stale, 'https://x.example/cb', 's'));
    expect(url.searchParams.get('client_key')).toBe('tiktok-client-key');
    expect(url.searchParams.get('scope')).toBe('user.info.basic');
    expect(url.searchParams.get('response_type')).toBe('code');
  });

  it('Meta (Messenger/Instagram/WhatsApp) carries client_id, config_id and response_type=code', () => {
    const url = new URL(
      metaAuthorizeUrl(apps, 'cfg-1', 'https://x.example/cb', 'state-2'),
    );
    expect(url.searchParams.get('client_id')).toBe('meta-app-id');
    expect(url.searchParams.get('config_id')).toBe('cfg-1');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe('https://x.example/cb');
    expect(url.searchParams.get('state')).toBe('state-2');
  });
});

describe('whatsappListNumbers', () => {
  it('resolves WABA from debug_token granular_scopes, not /me/businesses', async () => {
    const { whatsappListNumbers } = await import('../providers');
    const calls: string[] = [];
    global.fetch = jest.fn(async (url: string) => {
      calls.push(String(url));
      const body = String(url).includes('/debug_token')
        ? { data: { granular_scopes: [
            { scope: 'whatsapp_business_management', target_ids: ['waba-1'] },
            { scope: 'whatsapp_business_messaging', target_ids: ['waba-1'] },
          ] } }
        : { data: [{ id: 'phone-1', display_phone_number: '+8801321907699', verified_name: 'Test' }] };
      return { ok: true, status: 200, json: async () => body } as never;
    }) as never;
    const accounts = await whatsappListNumbers(
      { ...apps, meta: { ...apps.meta, appSecret: 'secret' } },
      'bisu-token',
    );
    expect(calls[0]).toContain('/debug_token');
    expect(calls.some((c) => c.includes('/me/businesses'))).toBe(false);
    expect(accounts).toHaveLength(1);
    expect(accounts[0].externalAccountId).toBe('phone-1');
    expect(accounts[0].metadata?.['wabaId']).toBe('waba-1');
  });
});
