/**
 * Unified Inbox channel-app settings — the console-configured platform
 * apps tenants connect their Messenger / Instagram / WhatsApp / TikTok
 * accounts through.
 *
 * Model: ONE platform-shared app per channel family, configured from
 * the console (like the Shopify OAuth app, the platform OAuth
 * providers, SMTP and the SMS gateway). Tenants never see or enter
 * these credentials — they only click "Connect" and approve on the
 * provider. The stored row is the `inbox_channel_apps`
 * PlatformSetting; the secrets (meta.appSecret, meta.verifyToken,
 * tiktok.clientSecret) are encrypted at rest (AES-256-GCM, same as
 * the Shopify clientSecret — see SettingsService.store()).
 *
 * The tenant backend reads the full config through
 * GET /internal/settings/inbox-channel-apps (service-token guarded).
 * The console only ever sees the masked public view
 * (GET /settings/inbox-channel-apps): ids and secrets are replaced by
 * has* flags, never returned.
 *
 * Website live chat is NOT a channel app here: it is a Unified Inbox
 * feature that additionally requires the tenant's `storefront`
 * feature (catalogue key `storefront_live_chat`, dependencies
 * ['storefront', 'admin_unified_inbox']). The Inbox add-on itself stays
 * purchasable without Storefront; only website-channel activation is
 * gated, and acquiring Storefront later auto-enables it.
 */

export const INBOX_CHANNEL_APPS_SETTING_KEY = 'inbox_channel_apps';

/** Stored Meta (Messenger/Instagram) app config (secrets encrypted). */
export interface InboxMetaChannelApp {
  enabled: boolean;
  appId: string | null;
  appSecret: string | null;
  /** Facebook Login for Business configuration id. */
  configId: string | null;
  /** Webhook verify token (secret — encrypted at rest). */
  verifyToken: string | null;
  /** Graph API version, e.g. "v21.0". */
  graphVersion: string | null;
}

/** Stored WhatsApp config (Embedded Signup runs on the Meta app). */
export interface InboxWhatsAppChannelApp {
  enabled: boolean;
  /** WhatsApp Embedded Signup configuration id. */
  configId: string | null;
}

/** Stored TikTok app config (secret encrypted at rest). */
export interface InboxTikTokChannelApp {
  enabled: boolean;
  clientId: string | null;
  clientSecret: string | null;
  /** Authorization endpoint tenants are sent to. */
  authUrl: string | null;
}

/** Stored `inbox_channel_apps` PlatformSetting (secrets encrypted). */
export interface InboxChannelAppsSettings {
  meta: InboxMetaChannelApp;
  whatsapp: InboxWhatsAppChannelApp;
  tiktok: InboxTikTokChannelApp;
}

/** Public Meta view (what GET /settings returns — never the secrets). */
export interface InboxMetaChannelAppPublic {
  enabled: boolean;
  hasAppId: boolean;
  hasAppSecret: boolean;
  hasConfigId: boolean;
  hasVerifyToken: boolean;
  graphVersion: string | null;
  /** Stored row alone is usable (enabled + every field set). */
  configured: boolean;
}

/** Public WhatsApp view. */
export interface InboxWhatsAppChannelAppPublic {
  enabled: boolean;
  hasConfigId: boolean;
  /** Stored row alone is usable (enabled + configId). */
  configured: boolean;
}

/** Public TikTok view. */
export interface InboxTikTokChannelAppPublic {
  enabled: boolean;
  hasClientId: boolean;
  hasClientSecret: boolean;
  authUrl: string | null;
  /** Stored row alone is usable (enabled + every field set). */
  configured: boolean;
}

/** Public view of the channel apps (what GET /settings returns). */
export interface InboxChannelAppsSettingsPublic {
  meta: InboxMetaChannelAppPublic;
  whatsapp: InboxWhatsAppChannelAppPublic;
  tiktok: InboxTikTokChannelAppPublic;
}

export const DEFAULT_INBOX_CHANNEL_APPS_SETTINGS: InboxChannelAppsSettings =
  {
    meta: {
      enabled: false,
      appId: null,
      appSecret: null,
      configId: null,
      verifyToken: null,
      graphVersion: null,
    },
    whatsapp: { enabled: false, configId: null },
    tiktok: {
      enabled: false,
      clientId: null,
      clientSecret: null,
      authUrl: null,
    },
  };

function present(value: string | null | undefined): boolean {
  return Boolean(value?.trim());
}

/** Whether the STORED Meta row alone is usable. */
export function isInboxMetaConfigured(app: InboxMetaChannelApp): boolean {
  return Boolean(
    app.enabled &&
      present(app.appId) &&
      present(app.appSecret) &&
      present(app.configId) &&
      present(app.verifyToken) &&
      present(app.graphVersion),
  );
}

/** Whether the STORED WhatsApp row alone is usable. */
export function isInboxWhatsAppConfigured(
  app: InboxWhatsAppChannelApp,
): boolean {
  return Boolean(app.enabled && present(app.configId));
}

/** Whether the STORED TikTok row alone is usable. */
export function isInboxTikTokConfigured(
  app: InboxTikTokChannelApp,
): boolean {
  return Boolean(
    app.enabled &&
      present(app.clientId) &&
      present(app.clientSecret) &&
      present(app.authUrl),
  );
}

/** Masked public view: ids/secrets become has* flags, never values. */
export function toInboxChannelAppsPublic(
  settings: InboxChannelAppsSettings,
): InboxChannelAppsSettingsPublic {
  const { meta, whatsapp, tiktok } = settings;
  return {
    meta: {
      enabled: meta.enabled,
      hasAppId: present(meta.appId),
      hasAppSecret: present(meta.appSecret),
      hasConfigId: present(meta.configId),
      hasVerifyToken: present(meta.verifyToken),
      graphVersion: meta.graphVersion,
      configured: isInboxMetaConfigured(meta),
    },
    whatsapp: {
      enabled: whatsapp.enabled,
      hasConfigId: present(whatsapp.configId),
      configured: isInboxWhatsAppConfigured(whatsapp),
    },
    tiktok: {
      enabled: tiktok.enabled,
      hasClientId: present(tiktok.clientId),
      hasClientSecret: present(tiktok.clientSecret),
      authUrl: tiktok.authUrl,
      configured: isInboxTikTokConfigured(tiktok),
    },
  };
}
