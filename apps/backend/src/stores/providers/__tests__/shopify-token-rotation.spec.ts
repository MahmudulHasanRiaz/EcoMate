/**
 * Shopify rotated-token persistence (roadmap 2026-12-05) — provider-level
 * vectors.
 *
 * - The refresh_token grant invokes the credential writer with the
 *   ROTATED pair (new access token + new refresh token + expiry) and
 *   the following Admin API call serves the fresh bearer.
 * - A writer failure never fails the customer call (the in-memory cache
 *   carries the fresh pair) — it is logged, not thrown.
 * - RESTART SURVIVAL: a fresh provider built from the persisted pair
 *   (what `loadSecrets` decrypts after a restart) recovers from a 401 by
 *   force-refreshing with the ROTATED refresh token — never the
 *   original one the rotated pair superseded.
 * - No writer wired (contract suites, pre-roadmap behaviour): rotation
 *   still works in-memory.
 */
import { ShopifyProvider } from '../shopify.provider';
import {
  MockFetch,
  buildStoreUnit,
  jsonResponse,
} from './fixtures';

const SHOP = 'rotation-test.myshopify.com';
const TOKEN_URL = `https://${SHOP}/admin/oauth/access_token`;
const GRAPHQL_URL = `https://${SHOP}/admin/api/2026-10/graphql.json`;

function expiringStore() {
  return buildStoreUnit('SHOPIFY', {
    id: 'store-rot-1',
    settings: {},
    secrets: {
      shop: SHOP,
      clientId: 'client-id',
      clientSecret: 'client-secret',
      webhookSecret: 'wh-secret',
      oauthAccessToken: 'stale-access-token',
      oauthRefreshToken: 'original-refresh-token',
      // Already past the early-refresh window → the next call refreshes.
      oauthAccessTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    },
  });
}

function shopGraphqlOk(mock: MockFetch): void {
  mock.onPrefix(GRAPHQL_URL, () =>
    jsonResponse(200, {
      data: { shop: { name: 'Rotation Test', myshopifyDomain: SHOP } },
    }),
  );
}

function tokenEndpointReturning(
  mock: MockFetch,
  payload: { accessToken: string; refreshToken?: string; expiresIn?: number },
): void {
  mock.onPrefix(TOKEN_URL, () =>
    jsonResponse(200, {
      access_token: payload.accessToken,
      ...(payload.refreshToken
        ? { refresh_token: payload.refreshToken }
        : {}),
      expires_in: payload.expiresIn ?? 3600,
    }),
  );
}

function tokenEndpointBodies(mock: MockFetch): URLSearchParams[] {
  return mock.calls
    .filter((c) => c.url.startsWith(TOKEN_URL))
    .map((c) => new URLSearchParams(String(c.init?.body ?? '')));
}

describe('Shopify rotated-token persistence', () => {
  it('refresh invokes the credential writer with the rotated pair and serves the fresh bearer', async () => {
    const mock = new MockFetch();
    tokenEndpointReturning(mock, {
      accessToken: 'rotated-access',
      refreshToken: 'rotated-refresh',
      expiresIn: 3600,
    });
    shopGraphqlOk(mock);
    const shopify = new ShopifyProvider(mock.fetch);
    const written: Array<{ storeId: string; rotated: Record<string, string> }> = [];
    shopify.setCredentialWriter(async (store, rotated) => {
      written.push({ storeId: store.id, rotated: { ...rotated } });
    });

    const identity = await shopify.fetchShopIdentity(expiringStore());
    expect(identity.name).toBe('Rotation Test');

    expect(written).toHaveLength(1);
    expect(written[0].storeId).toBe('store-rot-1');
    expect(written[0].rotated.oauthAccessToken).toBe('rotated-access');
    expect(written[0].rotated.oauthRefreshToken).toBe('rotated-refresh');
    expect(Number.isFinite(Date.parse(written[0].rotated.oauthAccessTokenExpiresAt))).toBe(true);

    // The Admin API call after the refresh carried the fresh bearer.
    const graphqlCall = mock.calls.find((c) => c.url.startsWith(GRAPHQL_URL));
    const authHeader = (graphqlCall?.init?.headers as Record<string, string>)?.['X-Shopify-Access-Token'];
    expect(authHeader).toBe('rotated-access');

    // The rotated pair is cached — a second identity call does not
    // re-hit the token endpoint.
    await shopify.fetchShopIdentity(expiringStore());
    expect(tokenEndpointBodies(mock)).toHaveLength(1);
  });

  it('a writer failure never fails the customer call (logged, in-memory pair stands)', async () => {
    const mock = new MockFetch();
    tokenEndpointReturning(mock, {
      accessToken: 'rotated-access',
      refreshToken: 'rotated-refresh',
    });
    shopGraphqlOk(mock);
    const shopify = new ShopifyProvider(mock.fetch);
    shopify.setCredentialWriter(async () => {
      throw new Error('db down');
    });

    const identity = await shopify.fetchShopIdentity(expiringStore());
    expect(identity.myshopifyDomain).toBe(SHOP);
  });

  it('RESTART SURVIVAL: a fresh provider from the persisted pair force-refreshes with the ROTATED refresh token', async () => {
    // Process 1: refresh + persist via the writer.
    const firstProcess = new MockFetch();
    tokenEndpointReturning(firstProcess, {
      accessToken: 'rotated-access',
      refreshToken: 'rotated-refresh',
    });
    shopGraphqlOk(firstProcess);
    const firstProvider = new ShopifyProvider(firstProcess.fetch);
    let persisted: Record<string, string> | null = null;
    firstProvider.setCredentialWriter(async (_store, rotated) => {
      persisted = { ...rotated };
    });
    await firstProvider.fetchShopIdentity(expiringStore());
    expect(persisted).not.toBeNull();

    // Process 2 ("after restart"): a fresh provider whose secrets are
    // whatever the DB decrypts — the PERSISTED pair, not the original.
    const mock = new MockFetch();
    tokenEndpointReturning(mock, {
      accessToken: 'second-access',
      refreshToken: 'second-refresh',
    });
    // Shopify rejects the (stale to the simulator) bearer once, the
    // provider force-refreshes, then the retry succeeds.
    let graphqlCalls = 0;
    mock.onPrefix(GRAPHQL_URL, () => {
      graphqlCalls += 1;
      if (graphqlCalls === 1) return jsonResponse(401, { errors: 'Unauthorized' });
      return jsonResponse(200, {
        data: { shop: { name: 'Rotation Test', myshopifyDomain: SHOP } },
      });
    });
    const restarted = new ShopifyProvider(mock.fetch);
    const store = expiringStore();
    (store.secrets as Record<string, unknown>).oauthAccessToken =
      persisted!.oauthAccessToken;
    (store.secrets as Record<string, unknown>).oauthRefreshToken =
      persisted!.oauthRefreshToken;
    (store.secrets as Record<string, unknown>).oauthAccessTokenExpiresAt =
      persisted!.oauthAccessTokenExpiresAt;

    const identity = await restarted.fetchShopIdentity(store);
    expect(identity.name).toBe('Rotation Test');

    // THE assertion: the force-refresh presented the ROTATED refresh
    // token from the persisted pair — never the superseded original.
    const bodies = tokenEndpointBodies(mock);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].get('refresh_token')).toBe('rotated-refresh');
    expect(bodies[0].get('refresh_token')).not.toBe('original-refresh-token');
    // And the retried Admin API call served the new bearer.
    const retryCall = mock.calls.filter((c) => c.url.startsWith(GRAPHQL_URL))[1];
    const retryAuth = (retryCall?.init?.headers as Record<string, string>)?.['X-Shopify-Access-Token'];
    expect(retryAuth).toBe('second-access');
  });

  it('no writer wired: rotation still works in-memory (back-compat)', async () => {
    const mock = new MockFetch();
    tokenEndpointReturning(mock, {
      accessToken: 'rotated-access',
      refreshToken: 'rotated-refresh',
    });
    shopGraphqlOk(mock);
    const shopify = new ShopifyProvider(mock.fetch);

    const identity = await shopify.fetchShopIdentity(expiringStore());
    expect(identity.myshopifyDomain).toBe(SHOP);
    const graphqlCall = mock.calls.find((c) => c.url.startsWith(GRAPHQL_URL));
    const authHeader = (graphqlCall?.init?.headers as Record<string, string>)?.['X-Shopify-Access-Token'];
    expect(authHeader).toBe('rotated-access');
  });
});
