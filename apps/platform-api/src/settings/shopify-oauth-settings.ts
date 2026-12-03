/**
 * Shopify OAuth app settings — the console-configured replacement for
 * the backend env vars (SHOPIFY_OAUTH_CLIENT_ID /
 * SHOPIFY_OAUTH_CLIENT_SECRET).
 *
 * Model: ONE platform-shared Shopify Partner app, configured from the
 * console (like the platform OAuth providers, SMTP and the SMS
 * gateway). Tenants never see or enter these credentials — they only
 * click "Connect with Shopify" and approve on Shopify. The stored row
 * is the `shopify_oauth` PlatformSetting; the clientSecret is
 * encrypted at rest (AES-256-GCM, same as the OAuth provider secrets —
 * see SettingsService.store()).
 *
 * The tenant backend reads the full config through
 * GET /internal/settings/shopify-oauth (service-token guarded) and
 * falls back to the legacy env vars only while no console row exists,
 * so the migration never breaks a working deploy. Once a row is saved
 * here it is authoritative: disabled means one-click connect is off.
 */

export const SHOPIFY_OAUTH_SETTING_KEY = 'shopify_oauth';

/** Stored Shopify OAuth app config (secret encrypted at rest). */
export interface ShopifyOAuthSettings {
  enabled: boolean;
  clientId: string | null;
  clientSecret: string | null;
}

/** Public view (what GET /settings returns — never the secret). */
export interface ShopifyOAuthSettingsPublic {
  enabled: boolean;
  hasClientId: boolean;
  hasClientSecret: boolean;
  /** Stored row alone is usable (enabled + both credentials). */
  configured: boolean;
}

export const DEFAULT_SHOPIFY_OAUTH_SETTINGS: ShopifyOAuthSettings = {
  enabled: false,
  clientId: null,
  clientSecret: null,
};

/** Whether the STORED row alone is usable. */
export function isShopifyOAuthConfigured(
  settings: ShopifyOAuthSettings,
): boolean {
  return Boolean(
    settings.enabled &&
      settings.clientId?.trim() &&
      settings.clientSecret?.trim(),
  );
}
