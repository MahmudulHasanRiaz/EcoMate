import { resolveShopifyOAuthAppFrom } from '../shopify-oauth-app.client';

const ENV = {
  SHOPIFY_OAUTH_CLIENT_ID: 'env-id',
  SHOPIFY_OAUTH_CLIENT_SECRET: 'env-secret',
};

describe('resolveShopifyOAuthAppFrom', () => {
  it('uses the console config when a row is saved and enabled', () => {
    expect(
      resolveShopifyOAuthAppFrom(
        {
          stored: true,
          enabled: true,
          clientId: 'console-id',
          clientSecret: 'console-secret',
        },
        ENV,
      ),
    ).toEqual({ clientId: 'console-id', clientSecret: 'console-secret' });
  });

  it('falls back to env while no console row exists (migration)', () => {
    expect(
      resolveShopifyOAuthAppFrom(
        { stored: false, enabled: false, clientId: null, clientSecret: null },
        ENV,
      ),
    ).toEqual({ clientId: 'env-id', clientSecret: 'env-secret' });
    expect(resolveShopifyOAuthAppFrom(null, ENV)).toEqual({
      clientId: 'env-id',
      clientSecret: 'env-secret',
    });
  });

  it('a saved-but-disabled console row is authoritative (off, no env fallback)', () => {
    expect(() =>
      resolveShopifyOAuthAppFrom(
        {
          stored: true,
          enabled: false,
          clientId: 'console-id',
          clientSecret: 'console-secret',
        },
        ENV,
      ),
    ).toThrow(/not configured/);
  });

  it('fails closed when nothing is configured anywhere', () => {
    expect(() => resolveShopifyOAuthAppFrom(null, {})).toThrow(
      /not configured/,
    );
    expect(() =>
      resolveShopifyOAuthAppFrom(
        { stored: true, enabled: true, clientId: 'id', clientSecret: null },
        {},
      ),
    ).toThrow(/not configured/);
  });
});
