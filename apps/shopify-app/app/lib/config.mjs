// Normalise the EcoMate bridge /config projection (staging shape:
// store-bridge-tracking.service.ts config(), alignment verified
// 2026-12-10) into app config + the settings blobs pushed to the web
// pixel / checkout extension / functions. Canonical credentials are
// `serverCredentials` {meta[] {pixelId,accessToken}, tiktok
// {pixelCode,accessToken}|null, ga4 {measurementId,apiSecret}|null,
// googleAds {conversionId,conversionLabel,labels}|null} — entitled +
// enabled platforms only, HMAC-authenticated response, app-server only.
// The backend also mirrors tokens into platforms.* for the Woo plugin;
// this app reads the canonical shape (legacy flat `serverTokens` still
// accepted so an older backend does not silently disable direct mode).
// The companion guard settings currently arrive under `wordpressCompanion`
// (shared tenant settings, platform-neutral shape) — read that key today,
// prefer a future `shopifyCompanion`/`companion` key when backend adds it.

export function normalizeBridgeConfig(raw = {}) {
  const p = raw.platforms ?? {};
  const companion = raw.shopifyCompanion ?? raw.companion ?? raw.wordpressCompanion ?? {};
  return {
    version: raw.version ?? 1,
    storeId: raw.storeId,
    currency: raw.currency || 'BDT',
    platforms: {
      meta: {
        entitled: !!p.meta?.entitled,
        enabled: !!p.meta?.enabled,
        pixelIds: Array.isArray(p.meta?.pixelIds) ? p.meta.pixelIds.filter(Boolean) : [],
      },
      tiktok: {
        entitled: !!p.tiktok?.entitled,
        enabled: !!p.tiktok?.enabled,
        pixelCode: p.tiktok?.pixelCode ?? null,
      },
      ga4: {
        entitled: !!p.ga4?.entitled,
        enabled: !!p.ga4?.enabled,
        measurementId: p.ga4?.measurementId ?? null,
        serverEvents: !!p.ga4?.serverEvents,
      },
      clarity: {
        entitled: !!p.clarity?.entitled,
        enabled: !!p.clarity?.enabled,
        projectId: p.clarity?.projectId ?? null,
      },
      googleAds: {
        entitled: !!p.googleAds?.entitled,
        enabled: !!p.googleAds?.enabled,
        conversionId: p.googleAds?.conversionId ?? raw.serverCredentials?.googleAds?.conversionId ?? null,
        // conversionLabel is the EcoMate-sent Purchase label — never
        // fired from the site. labels = pre-purchase per-event labels
        // (empty until EcoMate settings carry them).
        labels: sanitizeGoogleAdsLabels(
          (p.googleAds?.labels && typeof p.googleAds.labels === 'object')
            ? p.googleAds.labels
            : raw.serverCredentials?.googleAds?.labels,
        ),
      },
    },
    consentRequired: !!raw.consent?.required,
    blockingMessages: {
      orderBlockPhone: raw.blocking?.messages?.orderBlockPhone ?? null,
      orderBlockIp: raw.blocking?.messages?.orderBlockIp ?? null,
    },
    guards: {
      orderRestriction: {
        enabled: !!companion.orderRestriction?.enabled,
        mode: companion.orderRestriction?.mode === 'site_only' ? 'site_only' : 'global',
        maxOrders: Number(companion.orderRestriction?.maxOrders) || 1,
        timeWindowMinutes: Number(companion.orderRestriction?.timeWindowMinutes) || 1440,
        message: companion.orderRestriction?.message ?? '',
        supportPhone: companion.orderRestriction?.supportPhone ?? '',
      },
      incompleteCapture: { enabled: companion.incompleteCapture?.enabled !== false },
      phoneValidation: { enabled: companion.phoneValidation?.enabled !== false },
      codCeiling: {
        enabled: !!companion.codCeiling?.enabled,
        maxAmount: Number(companion.codCeiling?.maxAmount) || 0,
      },
    },
    externalTracking: raw.externalTracking ?? null,
    // Direct server-send tokens from canonical serverCredentials,
    // normalised to one internal shape. Meta is per-destination (each
    // pixel has its OWN token — never one token for all pixels).
    serverTokens: normalizeServerTokens(raw),
    fetchedAt: new Date().toISOString(),
  };
}

/** Pre-purchase Google Ads label keys (snake_case, same as Woo companion).
 *  Anything else — above all a purchase label — is dropped, never fired. */
export const GOOGLE_ADS_LABEL_KEYS = ['page_view', 'view_content', 'add_to_cart', 'initiate_checkout', 'add_payment_info', 'search'];
export function sanitizeGoogleAdsLabels(labels) {
  const out = {};
  if (labels && typeof labels === 'object') {
    for (const k of GOOGLE_ADS_LABEL_KEYS) {
      if (typeof labels[k] === 'string' && labels[k].trim()) out[k] = labels[k].trim().slice(0, 128);
    }
  }
  return out;
}

/** Settings JSON stored on the web pixel (webPixelCreate settings). */
export function pixelSettings(config, { appServerUrl, shop }) {
  return JSON.stringify({
    appServerUrl, shop,
    currency: config.currency,
    consentRequired: config.consentRequired,
    metaPixelIds: config.platforms.meta.enabled ? config.platforms.meta.pixelIds : [],
    tiktokPixelCode: config.platforms.tiktok.enabled ? config.platforms.tiktok.pixelCode : null,
    ga4MeasurementId: config.platforms.ga4.enabled ? config.platforms.ga4.measurementId : null,
    // Google Ads browser conversions: conversion id + PRE-PURCHASE labels
    // only. The Purchase conversionLabel is never put in pixel settings.
    googleAds: config.platforms.googleAds.enabled && config.platforms.googleAds.conversionId
      ? { conversionId: config.platforms.googleAds.conversionId, labels: config.platforms.googleAds.labels }
      : null,
    // Clarity cannot run inside the web-pixel sandbox (script injection);
    // it is delivered by the theme app extension instead.
  });
}

/** Config written to shop metafield ecomate.guards for Shopify Functions. */
export function functionConfig(config) {
  return {
    codCeiling: config.guards.codCeiling,
    phoneValidation: config.guards.phoneValidation,
    // Restriction/block verdicts need a live EcoMate call, which Functions
    // cannot make (no network) — enforced by checkout UI extension instead.
  };
}

/** Public config for checkout UI extension / theme extension (no secrets). */
export function publicConfig(config) {
  return {
    currency: config.currency,
    consentRequired: config.consentRequired,
    guards: config.guards,
    blockingMessages: config.blockingMessages,
    clarityProjectId: config.platforms.clarity.enabled ? config.platforms.clarity.projectId : null,
    fetchedAt: config.fetchedAt,
  };
}

/** serverCredentials (canonical) or legacy flat serverTokens -> internal. */
export function normalizeServerTokens(raw = {}) {
  const sc = raw.serverCredentials;
  if (sc && typeof sc === 'object') {
    const metaDestinations = (Array.isArray(sc.meta) ? sc.meta : [])
      .filter((d) => d?.pixelId && d?.accessToken)
      .map((d) => ({ pixelId: String(d.pixelId), accessToken: String(d.accessToken) }));
    const tokens = {
      metaDestinations,
      tiktokAccessToken: sc.tiktok?.accessToken ?? null,
      ga4ApiSecret: sc.ga4?.apiSecret ?? null,
    };
    return (metaDestinations.length || tokens.tiktokAccessToken || tokens.ga4ApiSecret)
      ? tokens : null;
  }
  const legacy = raw.serverTokens;
  if (legacy && typeof legacy === 'object') {
    return {
      metaDestinations: legacy.metaAccessToken
        ? (raw.platforms?.meta?.pixelIds ?? []).map((pixelId) => ({ pixelId, accessToken: legacy.metaAccessToken }))
        : [],
      tiktokAccessToken: legacy.tiktokAccessToken ?? null,
      ga4ApiSecret: legacy.ga4ApiSecret ?? null,
    };
  }
  return null;
}
