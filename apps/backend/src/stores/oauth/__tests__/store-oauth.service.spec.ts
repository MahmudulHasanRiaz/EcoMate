/**
 * One-click store connect (Boss D5 Shopify OAuth + D18 WooCommerce
 * wc-auth) — service-level tests with mocked StoresService +
 * ShopifyProvider (no HTTP, no DB).
 *
 * - Shopify authorize: builds the authorize URL with client id, scopes,
 *   redirect URI and a signed state; per-provider gating refuses a
 *   tenant without the Shopify key or over the Shopify cap.
 * - Shopify callback: happy path exchanges the code (authorization_code
 *   grant), verifies the token via GraphQL shop identity, and creates
 *   the store; bad HMAC / bad state / shop mismatch → 401; an
 *   already-registered shop re-auths instead of duplicating.
 * - Woo authorize: builds the wc-auth URL with the signed state in
 *   callback/return URLs; Woo-only gating mirrored.
 * - Woo callback: happy path stores the posted consumer key/secret;
 *   bad state → 401; missing keys → 400.
 * - Manual fallback is untouched: the service never calls the manual
 *   Client Credentials exchange (exchangeToken) — only the
 *   authorization-code exchange.
 */
import { createHmac } from 'crypto';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { StoreOAuthService } from '../store-oauth.service';
import {
  resolveOAuthStateSecret,
  resolveShopifyOAuthApp,
  signOAuthState,
  verifyOAuthState,
  type OAuthStatePayload,
} from '../store-oauth-state';
import { OAUTH_STATE_TTL_MS } from '../store-oauth-state';
import { isInstallTimestampFresh, verifyShopifyInstallHmac } from '../../providers/webhook-crypto';
import { ProviderError, ProviderErrorCategory } from '../../../marketing/ad-provider.adapter';

const APP_CLIENT_ID = 'test-shopify-oauth-client-id';
const APP_CLIENT_SECRET = 'test-shopify-oauth-client-secret';
const API_BASE = 'https://api.staging.example.com';
const SHOP = 'test-shop.myshopify.com';
const TENANT_ID = 'tenant-oauth-1';

const PREV_ENV: Record<string, string | undefined> = {};
for (const key of [
  'SHOPIFY_OAUTH_CLIENT_ID',
  'SHOPIFY_OAUTH_CLIENT_SECRET',
  'PUBLIC_API_BASE_URL',
  'OAUTH_STATE_SECRET',
]) {
  PREV_ENV[key] = process.env[key];
}

function setTestEnv() {
  process.env.SHOPIFY_OAUTH_CLIENT_ID = APP_CLIENT_ID;
  process.env.SHOPIFY_OAUTH_CLIENT_SECRET = APP_CLIENT_SECRET;
  process.env.PUBLIC_API_BASE_URL = API_BASE;
  process.env.OAUTH_STATE_SECRET = 'test-oauth-state-secret-fake';
}

function restoreEnv() {
  for (const [key, value] of Object.entries(PREV_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function signedShopifyQuery(state: string, over: Record<string, string> = {}) {
  const base: Record<string, string> = {
    host: 'YWRtaW4uc2hvcGlmeS5jb20',
    shop: SHOP,
    timestamp: String(Math.floor(Date.now() / 1000)),
    code: 'oauth-code-123',
    state,
    ...over,
  };
  const message = Object.keys(base)
    .sort()
    .map((k) => `${k}=${base[k]}`)
    .join('&');
  return {
    ...base,
    hmac: createHmac('sha256', APP_CLIENT_SECRET).update(message).digest('hex'),
  };
}

function shopifyStateToken(shop = SHOP): string {
  return signOAuthState(
    {
      provider: 'shopify',
      tenantId: TENANT_ID,
      shop,
      name: 'Test Shop',
      nonce: 'nonce-shopify-1',
      exp: Date.now() + OAUTH_STATE_TTL_MS,
    },
    resolveOAuthStateSecret(),
  );
}

interface Harness {
  service: StoreOAuthService;
  stores: {
    connect: jest.Mock;
    reconnect: jest.Mock;
    testConnection: jest.Mock;
  };
  shopify: {
    exchangeAuthorizationCode: jest.Mock;
    fetchShopIdentity: jest.Mock;
  };
  entitlements: { canUse: jest.Mock; isReadOnly: jest.Mock };
  limits: { assertWithinLimit: jest.Mock };
}

function makeService(features: string[]): Harness {
  const stores = {
    connect: jest.fn().mockImplementation(async (dto: any) => ({
      id: 'store-oauth-1',
      kind: dto.kind,
      name: dto.name,
      domainNormalised: dto.domain,
    })),
    reconnect: jest.fn().mockImplementation(async (id: string) => ({
      id,
      name: 'Test Shop',
    })),
    testConnection: jest.fn().mockResolvedValue({ authenticated: true }),
  };
  const shopify = {
    exchangeAuthorizationCode: jest.fn().mockResolvedValue({
      accessToken: 'shpoauth_offline_token_abc',
      scope: 'read_products,write_products',
      refreshToken: 'shprt_fake',
      expiresIn: 3600,
    }),
    fetchShopIdentity: jest.fn().mockResolvedValue({
      name: 'Test Shop',
      myshopifyDomain: SHOP,
    }),
  };
  const entitlements = {
    canUse: jest.fn().mockImplementation((key: string) => features.includes(key)),
    isReadOnly: jest.fn().mockReturnValue(false),
  };
  const limits = { assertWithinLimit: jest.fn().mockResolvedValue(undefined) };
  const service = new StoreOAuthService(
    stores as any,
    shopify as any,
    entitlements as any,
    limits as any,
  );
  return { service, stores, shopify, entitlements, limits };
}

describe('StoreOAuthService — config', () => {
  beforeEach(setTestEnv);
  afterEach(restoreEnv);

  it('resolves the Shopify OAuth app from env', () => {
    expect(resolveShopifyOAuthApp()).toEqual({
      clientId: APP_CLIENT_ID,
      clientSecret: APP_CLIENT_SECRET,
    });
  });

  it('fails closed when the Shopify OAuth app is unconfigured', () => {
    delete process.env.SHOPIFY_OAUTH_CLIENT_ID;
    expect(() => resolveShopifyOAuthApp()).toThrow(/not configured/);
  });
});

describe('StoreOAuthService — Shopify authorize (D5)', () => {
  beforeEach(setTestEnv);
  afterEach(restoreEnv);

  it('builds an authorize URL with scopes, redirect URI and signed state', async () => {
    const { service } = makeService(['admin_shopify_stores']);
    const { authorizeUrl } = await runWithTenant(
      { tenantId: TENANT_ID, slug: 'test', status: 'ACTIVE' },
      () => service.shopifyAuthorizeUrl(SHOP, 'Test Shop'),
    );
    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe(`https://${SHOP}/admin/oauth/authorize`);
    expect(url.searchParams.get('client_id')).toBe(APP_CLIENT_ID);
    expect(url.searchParams.get('scope')).toContain('read_products');
    expect(url.searchParams.get('scope')).toContain('write_inventory');
    expect(url.searchParams.get('scope')).toContain(
      'read_merchant_managed_fulfillment_orders',
    );
    expect(url.searchParams.get('scope')).toContain(
      'write_merchant_managed_fulfillment_orders',
    );
    expect(url.searchParams.get('redirect_uri')).toBe(
      `${API_BASE}/api/stores/oauth/shopify/callback`,
    );
    const state = verifyOAuthState(url.searchParams.get('state') ?? '', resolveOAuthStateSecret());
    expect(state).toMatchObject({
      provider: 'shopify',
      tenantId: TENANT_ID,
      shop: SHOP,
      name: 'Test Shop',
    });
  });

  it('refuses a tenant without the Shopify provider key (Woo-only tenant cannot OAuth Shopify)', async () => {
    const { service } = makeService(['admin_woocommerce_stores']);
    const err = await runWithTenant(
      { tenantId: TENANT_ID, slug: 'test', status: 'ACTIVE' },
      () => service.shopifyAuthorizeUrl(SHOP),
    ).catch((e) => e);
    expect(err?.status).toBe(403);
  });

  it('refuses when the Shopify store cap is full', async () => {
    const { service, limits } = makeService(['admin_shopify_stores']);
    limits.assertWithinLimit.mockRejectedValueOnce(
      Object.assign(new Error('Plan limit reached'), { status: 403 }),
    );
    const err = await runWithTenant(
      { tenantId: TENANT_ID, slug: 'test', status: 'ACTIVE' },
      () => service.shopifyAuthorizeUrl(SHOP),
    ).catch((e) => e);
    expect(limits.assertWithinLimit).toHaveBeenCalledWith('shopify_stores');
    expect(err?.status).toBe(403);
  });
});

describe('StoreOAuthService — Shopify callback (D5)', () => {
  beforeEach(setTestEnv);
  afterEach(restoreEnv);

  it('happy path: exchanges the code, verifies via GraphQL identity, creates the store', async () => {
    const { service, stores, shopify } = makeService(['admin_shopify_stores']);
    const query = signedShopifyQuery(shopifyStateToken());
    const result = await service.handleShopifyCallback(query);
    expect(result).toEqual({ storeId: 'store-oauth-1', storeName: 'Test Shop', reconnected: false });
    // Authorization-code grant — never the manual client_credentials grant.
    expect(shopify.exchangeAuthorizationCode).toHaveBeenCalledWith(
      { shop: SHOP, clientId: APP_CLIENT_ID, clientSecret: APP_CLIENT_SECRET },
      'oauth-code-123',
    );
    expect(shopify.fetchShopIdentity).toHaveBeenCalledTimes(1);
    const identityStore = shopify.fetchShopIdentity.mock.calls[0][0];
    expect(identityStore.secrets.oauthAccessToken).toBe('shpoauth_offline_token_abc');
    // Stored credentials are a StoreCredential row like the manual flow.
    expect(stores.connect).toHaveBeenCalledWith({
      kind: 'SHOPIFY',
      name: 'Test Shop',
      domain: SHOP,
      credentials: {
        shop: SHOP,
        clientId: APP_CLIENT_ID,
        clientSecret: APP_CLIENT_SECRET,
        oauthAccessToken: 'shpoauth_offline_token_abc',
        oauthRefreshToken: 'shprt_fake',
        oauthAccessTokenExpiresAt: expect.any(String),
      },
    });
  });

  it('provider exchange failure → 502, never an opaque 500', async () => {
    const { service, shopify } = makeService(['admin_shopify_stores']);
    shopify.exchangeAuthorizationCode.mockRejectedValueOnce(
      new ProviderError('[shopify] authorization-code exchange → http-400: {}', ProviderErrorCategory.TEMPORARY_FAILURE, 'shopify'),
    );
    const err = await service.handleShopifyCallback(signedShopifyQuery(shopifyStateToken())).catch((e) => e);
    expect(err?.status).toBe(502);
  });

  it('invalid_grant exchange failure → 400 restart', async () => {
    const { service, shopify } = makeService(['admin_shopify_stores']);
    shopify.exchangeAuthorizationCode.mockRejectedValueOnce(
      new ProviderError('[shopify] authorization-code exchange refused (invalid_grant): expired or already used', ProviderErrorCategory.INVALID_REQUEST, 'shopify'),
    );
    const err = await service.handleShopifyCallback(signedShopifyQuery(shopifyStateToken())).catch((e) => e);
    expect(err?.status).toBe(400);
  });

  it('bad HMAC → 401 and no exchange', async () => {
    const { service, shopify } = makeService(['admin_shopify_stores']);
    const query = { ...signedShopifyQuery(shopifyStateToken()), hmac: 'deadbeef' };
    expect(verifyShopifyInstallHmac(query, APP_CLIENT_SECRET)).toBe(false);
    const err = await service.handleShopifyCallback(query).catch((e) => e);
    expect(err?.status).toBe(401);
    expect(shopify.exchangeAuthorizationCode).not.toHaveBeenCalled();
  });

  it('bad state → 401 and no exchange', async () => {
    const { service, shopify } = makeService(['admin_shopify_stores']);
    const query = signedShopifyQuery('forged-state');
    const err = await service.handleShopifyCallback(query).catch((e) => e);
    expect(err?.status).toBe(401);
    expect(shopify.exchangeAuthorizationCode).not.toHaveBeenCalled();
  });

  it('state for a different shop → 401', async () => {
    const { service, shopify } = makeService(['admin_shopify_stores']);
    const query = signedShopifyQuery(shopifyStateToken('other.myshopify.com'));
    const err = await service.handleShopifyCallback(query).catch((e) => e);
    expect(err?.status).toBe(401);
    expect(shopify.exchangeAuthorizationCode).not.toHaveBeenCalled();
  });

  it('stale timestamp → 401', async () => {
    const { service, shopify } = makeService(['admin_shopify_stores']);
    const query = signedShopifyQuery(shopifyStateToken(), { timestamp: '1' });
    expect(isInstallTimestampFresh('1')).toBe(false);
    const err = await service.handleShopifyCallback(query).catch((e) => e);
    expect(err?.status).toBe(401);
    expect(shopify.exchangeAuthorizationCode).not.toHaveBeenCalled();
  });

  it('already-registered shop re-auths instead of duplicating', async () => {
    const { service, stores } = makeService(['admin_shopify_stores']);
    const conflict: any = new Error('conflict');
    conflict.status = 409;
    conflict.getResponse = () => ({
      message: 'This store is already registered.',
      code: 'STORE_ALREADY_EXISTS',
      storeId: 'store-existing-1',
      storeName: 'Test Shop',
    });
    stores.connect.mockRejectedValueOnce(conflict);
    const query = signedShopifyQuery(shopifyStateToken());
    const result = await service.handleShopifyCallback(query);
    expect(result).toEqual({ storeId: 'store-existing-1', storeName: 'Test Shop', reconnected: true });
    expect(stores.reconnect).toHaveBeenCalledWith(
      'store-existing-1',
      expect.objectContaining({
        credentials: expect.objectContaining({ oauthAccessToken: 'shpoauth_offline_token_abc' }),
      }),
    );
  });

  it('bound-to-another-tenant 409 (no storeId) rethrows', async () => {
    const { service, stores } = makeService(['admin_shopify_stores']);
    const conflict: any = new Error('conflict');
    conflict.status = 409;
    conflict.getResponse = () => ({
      message: 'This store is already registered.',
      code: 'STORE_ALREADY_BOUND',
    });
    stores.connect.mockRejectedValueOnce(conflict);
    const query = signedShopifyQuery(shopifyStateToken());
    const err = await service.handleShopifyCallback(query).catch((e) => e);
    expect(err?.status).toBe(409);
    expect(stores.reconnect).not.toHaveBeenCalled();
  });
});

describe('StoreOAuthService — WooCommerce authorize + callback (D18)', () => {
  beforeEach(setTestEnv);
  afterEach(restoreEnv);

  it('builds a wc-auth authorize URL with the signed state in callback/return URLs', async () => {
    const { service } = makeService(['admin_woocommerce_stores']);
    const { authorizeUrl } = await runWithTenant(
      { tenantId: TENANT_ID, slug: 'test', status: 'ACTIVE' },
      () => service.wooCommerceAuthorizeUrl('https://shop.example.com/', 'Example Shop'),
    );
    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe('https://shop.example.com/wc-auth/v1/authorize');
    expect(url.searchParams.get('app_name')).toBe('EcoMate');
    expect(url.searchParams.get('scope')).toBe('read_write');
    const callback = new URL(url.searchParams.get('callback_url') as string);
    expect(callback.origin + callback.pathname).toBe(
      `${API_BASE}/api/stores/oauth/woocommerce/callback`,
    );
    const ret = new URL(url.searchParams.get('return_url') as string);
    expect(ret.origin + ret.pathname).toBe(`${API_BASE}/api/stores/oauth/woocommerce/return`);
    const state = verifyOAuthState(
      callback.searchParams.get('state') ?? '',
      resolveOAuthStateSecret(),
    );
    expect(state).toMatchObject({
      provider: 'woocommerce',
      tenantId: TENANT_ID,
      storeUrl: 'https://shop.example.com',
      name: 'Example Shop',
    });
  });

  it('refuses a non-https store URL', async () => {
    const { service } = makeService(['admin_woocommerce_stores']);
    const err = await runWithTenant(
      { tenantId: TENANT_ID, slug: 'test', status: 'ACTIVE' },
      () => service.wooCommerceAuthorizeUrl('http://shop.example.com'),
    ).catch((e) => e);
    expect(err?.status).toBe(400);
  });

  it('refuses a tenant without the WooCommerce provider key (Shopify-only tenant cannot wc-auth Woo)', async () => {
    const { service } = makeService(['admin_shopify_stores']);
    const err = await runWithTenant(
      { tenantId: TENANT_ID, slug: 'test', status: 'ACTIVE' },
      () => service.wooCommerceAuthorizeUrl('https://shop.example.com'),
    ).catch((e) => e);
    expect(err?.status).toBe(403);
  });

  function wooStateToken(): string {
    return signOAuthState(
      {
        provider: 'woocommerce',
        tenantId: TENANT_ID,
        storeUrl: 'https://shop.example.com',
        name: 'Example Shop',
        nonce: 'nonce-woo-1',
        exp: Date.now() + OAUTH_STATE_TTL_MS,
      } as OAuthStatePayload,
      resolveOAuthStateSecret(),
    );
  }

  it('happy path: Woo posts keys → store created with them', async () => {
    const { service, stores } = makeService(['admin_woocommerce_stores']);
    const result = await service.handleWooCommerceCallback(wooStateToken(), {
      consumer_key: 'ck_test_key_123',
      consumer_secret: 'cs_test_secret_456',
      key_id: '7',
      user_id: TENANT_ID,
    });
    expect(result).toEqual({ storeId: 'store-oauth-1', storeName: 'Example Shop', reconnected: false });
    expect(stores.connect).toHaveBeenCalledWith({
      kind: 'WOOCOMMERCE',
      name: 'Example Shop',
      domain: 'shop.example.com',
      credentials: {
        baseUrl: 'https://shop.example.com',
        consumerKey: 'ck_test_key_123',
        consumerSecret: 'cs_test_secret_456',
      },
    });
  });

  it('bad state → 401 and no store created', async () => {
    const { service, stores } = makeService(['admin_woocommerce_stores']);
    const err = await service
      .handleWooCommerceCallback('forged-state', {
        consumer_key: 'ck_x',
        consumer_secret: 'cs_x',
      })
      .catch((e) => e);
    expect(err?.status).toBe(401);
    expect(stores.connect).not.toHaveBeenCalled();
  });

  it('missing keys in the Woo POST → 400', async () => {
    const { service, stores } = makeService(['admin_woocommerce_stores']);
    const err = await service
      .handleWooCommerceCallback(wooStateToken(), { key_id: '7' })
      .catch((e) => e);
    expect(err?.status).toBe(400);
    expect(stores.connect).not.toHaveBeenCalled();
  });

  it('return landing verifies state and reports approval', () => {
    const { service } = makeService(['admin_woocommerce_stores']);
    expect(service.verifyWooCommerceReturn(wooStateToken(), '1')).toEqual({
      storeName: 'Example Shop',
      storeUrl: 'https://shop.example.com',
      success: true,
    });
    expect(service.verifyWooCommerceReturn(wooStateToken(), '0').success).toBe(false);
    expect(() => service.verifyWooCommerceReturn('forged-state', '1')).toThrow(
      expect.objectContaining({ status: 401 }),
    );
  });
});

describe('resolveOAuthStateSecret — blank env must not sign (Stage 0 finding)', () => {
  it('empty OAUTH_STATE_SECRET falls through to APP_ENCRYPTION_KEY', () => {
    expect(
      resolveOAuthStateSecret({
        OAUTH_STATE_SECRET: '',
        APP_ENCRYPTION_KEY: 'app-key',
      }),
    ).toBe('app-key');
  });

  it('whitespace-only values fall through the whole chain', () => {
    expect(
      resolveOAuthStateSecret({
        OAUTH_STATE_SECRET: '  ',
        APP_ENCRYPTION_KEY: '',
        LICENSE_ENCRYPTION_KEY: 'license-key',
      }),
    ).toBe('license-key');
  });

  it('no secret configured throws instead of using a known default', () => {
    expect(() => resolveOAuthStateSecret({})).toThrow(
      'OAUTH_STATE_SECRET / APP_ENCRYPTION_KEY is not configured',
    );
    expect(() =>
      resolveOAuthStateSecret({ OAUTH_STATE_SECRET: '' }),
    ).toThrow('not configured');
  });

  it('state signed with an empty key does not verify against the real secret', () => {
    const payload = {
      provider: 'shopify' as const,
      tenantId: TENANT_ID,
      shop: SHOP,
      nonce: 'nonce-forged',
      exp: Date.now() + OAUTH_STATE_TTL_MS,
    };
    const forged = signOAuthState(payload, '');
    expect(verifyOAuthState(forged, 'app-key')).toBeNull();
  });
});
