/**
 * Platform OAuth provider settings — the console-configured replacement
 * for the auth-service env vars (AUTH_GOOGLE_ID/SECRET,
 * AUTH_GITHUB_ID/SECRET, AUTH_FACEBOOK_ID/SECRET).
 *
 * Model: ONE platform-shared OAuth config, configured from the console
 * (like the platform SMTP transport and the SMS gateway). The stored
 * row is the `oauth` PlatformSetting; each provider's clientSecret is
 * encrypted at rest (AES-256-GCM, same as the SMTP password and the SMS
 * gateway apiKey — see SettingsService.store()).
 *
 * Precedence (decided with the loader, src/oauth-settings-loader.ts in
 * auth-service): env vars win when set, else the stored setting. The
 * `enabled` toggle is the master switch per provider — a disabled
 * provider stays off even when env credentials exist.
 *
 * The redirect URI is NOT configurable: Better Auth builds the callback
 * as `<auth-host>/api/better-auth/callback/<provider>` (central-redirect
 * plan §4), so the console shows the exact URI that must be registered
 * in the provider's app (Google Cloud Console / GitHub App settings /
 * Facebook App settings) for this environment.
 */

export type OAuthProviderId = 'google' | 'github' | 'facebook';

export const OAUTH_PROVIDERS: readonly OAuthProviderId[] = [
  'google',
  'github',
  'facebook',
];

/** One provider's stored config (secrets encrypted at rest). */
export interface OAuthProviderSettings {
  enabled: boolean;
  clientId: string | null;
  clientSecret: string | null;
}

/** Stored `oauth` PlatformSetting (secrets encrypted at rest). */
export type OAuthSettings = Record<OAuthProviderId, OAuthProviderSettings>;

/** Public view of one provider (what GET /settings returns). */
export interface OAuthProviderPublic {
  enabled: boolean;
  hasClientId: boolean;
  hasClientSecret: boolean;
  /** Stored row alone is usable (env overrides are layered by the
   * auth-service loader). */
  configured: boolean;
  /**
   * True when AUTH_<PROVIDER>_ID + _SECRET are both set in the
   * environment: the auth-service loader then prefers the env pair
   * over the stored credentials, so the console badges it instead of
   * letting an operator edit values that have no effect. Presence
   * only — secret values never leave the server.
   */
  envOverride: boolean;
}

/** Public view of the OAuth config (what GET /settings returns). */
export interface OAuthSettingsPublic {
  providers: Record<OAuthProviderId, OAuthProviderPublic>;
  /**
   * The exact redirect URI to register in each provider's app for this
   * environment. Empty string when the platform-api cannot derive the
   * central auth host (DomainConfigService unavailable, tests only).
   */
  redirectUris: Record<OAuthProviderId, string>;
}

export const DEFAULT_OAUTH_SETTINGS: OAuthSettings = {
  google: { enabled: false, clientId: null, clientSecret: null },
  github: { enabled: false, clientId: null, clientSecret: null },
  facebook: { enabled: false, clientId: null, clientSecret: null },
};

/**
 * The central OAuth callback URI for one provider (central-redirect
 * plan §4: the ONLY redirect URI per provider).
 * `authHost` is `auth.<app-domain>` (e.g. auth.staging.em.commercians.com).
 */
export function buildOAuthCallbackUrl(
  authHost: string,
  provider: OAuthProviderId,
): string {
  return `https://${authHost}/api/better-auth/callback/${provider}`;
}

/** Whether a STORED provider row alone is usable. */
export function isOAuthProviderConfigured(
  provider: OAuthProviderSettings,
): boolean {
  return Boolean(
    provider.enabled &&
      provider.clientId?.trim() &&
      provider.clientSecret?.trim(),
  );
}
