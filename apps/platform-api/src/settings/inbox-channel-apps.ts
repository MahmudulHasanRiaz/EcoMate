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
  /** Usable only with a complete Meta app + WhatsApp config. */
  configured: boolean;
}

export interface InboxChannelReadiness {
  configured: boolean;
  /** Human-readable missing/invalid items; empty when configured. */
  missing: string[];
}

export interface InboxChannelAppsUrls {
  publicApiBaseUrlConfigured: boolean;
  oauthCallbacks: {
    messenger: string;
    instagram: string;
    whatsapp: string;
    tiktok: string;
  };
  webhooks: { meta: string; whatsapp: string; tiktok: string };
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
  channels: {
    messenger: InboxChannelReadiness;
    instagram: InboxChannelReadiness;
    whatsapp: InboxChannelReadiness;
    tiktok: InboxChannelReadiness;
  };
  urls: InboxChannelAppsUrls;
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

export function isValidGraphVersion(value: string | null | undefined): boolean {
  return Boolean(value && /^v\d+\.\d+$/.test(value.trim()));
}

export function isHttpsUrl(value: string | null | undefined): boolean {
  if (!value?.trim()) return false;
  try {
    return new URL(value.trim()).protocol === 'https:';
  } catch {
    return false;
  }
}

function metaMissing(app: InboxMetaChannelApp): string[] {
  const missing: string[] = [];
  if (!app.enabled) missing.push('Meta enabled');
  if (!present(app.appId)) missing.push('Meta app ID');
  if (!present(app.appSecret)) missing.push('Meta app secret');
  if (!present(app.configId)) missing.push('Facebook Login configuration ID');
  if (!present(app.verifyToken)) missing.push('Webhook verify token');
  if (!isValidGraphVersion(app.graphVersion))
    missing.push('Graph API version (e.g. v21.0)');
  return missing;
}

function tiktokMissing(app: InboxTikTokChannelApp): string[] {
  const missing: string[] = [];
  if (!app.enabled) missing.push('TikTok enabled');
  if (!present(app.clientId)) missing.push('TikTok client ID');
  if (!present(app.clientSecret)) missing.push('TikTok client secret');
  if (!isHttpsUrl(app.authUrl)) missing.push('TikTok authorization URL (https)');
  return missing;
}

export function inboxChannelReadiness(
  settings: InboxChannelAppsSettings,
): InboxChannelAppsSettingsPublic['channels'] {
  const meta = metaMissing(settings.meta);
  const whatsapp = [...meta];
  if (!settings.whatsapp.enabled) whatsapp.push('WhatsApp enabled');
  if (!present(settings.whatsapp.configId))
    whatsapp.push('WhatsApp Embedded Signup configuration ID');
  const tiktok = tiktokMissing(settings.tiktok);
  const ready = (missing: string[]): InboxChannelReadiness => ({
    configured: missing.length === 0,
    missing,
  });
  return {
    messenger: ready(meta),
    instagram: ready([...meta]),
    whatsapp: ready(whatsapp),
    tiktok: ready(tiktok),
  };
}

export function inboxChannelAppsUrls(
  publicApiBaseUrl: string | undefined = process.env.PUBLIC_API_BASE_URL,
): InboxChannelAppsUrls {
  const raw = publicApiBaseUrl?.trim().replace(/\/+$/, '') ?? '';
  const base = isHttpsUrl(raw) ? raw : '';
  const join = (path: string) => (base ? `${base}${path}` : path);
  return {
    publicApiBaseUrlConfigured: Boolean(base),
    oauthCallbacks: {
      messenger: join('/api/inbox/oauth/messenger/callback'),
      instagram: join('/api/inbox/oauth/instagram/callback'),
      whatsapp: join('/api/inbox/oauth/whatsapp/callback'),
      tiktok: join('/api/inbox/oauth/tiktok/callback'),
    },
    webhooks: {
      meta: join('/api/webhooks/inbox/meta'),
      whatsapp: join('/api/webhooks/inbox/whatsapp'),
      tiktok: join('/api/webhooks/inbox/tiktok'),
    },
  };
}

/**
 * Save validation for the merged config. Drafts may be incomplete while
 * disabled; an enabled channel must be complete and well-formed.
 * Returns an error message, or null when valid.
 */
export function validateInboxChannelApps(
  settings: InboxChannelAppsSettings,
): string | null {
  const { meta, whatsapp, tiktok } = settings;
  if (present(meta.graphVersion) && !isValidGraphVersion(meta.graphVersion))
    return 'meta graphVersion must look like v21.0';
  if (present(tiktok.authUrl) && !isHttpsUrl(tiktok.authUrl))
    return 'tiktok authUrl must be an https URL';
  for (const [label, value] of [
    ['meta appSecret', meta.appSecret],
    ['meta verifyToken', meta.verifyToken],
    ['tiktok clientSecret', tiktok.clientSecret],
  ] as const) {
    if (present(value) && value!.trim().length < 8)
      return `${label} must be at least 8 characters`;
  }
  const channels = inboxChannelReadiness(settings);
  if (meta.enabled && !channels.messenger.configured)
    return `Meta is enabled but incomplete: ${channels.messenger.missing.join(', ')}`;
  if (whatsapp.enabled && !channels.whatsapp.configured)
    return `WhatsApp is enabled but incomplete: ${channels.whatsapp.missing.join(', ')}`;
  if (tiktok.enabled && !channels.tiktok.configured)
    return `TikTok is enabled but incomplete: ${channels.tiktok.missing.join(', ')}`;
  return null;
}

/** Whether the STORED Meta row alone is usable. */
export function isInboxMetaConfigured(app: InboxMetaChannelApp): boolean {
  return metaMissing(app).length === 0;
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
  return tiktokMissing(app).length === 0;
}

/** Masked public view: ids/secrets become has* flags, never values. */
export function toInboxChannelAppsPublic(
  settings: InboxChannelAppsSettings,
): InboxChannelAppsSettingsPublic {
  const { meta, whatsapp, tiktok } = settings;
  const channels = inboxChannelReadiness(settings);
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
      configured: channels.whatsapp.configured,
    },
    tiktok: {
      enabled: tiktok.enabled,
      hasClientId: present(tiktok.clientId),
      hasClientSecret: present(tiktok.clientSecret),
      authUrl: tiktok.authUrl,
      configured: isInboxTikTokConfigured(tiktok),
    },
    channels,
    urls: inboxChannelAppsUrls(),
  };
}
