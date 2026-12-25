/**
 * Console social sign-in (central-redirect OAuth — the same pattern as
 * the tenant admin login, ported to the console's plain setup).
 *
 * The login NEVER calls `authClient.signIn.social` on the console host
 * — the provider callback must be the CENTRAL host (one exact redirect
 * URI per provider, no wildcards, no per-tenant registration). The
 * button navigates top-level to the central start page
 * (`GET /auth/social/start` on `centralAuthHost`, from the public
 * `GET /public/oauth-providers` endpoint), which fetches
 * sign-in/social same-origin and sends the browser to the provider.
 * The provider returns to the central callback, and the central host
 * hands the session back to THIS console via the one-time handoff
 * (the console host is an allowlisted handoff return-to in the auth
 * service — a tenant-registry lookup could never resolve it).
 *
 * `redirectTo` is the console path to land on after sign-in (default
 * '/login'): a failed flow lands back on the login page with
 * ?error=social_failed, and a successful flow lands there with a live
 * session (the login page redirects in).
 */

/** Social providers wired to the central service. */
export const SOCIAL_PROVIDERS = [
  { id: 'google', label: 'Google' },
  { id: 'github', label: 'GitHub' },
  { id: 'facebook', label: 'Facebook' },
] as const;

export type SocialProviderId = (typeof SOCIAL_PROVIDERS)[number]['id'];

/** Narrow an unknown provider id from the public endpoint. */
export function isSocialProviderId(
  value: unknown,
): value is SocialProviderId {
  return (
    typeof value === 'string' &&
    SOCIAL_PROVIDERS.some((p) => p.id === value)
  );
}

/** The label for a provider id (unknown ids render as themselves). */
export function socialProviderLabel(provider: SocialProviderId): string {
  return (
    SOCIAL_PROVIDERS.find((p) => p.id === provider)?.label ?? provider
  );
}

/**
 * Central-redirect OAuth: the URL a social button navigates to.
 * `centralAuthHost` comes from `GET /public/oauth-providers` — never
 * a hardcoded host, so staging and production each use their own.
 * `origin` defaults to the browser's origin; tests pass it explicitly
 * (vitest runs in node, where `window` does not exist).
 */
export function socialStartUrl(
  provider: SocialProviderId,
  centralAuthHost: string,
  redirectTo = '/login',
  origin: string =
    typeof window !== 'undefined' ? window.location.origin : '',
): string {
  const target =
    redirectTo && redirectTo.startsWith('/') ? redirectTo : '/login';
  const returnTo = `${origin}${target}`;
  return `${centralAuthHost}/auth/social/start?provider=${provider}&rt=${encodeURIComponent(returnTo)}`;
}

/**
 * Central forgot-password page URL. The reset flow lives on the
 * central auth host (`GET /auth/forgot-password`); when the host is
 * not known yet (public endpoint not loaded/failed), fall back to the
 * same path on the current origin so the link is never missing.
 */
export function forgotPasswordUrl(centralAuthHost: string): string {
  const host = centralAuthHost.replace(/\/+$/, '');
  return `${host}/auth/forgot-password`;
}
