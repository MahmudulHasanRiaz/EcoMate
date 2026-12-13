// Thank-you / order-status block model (Boss decision 2026-12-13): COD
// amount to keep ready, delivery guidance, support contact, order-tracking
// link, upsell products. Config-driven only — absent config means the
// section is hidden, never hardcoded merchant claims (config-truth rule).
//
// Config sources, in precedence order (server merges, extension renders):
//   1. EcoMate bridge /config companion.thankYou (tenant-admin detailed
//      config — the source of truth once the backend sends it)
//   2. Per-shop app settings.thankYou (custom-app fallback, admin API)
// The merged public config is also written to the shop metafield
// `ecomate.thank_you` on sync, so the extension still renders if the app
// server is briefly unreachable.
//
// Platform limits baked into this model:
//   - Thank-you target exposes total + selected payment option TYPE only
//     (no payment-method name). COD = `paymentOnDelivery`, plus
//     `manualPayment` when the merchant says manual means COD (BD default;
//     set manualPaymentIsCod:false if manual = bank transfer etc.).
//   - Order-status (customer-account) target exposes neither total nor
//     payment method, and this app will NOT look orders up by confirmation
//     number on an unauthenticated endpoint (that would leak order data).
//     So order-status shows guidance/support/tracking/upsell and a generic
//     COD reminder without an amount. Exact COD amount is thank-you only.
//   - Thank-you/order-status extensions cannot mutate the order, so upsell
//     is a product/cart link (second checkout), not one-click add.

const MAX_TEXT = 500;
const MAX_UPSELLS = 4;

const text = (v, max = MAX_TEXT) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** https absolute URL, or a same-shop relative path. Anything else: ''. */
export function safeUrl(v) {
  const s = text(v, 1000);
  if (!s) return '';
  if (/^\/(?!\/)/.test(s)) return s; // relative to shop domain
  try {
    const u = new URL(s);
    return u.protocol === 'https:' ? u.toString() : '';
  } catch {
    return '';
  }
}

function normalizeUpsell(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = text(raw.title, 160);
  const url = safeUrl(raw.url);
  if (!title || !url) return null; // an upsell without a destination is dead UI
  const price = Number(raw.price);
  return {
    title,
    url,
    price: Number.isFinite(price) && price > 0 ? price : null,
    compareAtPrice: Number(raw.compareAtPrice) > 0 ? Number(raw.compareAtPrice) : null,
    imageUrl: safeUrl(raw.imageUrl) || null,
    variantId: text(raw.variantId, 64) || null,
  };
}

export function normalizeThankYouConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const upsells = (Array.isArray(r.upsells) ? r.upsells : (Array.isArray(r.upsellProducts) ? r.upsellProducts : []))
    .map(normalizeUpsell)
    .filter(Boolean)
    .slice(0, MAX_UPSELLS);
  // Tracking template may carry {order} / {confirmation} / {shop}; the
  // literal template must itself be https (placeholders are URL-encoded
  // at substitution time, so they cannot break out of the URL).
  const trackingTemplate = text(r.trackingUrlTemplate ?? r.trackingUrl, 1000);
  const trackingOk = /^https:\/\/[^\s]+$/i.test(trackingTemplate.replace(/\{(order|confirmation|shop)\}/g, 'x'));
  return {
    enabled: r.enabled !== false,
    heading: text(r.heading, 120),
    showCodAmount: r.showCodAmount !== false,
    codMessage: text(r.codMessage) || 'Please keep {amount} {currency} ready — pay in cash when your order is delivered.',
    codReminder: text(r.codReminder) || 'Cash on delivery: please keep the order amount ready for the delivery agent.',
    manualPaymentIsCod: r.manualPaymentIsCod !== false,
    deliveryGuidance: text(r.deliveryGuidance ?? r.deliveryMessage),
    supportPhone: text(r.supportPhone, 32),
    supportWhatsapp: text(r.supportWhatsapp ?? r.whatsapp, 32),
    supportEmail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text(r.supportEmail, 160)) ? text(r.supportEmail, 160) : '',
    supportHours: text(r.supportHours, 120),
    trackingUrlTemplate: trackingOk ? trackingTemplate : '',
    trackingLabel: text(r.trackingLabel, 80) || 'Track your order',
    upsellHeading: text(r.upsellHeading, 120) || 'You may also like',
    upsells,
  };
}

/** Field-wise merge: bridge (tenant-admin) config wins over local settings. */
export function mergeThankYouConfig(localRaw, bridgeRaw) {
  const local = normalizeThankYouConfig(localRaw);
  if (!bridgeRaw || typeof bridgeRaw !== 'object') return local;
  const bridge = normalizeThankYouConfig(bridgeRaw);
  const merged = { ...local };
  for (const [k, v] of Object.entries(bridge)) {
    const meaningful = Array.isArray(v) ? v.length > 0 : (v !== '' && v !== null && v !== undefined);
    // Booleans/enabled from the bridge are authoritative when the key was
    // actually sent; normalize() defaults would otherwise clobber local.
    if (typeof v === 'boolean') {
      if (k in bridgeRaw) merged[k] = v;
    } else if (meaningful) {
      merged[k] = v;
    }
  }
  return merged;
}

export function isCodPayment({ paymentTypes = [], gatewayNames = [], config } = {}) {
  const cfg = normalizeThankYouConfig(config);
  if (paymentTypes.includes('paymentOnDelivery')) return true;
  if (cfg.manualPaymentIsCod && paymentTypes.includes('manualPayment')) return true;
  return gatewayNames.some((g) => /cash on delivery|\bcod\b/i.test(String(g)));
}

export function formatAmount(amount, currency = 'BDT') {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '';
  const formatted = n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  return currency ? `${formatted} ${currency}` : formatted;
}

export function trackingUrl(config, { orderName = '', confirmationNumber = '', shop = '' } = {}) {
  const cfg = normalizeThankYouConfig(config);
  if (!cfg.trackingUrlTemplate) return '';
  const filled = cfg.trackingUrlTemplate
    .replaceAll('{order}', encodeURIComponent(String(orderName).replace(/^#/, '')))
    .replaceAll('{confirmation}', encodeURIComponent(String(confirmationNumber)))
    .replaceAll('{shop}', encodeURIComponent(String(shop)));
  return safeUrl(filled);
}

function whatsappUrl(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  const intl = digits.startsWith('880') ? digits : (digits.startsWith('0') ? `88${digits}` : digits);
  return `https://wa.me/${intl}`;
}

/**
 * Build the render model. `surface`: 'thank-you' (total + payment types
 * known) or 'order-status' (neither known — no COD amount, by design).
 */
export function buildThankYouModel({ config, surface = 'thank-you', totalAmount, currency = 'BDT', paymentTypes = [], gatewayNames = [], orderName = '', confirmationNumber = '', shop = '' } = {}) {
  const cfg = normalizeThankYouConfig(config);
  if (!cfg.enabled) return { visible: false };
  const cod = surface === 'thank-you' && cfg.showCodAmount
    && isCodPayment({ paymentTypes, gatewayNames, config: cfg })
    && Number.isFinite(Number(totalAmount)) && Number(totalAmount) > 0
    ? {
      amount: Number(totalAmount),
      currency,
      formatted: formatAmount(totalAmount, currency),
      message: cfg.codMessage
        .replaceAll('{amount}', formatAmount(totalAmount, ''))
        .replaceAll('{currency}', currency),
    }
    : null;
  const support = {
    phone: cfg.supportPhone,
    phoneUrl: cfg.supportPhone ? `tel:${cfg.supportPhone.replace(/[^\d+]/g, '')}` : '',
    whatsappUrl: whatsappUrl(cfg.supportWhatsapp || cfg.supportPhone),
    email: cfg.supportEmail,
    hours: cfg.supportHours,
  };
  const hasSupport = !!(support.phone || support.email || support.whatsappUrl);
  const track = trackingUrl(cfg, { orderName, confirmationNumber, shop });
  const model = {
    visible: false,
    heading: cfg.heading,
    cod,
    // Order-status cannot know the payment method; show the generic COD
    // reminder only when the merchant configured guidance text, so prepaid
    // buyers are not told to keep cash ready by default.
    codReminder: surface === 'order-status' && cfg.deliveryGuidance ? cfg.codReminder : '',
    deliveryGuidance: cfg.deliveryGuidance,
    support: hasSupport ? support : null,
    tracking: track ? { url: track, label: cfg.trackingLabel } : null,
    upsellHeading: cfg.upsellHeading,
    upsells: cfg.upsells.map((u) => ({
      ...u,
      formattedPrice: u.price != null ? formatAmount(u.price, currency) : '',
    })),
  };
  model.visible = !!(model.cod || model.deliveryGuidance || model.support
    || model.tracking || model.upsells.length);
  return model;
}
