// Normalise the EcoMate bridge /config projection (staging shape:
// store-bridge-tracking.service.ts config()) into app config + the settings
// blobs pushed to the web pixel / checkout extension / functions.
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
      googleAds: { entitled: !!p.googleAds?.entitled, enabled: !!p.googleAds?.enabled },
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
    // Direct server-send tokens: NOT returned by bridge /config today
    // (public ids only, by design). When backend adds a scoped token field
    // it lands here; until then direct server mode reports unconfigured.
    serverTokens: raw.serverTokens ?? null,
    fetchedAt: new Date().toISOString(),
  };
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
