// Checkout guards: consent gate, COD ceiling, order restriction (site_only
// local count), duplicate-pixel / built-in data-sharing detection heuristics.
import { normalizeBdPhone, phoneVariants } from './phone.mjs';

/**
 * Consent gate. Shopify customer privacy: marketing events may only fire
 * when the visitor allowed marketing/analytics processing where consent
 * applies. When EcoMate config says consent is not required (BD default),
 * events flow; an explicit decline always wins.
 * @param {{required?:boolean, marketingAllowed?:boolean, analyticsAllowed?:boolean, optedOut?:boolean}} c
 */
export function consentAllows(c = {}) {
  if (c.optedOut) return false;
  if (!c.required) return true;
  return c.marketingAllowed === true || c.analyticsAllowed === true;
}

/** COD ceiling: hide/block cash-on-delivery above the tenant ceiling. */
export function codAllowed(total, codCeiling = {}) {
  if (!codCeiling?.enabled) return true;
  const max = Number(codCeiling.maxAmount) || 0;
  if (max <= 0) return true;
  return Number(total) <= max;
}

export function isCodGateway(name = '') {
  return /cash on delivery|\bcod\b/i.test(String(name));
}

/**
 * site_only order restriction: count this shop's recent orders for the phone
 * (Admin API order list fetched by the app server) inside the window.
 * Global mode is judged by EcoMate (bridge restriction-check) instead.
 */
export function siteOnlyRestriction({ orders = [], phone, maxOrders, timeWindowMinutes, now = Date.now() }) {
  const variants = new Set(phoneVariants(phone));
  if (!variants.size) return { allowed: true, count: 0 };
  const since = now - (Number(timeWindowMinutes) || 1440) * 60_000;
  let count = 0;
  for (const o of orders) {
    const created = Date.parse(o?.createdAt ?? o?.created_at ?? '');
    if (!Number.isFinite(created) || created < since) continue;
    const phones = [o?.phone, o?.customer?.phone, o?.shippingAddress?.phone, o?.billingAddress?.phone]
      .filter(Boolean)
      .flatMap((p) => phoneVariants(p));
    if (phones.some((p) => variants.has(p))) count += 1;
  }
  return { allowed: count < (Number(maxOrders) || 1), count };
}

/**
 * Combine bridge verdicts into one checkout decision for the UI extension.
 * Fail-open by default (Woo companion default: protect merchant revenue on
 * EcoMate outage); failClosed is an explicit tenant/app setting.
 */
export function checkoutDecision({ contact, restriction, phoneValid, bridgeError, failClosed = false, messages = {} }) {
  if (phoneValid === false) {
    return { allowed: false, reason: 'invalid_phone', message: messages.invalidPhone || 'Please enter a valid Bangladeshi mobile number (01XXXXXXXXX).' };
  }
  if (bridgeError) {
    return failClosed
      ? { allowed: false, reason: 'bridge_unavailable', message: messages.unavailable || 'Checkout is temporarily unavailable. Please try again shortly.' }
      : { allowed: true, reason: 'bridge_unavailable_fail_open' };
  }
  if (contact?.blocked) {
    const reason = contact.reasons?.[0] ?? 'phone_blocked';
    return { allowed: false, reason, message: messages[reason] || messages.orderBlockPhone || 'This order cannot be placed. Please contact the store.' };
  }
  if (restriction && restriction.allowed === false) {
    return {
      allowed: false,
      reason: restriction.reason ?? 'order_restriction',
      message: restriction.message || messages.orderRestriction || 'You have placed an order recently. Please wait before ordering again.',
      supportPhone: restriction.supportPhone,
    };
  }
  return { allowed: true, deferToSite: restriction?.deferToSite === true, restriction };
}

export function validPhoneForCheckout(phone, phoneValidation = {}) {
  if (phoneValidation?.enabled === false) return true;
  if (!phone) return true; // not entered yet — don't block empty field
  return normalizeBdPhone(phone) !== null;
}

/**
 * Buyer IP for checkout block/restriction checks. Checkout extensions
 * expose no buyer-IP API, but their fetch to the app server arrives FROM
 * the buyer, so the request IP (x-forwarded-for first hop when behind a
 * proxy, else socket address) is the best available signal — same source
 * the pixel-event mirror already uses for Meta CAPI client_ip_address.
 * An explicit body.ip (future Shopify API) wins. Returns '' when unknown
 * so bridge checks simply skip the IP leg instead of guessing.
 */
export function clientIpFrom({ bodyIp, forwardedFor, remoteAddress } = {}) {
  const clean = (v) => {
    const s = String(v ?? '').trim().replace(/^::ffff:/, '');
    return /^[0-9a-fA-F.:]{3,45}$/.test(s) ? s : '';
  };
  return clean(bodyIp)
    || clean(String(forwardedFor ?? '').split(',')[0])
    || clean(remoteAddress);
}

/**
 * Duplicate-source detection (onboarding). Shopify does not expose the
 * Facebook/Google/TikTok channel "data sharing" toggle via Admin API, so
 * detection is heuristic + a mandatory manual checklist in the README:
 *  - other apps' web pixels present (GraphQL webPixels)
 *  - script tags that look like pixel loaders
 * Returns warnings; never silently assumes built-in sharing is off.
 */
export function duplicateWarnings({ webPixels = [], scriptTags = [], ownAppId } = {}) {
  const warnings = [];
  for (const px of webPixels) {
    const appId = px?.app?.id ?? px?.appId;
    if (ownAppId && String(appId) === String(ownAppId)) continue;
    warnings.push({
      code: 'other_web_pixel',
      message: `Another web pixel is active (${px?.app?.title ?? appId ?? 'unknown app'}). Duplicate events will double-count; remove it or turn its data sharing off.`,
    });
  }
  for (const st of scriptTags) {
    const src = String(st?.src ?? '');
    if (/connect\.facebook\.net|analytics\.tiktok\.com|googletagmanager\.com|clarity\.ms/i.test(src)) {
      warnings.push({
        code: 'pixel_script_tag',
        message: `Theme/script-tag pixel loader detected (${src.slice(0, 120)}). Remove it — EcoMate sends these events.`,
      });
    }
  }
  warnings.push({
    code: 'builtin_data_sharing_manual_check',
    message: 'Manual check required: Shopify Settings → Customer events / Facebook & Instagram / Google & YouTube / TikTok channels — built-in data sharing must be OFF, otherwise Shopify fires its own Purchase outside EcoMate control. Shopify does not expose this toggle via API.',
  });
  return warnings;
}
