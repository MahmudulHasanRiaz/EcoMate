import { InboxChannelApps } from '../channel-apps.client';
import { isRetryableProviderError, metaAuthorizeUrl, tiktokAuthorizeUrl } from '../providers';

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
  it('resolves WABA from Embedded Signup session, granular target is business id', async () => {
    const { whatsappListNumbers } = await import('../providers');
    const calls: string[] = [];
    global.fetch = jest.fn(async (url: string) => {
      calls.push(String(url));
      const body = String(url).includes('/debug_token')
        ? { data: { granular_scopes: [
            { scope: 'whatsapp_business_management', target_ids: ['biz-1'] },
            { scope: 'whatsapp_business_messaging', target_ids: ['biz-1'] },
          ] } }
        : String(url).includes('/waba-1/phone_numbers')
          ? { data: [{ id: 'phone-1', display_phone_number: '+8801321907699', verified_name: 'Test' }] }
          : { data: [] };
      return { ok: true, status: 200, json: async () => body } as never;
    }) as never;
    const accounts = await whatsappListNumbers(
      { ...apps, meta: { ...apps.meta, appSecret: 'secret' } },
      'bisu-token',
      { wabaId: 'waba-1', phoneNumberId: 'phone-1', businessId: 'biz-1' },
    );
    expect(calls[0]).toContain('/debug_token');
    expect(calls.some((c) => c.includes('/me/businesses'))).toBe(false);
    expect(accounts).toHaveLength(1);
    expect(accounts[0].externalAccountId).toBe('phone-1');
    expect(accounts[0].metadata?.['wabaId']).toBe('waba-1');
  });
});

describe('metaResolveChannelAccounts (Login for Business)', () => {
  const withSecret = { ...apps, meta: { ...apps.meta, appSecret: 'secret' } };
  function mockFetch(handler: (url: string) => unknown) {
    const calls: string[] = [];
    global.fetch = jest.fn(async (url: string) => {
      calls.push(String(url));
      const body = handler(String(url));
      const isError =
        body !== null &&
        typeof body === 'object' &&
        'error' in (body as Record<string, unknown>);
      return {
        ok: !isError,
        status: isError ? 400 : 200,
        json: async () => body,
      } as never;
    }) as never;
    return calls;
  }

  it('BISU token: empty /me/accounts resolves Page from granular_scopes target_ids', async () => {
    const { metaResolveChannelAccounts } = await import('../providers');
    mockFetch((url) => {
      if (url.includes('/debug_token'))
        return { data: { type: 'SYSTEM_USER', scopes: ['pages_messaging', 'pages_manage_metadata'],
          granular_scopes: [{ scope: 'pages_messaging', target_ids: ['page-1'] }] } };
      if (url.includes('/me/accounts')) return { data: [] };
      if (url.includes('/page-1?'))
        return { id: 'page-1', name: 'Commercians', access_token: 'page-token',
          instagram_business_account: { id: 'ig-1', username: 'commercians.bd' } };
      if (url.includes('/me?')) return { id: 'su-1' };
      return { data: [] };
    });
    const { accounts, diagnostics } = await metaResolveChannelAccounts(
      withSecret, 'bisu-token', 'MESSENGER');
    expect(accounts).toHaveLength(1);
    expect(accounts[0].externalAccountId).toBe('page-1');
    expect(accounts[0].accessToken).toBe('page-token');
    expect(diagnostics.steps.join(' ')).toContain('/me/accounts: 0');
  });

  it('Instagram resolves linked IG via granular Page, and direct IG target without Page', async () => {
    const { metaResolveChannelAccounts } = await import('../providers');
    mockFetch((url) => {
      if (url.includes('/debug_token'))
        return { data: { type: 'SYSTEM_USER',
          scopes: ['pages_messaging', 'instagram_manage_messages'],
          granular_scopes: [
            { scope: 'pages_messaging', target_ids: ['page-1'] },
            { scope: 'instagram_manage_messages', target_ids: ['ig-1', 'ig-2'] },
          ] } };
      if (url.includes('/me/accounts')) return { data: [] };
      if (url.includes('/page-1?'))
        return { id: 'page-1', name: 'Commercians', access_token: 'page-token',
          instagram_business_account: { id: 'ig-1', username: 'commercians.bd' } };
      if (url.includes('/ig-2?')) return { id: 'ig-2', username: 'second.bd' };
      if (url.includes('/me?')) return { id: 'su-1' };
      return { data: [] };
    });
    const { accounts } = await metaResolveChannelAccounts(
      withSecret, 'bisu-token', 'INSTAGRAM');
    expect(accounts.map((a) => a.externalAccountId).sort()).toEqual(['ig-1', 'ig-2']);
    expect(accounts.find((a) => a.externalAccountId === 'ig-1')?.accessToken).toBe('page-token');
    expect(accounts.find((a) => a.externalAccountId === 'ig-1')?.metadata?.['pageId']).toBe('page-1');
  });

  it('business owned_pages fallback when granular targets absent', async () => {
    const { metaResolveChannelAccounts } = await import('../providers');
    mockFetch((url) => {
      if (url.includes('/debug_token'))
        return { data: { type: 'SYSTEM_USER', scopes: ['pages_messaging'], granular_scopes: [] } };
      if (url.includes('/me/accounts')) return { data: [] };
      if (url.includes('/me?')) return { id: 'su-1', client_business_id: 'biz-1' };
      if (url.includes('/biz-1/owned_pages'))
        return { data: [{ id: 'page-9', name: 'Biz Page', access_token: 'pt-9' }] };
      return { data: [] };
    });
    const { accounts } = await metaResolveChannelAccounts(
      withSecret, 'bisu-token', 'MESSENGER');
    expect(accounts.map((a) => a.externalAccountId)).toEqual(['page-9']);
  });

  it('empty grant diagnostics name every empty step', async () => {
    const { metaResolveChannelAccounts, metaDiagnosticsSummary } = await import('../providers');
    mockFetch((url) => {
      if (url.includes('/debug_token'))
        return { data: { type: 'SYSTEM_USER', scopes: [], granular_scopes: [] } };
      if (url.includes('/me?')) return { id: 'su-1' };
      return { data: [] };
    });
    const { accounts, diagnostics } = await metaResolveChannelAccounts(
      withSecret, 'bisu-token', 'INSTAGRAM');
    expect(accounts).toHaveLength(0);
    const summary = metaDiagnosticsSummary(diagnostics);
    expect(summary).toContain('/me/accounts: 0');
    expect(summary).toContain('granular page targets: 0');
    expect(summary).toContain('instagram linked via pages: 0');
  });
});

describe('whatsappListNumbers field fallback', () => {
  it('granular target as WABA, nonexisting field retries default fields, graph floored v24', async () => {
    const { whatsappListNumbers } = await import('../providers');
    const calls: string[] = [];
    global.fetch = jest.fn(async (url: string) => {
      calls.push(String(url));
      if (String(url).includes('/debug_token'))
        return { ok: true, status: 200, json: async () => ({ data: { granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['waba-9'] }] } }) } as never;
      if (String(url).includes('fields='))
        return { ok: false, status: 400, json: async () => ({ error: { message: '(#100) Tried accessing nonexisting field (status)' } }) } as never;
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'phone-9', display_phone_number: '+8801', verified_name: 'Nine' }] }) } as never;
    }) as never;
    const accounts = await whatsappListNumbers(
      { ...apps, meta: { ...apps.meta, appSecret: 'secret', graphVersion: 'v21.0' } },
      'bisu-token',
    );
    expect(accounts).toHaveLength(1);
    expect(accounts[0].metadata?.['wabaId']).toBe('waba-9');
    expect(calls.every((c) => c.includes('/v24.0/'))).toBe(true);
  });
});

describe('metaFetchCustomerName', () => {
  it('Messenger PSID resolves first+last name; IG falls back to username; error is null', async () => {
    const { metaFetchCustomerName } = await import('../providers');
    global.fetch = jest.fn(async (url: string) => {
      const body = String(url).includes('/psid-1')
        ? { first_name: 'Mahmudul', last_name: 'Hasan' }
        : String(url).includes('/igsid-1')
          ? { username: 'panjabiclub.bd' }
          : { error: { message: 'nope' } };
      const isError = 'error' in body;
      return { ok: !isError, status: isError ? 400 : 200, json: async () => body } as never;
    }) as never;
    await expect(metaFetchCustomerName(apps, 'MESSENGER', 'psid-1', 't')).resolves.toBe('Mahmudul Hasan');
    await expect(metaFetchCustomerName(apps, 'INSTAGRAM', 'igsid-1', 't')).resolves.toBe('panjabiclub.bd');
    await expect(metaFetchCustomerName(apps, 'MESSENGER', 'bad', 't')).resolves.toBeNull();
  });
});

describe('channel profile pictures', () => {
  const withSecret = { ...apps, meta: { ...apps.meta, appSecret: 'secret' } };
  function mockFetch(handler: (url: string) => unknown) {
    global.fetch = jest.fn(async (url: string) => {
      const body = handler(String(url));
      const isError =
        body !== null && typeof body === 'object' &&
        'error' in (body as Record<string, unknown>);
      return { ok: !isError, status: isError ? 400 : 200, json: async () => body } as never;
    }) as never;
  }

  it('Messenger Page picture + linked IG profile_picture_url on connect resolve', async () => {
    const { metaResolveChannelAccounts } = await import('../providers');
    mockFetch((url) => {
      if (url.includes('/debug_token'))
        return { data: { type: 'SYSTEM_USER', scopes: ['pages_messaging', 'instagram_manage_messages'],
          granular_scopes: [{ scope: 'pages_messaging', target_ids: ['page-1'] }] } };
      if (url.includes('/me/accounts')) return { data: [] };
      if (url.includes('/page-1?'))
        return { id: 'page-1', name: 'ZAMMAM', access_token: 'pt',
          picture: { data: { url: 'https://cdn.example/page.jpg' } },
          instagram_business_account: { id: 'ig-1', username: 'zammam.bd',
            profile_picture_url: 'https://cdn.example/ig.jpg' } };
      if (url.includes('/me?')) return { id: 'su-1' };
      return { data: [] };
    });
    const messenger = await metaResolveChannelAccounts(withSecret, 't', 'MESSENGER');
    expect(messenger.accounts[0].profilePictureUrl).toBe('https://cdn.example/page.jpg');
    const instagram = await metaResolveChannelAccounts(withSecret, 't', 'INSTAGRAM');
    expect(instagram.accounts[0].profilePictureUrl).toBe('https://cdn.example/ig.jpg');
  });

  it('fetchChannelProfilePicture: Messenger, Instagram, WhatsApp, error is null', async () => {
    const { fetchChannelProfilePicture } = await import('../providers');
    mockFetch((url) => {
      if (url.includes('/page-1?')) return { picture: { data: { url: 'https://cdn.example/p.jpg' } } };
      if (url.includes('/ig-1?')) return { profile_picture_url: 'https://cdn.example/i.jpg' };
      if (url.includes('/phone-1/whatsapp_business_profile'))
        return { data: [{ profile_picture_url: 'https://cdn.example/w.jpg' }] };
      return { error: { message: 'nope' } };
    });
    await expect(fetchChannelProfilePicture(apps, 'MESSENGER', 'page-1', 't')).resolves.toBe('https://cdn.example/p.jpg');
    await expect(fetchChannelProfilePicture(apps, 'INSTAGRAM', 'ig-1', 't')).resolves.toBe('https://cdn.example/i.jpg');
    await expect(fetchChannelProfilePicture(apps, 'WHATSAPP', 'phone-1', 't')).resolves.toBe('https://cdn.example/w.jpg');
    await expect(fetchChannelProfilePicture(apps, 'MESSENGER', 'bad', 't')).resolves.toBeNull();
  });
});

describe('isRetryableProviderError (Meta code classification)', () => {
  it('retries transient code 2 and rate limits even on HTTP 400', () => {
    expect(isRetryableProviderError(400, 2)).toBe(true);
    expect(isRetryableProviderError(400, 613)).toBe(true);
    expect(isRetryableProviderError(400, 4)).toBe(true);
    expect(isRetryableProviderError(429, null)).toBe(true);
    expect(isRetryableProviderError(500, null)).toBe(true);
    expect(isRetryableProviderError(0, null)).toBe(true);
  });
  it('never retries code 100 (robots/upload/invalid parameter)', () => {
    expect(isRetryableProviderError(400, 100)).toBe(false);
    expect(isRetryableProviderError(500, 100)).toBe(false);
    expect(isRetryableProviderError(400, 190)).toBe(false);
    expect(isRetryableProviderError(400, null)).toBe(false);
  });
});
