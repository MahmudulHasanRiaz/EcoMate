import {
  buildOAuthCallbackUrl,
  isOAuthProviderConfigured,
} from './oauth-settings';

describe('OAuth settings helpers', () => {
  it('builds the central callback URL per provider', () => {
    expect(
      buildOAuthCallbackUrl('auth.staging.em.commercians.com', 'google'),
    ).toBe(
      'https://auth.staging.em.commercians.com/api/better-auth/callback/google',
    );
    expect(
      buildOAuthCallbackUrl('auth.em.commercians.com', 'github'),
    ).toBe('https://auth.em.commercians.com/api/better-auth/callback/github');
    expect(
      buildOAuthCallbackUrl('auth.em.commercians.com', 'facebook'),
    ).toBe(
      'https://auth.em.commercians.com/api/better-auth/callback/facebook',
    );
  });

  it('a provider is configured only when enabled with both credentials', () => {
    expect(
      isOAuthProviderConfigured({
        enabled: true,
        clientId: 'id',
        clientSecret: 'secret',
      }),
    ).toBe(true);
    expect(
      isOAuthProviderConfigured({
        enabled: false,
        clientId: 'id',
        clientSecret: 'secret',
      }),
    ).toBe(false);
    expect(
      isOAuthProviderConfigured({
        enabled: true,
        clientId: null,
        clientSecret: 'secret',
      }),
    ).toBe(false);
    expect(
      isOAuthProviderConfigured({
        enabled: true,
        clientId: 'id',
        clientSecret: '  ',
      }),
    ).toBe(false);
  });
});
