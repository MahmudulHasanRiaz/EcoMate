// Event mapping + direct platform payload builders.
//
// Tracking model (docs/external-site-tracking-model.md, FINAL 2026-12-10):
//  - Pre-purchase browser AND server events go DIRECT from the site/app to
//    the ad platform (no EcoMate billing for the send itself).
//  - Purchase is sent ONLY by EcoMate. This module hard-refuses Purchase /
//    checkout_completed at every layer (pixel, app server, bridge client).
//  - content_id = SKU everywhere; variation SKU first, then parent SKU,
//    then a namespaced Shopify-id fallback so the event is never dropped
//    (EcoMate external-ID mapping resolves it server-side for Purchase).
//  - Browser + server copies share one event_id for platform dedupe.

/** Shopify standard customer event -> canonical EcoMate/platform event. */
export const SHOPIFY_EVENT_MAP = {
  page_viewed: 'PageView',
  product_viewed: 'ViewContent',
  collection_viewed: 'ViewContent',
  search_submitted: 'Search',
  product_added_to_cart: 'AddToCart',
  cart_viewed: 'ViewContent',
  checkout_started: 'InitiateCheckout',
  checkout_contact_info_submitted: 'InitiateCheckout',
  checkout_address_info_submitted: 'AddPaymentInfo',
  payment_info_submitted: 'AddPaymentInfo',
  // checkout_completed is deliberately ABSENT: it is Purchase, EcoMate-only.
};

export const NEVER_SEND = new Set(['Purchase', 'purchase', 'checkout_completed', 'Refund', 'refund']);

export function canonicalEvent(shopifyEventName) {
  if (NEVER_SEND.has(shopifyEventName)) return null;
  return SHOPIFY_EVENT_MAP[shopifyEventName] ?? null;
}

/** snake_case name the EcoMate bridge tracking route accepts. */
export const BRIDGE_EVENT_NAME = {
  PageView: 'page_view',
  ViewContent: 'view_content',
  AddToCart: 'add_to_cart',
  AddToWishlist: 'add_to_wishlist',
  InitiateCheckout: 'initiate_checkout',
  AddPaymentInfo: 'add_payment_info',
  Search: 'search',
  Lead: 'lead',
  CompleteRegistration: 'complete_registration',
};

/**
 * content_id for one line/variant: SKU first (model rule), fallback to a
 * namespaced Shopify variant/product id — never a bare numeric id, which
 * could collide with a Woo/EcoMate id on a shared pixel.
 */
export function contentId({ sku, variantId, productId } = {}) {
  const s = typeof sku === 'string' ? sku.trim() : '';
  if (s) return s;
  if (variantId) return `shopify-variant:${String(variantId).split('/').pop()}`;
  if (productId) return `shopify-product:${String(productId).split('/').pop()}`;
  return null;
}

/** Normalise pixel/checkout line items to {contentId, quantity, price, name}. */
export function normalizeItems(items = []) {
  const out = [];
  for (const it of items.slice(0, 100)) {
    const id = contentId(it ?? {});
    if (!id) continue;
    out.push({
      contentId: id,
      quantity: Math.max(1, Math.floor(Number(it.quantity) || 1)),
      price: Number.isFinite(Number(it.price)) ? Number(it.price) : undefined,
      name: typeof it.name === 'string' ? it.name.slice(0, 256) : undefined,
      skuMissing: !(typeof it.sku === 'string' && it.sku.trim()),
    });
  }
  return out;
}

export function eventValue(items, fallback) {
  const sum = items.reduce((a, i) => a + (i.price ?? 0) * i.quantity, 0);
  if (sum > 0) return Math.round(sum * 100) / 100;
  return Number.isFinite(Number(fallback)) ? Number(fallback) : undefined;
}

/**
 * Build the canonical event the pixel sends to the app server and the app
 * server mirrors server-side. Throws on Purchase — defence in depth.
 */
export function buildEvent({ shopifyEventName, eventId, eventTime, currency, items, value, url, searchString, userData, consent, ctxId }) {
  const name = canonicalEvent(shopifyEventName);
  if (!name) throw new Error(`Refusing to build event for ${shopifyEventName} (Purchase is EcoMate-only / unknown event)`);
  if (!eventId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(eventId)) {
    throw new Error('eventId required (browser/server dedupe) and must match bridge EVENT_ID_RE');
  }
  const norm = normalizeItems(items);
  return {
    eventName: name,
    bridgeEventName: BRIDGE_EVENT_NAME[name],
    eventId,
    eventTime: eventTime ?? Math.floor(Date.now() / 1000),
    currency: (currency || 'BDT').toUpperCase(),
    value: eventValue(norm, value),
    contentIds: norm.map((i) => i.contentId),
    contents: norm.map((i) => ({ id: i.contentId, quantity: i.quantity, item_price: i.price })),
    numItems: norm.reduce((a, i) => a + i.quantity, 0) || undefined,
    searchString: searchString ? String(searchString).slice(0, 256) : undefined,
    url, userData: userData ?? {}, consent: consent ?? {}, ctxId,
    skuMissingCount: norm.filter((i) => i.skuMissing).length,
  };
}

/** Meta Conversions API payload (direct server send, tenant's own token). */
export function metaCapiPayload(ev, { fbp, fbc, clientIp, userAgent, emailHash, phoneHash } = {}) {
  if (NEVER_SEND.has(ev.eventName)) throw new Error('Never send Purchase from Shopify app');
  return {
    data: [{
      event_name: ev.eventName,
      event_time: ev.eventTime,
      event_id: ev.eventId,
      action_source: 'website',
      event_source_url: ev.url,
      user_data: {
        ...(fbp ? { fbp } : {}), ...(fbc ? { fbc } : {}),
        ...(clientIp ? { client_ip_address: clientIp } : {}),
        ...(userAgent ? { client_user_agent: userAgent } : {}),
        ...(emailHash ? { em: [emailHash] } : {}),
        ...(phoneHash ? { ph: [phoneHash] } : {}),
      },
      custom_data: {
        currency: ev.currency, value: ev.value,
        content_ids: ev.contentIds, content_type: 'product',
        contents: ev.contents, num_items: ev.numItems,
        ...(ev.searchString ? { search_string: ev.searchString } : {}),
      },
    }],
  };
}

/** TikTok Events API payload (direct server send). */
export function tiktokPayload(ev, { pixelCode, ttclid, clientIp, userAgent, emailHash, phoneHash } = {}) {
  if (NEVER_SEND.has(ev.eventName)) throw new Error('Never send Purchase from Shopify app');
  const name = { ViewContent: 'ViewContent', AddToCart: 'AddToCart', InitiateCheckout: 'InitiateCheckout', AddPaymentInfo: 'AddPaymentInfo', Search: 'Search', PageView: 'PageView' }[ev.eventName] ?? ev.eventName;
  return {
    event_source: 'web',
    event_source_id: pixelCode,
    data: [{
      event: name, event_time: ev.eventTime, event_id: ev.eventId,
      user: {
        ...(ttclid ? { ttclid } : {}),
        ...(clientIp ? { ip: clientIp } : {}),
        ...(userAgent ? { user_agent: userAgent } : {}),
        ...(emailHash ? { email: emailHash } : {}),
        ...(phoneHash ? { phone_number: phoneHash } : {}),
      },
      page: { url: ev.url },
      properties: {
        currency: ev.currency, value: ev.value,
        contents: ev.contents.map((c) => ({ content_id: c.id, quantity: c.quantity, price: c.item_price })),
        ...(ev.searchString ? { search_string: ev.searchString } : {}),
      },
    }],
  };
}

/** GA4 Measurement Protocol payload (direct server send; needs api_secret). */
export function ga4Payload(ev, { clientId } = {}) {
  if (NEVER_SEND.has(ev.eventName)) throw new Error('Never send Purchase from Shopify app');
  const name = { PageView: 'page_view', ViewContent: 'view_item', AddToCart: 'add_to_cart', InitiateCheckout: 'begin_checkout', AddPaymentInfo: 'add_payment_info', Search: 'search' }[ev.eventName] ?? 'page_view';
  return {
    client_id: clientId || ev.ctxId || ev.eventId,
    events: [{
      name,
      params: {
        currency: ev.currency, value: ev.value,
        items: ev.contents.map((c) => ({ item_id: c.id, quantity: c.quantity, price: c.item_price })),
        ...(ev.searchString ? { search_term: ev.searchString } : {}),
        engagement_time_msec: 1,
      },
    }],
  };
}

/** Canonical event -> Google Ads pre-purchase label key (Woo parity). */
export const GOOGLE_ADS_LABEL_KEY = {
  PageView: 'page_view', ViewContent: 'view_content', AddToCart: 'add_to_cart',
  InitiateCheckout: 'initiate_checkout', AddPaymentInfo: 'add_payment_info', Search: 'search',
};

/**
 * Google Ads browser conversion ping (web-pixel sandbox cannot load
 * gtag.js, so the documented conversion-tag beacon is used). Returns null
 * unless EcoMate config supplies a label for this event — today backend
 * labels are {} (per-event labels do not exist in settings yet), so this
 * is honestly inert; the Purchase label is never accepted here.
 */
export function googleAdsConversionUrl(ev, googleAds) {
  if (NEVER_SEND.has(ev.eventName)) throw new Error('Never send Purchase from Shopify app');
  const label = googleAds?.labels?.[GOOGLE_ADS_LABEL_KEY[ev.eventName]];
  const id = String(googleAds?.conversionId ?? '').replace(/^AW-/i, '');
  if (!label || !/^\d+$/.test(id)) return null;
  const q = new URLSearchParams({
    label, guid: 'ON', script: '0', oid: ev.eventId,
    ...(ev.value ? { value: String(ev.value), currency_code: ev.currency } : {}),
  });
  return `https://www.googleadservices.com/pagead/conversion/${id}/?${q}`;
}

/**
 * Server-send mode decision (honest about today's backend):
 *  - 'direct' (model default): app server sends straight to Meta/TikTok/GA4
 *    with the tenant's tokens from bridge /config `serverCredentials`
 *    (normalised to config.serverTokens by config.mjs). No tokens for any
 *    platform = 'direct-unconfigured', reported honestly, never a silent
 *    bridge fallback.
 *  - 'bridge' (opt-in interim): forward to EcoMate bridge tracking/events.
 *    Works today, but EcoMate meters it — contradicts the no-billing model,
 *    so it must be an explicit tenant choice, never a silent fallback.
 */
export function serverMode(config, envMode) {
  if (envMode === 'bridge') return 'bridge';
  if (envMode === 'off') return 'off';
  const t = config?.serverTokens;
  const has = !!(t && (t.metaDestinations?.length || t.tiktokAccessToken || t.ga4ApiSecret));
  return has ? 'direct' : 'direct-unconfigured';
}
