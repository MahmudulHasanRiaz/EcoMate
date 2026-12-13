// COD popup mode (Boss 2026-12-13): storefront popup form
// (name/phone/address/district/thana) -> app server -> Shopify draft order
// completed paymentPending. Native checkout remains merchant-selectable
// (cod_popup | native | both, config.mjs normalizeCodConfig).
//
// SECURITY INVARIANTS:
//  - Client prices/totals are NEVER read. Variant existence, availability
//    and price come from the Admin API; the draft order references
//    variantIds only, so Shopify itself prices the order.
//  - Live guard (phone/IP block + order restriction) runs server-side via
//    the EcoMate bridge before any draft is created. Fail-open by default,
//    merchant fail-closed opt-in (config.cod.failClosed / FAIL_CLOSED env).
//  - Idempotency: client key required; in-memory replay + a draft tag
//    derived from the key so a retry after restart finds the same draft
//    instead of creating a second order.
//  - Rate limiting is in-memory per instance (see README limits).
import { createHash } from 'node:crypto';
import { normalizeBdPhone } from './phone.mjs';
import { canonicalDistrict, canonicalThana } from './districts.mjs';
import { sanitizeAttribution, cartAttributes } from './attribution.mjs';
import { checkoutDecision, codAllowed, siteOnlyRestriction } from './guards.mjs';
import { adminGraphql } from './shopify.mjs';

export const COD_LIMITS = {
  maxLines: 20, maxQtyPerLine: 99, maxTotalQty: 200,
  nameMax: 100, addressMax: 500, noteMax: 500,
};

/** Numeric id or GID -> ProductVariant GID, else null. */
export function variantGid(raw) {
  const s = String(raw ?? '').trim();
  if (/^\d+$/.test(s)) return `gid://shopify/ProductVariant/${s}`;
  const m = s.match(/^gid:\/\/shopify\/ProductVariant\/(\d+)$/);
  return m ? s : null;
}

const cleanText = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Validate + normalise a popup submission against merchant field modes.
 * District/thana: when BOTH are enabled (not 'disabled') and both values
 * are present, the thana must belong to the district (canonical spellings
 * stored). A lone district must be a real district; a lone thana (district
 * disabled) is kept as free text — there is nothing to validate it against.
 * Returns {ok, errors:{field:code}, value}.
 */
export function validateCodSubmission(body = {}, codConfig = {}) {
  const errors = {};
  const districtMode = codConfig.districtField ?? 'optional';
  const thanaMode = codConfig.thanaField ?? 'optional';

  const name = cleanText(body.name, COD_LIMITS.nameMax);
  if (name.length < 2) errors.name = 'name_required';

  const phone = normalizeBdPhone(body.phone ?? '');
  if (!phone) errors.phone = 'invalid_phone';

  const address = cleanText(body.address, COD_LIMITS.addressMax);
  if (address.length < 5) errors.address = 'address_required';

  let district = null;
  let thana = null;
  const rawDistrict = cleanText(body.district, 60);
  const rawThana = cleanText(body.thana, 60);
  if (districtMode !== 'disabled') {
    if (!rawDistrict && districtMode === 'required') errors.district = 'district_required';
    else if (rawDistrict) {
      district = canonicalDistrict(rawDistrict);
      if (!district) errors.district = 'district_unknown';
    }
  }
  if (thanaMode !== 'disabled') {
    if (!rawThana && thanaMode === 'required') errors.thana = 'thana_required';
    else if (rawThana) {
      if (district) {
        thana = canonicalThana(district, rawThana);
        if (!thana) errors.thana = 'thana_not_in_district';
      } else if (!errors.district && districtMode !== 'disabled' && rawDistrict) {
        errors.thana = 'thana_not_in_district'; // district given but invalid
      } else {
        thana = rawThana; // district disabled/absent: free-text thana
      }
    }
  }

  // Items: variantId + quantity ONLY. Any client price/total fields are
  // deliberately not read anywhere in this module.
  const rawItems = Array.isArray(body.items) ? body.items : [];
  const byVariant = new Map();
  for (const item of rawItems.slice(0, COD_LIMITS.maxLines * 2)) {
    const gid = variantGid(item?.variantId ?? item?.id);
    const qty = Math.floor(Number(item?.quantity ?? 1));
    if (!gid || !Number.isFinite(qty) || qty < 1) { errors.items = 'item_invalid'; continue; }
    byVariant.set(gid, (byVariant.get(gid) ?? 0) + Math.min(qty, COD_LIMITS.maxQtyPerLine));
  }
  const items = [...byVariant.entries()].map(([variantId, quantity]) => ({
    variantId, quantity: Math.min(quantity, COD_LIMITS.maxQtyPerLine),
  }));
  if (!items.length && !errors.items) errors.items = 'items_required';
  if (items.length > COD_LIMITS.maxLines) errors.items = 'too_many_items';
  if (items.reduce((a, i) => a + i.quantity, 0) > COD_LIMITS.maxTotalQty) errors.items = 'too_many_items';

  const idempotencyKey = cleanText(body.idempotencyKey, 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/.test(idempotencyKey)) {
    errors.idempotencyKey = 'idempotency_key_required';
  }

  return {
    ok: Object.keys(errors).length === 0,
    errors,
    value: {
      name, phone, address, district, thana, items, idempotencyKey,
      note: cleanText(body.note, COD_LIMITS.noteMax),
      attribution: sanitizeAttribution(body.attribution ?? {}),
      url: typeof body.url === 'string' ? body.url.slice(0, 512) : undefined,
    },
  };
}

/** Stable fingerprint of the order-relevant payload (idempotency conflict). */
export function submissionFingerprint(shop, value) {
  return createHash('sha256').update(JSON.stringify({
    shop, name: value.name, phone: value.phone, address: value.address,
    district: value.district, thana: value.thana, items: value.items,
  })).digest('hex');
}

export function idempotencyTag(shop, key) {
  const h = createHash('sha256').update(`${shop}:${key}`).digest('hex').slice(0, 32);
  return `ecomate-cod-${h}`;
}

/** Fixed-window rate limiter, injectable clock. Per-instance only. */
export class RateLimiter {
  constructor({ limit, windowMs, now = () => Date.now() }) {
    this.limit = limit; this.windowMs = windowMs; this.now = now;
    this.hits = new Map();
  }

  /** Returns {allowed, retryAfterMs}. Counts this attempt when allowed. */
  check(key) {
    const t = this.now();
    const arr = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (arr.length >= this.limit) {
      this.hits.set(key, arr);
      return { allowed: false, retryAfterMs: this.windowMs - (t - arr[0]) };
    }
    arr.push(t);
    this.hits.set(key, arr);
    if (this.hits.size > 10000) { // bound memory under key-spray
      for (const [k, v] of this.hits) if (!v.length || t - v[v.length - 1] >= this.windowMs) this.hits.delete(k);
    }
    return { allowed: true, retryAfterMs: 0 };
  }
}

/**
 * Idempotency store: same key+fingerprint replays the same result (or
 * awaits the in-flight attempt); same key+different fingerprint conflicts.
 * In-memory with TTL — the draft tag is the cross-restart backstop.
 */
export class IdempotencyStore {
  constructor({ ttlMs = 24 * 3600_000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs; this.now = now; this.entries = new Map();
  }

  async run(key, fingerprint, fn) {
    const existing = this.entries.get(key);
    if (existing && this.now() - existing.at < this.ttlMs) {
      if (existing.fingerprint !== fingerprint) {
        const err = new Error('idempotency_key_reused_with_different_payload');
        err.code = 'idempotency_conflict';
        throw err;
      }
      return { result: await existing.promise, replayed: true };
    }
    const promise = Promise.resolve().then(fn);
    this.entries.set(key, { fingerprint, promise, at: this.now() });
    try {
      return { result: await promise, replayed: false };
    } catch (err) {
      // A failed attempt must not poison the key forever — but a draft may
      // already exist Shopify-side; the tag lookup on retry reconciles it.
      this.entries.delete(key);
      throw err;
    }
  }
}

const VARIANT_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on ProductVariant {
      id title sku price availableForSale
      product { id title status }
    }
  }
}`;

/**
 * Server-side variant/price validation via Admin API. Returns priced lines
 * + subtotal in minor units. Throws {code} on unknown/unavailable variant.
 * Inventory quantity is NOT hard-checked: draft orders can oversell by
 * design in Shopify; availableForSale is the merchant-visible gate.
 */
export async function priceItems({ shop, accessToken, items, fetchImpl, graphqlImpl = adminGraphql }) {
  const data = await graphqlImpl({
    shop, accessToken, query: VARIANT_QUERY, fetchImpl,
    variables: { ids: items.map((i) => i.variantId) },
  });
  const nodes = new Map((data?.nodes ?? []).filter(Boolean).map((n) => [n.id, n]));
  const lines = [];
  let subtotalMinor = 0;
  for (const item of items) {
    const v = nodes.get(item.variantId);
    if (!v) { const e = new Error(`variant_not_found:${item.variantId}`); e.code = 'variant_not_found'; throw e; }
    if (v.availableForSale === false || (v.product?.status && v.product.status !== 'ACTIVE')) {
      const e = new Error(`variant_unavailable:${item.variantId}`); e.code = 'variant_unavailable'; throw e;
    }
    const unitMinor = Math.round(Number(v.price) * 100);
    if (!Number.isFinite(unitMinor) || unitMinor < 0) {
      const e = new Error(`variant_price_invalid:${item.variantId}`); e.code = 'variant_price_invalid'; throw e;
    }
    subtotalMinor += unitMinor * item.quantity;
    lines.push({
      variantId: item.variantId, quantity: item.quantity,
      title: v.product?.title ?? v.title ?? '', variantTitle: v.title ?? '',
      sku: v.sku ?? null, unitPrice: unitMinor / 100,
    });
  }
  return { lines, subtotal: subtotalMinor / 100, subtotalMinor };
}

/** DraftOrderInput. Attribution rides customAttributes as per-key
 *  _ecomate_<key> entries (the shape EcoMate order ingest reads from
 *  note_attributes) + the JSON blob, exactly like cart attributes. */
export function buildDraftOrderInput({ shop, value, currency }) {
  const [firstName, ...rest] = value.name.split(' ');
  const shippingAddress = {
    firstName, lastName: rest.join(' ') || firstName,
    address1: value.address,
    city: value.thana || value.district || '',
    province: value.district || undefined,
    country: 'BD', phone: value.phone,
  };
  const attrs = {
    ...cartAttributes(value.attribution),
    _ecomate_source: 'cod_popup',
    _ecomate_payment: 'cod',
    ...(value.district ? { _ecomate_district: value.district } : {}),
    ...(value.thana ? { _ecomate_thana: value.thana } : {}),
  };
  return {
    lineItems: value.items.map((i) => ({ variantId: i.variantId, quantity: i.quantity })),
    shippingAddress,
    billingAddress: shippingAddress,
    phone: value.phone,
    note: [value.note, value.district && `District: ${value.district}`,
      value.thana && `Thana: ${value.thana}`, 'COD popup order (EcoMate)']
      .filter(Boolean).join(' | ').slice(0, 1000),
    customAttributes: Object.entries(attrs).map(([key, val]) => ({ key, value: String(val).slice(0, 512) })),
    tags: ['ecomate', 'cod-popup', idempotencyTag(shop, value.idempotencyKey)],
    sourceName: 'ecomate-cod-popup',
    ...(currency ? { presentmentCurrencyCode: currency } : {}),
  };
}

const DRAFT_CREATE = `mutation($input: DraftOrderInput!) {
  draftOrderCreate(input: $input) {
    draftOrder { id name totalPriceSet { shopMoney { amount currencyCode } } }
    userErrors { field message }
  }
}`;
const DRAFT_COMPLETE = `mutation($id: ID!) {
  draftOrderComplete(id: $id, paymentPending: true) {
    draftOrder {
      id name
      order { id name totalPriceSet { shopMoney { amount currencyCode } } }
    }
    userErrors { field message }
  }
}`;
const DRAFT_BY_TAG = `query($q: String!) {
  draftOrders(first: 1, query: $q) {
    nodes { id name order { id name totalPriceSet { shopMoney { amount currencyCode } } } }
  }
}`;

function orderResult(draft, extra = {}) {
  const order = draft?.order ?? null;
  return {
    draftOrderId: draft?.id ?? null,
    draftOrderName: draft?.name ?? null,
    orderId: order?.id ?? null,
    orderName: order?.name ?? null,
    total: order?.totalPriceSet?.shopMoney?.amount ?? draft?.totalPriceSet?.shopMoney?.amount ?? null,
    currency: order?.totalPriceSet?.shopMoney?.currencyCode
      ?? draft?.totalPriceSet?.shopMoney?.currencyCode ?? null,
    paymentStatus: 'pending',
    ...extra,
  };
}

async function completeDraft(args, draftId) {
  const out = await args.graphqlImpl({
    shop: args.shop, accessToken: args.accessToken,
    query: DRAFT_COMPLETE, variables: { id: draftId }, fetchImpl: args.fetchImpl,
  });
  const result = out?.draftOrderComplete;
  if (result?.userErrors?.length) {
    const e = new Error(result.userErrors.map((u) => u.message).join('; '));
    e.code = 'draft_complete_failed'; e.draftOrderId = draftId;
    throw e;
  }
  if (!result?.draftOrder?.order) {
    const e = new Error('draft_complete_no_order');
    e.code = 'draft_complete_failed'; e.draftOrderId = draftId;
    throw e;
  }
  return orderResult(result.draftOrder);
}

/**
 * Create the COD order: tag lookup (idempotent retry) -> draftOrderCreate
 * -> draftOrderComplete(paymentPending:true). Caller must have validated
 * the submission, priced items and run the guard first.
 */
export async function createCodOrder({ shop, accessToken, value, currency, fetchImpl, graphqlImpl = adminGraphql }) {
  const args = { shop, accessToken, fetchImpl, graphqlImpl };
  // Cross-restart idempotency: a previous attempt's draft carries the tag.
  try {
    const found = await graphqlImpl({
      shop, accessToken, query: DRAFT_BY_TAG, fetchImpl,
      variables: { q: `tag:'${idempotencyTag(shop, value.idempotencyKey)}'` },
    });
    const draft = found?.draftOrders?.nodes?.[0];
    if (draft?.order) return orderResult(draft, { replayed: true });
    if (draft?.id) return { ...(await completeDraft(args, draft.id)), replayed: true };
  } catch (err) {
    if (err?.code === 'draft_complete_failed') throw err;
    // Lookup is a backstop (search indexing can lag); failure must not
    // block a first order. In-memory idempotency still applies.
  }
  const created = await graphqlImpl({
    shop, accessToken, query: DRAFT_CREATE, fetchImpl,
    variables: { input: buildDraftOrderInput({ shop, value, currency }) },
  });
  const result = created?.draftOrderCreate;
  if (result?.userErrors?.length || !result?.draftOrder?.id) {
    const e = new Error(result?.userErrors?.map((u) => u.message).join('; ') || 'draft_create_failed');
    e.code = 'draft_create_failed';
    throw e;
  }
  return completeDraft(args, result.draftOrder.id);
}

/**
 * Live guard for a COD submission: EcoMate contact/restriction verdicts
 * (+ site_only local count when EcoMate defers) and the COD ceiling on the
 * SERVER-priced subtotal. Bridge outage -> fail-open unless failClosed.
 */
export async function evaluateCodGuard({
  bridge, config, phone, ip = '', subtotal, failClosed = false,
  recentOrdersImpl = null, shop, accessToken,
}) {
  if (!codAllowed(subtotal, config?.guards?.codCeiling)) {
    return {
      allowed: false, reason: 'cod_ceiling',
      message: `Cash on delivery is available for orders up to ${config.guards.codCeiling.maxAmount} ${config.currency ?? ''}.`.trim(),
    };
  }
  let contact; let restriction; let bridgeError = false;
  try {
    [contact, restriction] = await Promise.all([
      bridge.contactCheck(phone, ip),
      bridge.restrictionCheck(phone, ip),
    ]);
    if (restriction?.deferToSite && restriction.enabled && recentOrdersImpl) {
      const since = new Date(Date.now() - restriction.timeWindowMinutes * 60_000).toISOString();
      const orders = await recentOrdersImpl({ shop, accessToken, sinceIso: since });
      const local = siteOnlyRestriction({
        orders, phone, maxOrders: restriction.maxOrders,
        timeWindowMinutes: restriction.timeWindowMinutes,
      });
      if (!local.allowed) restriction = { ...restriction, allowed: false, reason: 'order_restriction' };
    }
  } catch {
    bridgeError = true;
  }
  return checkoutDecision({
    contact, restriction, phoneValid: true, bridgeError, failClosed,
    messages: {
      orderBlockPhone: config?.blockingMessages?.orderBlockPhone,
      ip_blocked: config?.blockingMessages?.orderBlockIp,
    },
  });
}

function leadItems(items = []) {
  // No client prices into the lead either; EcoMate shows items for
  // follow-up, the priced truth is the Shopify order.
  return (Array.isArray(items) ? items : []).slice(0, COD_LIMITS.maxLines)
    .map((i) => {
      const gid = variantGid(i?.variantId ?? i?.id);
      return gid ? { id: gid.split('/').pop(), quantity: Math.min(Math.max(Math.floor(Number(i.quantity) || 1), 1), COD_LIMITS.maxQtyPerLine) } : null;
    }).filter(Boolean);
}

function leadFingerprint(value) {
  return value.attribution?.ctx_id || `cod-popup:${value.phone}`;
}

/**
 * Incomplete lead capture on valid phone (popup blur / pre-submit).
 * Invalid phone captures nothing — same rule as EcoMate backend.
 */
export async function captureCodLead({ bridge, config, body = {} }) {
  if (config?.cod?.mode === 'native') return { status: 403, body: { accepted: false, error: 'cod_popup_disabled' } };
  if (config?.guards?.incompleteCapture?.enabled === false) {
    return { status: 200, body: { accepted: false, status: 'disabled' } };
  }
  const phone = normalizeBdPhone(body.phone ?? '');
  if (!phone) return { status: 422, body: { accepted: false, error: 'invalid_phone' } };
  const district = canonicalDistrict(body.district ?? '');
  const thana = district ? canonicalThana(district, body.thana ?? '') : null;
  const attribution = sanitizeAttribution(body.attribution ?? {});
  const out = await bridge.incompleteOrder({
    action: 'capture', phone,
    name: cleanText(body.name, COD_LIMITS.nameMax) || undefined,
    address: {
      line1: cleanText(body.address, COD_LIMITS.addressMax),
      city: thana || cleanText(body.thana, 60), district: district || '',
      country: 'BD',
    },
    items: leadItems(body.items),
    fingerprint: attribution.ctx_id || `cod-popup:${phone}`,
    ctxId: attribution.ctx_id,
    url: typeof body.url === 'string' ? body.url.slice(0, 512) : undefined,
    paymentMethod: 'cod',
  });
  return { status: 200, body: { accepted: true, ...out } };
}

const ERROR_STATUS = {
  variant_not_found: 422, variant_unavailable: 422, variant_price_invalid: 422,
  guard_blocked: 403, idempotency_conflict: 409,
  draft_create_failed: 502, draft_complete_failed: 502,
};

/**
 * Full COD order placement. Returns {status, body}; never throws for
 * expected failures. Order of operations is deliberate:
 * validate -> idempotency -> Admin price check -> lead capture ->
 * live guard -> draft create/complete -> lead close.
 */
export async function placeCodOrder({
  shop, accessToken, bridge, config, body = {}, ip = '',
  failClosed = false, fetchImpl, graphqlImpl = adminGraphql,
  recentOrdersImpl = null, idempotency = new IdempotencyStore(),
}) {
  if (config?.cod?.mode === 'native') {
    return { status: 403, body: { ok: false, error: 'cod_popup_disabled', mode: 'native' } };
  }
  const { ok, errors, value } = validateCodSubmission(body, config?.cod ?? {});
  if (!ok) return { status: 422, body: { ok: false, error: 'validation_failed', errors } };

  const effectiveFailClosed = failClosed || config?.cod?.failClosed === true;
  try {
    const { result, replayed } = await idempotency.run(
      `${shop}:${value.idempotencyKey}`,
      submissionFingerprint(shop, value),
      async () => {
        const priced = await priceItems({ shop, accessToken, items: value.items, fetchImpl, graphqlImpl });
        // Lead first: if the guard then blocks, EcoMate still has the
        // lead for manual follow-up. Best-effort, never blocks the order.
        if (config?.guards?.incompleteCapture?.enabled !== false) {
          await bridge.incompleteOrder({
            action: 'capture', phone: value.phone, name: value.name,
            address: {
              line1: value.address, city: value.thana || '', district: value.district || '', country: 'BD',
            },
            items: priced.lines.map((l) => ({
              id: l.variantId.split('/').pop(), sku: l.sku ?? undefined,
              name: l.title, price: l.unitPrice, quantity: l.quantity,
            })),
            fingerprint: leadFingerprint(value), ctxId: value.attribution.ctx_id,
            url: value.url, paymentMethod: 'cod',
          }).catch(() => {});
        }
        const decision = await evaluateCodGuard({
          bridge, config, phone: value.phone, ip, subtotal: priced.subtotal,
          failClosed: effectiveFailClosed, recentOrdersImpl, shop, accessToken,
        });
        if (!decision.allowed) {
          const e = new Error(decision.message || 'guard_blocked');
          e.code = 'guard_blocked'; e.decision = decision;
          throw e;
        }
        const order = await createCodOrder({
          shop, accessToken, value, currency: config?.currency, fetchImpl, graphqlImpl,
        });
        // Close the lead (orders/create webhook also closes; duplicate
        // complete is a no-op supersede count in EcoMate).
        await bridge.incompleteOrder({
          action: 'complete', phone: value.phone,
          fingerprint: leadFingerprint(value),
          externalOrderId: order.orderId ? order.orderId.split('/').pop() : undefined,
        }).catch(() => {});
        return {
          ok: true, ...order,
          subtotal: priced.subtotal, currency: order.currency ?? config?.currency ?? 'BDT',
          lines: priced.lines, guard: decision.reason ?? 'allowed',
        };
      },
    );
    return { status: replayed || result.replayed ? 200 : 201, body: { ...result, replayed: replayed || !!result.replayed } };
  } catch (err) {
    const status = ERROR_STATUS[err?.code] ?? 502;
    return {
      status,
      body: {
        ok: false, error: err?.code ?? 'cod_order_failed',
        message: err?.decision?.message ?? String(err?.message ?? err),
        ...(err?.decision?.reason ? { reason: err.decision.reason } : {}),
        ...(err?.decision?.supportPhone ? { supportPhone: err.decision.supportPhone } : {}),
        ...(err?.draftOrderId ? { draftOrderId: err.draftOrderId } : {}),
      },
    };
  }
}
