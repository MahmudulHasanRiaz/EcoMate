// Shared pure model for the thank-you + order-status modules.
// Mirrors app/lib/thankyou.mjs (the server-side source of truth, unit
// tested there) — duplicated because Shopify extension bundling cannot
// import from outside the extension directory. Keep the two in sync;
// tests/thankyou.test.mjs asserts this copy's behaviour too.
//
// Platform limits: thank-you exposes total + payment option TYPE only
// (COD = paymentOnDelivery, or manualPayment when merchant config says
// manual means COD). Order-status exposes neither total nor payment
// method, so it shows guidance/support/tracking/upsell + a generic COD
// reminder, never an amount. Upsell is a product link — these surfaces
// cannot mutate the order (no one-click add).

const text = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function safeUrl(v) {
  const s = text(v, 1000);
  if (!s) return '';
  if (/^\/(?!\/)/.test(s)) return s;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' ? u.toString() : '';
  } catch { return ''; }
}

export function normalizeConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const upsells = (Array.isArray(r.upsells) ? r.upsells : [])
    .map((u) => {
      if (!u || typeof u !== 'object') return null;
      const title = text(u.title, 160);
      const url = safeUrl(u.url);
      if (!title || !url) return null;
      const price = Number(u.price);
      return {
        title, url,
        price: Number.isFinite(price) && price > 0 ? price : null,
        imageUrl: safeUrl(u.imageUrl) || null,
      };
    })
    .filter(Boolean)
    .slice(0, 4);
  const tpl = text(r.trackingUrlTemplate ?? r.trackingUrl, 1000);
  const tplOk = /^https:\/\/[^\s]+$/i.test(tpl.replace(/\{(order|confirmation|shop)\}/g, 'x'));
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
    trackingUrlTemplate: tplOk ? tpl : '',
    trackingLabel: text(r.trackingLabel, 80) || 'Track your order',
    upsellHeading: text(r.upsellHeading, 120) || 'You may also like',
    upsells,
  };
}

export function formatAmount(amount, currency = 'BDT') {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '';
  const f = n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  return currency ? `${f} ${currency}` : f;
}

function whatsappUrl(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  const intl = digits.startsWith('880') ? digits : (digits.startsWith('0') ? `88${digits}` : digits);
  return `https://wa.me/${intl}`;
}

export function buildModel({ config, surface = 'thank-you', totalAmount, currency = 'BDT', paymentTypes = [], orderName = '', confirmationNumber = '', shop = '' } = {}) {
  const cfg = normalizeConfig(config);
  if (!cfg.enabled) return { visible: false };
  const isCod = paymentTypes.includes('paymentOnDelivery')
    || (cfg.manualPaymentIsCod && paymentTypes.includes('manualPayment'));
  const cod = surface === 'thank-you' && cfg.showCodAmount && isCod
    && Number.isFinite(Number(totalAmount)) && Number(totalAmount) > 0
    ? {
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
  const trackingUrl = cfg.trackingUrlTemplate
    ? safeUrl(cfg.trackingUrlTemplate
      .replaceAll('{order}', encodeURIComponent(String(orderName).replace(/^#/, '')))
      .replaceAll('{confirmation}', encodeURIComponent(String(confirmationNumber)))
      .replaceAll('{shop}', encodeURIComponent(String(shop))))
    : '';
  const model = {
    visible: false,
    heading: cfg.heading,
    cod,
    codReminder: surface === 'order-status' && cfg.deliveryGuidance ? cfg.codReminder : '',
    deliveryGuidance: cfg.deliveryGuidance,
    support: (support.phone || support.email || support.whatsappUrl) ? support : null,
    tracking: trackingUrl ? { url: trackingUrl, label: cfg.trackingLabel } : null,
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

/** Parse the ecomate.thank_you shop metafield value ({currency, thankYou}). */
export function configFromMetafield(appMetafields) {
  const entry = (appMetafields || []).find(
    (m) => m?.metafield?.namespace === 'ecomate' && m?.metafield?.key === 'thank_you',
  );
  if (!entry?.metafield?.value) return null;
  try {
    const parsed = JSON.parse(entry.metafield.value);
    return { currency: parsed.currency, thankYou: parsed.thankYou ?? parsed };
  } catch { return null; }
}
