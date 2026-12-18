import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';

describe('landing redirects', () => {
  it('sends the guessed /sign-up URL to the real /signup route', async () => {
    const redirects = await nextConfig.redirects?.();
    expect(redirects).toContainEqual({
      source: '/sign-up',
      destination: '/signup',
      permanent: true,
    });
  });
});
