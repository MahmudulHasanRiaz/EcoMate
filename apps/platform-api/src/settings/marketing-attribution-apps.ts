/**
 * Marketing Attribution platform apps — the console-configured shared
 * OAuth apps tenants connect their Meta / Google / TikTok ad accounts
 * through (ad spend + revenue attribution).
 *
 * Model: ONE platform-shared app per provider, configured from the
 * console (like the Shopify OAuth app, the Unified Inbox channel apps,
 * the platform OAuth providers, SMTP and the SMS gateway). Each
 * provider is INDEPENDENTLY enable/disable-able: enabling one never
 * requires or implies another, and a disabled or incomplete provider
 * is honestly unavailable tenant-side (the tenant UI hides it — see
 * the backend contract in the slice REPORT.md). Tenants never see or
 * enter these credentials — they only click "Connect" and approve on
 * the provider.
 *
 * These are deliberately SEPARATE apps from the Unified Inbox channel
 * apps (`inbox_channel_apps`): ad-account access (Meta `ads_read`,
 * Google Ads, TikTok Marketing API) is a different permission set and
 * a different provider app review from messaging, so the credentials,
 * scopes and reviews must not be conflated. Boss may register the same
 * provider app id here as in Inbox channels if he chooses — the fields
 * are independent either way.
 *
 * The stored row is the `marketing_attribution_apps` PlatformSetting;
 * the secrets (meta.appSecret, google.clientSecret,
 * google.developerToken, tiktok.appSecret) are encrypted at rest
 * (AES-256-GCM, same as the inbox channel-app secrets — see
 * SettingsService.store()). Secrets are never returned by a console
 * read, never logged and never put in audit records: the console only
 * ever sees the masked public view (GET /settings/marketing-
 * attribution-apps, has* flags only).
 *
 * The tenant backend reads the full config through
 * GET /internal/settings/marketing-attribution-apps (service-token
 * guarded, InternalServiceGuard). `stored: false` means no console
 * row exists yet — every provider is unavailable; there is no env
 * fallback for these credentials (console-only, like Inbox channels).
 *
 * Google: the Ads API requires, per request, an OAuth access token
 * (from the tenant's grant against this client) AND the platform
 * developer token, so `developerToken` is required for Google to count
 * as configured. `loginCustomerId` is the optional manager (MCC)
 * account id sent as the `login-customer-id` header when the tenant's
 * ad account is accessed through the platform's manager account; it
 * is an account identifier, so it is masked like the ids.
 *
 * Campaign management needs WRITE scopes, not read-only reporting:
 * Meta `ads_management` + `ads_read` (the scopes the tenant connect
 * flow requests), Google
 * `https://www.googleapis.com/auth/adwords` (one scope covers
 * reporting and mutate; developer-token access level gates production
 * volume), TikTok Marketing API campaign create/edit permissions.
 * Write scopes mean stricter provider app review on all three — a
 * read-only approval is not sufficient for launch.
 *
 * Redirect URIs are NOT configurable: the tenant backend owns the
 * OAuth callbacks at `<PUBLIC_API_BASE_URL>/api/marketing-attribution/
 * oauth/<provider>/callback` (same convention as the inbox callbacks
 * `/api/inbox/oauth/<channel>/callback`), so the console shows the
 * exact URI Boss must register in each provider console.
 */

export const MARKETING_ATTRIBUTION_APPS_SETTING_KEY =
  'marketing_attribution_apps';

export type MarketingAttributionProviderId = 'meta' | 'google' | 'tiktok';

export const MARKETING_ATTRIBUTION_PROVIDERS: readonly MarketingAttributionProviderId[] =
  ['meta', 'google', 'tiktok'];

/** Stored Meta app config (secret encrypted at rest). */
export interface MarketingMetaApp {
  enabled: boolean;
  appId: string | null;
  appSecret: string | null;
}

/** Stored Google app config (secrets encrypted at rest). */
export interface MarketingGoogleApp {
  enabled: boolean;
  clientId: string | null;
  clientSecret: string | null;
  /** Google Ads API developer token (secret — encrypted at rest). */
  developerToken: string | null;
  /** Optional manager (MCC) account id for `login-customer-id`. */
  loginCustomerId: string | null;
}

/** Stored TikTok Marketing API app config (secret encrypted). */
export interface MarketingTikTokApp {
  enabled: boolean;
  /** TikTok Marketing API app_id. */
  appId: string | null;
  /** TikTok Marketing API secret. */
  appSecret: string | null;
}

/** Stored `marketing_attribution_apps` PlatformSetting (secrets encrypted). */
export interface MarketingAttributionAppsSettings {
  meta: MarketingMetaApp;
  google: MarketingGoogleApp;
  tiktok: MarketingTikTokApp;
}

export interface MarketingAttributionReadiness {
  configured: boolean;
  /** Human-readable missing/invalid items; empty when configured. */
  missing: string[];
}

/** Public Meta view (what GET /settings returns — never the secret). */
export interface MarketingMetaAppPublic {
  enabled: boolean;
  hasAppId: boolean;
  hasAppSecret: boolean;
  /** Stored row alone is usable (enabled + every required field set). */
  configured: boolean;
  missing: string[];
}

/** Public Google view. */
export interface MarketingGoogleAppPublic {
  enabled: boolean;
  hasClientId: boolean;
  hasClientSecret: boolean;
  hasDeveloperToken: boolean;
  hasLoginCustomerId: boolean;
  configured: boolean;
  missing: string[];
}

/** Public TikTok view. */
export interface MarketingTikTokAppPublic {
  enabled: boolean;
  hasAppId: boolean;
  hasAppSecret: boolean;
  configured: boolean;
  missing: string[];
}

export interface MarketingAttributionAppsUrls {
  publicApiBaseUrlConfigured: boolean;
  /** Exact redirect URI to register in each provider console. */
  oauthCallbacks: Record<MarketingAttributionProviderId, string>;
}

/** Public view of the attribution apps (what GET /settings returns). */
export interface MarketingAttributionAppsSettingsPublic {
  meta: MarketingMetaAppPublic;
  google: MarketingGoogleAppPublic;
  tiktok: MarketingTikTokAppPublic;
  urls: MarketingAttributionAppsUrls;
}

export const DEFAULT_MARKETING_ATTRIBUTION_APPS_SETTINGS: MarketingAttributionAppsSettings =
  {
    meta: { enabled: false, appId: null, appSecret: null },
    google: {
      enabled: false,
      clientId: null,
      clientSecret: null,
      developerToken: null,
      loginCustomerId: null,
    },
    tiktok: { enabled: false, appId: null, appSecret: null },
  };

/**
 * Secret fields per provider, encrypted at rest by SettingsService.
 * Single source of truth for store()/read-decrypt so a new secret
 * field cannot be added to the shape and silently stored plaintext.
 */
export const MARKETING_ATTRIBUTION_SECRET_FIELDS: readonly (readonly [
  MarketingAttributionProviderId,
  string,
])[] = [
  ['meta', 'appSecret'],
  ['google', 'clientSecret'],
  ['google', 'developerToken'],
  ['tiktok', 'appSecret'],
];

function present(value: string | null | undefined): boolean {
  return Boolean(value?.trim());
}

function isHttpsUrl(value: string | null | undefined): boolean {
  if (!value?.trim()) return false;
  try {
    return new URL(value.trim()).protocol === 'https:';
  } catch {
    return false;
  }
}

/** Google Ads customer ids are 10 digits, often written 123-456-7890. */
export function isValidLoginCustomerId(
  value: string | null | undefined,
): boolean {
  if (!value?.trim()) return false;
  return /^\d{3}-?\d{3}-?\d{4}$/.test(value.trim());
}

function metaMissing(app: MarketingMetaApp): string[] {
  const missing: string[] = [];
  if (!app.enabled) missing.push('Meta enabled');
  if (!present(app.appId)) missing.push('Meta app ID');
  if (!present(app.appSecret)) missing.push('Meta app secret');
  return missing;
}

function googleMissing(app: MarketingGoogleApp): string[] {
  const missing: string[] = [];
  if (!app.enabled) missing.push('Google enabled');
  if (!present(app.clientId)) missing.push('Google client ID');
  if (!present(app.clientSecret)) missing.push('Google client secret');
  if (!present(app.developerToken))
    missing.push('Google Ads developer token');
  if (present(app.loginCustomerId) && !isValidLoginCustomerId(app.loginCustomerId))
    missing.push('Google login customer ID (123-456-7890)');
  return missing;
}

function tiktokMissing(app: MarketingTikTokApp): string[] {
  const missing: string[] = [];
  if (!app.enabled) missing.push('TikTok enabled');
  if (!present(app.appId)) missing.push('TikTok app ID');
  if (!present(app.appSecret)) missing.push('TikTok app secret');
  return missing;
}

/** Per-provider readiness; providers are independent of each other. */
export function marketingAttributionReadiness(
  settings: MarketingAttributionAppsSettings,
): Record<MarketingAttributionProviderId, MarketingAttributionReadiness> {
  const ready = (missing: string[]): MarketingAttributionReadiness => ({
    configured: missing.length === 0,
    missing,
  });
  return {
    meta: ready(metaMissing(settings.meta)),
    google: ready(googleMissing(settings.google)),
    tiktok: ready(tiktokMissing(settings.tiktok)),
  };
}

export function marketingAttributionAppsUrls(
  publicApiBaseUrl: string | undefined = process.env.PUBLIC_API_BASE_URL,
): MarketingAttributionAppsUrls {
  const raw = publicApiBaseUrl?.trim().replace(/\/+$/, '') ?? '';
  const base = isHttpsUrl(raw) ? raw : '';
  const join = (path: string) => (base ? `${base}${path}` : path);
  return {
    publicApiBaseUrlConfigured: Boolean(base),
    oauthCallbacks: {
      meta: join('/api/marketing-attribution/oauth/meta/callback'),
      google: join('/api/marketing-attribution/oauth/google/callback'),
      tiktok: join('/api/marketing-attribution/oauth/tiktok/callback'),
    },
  };
}

/**
 * Save validation for the merged config. Drafts may be incomplete
 * while a provider is disabled; an ENABLED provider must be complete
 * and well-formed (per provider — one provider's incompleteness never
 * blocks saving another). Returns an error message, or null.
 */
export function validateMarketingAttributionApps(
  settings: MarketingAttributionAppsSettings,
): string | null {
  const { meta, google, tiktok } = settings;
  if (
    present(google.loginCustomerId) &&
    !isValidLoginCustomerId(google.loginCustomerId)
  )
    return 'google loginCustomerId must look like 123-456-7890';
  for (const [label, value] of [
    ['meta appSecret', meta.appSecret],
    ['google clientSecret', google.clientSecret],
    ['google developerToken', google.developerToken],
    ['tiktok appSecret', tiktok.appSecret],
  ] as const) {
    if (present(value) && value!.trim().length < 8)
      return `${label} must be at least 8 characters`;
  }
  const readiness = marketingAttributionReadiness(settings);
  for (const provider of MARKETING_ATTRIBUTION_PROVIDERS) {
    if (settings[provider].enabled && !readiness[provider].configured)
      return `${provider} is enabled but incomplete: ${readiness[provider].missing.join(', ')}`;
  }
  return null;
}

/** Whether the STORED Meta row alone is usable. */
export function isMarketingMetaConfigured(app: MarketingMetaApp): boolean {
  return metaMissing(app).length === 0;
}

/** Whether the STORED Google row alone is usable. */
export function isMarketingGoogleConfigured(
  app: MarketingGoogleApp,
): boolean {
  return googleMissing(app).length === 0;
}

/** Whether the STORED TikTok row alone is usable. */
export function isMarketingTikTokConfigured(
  app: MarketingTikTokApp,
): boolean {
  return tiktokMissing(app).length === 0;
}

/** Masked public view: ids/secrets become has* flags, never values. */
export function toMarketingAttributionAppsPublic(
  settings: MarketingAttributionAppsSettings,
): MarketingAttributionAppsSettingsPublic {
  const { meta, google, tiktok } = settings;
  const readiness = marketingAttributionReadiness(settings);
  return {
    meta: {
      enabled: meta.enabled,
      hasAppId: present(meta.appId),
      hasAppSecret: present(meta.appSecret),
      configured: readiness.meta.configured,
      missing: readiness.meta.missing,
    },
    google: {
      enabled: google.enabled,
      hasClientId: present(google.clientId),
      hasClientSecret: present(google.clientSecret),
      hasDeveloperToken: present(google.developerToken),
      hasLoginCustomerId: present(google.loginCustomerId),
      configured: readiness.google.configured,
      missing: readiness.google.missing,
    },
    tiktok: {
      enabled: tiktok.enabled,
      hasAppId: present(tiktok.appId),
      hasAppSecret: present(tiktok.appSecret),
      configured: readiness.tiktok.configured,
      missing: readiness.tiktok.missing,
    },
    urls: marketingAttributionAppsUrls(),
  };
}
