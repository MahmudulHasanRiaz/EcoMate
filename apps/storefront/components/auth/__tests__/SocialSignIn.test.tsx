import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { SocialSignIn } from '../SocialSignIn';
import { renderInto, click } from './test-utils';

// @/lib/ba-auth-errors is not in the partial mirror — mock it with the
// real shapes (same provider list, same central-redirect URL builder
// as the live module).
vi.mock('@/lib/ba-auth-errors', () => {
  const SOCIAL_PROVIDERS = [
    { id: 'google', label: 'Google' },
    { id: 'github', label: 'GitHub' },
    { id: 'facebook', label: 'Facebook' },
  ] as const;
  return {
    SOCIAL_PROVIDERS,
    DEFAULT_CENTRAL_AUTH_HOST: 'https://auth.em.commercians.com',
    normalizeSocialProviders: (value: unknown) =>
      Array.isArray(value)
        ? (['google', 'github', 'facebook'] as const).filter((id) =>
            (value as unknown[]).includes(id),
          )
        : [],
    normalizeCentralAuthHost: (value: unknown) =>
      typeof value === 'string' && value.startsWith('https://')
        ? value.replace(/\/+$/, '')
        : 'https://auth.em.commercians.com',
    socialStartUrl: (provider: string, centralAuthHost: string, redirectTo?: string) => {
      const target = redirectTo && redirectTo.startsWith('/') ? redirectTo : '/account';
      return `${centralAuthHost}/auth/social/start?provider=${provider}&rt=${encodeURIComponent(
        `${window.location.origin}${target}`,
      )}`;
    },
  };
});

const HOST = 'https://auth.staging.em.commercians.com';

describe('SocialSignIn', () => {
  it('zero configured providers → nothing at all, not even the divider', () => {
    const html = renderToString(
      <SocialSignIn providers={[]} centralAuthHost={HOST} />,
    );
    expect(html).toBe('');
  });

  it('one provider → one full-width "Login with Google" button', () => {
    const html = renderToString(
      <SocialSignIn providers={['google']} centralAuthHost={HOST} />,
    );
    expect(html).toContain('Login with Google');
    expect(html).toContain('grid-cols-1');
    expect(html).not.toContain('GitHub');
    expect(html).not.toContain('Facebook');
  });

  it('two providers → side by side, provider names only', () => {
    const html = renderToString(
      <SocialSignIn providers={['google', 'github']} centralAuthHost={HOST} />,
    );
    expect(html).toContain('grid-cols-2');
    expect(html).toContain('>Google<');
    expect(html).toContain('>GitHub<');
    expect(html).not.toContain('Login with');
  });

  it('three providers → three side by side', () => {
    const html = renderToString(
      <SocialSignIn
        providers={['google', 'github', 'facebook']}
        centralAuthHost={HOST}
      />,
    );
    expect(html).toContain('grid-cols-3');
    expect(html).toContain('>Facebook<');
  });

  it('sign-up mode → single button says "Sign up with Google"', () => {
    const html = renderToString(
      <SocialSignIn providers={['google']} centralAuthHost={HOST} mode="sign-up" />,
    );
    expect(html).toContain('Sign up with Google');
  });

  it('the "or" divider renders with the row (between social and the form)', () => {
    const html = renderToString(
      <SocialSignIn providers={['google']} centralAuthHost={HOST} />,
    );
    expect(html).toContain('>or<');
  });

  it('click navigates top-level to the central start URL and shows the EcoMate pending mark', () => {
    const onNavigate = vi.fn();
    const { container, unmount } = renderInto(
      <SocialSignIn
        providers={['google', 'github']}
        centralAuthHost={HOST}
        onNavigate={onNavigate}
      />,
    );
    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons).toHaveLength(2);
    click(buttons[0]);
    expect(onNavigate).toHaveBeenCalledTimes(1);
    const url = onNavigate.mock.calls[0][0] as string;
    expect(url).toContain(
      'https://auth.staging.em.commercians.com/auth/social/start?provider=google',
    );
    expect(url).toContain(encodeURIComponent(`${window.location.origin}/account`));
    // Pending: the clicked button shows the EcoMate loader (role=status),
    // never a lucide loader icon; the other button is disabled.
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    expect(container.innerHTML).not.toContain('lucide-loader');
    expect(buttons[1].disabled).toBe(true);
    unmount();
  });
});
