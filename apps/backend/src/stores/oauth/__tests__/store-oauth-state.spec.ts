/**
 * One-click OAuth state tokens (Boss D5/D18) — pure sign/verify.
 *
 * - A correctly signed state verifies and round-trips its payload.
 * - Any tampering (tenant, shop, expiry, signature) fails closed.
 * - Expired states are rejected.
 */
import {
  OAUTH_STATE_TTL_MS,
  signOAuthState,
  verifyOAuthState,
  type OAuthStatePayload,
} from '../store-oauth-state';

const SECRET = 'test-oauth-state-secret-fake';

function shopifyState(over: Partial<OAuthStatePayload> = {}): OAuthStatePayload {
  return {
    provider: 'shopify',
    tenantId: 'tenant-oauth-1',
    shop: 'test-shop.myshopify.com',
    name: 'Test Shop',
    nonce: 'nonce-abc-123',
    exp: Date.now() + OAUTH_STATE_TTL_MS,
    ...over,
  };
}

describe('signOAuthState / verifyOAuthState', () => {
  it('round-trips a Shopify state payload', () => {
    const token = signOAuthState(shopifyState(), SECRET);
    const verified = verifyOAuthState(token, SECRET);
    expect(verified).toMatchObject({
      provider: 'shopify',
      tenantId: 'tenant-oauth-1',
      shop: 'test-shop.myshopify.com',
      name: 'Test Shop',
    });
  });

  it('round-trips a WooCommerce state payload', () => {
    const token = signOAuthState(
      {
        provider: 'woocommerce',
        tenantId: 'tenant-oauth-1',
        storeUrl: 'https://shop.example.com',
        nonce: 'nonce-woo-1',
        exp: Date.now() + OAUTH_STATE_TTL_MS,
      },
      SECRET,
    );
    const verified = verifyOAuthState(token, SECRET);
    expect(verified).toMatchObject({
      provider: 'woocommerce',
      storeUrl: 'https://shop.example.com',
    });
  });

  it('rejects a tampered tenant', () => {
    const token = signOAuthState(shopifyState(), SECRET);
    const [encoded, sig] = token.split('.');
    const tampered = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    tampered.tenantId = 'tenant-attacker';
    const forged = `${Buffer.from(JSON.stringify(tampered), 'utf8').toString('base64url')}.${sig}`;
    expect(verifyOAuthState(forged, SECRET)).toBeNull();
  });

  it('rejects a tampered shop', () => {
    const token = signOAuthState(shopifyState(), SECRET);
    const [encoded, sig] = token.split('.');
    const tampered = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    tampered.shop = 'evil.myshopify.com';
    const forged = `${Buffer.from(JSON.stringify(tampered), 'utf8').toString('base64url')}.${sig}`;
    expect(verifyOAuthState(forged, SECRET)).toBeNull();
  });

  it('rejects a wrong signing secret', () => {
    const token = signOAuthState(shopifyState(), SECRET);
    expect(verifyOAuthState(token, 'a-different-secret')).toBeNull();
  });

  it('rejects an expired state', () => {
    const token = signOAuthState(shopifyState({ exp: Date.now() - 1000 }), SECRET);
    expect(verifyOAuthState(token, SECRET)).toBeNull();
  });

  it('rejects garbage and missing tokens', () => {
    expect(verifyOAuthState(undefined, SECRET)).toBeNull();
    expect(verifyOAuthState('', SECRET)).toBeNull();
    expect(verifyOAuthState('not-a-state', SECRET)).toBeNull();
    expect(verifyOAuthState('a.b.c', SECRET)).toBeNull();
  });

  it('rejects a state missing its provider fields', () => {
    // Shopify state without a shop, Woo state without a store URL.
    const shopifyNoShop = signOAuthState(
      { provider: 'shopify', tenantId: 't1', nonce: 'n1', exp: Date.now() + 60000 } as OAuthStatePayload,
      SECRET,
    );
    expect(verifyOAuthState(shopifyNoShop, SECRET)).toBeNull();
    const wooNoUrl = signOAuthState(
      { provider: 'woocommerce', tenantId: 't1', nonce: 'n1', exp: Date.now() + 60000 } as OAuthStatePayload,
      SECRET,
    );
    expect(verifyOAuthState(wooNoUrl, SECRET)).toBeNull();
  });
});
