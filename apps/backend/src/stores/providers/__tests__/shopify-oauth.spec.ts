/**
 * Shopify one-click OAuth (Boss D5) — provider-level vectors.
 *
 * - `exchangeAuthorizationCode` posts ONLY client_id + client_secret +
 *   code + expiring=1 (Shopify takes no grant_type/redirect_uri on
 *   this exchange).
 * - An `invalid_grant` exchange is PERMANENT (stale/replayed code).
 * - A store holding `oauthAccessToken` serves it directly: the
 *   client-credentials token endpoint is NEVER called for it, and the
 *   token is used as the bearer on Admin API calls (proven here via
 *   the GraphQL shop identity query).
 * - `fetchShopIdentity` proves the fresh token via GraphQL
 *   (`{ shop { name myshopifyDomain } }`) and returns the canonical
 *   shop identity.
 * - The manual Client Credentials flow is untouched (see
 *   shopify-client-credentials.spec.ts).
 */
import {
  ProviderError,
  ProviderErrorCategory,
} from '../../../marketing/ad-provider.adapter';
import { ShopifyProvider } from '../shopify.provider';
import {
  MockFetch,
  buildStoreUnit,
  jsonResponse,
  mockShopifyTokenEndpoint,
} from './fixtures';

const SHOP = 'test-shop.myshopify.com';
const TOKEN_URL = `https://${SHOP}/admin/oauth/access_token`;
const GRAPHQL_URL = `https://${SHOP}/admin/api/2026-10/graphql.json`;
const OAUTH_TOKEN = 'shpoauth_offline_token_abc';

function oauthStore() {
  return {
    id: 'store-oauth-1',
    kind: 'SHOPIFY',
    settings: {},
    secrets: { shop: SHOP, oauthAccessToken: OAUTH_TOKEN },
  } as any;
}

describe('Shopify authorization-code exchange (D5)', () => {
  it('posts ONLY client_id + client_secret + code + expiring=1, returns the offline token', async () => {
    const mock = new MockFetch();
    mockShopifyTokenEndpoint(mock, { accessToken: OAUTH_TOKEN });
    const shopify = new ShopifyProvider(mock.fetch);
    const result = await shopify.exchangeAuthorizationCode(
      { shop: SHOP, clientId: 'test-client-id-fake', clientSecret: 'test-client-secret-fake' },
      'oauth-code-123',
      'https://api.staging.example.com/api/stores/oauth/shopify/callback',
    );
    expect(result.accessToken).toBe(OAUTH_TOKEN);
    const calls = mock.calls.filter((c) => c.url === TOKEN_URL);
    expect(calls).toHaveLength(1);
    const params = new URLSearchParams(String(calls[0]!.init?.body ?? ''));
    expect([...params.keys()].sort()).toEqual([
      'client_id',
      'client_secret',
      'code',
      'expiring',
    ]);
    expect(params.get('expiring')).toBe('1');
    expect(params.get('code')).toBe('oauth-code-123');
    expect(params.get('client_id')).toBe('test-client-id-fake');
    expect(params.get('client_secret')).toBe('test-client-secret-fake');
  });

  it('invalid_grant is PERMANENT (stale/replayed code — never retried)', async () => {
    const mock = new MockFetch();
    mock.onPrefix(TOKEN_URL, () =>
      jsonResponse(400, { error: 'invalid_grant', error_description: 'code expired' }),
    );
    const shopify = new ShopifyProvider(mock.fetch);
    const err = await shopify
      .exchangeAuthorizationCode(
        { shop: SHOP, clientId: 'cid', clientSecret: 'csec' },
        'stale-code',
        'https://api.staging.example.com/api/stores/oauth/shopify/callback',
      )
      .catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.category).toBe(ProviderErrorCategory.INVALID_REQUEST);
    expect(String(err.message)).toContain('invalid_grant');
  });

  it('a 500 from the token endpoint is TEMPORARY (retryable)', async () => {
    const mock = new MockFetch();
    mock.onPrefix(TOKEN_URL, () => jsonResponse(500, { error: 'server_error' }));
    const shopify = new ShopifyProvider(mock.fetch);
    const err = await shopify
      .exchangeAuthorizationCode(
        { shop: SHOP, clientId: 'cid', clientSecret: 'csec' },
        'code-1',
        'https://api.staging.example.com/api/stores/oauth/shopify/callback',
      )
      .catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.category).toBe(ProviderErrorCategory.TEMPORARY_FAILURE);
  });
});

describe('Shopify OAuth token use (D5)', () => {
  it('fetchShopIdentity proves the token via GraphQL without touching the token endpoint', async () => {
    const mock = new MockFetch();
    mockShopifyTokenEndpoint(mock);
    mock.onPrefix(GRAPHQL_URL, () =>
      jsonResponse(200, {
        data: { shop: { name: 'Test Shop', myshopifyDomain: SHOP } },
      }),
    );
    const shopify = new ShopifyProvider(mock.fetch);
    const identity = await shopify.fetchShopIdentity(oauthStore());
    expect(identity).toEqual({ name: 'Test Shop', myshopifyDomain: SHOP });
    // The stored offline token is the bearer — no client-credentials
    // exchange is ever attempted for an OAuth store.
    expect(mock.calls.filter((c) => c.url === TOKEN_URL)).toHaveLength(0);
    const gql = mock.calls.filter((c) => c.url === GRAPHQL_URL);
    expect(gql).toHaveLength(1);
    expect(gql[0]!.init?.headers).toMatchObject({ 'X-Shopify-Access-Token': OAUTH_TOKEN });
    const body = JSON.parse(String(gql[0]!.init?.body ?? '{}'));
    expect(body.query).toContain('shop');
    expect(body.query).toContain('myshopifyDomain');
  });

  it('fetchShopIdentity throws when the token cannot read the shop', async () => {
    const mock = new MockFetch();
    mock.onPrefix(GRAPHQL_URL, () => jsonResponse(200, { data: { shop: null } }));
    const shopify = new ShopifyProvider(mock.fetch);
    const err = await shopify.fetchShopIdentity(oauthStore()).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
  });

  it('an OAuth store needs no per-store client credentials (ctxOf accepts oauth-only secrets)', async () => {
    // buildStoreUnit('SHOPIFY') carries clientId/clientSecret; strip
    // them — the OAuth store must still authenticate via its token.
    const mock = new MockFetch();
    mockShopifyTokenEndpoint(mock);
    mock.onPrefix(GRAPHQL_URL, () =>
      jsonResponse(200, {
        data: { shop: { name: 'No Creds Shop', myshopifyDomain: SHOP } },
      }),
    );
    const shopify = new ShopifyProvider(mock.fetch);
    const store = buildStoreUnit('SHOPIFY');
    (store as any).secrets = { shop: SHOP, oauthAccessToken: OAUTH_TOKEN };
    const identity = await shopify.fetchShopIdentity(store as any);
    expect(identity.name).toBe('No Creds Shop');
    expect(mock.calls.filter((c) => c.url === TOKEN_URL)).toHaveLength(0);
  });
});
