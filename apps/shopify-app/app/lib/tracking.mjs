// Dual-number order tracking (Boss decision 2026-12-15).
//
// Storefront path: theme tracking page -> Shopify app proxy
// /apps/ecomate/track -> this app POST /proxy/track (signed query).
// The shopper may enter EITHER the Shopify order number (#1001) OR the
// EcoMate order number (displayId, e.g. ORD-260101-0001); the phone used
// for the order must match in both cases. A phone mismatch and a missing
// order return the SAME generic not_found — existence is never revealed.
//
// Where the EcoMate number/status live on the Shopify order (written by
// EcoMate backend status push, future; read here today):
//   metafield  ecomate.order_number  (single_line_text)  display value
//   metafield  ecomate.status        (single_line_text)  EcoMate status
//   tag        ecomate-order:<number>                    SEARCHABLE key
//   tag        ecomate-status:<status>                   fallback status
// The tag is the lookup key: Admin order search cannot reliably search
// arbitrary order metafields, so a metafield alone is not findable.
// Shopify has no custom order statuses, so when no EcoMate status is
// present the status is derived from fulfillment/financial state and is
// never presented as an EcoMate status.
//
// Standalone theme stores (app installed, EcoMate NOT linked) still get
// Shopify-number tracking: lookup needs only the shop's Admin token.
// Protected customer data approval is required for Shopify to release
// order phone numbers; without it phones arrive null and every lookup
// is an honest generic not_found (never fabricated).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { normalizeBdPhone, asciiDigits } from './phone.mjs';
import { adminGraphql } from './shopify.mjs';

/**
 * Verify a Shopify app-proxy signature. Different from OAuth HMAC:
 * params (minus signature) become `key=value` strings, repeated keys
 * collapse to comma-joined values, the strings are sorted and
 * concatenated with NO separator, then hex HMAC-SHA256 with the app
 * secret. Timestamp freshness (90s, Shopify's own library bound) stops
 * a captured signed URL being replayed; the POST body is not signed,
 * so callers must still rate-limit and phone-match server-side.
 */
export function verifyAppProxySignature(searchParams, secret, { now = Date.now(), maxAgeSeconds = 90 } = {}) {
  if (!secret || !searchParams) return false;
  const entries = typeof searchParams.entries === 'function'
    ? [...searchParams.entries()]
    : Object.entries(searchParams).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]]));
  const byKey = new Map();
  for (const [k, v] of entries) {
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(String(v ?? ''));
  }
  const signature = byKey.get('signature')?.[0];
  const timestamp = Number(byKey.get('timestamp')?.[0]);
  if (!signature || !Number.isFinite(timestamp)) return false;
  if (Math.abs(now / 1000 - timestamp) > maxAgeSeconds) return false;
  byKey.delete('signature');
  const message = [...byKey.entries()].map(([k, vs]) => `${k}=${vs.join(',')}`).sort().join('');
  const digest = createHmac('sha256', secret).update(message).digest('hex');
  const a = Buffer.from(digest);
  const b = Buffer.from(String(signature));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Trim, ASCII-fold Bangla digits, drop a leading # for comparison. */
export function normalizeOrderNumberInput(raw) {
  return asciiDigits(raw).trim().replace(/\s+/g, '').slice(0, 64);
}

const escapeSearchValue = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/**
 * Admin order-search queries that could hold this number, most specific
 * first. Every candidate order is phone-checked before anything is
 * returned, so extra candidates cost queries, never privacy.
 */
export function candidateSearchQueries(rawInput) {
  const input = normalizeOrderNumberInput(rawInput);
  if (!input) return [];
  const bare = input.replace(/^#/, '');
  const queries = [];
  if (/^\d+$/.test(bare)) queries.push(`name:${escapeSearchValue(`#${bare}`)}`);
  else queries.push(`name:${escapeSearchValue(input)}`);
  // EcoMate number: searchable tag written by the backend status push.
  queries.push(`tag:${escapeSearchValue(`ecomate-order:${input}`)}`);
  if (bare !== input) queries.push(`tag:${escapeSearchValue(`ecomate-order:${bare}`)}`);
  return [...new Set(queries)];
}

/** EcoMate number/status carried in order tags (searchable fallback). */
export function parseEcoMateTags(tags) {
  const list = Array.isArray(tags) ? tags : String(tags ?? '').split(',');
  let orderNumber = null;
  let status = null;
  for (const raw of list) {
    const tag = String(raw).trim();
    const m = /^ecomate-order:(.+)$/i.exec(tag);
    if (m) orderNumber = m[1].trim();
    const s = /^ecomate-status:(.+)$/i.exec(tag);
    if (s) status = s[1].trim();
  }
  return { orderNumber, status };
}

// EcoMate's 16 statuses (same-to-same with Eco-Fashion) collapsed onto
// the 4-step customer timeline: Order placed -> Preparing -> On its way
// -> Delivered. Terminal-bad statuses get no fake journey (stage null).
const STAGE_OF = {
  pending: 0, payment_pending: 0, payment_verifying: 0,
  hold: 0, recall: 0, no_response: 0, confirmed: 0,
  packed: 1, packing: 1, packing_hold: 1, preparing: 1, processing: 1,
  shipping: 2, shipped: 2, partial: 2, out_for_delivery: 2,
  delivered: 3, completed: 3,
};
const TERMINAL_BAD = new Set(['cancelled', 'canceled', 'return_pending', 'returned', 'damaged', 'refunded', 'voided']);
const STATUS_LABEL = {
  pending: 'Order placed', payment_pending: 'Payment pending',
  payment_verifying: 'Payment verifying', hold: 'On hold', recall: 'On hold',
  no_response: 'Order placed', confirmed: 'Confirmed', packed: 'Preparing',
  packing: 'Preparing', packing_hold: 'Preparing', preparing: 'Preparing',
  processing: 'Preparing', shipping: 'On its way', shipped: 'On its way',
  partial: 'On its way', out_for_delivery: 'Out for delivery',
  delivered: 'Delivered', completed: 'Delivered', cancelled: 'Cancelled',
  canceled: 'Cancelled', return_pending: 'Return pending',
  returned: 'Returned', damaged: 'Damaged', refunded: 'Refunded', voided: 'Voided',
};

export function normalizeStatusSlug(raw) {
  return String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/**
 * Resolve the public status for one order. EcoMate status (metafield,
 * then tag) wins when present; otherwise Shopify fulfillment/financial
 * state maps onto the same timeline. `source` says which — the theme
 * shows the label either way, never an invented EcoMate status.
 */
export function mapOrderStatus(order) {
  const tags = parseEcoMateTags(order?.tags);
  const ecomateRaw = order?.ecomateStatusMetafield?.value ?? order?.metafields?.status ?? tags.status;
  const ecomate = normalizeStatusSlug(ecomateRaw);
  if (ecomate && (ecomate in STAGE_OF || TERMINAL_BAD.has(ecomate))) {
    return {
      status: ecomate === 'completed' ? 'delivered' : ecomate,
      statusLabel: STATUS_LABEL[ecomate] ?? ecomate,
      timelineStage: TERMINAL_BAD.has(ecomate) ? null : STAGE_OF[ecomate],
      terminal: TERMINAL_BAD.has(ecomate),
      source: 'ecomate',
    };
  }
  if (order?.cancelledAt) {
    return { status: 'cancelled', statusLabel: 'Cancelled', timelineStage: null, terminal: true, source: 'shopify' };
  }
  const fulfillment = normalizeStatusSlug(order?.displayFulfillmentStatus);
  const financial = normalizeStatusSlug(order?.displayFinancialStatus);
  if (fulfillment === 'fulfilled') {
    // Shopify "fulfilled" = handed to courier, NOT delivered. Claiming
    // Delivered here would be a false customer-facing status.
    return { status: 'shipping', statusLabel: 'On its way', timelineStage: 2, terminal: false, source: 'shopify' };
  }
  if (fulfillment === 'partially_fulfilled' || fulfillment === 'in_progress' || fulfillment === 'on_hold' || fulfillment === 'scheduled') {
    return { status: 'preparing', statusLabel: 'Preparing', timelineStage: 1, terminal: false, source: 'shopify' };
  }
  if (fulfillment === 'restocked') {
    return { status: 'returned', statusLabel: 'Returned', timelineStage: null, terminal: true, source: 'shopify' };
  }
  if (financial === 'refunded' || financial === 'voided') {
    return { status: financial, statusLabel: STATUS_LABEL[financial], timelineStage: null, terminal: true, source: 'shopify' };
  }
  return { status: 'pending', statusLabel: 'Order placed', timelineStage: 0, terminal: false, source: 'shopify' };
}

/** Every phone Shopify may hold for the buyer, BD-normalised. */
export function orderPhones(order) {
  const raw = [
    order?.phone,
    order?.customer?.phone,
    order?.shippingAddress?.phone,
    order?.billingAddress?.phone,
  ];
  return [...new Set(raw.map((p) => normalizeBdPhone(p ?? '')).filter(Boolean))];
}

export function orderPhoneMatches(order, normalizedPhone) {
  return !!normalizedPhone && orderPhones(order).includes(normalizedPhone);
}

const ORDER_FIELDS = `
  id name createdAt updatedAt cancelledAt tags
  displayFulfillmentStatus displayFinancialStatus
  phone customer { phone }
  shippingAddress { phone } billingAddress { phone }
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  lineItems(first: 100) { nodes { quantity } }
  fulfillments(first: 5) { trackingInfo { company number url } }
  ecomateOrderNumber: metafield(namespace: "ecomate", key: "order_number") { value }
  ecomateStatusMetafield: metafield(namespace: "ecomate", key: "status") { value }
`;

export async function searchOrders({ shop, accessToken, query, fetchImpl = fetch, graphqlImpl }) {
  const run = graphqlImpl ?? ((args) => adminGraphql({ ...args, fetchImpl }));
  const data = await run({
    shop, accessToken, fetchImpl,
    query: `query($q: String!) { orders(first: 5, query: $q, sortKey: CREATED_AT, reverse: true) { nodes { ${ORDER_FIELDS} } } }`,
    variables: { q: query },
  });
  return data?.orders?.nodes ?? [];
}

/** Public payload allowlist — no name, address, email or phone, ever. */
export function publicTrackingPayload(order) {
  const tags = parseEcoMateTags(order?.tags);
  const ecomateOrderNumber = order?.ecomateOrderNumber?.value ?? order?.metafields?.orderNumber ?? tags.orderNumber ?? null;
  const mapped = mapOrderStatus(order);
  const money = order?.currentTotalPriceSet?.shopMoney;
  const tracking = (order?.fulfillments ?? [])
    .flatMap((f) => f?.trackingInfo ?? [])
    .find((t) => t && (t.url || t.number));
  return {
    found: true,
    shopifyOrderNumber: order?.name ?? null,
    ecomateOrderNumber: ecomateOrderNumber || null,
    status: mapped.status,
    statusLabel: mapped.statusLabel,
    statusSource: mapped.source,
    timelineStage: mapped.timelineStage,
    terminal: mapped.terminal,
    placedAt: order?.createdAt ?? null,
    updatedAt: order?.updatedAt ?? null,
    itemCount: (order?.lineItems?.nodes ?? []).reduce((n, li) => n + (Number(li?.quantity) || 0), 0),
    total: money ? { amount: Number(money.amount), currency: money.currencyCode ?? 'BDT' } : null,
    tracking: tracking
      ? { company: tracking.company ?? null, number: tracking.number ?? null, url: tracking.url ?? null }
      : null,
  };
}

/**
 * Lookup by Shopify OR EcoMate number + matching BD phone.
 * Returns {status, body}: 200 found payload, or the generic
 * 404 {found:false,error:'not_found'} for missing order, phone
 * mismatch and invalid input alike.
 */
export async function lookupOrderTracking({ shop, accessToken, orderNumber, phone, fetchImpl = fetch, graphqlImpl }) {
  const notFound = { status: 404, body: { found: false, error: 'not_found' } };
  const normalizedPhone = normalizeBdPhone(phone ?? '');
  const queries = candidateSearchQueries(orderNumber);
  if (!normalizedPhone || !queries.length) return notFound;
  const seen = new Set();
  for (const query of queries) {
    const orders = await searchOrders({ shop, accessToken, query, fetchImpl, graphqlImpl });
    for (const order of orders) {
      if (!order || seen.has(order.id)) continue;
      seen.add(order.id);
      if (orderPhoneMatches(order, normalizedPhone)) {
        return { status: 200, body: publicTrackingPayload(order) };
      }
    }
  }
  return notFound;
}
