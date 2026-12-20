// EcoMate web pixel extension — pre-purchase browser events ONLY.
//
// Sandbox reality (Shopify web pixels): strict sandbox, no DOM, no direct
// cookie access, no third-party script injection. So browser events are
// sent as direct beacons to each platform's browser endpoint (Meta /tr,
// TikTok pixel track, GA4 /g/collect) and mirrored to the EcoMate app
// server for the server-side copy — same event_id for dedupe.
// checkout_completed is NEVER forwarded as Purchase: EcoMate sends
// Purchase with the EcoMate order ID (tracking model rule 2).
// content_id = SKU (variant SKU first), namespaced Shopify-id fallback.
// Consent: Shopify customer privacy state gates marketing sends.
import { register } from '@shopify/web-pixels-extension';

const EVENT_MAP = {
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
  // checkout_completed intentionally absent — Purchase is EcoMate-only.
};

function contentId(variant) {
  const sku = variant?.sku && String(variant.sku).trim();
  if (sku) return sku;
  if (variant?.id) return `shopify-variant:${String(variant.id).split('/').pop()}`;
  if (variant?.product?.id) return `shopify-product:${String(variant.product.id).split('/').pop()}`;
  return null;
}

function itemsFromEvent(name, data) {
  const lines = [];
  const push = (variant, quantity, price) => {
    const id = contentId(variant);
    if (id) lines.push({ sku: variant?.sku, variantId: variant?.id, productId: variant?.product?.id, quantity: quantity || 1, price, name: variant?.product?.title });
  };
  if (name === 'product_viewed') push(data?.productVariant, 1, data?.productVariant?.price?.amount);
  if (name === 'product_added_to_cart') push(data?.cartLine?.merchandise, data?.cartLine?.quantity, data?.cartLine?.cost?.totalAmount?.amount);
  if (name === 'cart_viewed') for (const l of data?.cart?.lines || []) push(l.merchandise, l.quantity, l.cost?.totalAmount?.amount);
  if (name.startsWith('checkout_') || name === 'payment_info_submitted') {
    for (const li of data?.checkout?.lineItems || []) push(li.variant, li.quantity, li.variant?.price?.amount);
  }
  return lines;
}

register(({ analytics, browser, init, settings }) => {
  let cfg = {};
  try { cfg = JSON.parse(settings || '{}'); } catch { cfg = {}; }
  let consent = {
    marketingAllowed: init?.customerPrivacy?.marketingAllowed,
    analyticsAllowed: init?.customerPrivacy?.analyticsProcessingAllowed,
  };
  analytics.subscribe('visitorConsentCollected', (event) => {
    consent = {
      marketingAllowed: event?.customerPrivacy?.marketingAllowed,
      analyticsAllowed: event?.customerPrivacy?.analyticsProcessingAllowed,
    };
  });

  const consentOk = () => !cfg.consentRequired
    || consent.marketingAllowed === true || consent.analyticsAllowed === true;

  async function attribution() {
    // Sandbox cookie API; _fbp/_fbc may be absent if no Meta cookie was set
    // (we never load fbevents.js) — fbclid from the landing URL then carries
    // attribution, and the theme extension captures cookies storefront-side.
    const [fbp, fbc, ctxId] = await Promise.all([
      browser.cookie.get('_fbp').catch(() => null),
      browser.cookie.get('_fbc').catch(() => null),
      browser.localStorage.getItem('ecomate_ctx_id').catch(() => null),
    ]);
    const url = init?.context?.document?.location?.href || '';
    const params = new URLSearchParams(url.split('?')[1] || '');
    return {
      fbp: fbp || undefined, fbc: fbc || undefined,
      fbclid: params.get('fbclid') || undefined,
      ttclid: params.get('ttclid') || undefined,
      gclid: params.get('gclid') || undefined,
      ctxId: ctxId || undefined,
    };
  }

  function beacon(url) {
    // sendBeacon survives page unload in the pixel sandbox.
    if (browser.sendBeacon) browser.sendBeacon(url);
    else fetch(url, { method: 'GET', keepalive: true }).catch(() => {});
  }

  for (const shopifyName of Object.keys(EVENT_MAP)) {
    analytics.subscribe(shopifyName, async (event) => {
      if (!consentOk()) return;
      const eventName = EVENT_MAP[shopifyName];
      const eventId = event.id; // Shopify event id = shared browser/server dedupe id
      const items = itemsFromEvent(shopifyName, event.data);
      const contentIds = items.map((i) => contentId({ sku: i.sku, id: i.variantId, product: { id: i.productId } })).filter(Boolean);
      const value = items.reduce((a, i) => a + (Number(i.price) || 0) * (i.quantity || 1), 0) || undefined;
      const currency = cfg.currency || 'BDT';
      const url = event.context?.document?.location?.href || init?.context?.document?.location?.href;
      const attr = await attribution();

      // Browser copies, direct to platform (no EcoMate cost/billing).
      for (const pixelId of cfg.metaPixelIds || []) {
        const q = new URLSearchParams({
          id: pixelId, ev: eventName, eid: eventId, dl: url || '',
          ...(value ? { 'cd[value]': String(value), 'cd[currency]': currency } : {}),
          ...(contentIds.length ? { 'cd[content_ids]': JSON.stringify(contentIds), 'cd[content_type]': 'product' } : {}),
          ...(attr.fbp ? { fbp: attr.fbp } : {}),
        });
        beacon(`https://www.facebook.com/tr?${q}`);
      }
      if (cfg.tiktokPixelCode) {
        fetch('https://analytics.tiktok.com/api/v2/pixel/track/', {
          method: 'POST', keepalive: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            pixel_code: cfg.tiktokPixelCode, event: eventName, event_id: eventId,
            timestamp: new Date(event.timestamp).toISOString(),
            context: { page: { url }, user: { ttclid: attr.ttclid } },
            properties: {
              currency, value,
              contents: contentIds.map((id) => ({ content_id: id })),
            },
          }),
        }).catch(() => {});
      }
      if (cfg.ga4MeasurementId) {
        const gaName = { PageView: 'page_view', ViewContent: 'view_item', AddToCart: 'add_to_cart', InitiateCheckout: 'begin_checkout', AddPaymentInfo: 'add_payment_info', Search: 'search' }[eventName];
        const q = new URLSearchParams({
          v: '2', tid: cfg.ga4MeasurementId, en: gaName,
          cid: attr.ctxId || eventId, dl: url || '',
          ...(value ? { 'epn.value': String(value), cu: currency } : {}),
        });
        beacon(`https://www.google-analytics.com/g/collect?${q}`);
      }

      // Google Ads pre-purchase conversion (label-gated; sandbox cannot
      // load gtag.js, so the conversion-tag beacon is used). No label in
      // EcoMate config = no send; the Purchase label never reaches here.
      const gaLabelKey = { PageView: 'page_view', ViewContent: 'view_content', AddToCart: 'add_to_cart', InitiateCheckout: 'initiate_checkout', AddPaymentInfo: 'add_payment_info', Search: 'search' }[eventName];
      const gaLabel = cfg.googleAds?.labels?.[gaLabelKey];
      const gaId = String(cfg.googleAds?.conversionId || '').replace(/^AW-/i, '');
      if (gaLabel && /^\d+$/.test(gaId)) {
        const q = new URLSearchParams({
          label: gaLabel, guid: 'ON', script: '0', oid: eventId,
          ...(value ? { value: String(value), currency_code: currency } : {}),
        });
        beacon(`https://www.googleadservices.com/pagead/conversion/${gaId}/?${q}`);
      }

      // Server mirror via app server (direct-to-platform there; same event_id).
      if (cfg.appServerUrl) {
        fetch(`${cfg.appServerUrl}/api/pixel-event`, {
          method: 'POST', keepalive: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            shop: cfg.shop, shopifyEventName: shopifyName, eventId,
            eventTime: Math.floor(new Date(event.timestamp).getTime() / 1000),
            currency, items, value, url, ctxId: attr.ctxId,
            searchString: event.data?.searchResult?.query,
            userData: attr,
            consent: { marketingAllowed: consent.marketingAllowed, analyticsAllowed: consent.analyticsAllowed },
          }),
        }).catch(() => {});
      }
    });
  }

  // Explicitly swallow checkout_completed: no Purchase from the site, ever.
  analytics.subscribe('checkout_completed', () => {});
});
