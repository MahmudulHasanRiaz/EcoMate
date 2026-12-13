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
// Companion settings arrive under the platform-neutral `companion`
// key (incl. cod + thankYou projections), mirrored as
// `wordpressCompanion` for the Woo plugin; shopifyCompanion is also
// accepted. Read in that preference order.
import { normalizeThankYouConfig, mergeThankYouConfig } from './thankyou.mjs';
import { normalizeSettings, publicSettings, trackingEffective } from './settings.mjs';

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
        // from EcoMate tracking_google_ads_label_* settings ({} when
        // the tenant configured none).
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
    // COD checkout mode (Boss 2026-12-13): merchant-selectable
    // cod_popup | native | both. EcoMate config is authoritative
    // (companion.cod from the bridge projection); the theme block
    // setting is the pre-config UI fallback only. Default 'both' so
    // enabling the block is the opt-in and native checkout is never
    // removed by surprise.
    cod: normalizeCodConfig(companion.cod ?? companion.codPopup ?? raw.cod ?? {}),
    // Hashed, expiring phone-blocklist snapshot for the network-less
    // validation Function (non-Plus native checkout guard). Null when
    // EcoMate could not supply one — the Function then fails open.
    // Never exposed via publicConfig (browser/checkout-UI surface).
    phoneBlocklist: normalizePhoneBlocklist(raw.blocking?.phoneBlocklist),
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
    // Thank-you/order-status content from EcoMate tenant admin
    // (companion.thankYou projection, detailed config source of
    // truth; safe defaults when unconfigured). Null only from an
    // older backend that does not send it — then the app falls back
    // to per-shop settings.thankYou.
    thankYou: (companion.thankYou ?? raw.thankYou)
      ? normalizeThankYouConfig({
        supportPhone: companion.orderRestriction?.supportPhone ?? '',
        ...(companion.thankYou ?? raw.thankYou),
      })
      : null,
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

export const PHONE_BLOCKLIST_MAX = 2000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Validate the EcoMate phone-blocklist snapshot before it is written
 * to the shop metafield. Only sha256 hashes of canonical +880 numbers
 * are accepted — a plaintext phone list is refused outright, expiry is
 * preserved exactly as EcoMate issued it (sync must never extend it,
 * or a stale snapshot would look fresh forever), and anything
 * malformed degrades to null (guard inert, fail-open).
 */
export function normalizePhoneBlocklist(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.algorithm !== 'sha256' || raw.version !== 1) return null;
  const expiresAt = typeof raw.expiresAt === 'string' ? raw.expiresAt : null;
  if (!expiresAt || !Number.isFinite(Date.parse(expiresAt))) return null;
  if (!Array.isArray(raw.phoneHashes)) return null;
  const phoneHashes = [...new Set(
    raw.phoneHashes.filter((h) => typeof h === 'string' && SHA256_HEX_RE.test(h)),
  )].slice(0, PHONE_BLOCKLIST_MAX);
  // A list that had entries but none valid is malformed, not "nobody
  // blocked" — refuse it rather than syncing a false all-clear.
  if (raw.phoneHashes.length > 0 && phoneHashes.length === 0) return null;
  return {
    version: 1,
    algorithm: 'sha256',
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : null,
    expiresAt,
    phoneHashes,
    truncated: raw.truncated === true || raw.phoneHashes.length > PHONE_BLOCKLIST_MAX,
  };
}

/** Operator-facing snapshot state for admin status / sync responses. */
export function phoneBlocklistStatus(config, now = Date.now()) {
  const snap = config?.phoneBlocklist;
  if (!snap) return { synced: false, reason: 'no_snapshot_from_ecomate' };
  const stale = Date.parse(snap.expiresAt) <= now;
  return {
    synced: true,
    count: snap.phoneHashes.length,
    generatedAt: snap.generatedAt,
    expiresAt: snap.expiresAt,
    truncated: snap.truncated,
    stale,
    // Stale = Function fails open until the next successful sync.
    guardActive: !stale,
  };
}

/** Settings JSON stored on the web pixel (webPixelCreate settings). */
export function pixelSettings(config, { appServerUrl, shop, settings } = {}) {
  // Tracking gate: until the merchant confirms built-in data sharing is
  // OFF and enables tracking, the pixel receives NO platform ids at all —
  // it cannot fire, duplicate, or send an instant Purchase. Guards/COD/
  // orders are unaffected (they never read pixel settings).
  const trackingOn = settings ? trackingEffective(settings) : true;
  return JSON.stringify({
    appServerUrl, shop,
    currency: config.currency,
    consentRequired: config.consentRequired,
    trackingEnabled: trackingOn,
    metaPixelIds: trackingOn && config.platforms.meta.enabled ? config.platforms.meta.pixelIds : [],
    tiktokPixelCode: trackingOn && config.platforms.tiktok.enabled ? config.platforms.tiktok.pixelCode : null,
    ga4MeasurementId: trackingOn && config.platforms.ga4.enabled ? config.platforms.ga4.measurementId : null,
    // Google Ads browser conversions: conversion id + PRE-PURCHASE labels
    // only. The Purchase conversionLabel is never put in pixel settings.
    googleAds: trackingOn && config.platforms.googleAds.enabled && config.platforms.googleAds.conversionId
      ? { conversionId: config.platforms.googleAds.conversionId, labels: config.platforms.googleAds.labels }
      : null,
    // Clarity cannot run inside the web-pixel sandbox (script injection);
    // it is delivered by the theme app extension instead.
  });
}

/** Config written to shop metafield ecomate.guards for Shopify Functions. */
export function functionConfig(config, settings) {
  const toggles = settings ? normalizeSettings(settings).guards : null;
  return {
    codCeiling: toggles && !toggles.codCeiling
      ? { ...config.guards.codCeiling, enabled: false }
      : config.guards.codCeiling,
    phoneValidation: toggles && !toggles.phoneValidation
      ? { enabled: false }
      : config.guards.phoneValidation,
    phoneBlocklist: toggles && !toggles.orderRestriction ? null : (config.phoneBlocklist ?? null),
    blockMessage: config.blockingMessages?.orderBlockPhone ?? null,
  };
}

/** Public config for checkout UI extension / theme extension (no secrets). */
export function publicConfig(config, settings) {
  const s = settings ? normalizeSettings(settings) : null;
  return {
    currency: config.currency,
    consentRequired: config.consentRequired,
    cod: config.cod ?? normalizeCodConfig({}),
    guards: config.guards,
    blockingMessages: config.blockingMessages,
    clarityProjectId: (!s || trackingEffective(s)) && config.platforms.clarity.enabled ? config.platforms.clarity.projectId : null,
    fetchedAt: config.fetchedAt,
    // Main toggles + merged thank-you content for checkout/thank-you/
    // order-status extensions. No secrets, no tracking credentials.
    ...(s ? { settings: publicSettings(s) } : {}),
    thankYou: mergeThankYouConfig(s?.thankYou, config.thankYou),
  };
}

/** Thank-you metafield payload (shop metafield ecomate.thank_you). */
export function thankYouMetafieldConfig(config, settings) {
  const s = settings ? normalizeSettings(settings) : null;
  return {
    currency: config?.currency ?? 'BDT',
    thankYou: mergeThankYouConfig(s?.thankYou, config?.thankYou),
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

/** COD popup config. Field modes: 'required' | 'optional' | 'disabled'
 *  for district/thana (merchant choice; theme block mirrors these).
 *  failClosed defaults FALSE (fail-open, Woo companion default): a guard
 *  outage must not kill merchant revenue unless merchant opted in. */
export const COD_MODES = ['cod_popup', 'native', 'both'];
export function normalizeCodMode(raw, fallback = 'both') {
  const m = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (m === 'popup' || m === 'cod' || m === 'cod_popup') return 'cod_popup';
  if (m === 'native' || m === 'shopify' || m === 'native_checkout') return 'native';
  if (m === 'both') return 'both';
  return fallback;
}
export function normalizeFieldMode(raw, fallback = 'optional') {
  const m = String(raw ?? '').trim().toLowerCase();
  if (m === 'required' || m === 'optional' || m === 'disabled') return m;
  if (raw === true) return 'required';
  if (raw === false) return 'disabled';
  return fallback;
}
export function normalizeCodConfig(raw = {}) {
  const r = (raw && typeof raw === 'object') ? raw : {};
  // Legacy boolean shape: {enabled:true} meant popup on, native untouched.
  const mode = normalizeCodMode(r.mode ?? r.checkoutMode, r.enabled === false ? 'native' : 'both');
  return {
    mode,
    popupEnabled: mode !== 'native',
    nativeEnabled: mode !== 'cod_popup',
    failClosed: r.failClosed === true,
    districtField: normalizeFieldMode(r.districtField ?? r.district, 'optional'),
    thanaField: normalizeFieldMode(r.thanaField ?? r.thana, 'optional'),
    upsell: {
      enabled: r.upsell?.enabled === true,
      variantId: r.upsell?.variantId ? String(r.upsell.variantId) : null,
      label: typeof r.upsell?.label === 'string' ? r.upsell.label.slice(0, 120) : '',
    },
  };
}
