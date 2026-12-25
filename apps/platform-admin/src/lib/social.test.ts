import { describe, expect, it } from 'vitest';
import {
  SOCIAL_PROVIDERS,
  isSocialProviderId,
  socialProviderLabel,
  socialStartUrl,
  forgotPasswordUrl,
} from './social';

describe('socialStartUrl', () => {
  const ORIGIN = 'https://saas.staging.em.commercians.com';

  it('builds the central start URL with the console return-to', () => {
    expect(
      socialStartUrl(
        'google',
        'https://auth.staging.em.commercians.com',
        undefined,
        ORIGIN,
      ),
    ).toBe(
      'https://auth.staging.em.commercians.com/auth/social/start' +
        '?provider=google&rt=' +
        encodeURIComponent(`${ORIGIN}/login`),
    );
  });

  it('honours an explicit console redirect path', () => {
    expect(
      socialStartUrl(
        'github',
        'https://auth.em.commercians.com',
        '/settings/oauth',
        ORIGIN,
      ),
    ).toContain(`rt=${encodeURIComponent(`${ORIGIN}/settings/oauth`)}`);
  });

  it('falls back to /login for a non-path redirectTo', () => {
    expect(
      socialStartUrl(
        'facebook',
        'https://auth.staging.em.commercians.com',
        'https://evil.example/',
        ORIGIN,
      ),
    ).toContain(`rt=${encodeURIComponent(`${ORIGIN}/login`)}`);
  });
});

describe('isSocialProviderId', () => {
  it('accepts only the three wired providers', () => {
    for (const p of SOCIAL_PROVIDERS) {
      expect(isSocialProviderId(p.id)).toBe(true);
    }
    expect(isSocialProviderId('apple')).toBe(false);
    expect(isSocialProviderId('')).toBe(false);
    expect(isSocialProviderId(null)).toBe(false);
    expect(isSocialProviderId(42)).toBe(false);
  });
});

describe('socialProviderLabel', () => {
  it('returns the display label per provider', () => {
    expect(socialProviderLabel('google')).toBe('Google');
    expect(socialProviderLabel('github')).toBe('GitHub');
    expect(socialProviderLabel('facebook')).toBe('Facebook');
  });
});

describe('forgotPasswordUrl', () => {
  it('builds the central forgot-password URL', () => {
    expect(
      forgotPasswordUrl('https://auth.staging.em.commercians.com'),
    ).toBe('https://auth.staging.em.commercians.com/auth/forgot-password');
  });

  it('strips trailing slashes and falls back to same-origin path', () => {
    expect(forgotPasswordUrl('https://auth.example.com///')).toBe(
      'https://auth.example.com/auth/forgot-password',
    );
    expect(forgotPasswordUrl('')).toBe('/auth/forgot-password');
  });
});
