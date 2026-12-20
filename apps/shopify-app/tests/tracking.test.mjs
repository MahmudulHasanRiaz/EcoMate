import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  verifyAppProxySignature, candidateSearchQueries, parseEcoMateTags,
  mapOrderStatus, lookupOrderTracking, publicTrackingPayload,
} from '../app/lib/tracking.mjs';

const SECRET = 'proxy-secret';
function signProxy(params, secret = SECRET) {
  const message = Object.entries(params).map(([k, v]) => `${k}=${v}`).sort().join('');
  return createHmac('sha256', secret).update(message).digest('hex');
}
function proxyParams(overrides = {}) {
  const params = {
    shop: 'demo.myshopify.com', path_prefix: '/apps/ecomate',
    logged_in_customer_id: '', timestamp: String(Math.floor(Date.now() / 1000)),
    ...overrides,
  };
  params.signature = signProxy(params);
  return new URLSearchParams(params);
}

test('app proxy signature: Shopify documented example + freshness', () => {
  // Shopify docs worked example (secret "hush").
  const docs = new URLSearchParams(
    'extra=1&extra=2&shop=shop-name.myshopify.com&logged_in_customer_id=1'
    + '&path_prefix=%2Fapps%2Fawesome_reviews&timestamp=1317327555'
    + '&signature=4c68c8624d737112c91818c11017d24d334b524cb5c2b8ba08daa056f7395ddb');
  assert.equal(verifyAppProxySignature(docs, 'hush', { now: 1317327555 * 1000 }), true);
  assert.equal(verifyAppProxySignature(docs, 'wrong', { now: 1317327555 * 1000 }), false);
  // Stale timestamp rejected even with a valid signature.
  assert.equal(verifyAppProxySignature(proxyParams(), SECRET, { now: Date.now() + 10 * 60_000 }), false);
  assert.equal(verifyAppProxySignature(proxyParams(), SECRET), true);
  const tampered = proxyParams(); tampered.set('shop', 'evil.myshopify.com');
  assert.equal(verifyAppProxySignature(tampered, SECRET), false);
});

test('candidate queries cover Shopify number and EcoMate tag', () => {
  assert.deepEqual(candidateSearchQueries('#1001'),
    ["name:'#1001'", "tag:'ecomate-order:#1001'", "tag:'ecomate-order:1001'"]);
  assert.deepEqual(candidateSearchQueries('ORD-260101-0001'),
    ["name:'ORD-260101-0001'", "tag:'ecomate-order:ORD-260101-0001'"]);
  assert.deepEqual(candidateSearchQueries('  '), []);
  // Quote in input cannot break out of the search value.
  assert.ok(candidateSearchQueries("x' OR name:'#1")[1].includes("\\'"));
});

test('ecomate tags parse number + status', () => {
  assert.deepEqual(parseEcoMateTags('EcoMate, ecomate-order:ORD-1, ecomate-status:shipping'),
    { orderNumber: 'ORD-1', status: 'shipping' });
  assert.deepEqual(parseEcoMateTags(['vip']), { orderNumber: null, status: null });
});

test('status mapping: ecomate wins, shopify fulfilled is not delivered', () => {
  assert.equal(mapOrderStatus({ ecomateStatusMetafield: { value: 'packed' } }).timelineStage, 1);
  assert.equal(mapOrderStatus({ tags: 'ecomate-status:delivered' }).status, 'delivered');
  assert.equal(mapOrderStatus({ ecomateStatusMetafield: { value: 'Shipped' } }).statusLabel, 'On its way');
  const cancelled = mapOrderStatus({ ecomateStatusMetafield: { value: 'cancelled' } });
  assert.deepEqual([cancelled.timelineStage, cancelled.terminal], [null, true]);
  const fulfilled = mapOrderStatus({ displayFulfillmentStatus: 'FULFILLED', displayFinancialStatus: 'PAID' });
  assert.deepEqual([fulfilled.status, fulfilled.timelineStage, fulfilled.source], ['shipping', 2, 'shopify']);
  assert.equal(mapOrderStatus({ displayFulfillmentStatus: 'UNFULFILLED' }).timelineStage, 0);
  assert.equal(mapOrderStatus({ cancelledAt: '2026-01-01T00:00:00Z' }).status, 'cancelled');
  // Unknown ecomate value never overrides honest shopify mapping.
  assert.equal(mapOrderStatus({ ecomateStatusMetafield: { value: 'whatever' }, displayFulfillmentStatus: 'FULFILLED' }).source, 'shopify');
});

const ORDER = {
  id: 'gid://shopify/Order/1', name: '#1001',
  createdAt: '2026-12-10T04:00:00Z', updatedAt: '2026-12-11T04:00:00Z',
  cancelledAt: null, tags: 'EcoMate, ecomate-order:ORD-260101-0001, ecomate-status:shipping',
  displayFulfillmentStatus: 'FULFILLED', displayFinancialStatus: 'PENDING',
  phone: null, customer: { phone: '+8801712345678' },
  shippingAddress: { phone: '01712345678' }, billingAddress: null,
  currentTotalPriceSet: { shopMoney: { amount: '1250.00', currencyCode: 'BDT' } },
  lineItems: { nodes: [{ quantity: 2 }, { quantity: 1 }] },
  fulfillments: [{ trackingInfo: [{ company: 'Pathao', number: 'P1', url: 'https://example.com/t/P1' }] }],
  ecomateOrderNumber: { value: 'ORD-260101-0001' },
  ecomateStatusMetafield: { value: 'shipping' },
};
const graphqlReturning = (orders) => async () => ({ orders: { nodes: orders } });

test('lookup: either number + matching phone returns both numbers', async () => {
  for (const orderNumber of ['#1001', '1001', 'ORD-260101-0001']) {
    const out = await lookupOrderTracking({
      shop: 'demo.myshopify.com', accessToken: 't', orderNumber,
      phone: '01712-345678', graphqlImpl: graphqlReturning([ORDER]),
    });
    assert.equal(out.status, 200, orderNumber);
    assert.equal(out.body.shopifyOrderNumber, '#1001');
    assert.equal(out.body.ecomateOrderNumber, 'ORD-260101-0001');
    assert.equal(out.body.status, 'shipping');
    assert.equal(out.body.timelineStage, 2);
    assert.equal(out.body.itemCount, 3);
    assert.deepEqual(out.body.total, { amount: 1250, currency: 'BDT' });
    assert.ok(!JSON.stringify(out.body).includes('01712345678'), 'phone never returned');
  }
});

test('lookup: phone mismatch and missing order are identical generic 404', async () => {
  const mismatch = await lookupOrderTracking({
    shop: 'demo.myshopify.com', accessToken: 't', orderNumber: '#1001',
    phone: '01812345678', graphqlImpl: graphqlReturning([ORDER]),
  });
  const missing = await lookupOrderTracking({
    shop: 'demo.myshopify.com', accessToken: 't', orderNumber: '#9999',
    phone: '01712345678', graphqlImpl: graphqlReturning([]),
  });
  assert.deepEqual(mismatch, { status: 404, body: { found: false, error: 'not_found' } });
  assert.deepEqual(mismatch, missing);
  const badPhone = await lookupOrderTracking({
    shop: 'demo.myshopify.com', accessToken: 't', orderNumber: '#1001',
    phone: '123', graphqlImpl: async () => { throw new Error('must not query'); },
  });
  assert.deepEqual(badPhone, missing);
});

test('public payload: standalone order has no ecomate number, shopify status', () => {
  const body = publicTrackingPayload({
    ...ORDER, tags: '', ecomateOrderNumber: null, ecomateStatusMetafield: null,
    displayFulfillmentStatus: 'UNFULFILLED',
  });
  assert.equal(body.ecomateOrderNumber, null);
  assert.deepEqual([body.status, body.statusSource, body.timelineStage], ['pending', 'shopify', 0]);
});

// ---------- server route: signed proxy, standalone shop, not-connected ----------
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShopRegistry, generateRegistryKey } from '../app/lib/registry.mjs';
import { defaultSettings } from '../app/lib/settings.mjs';
import { createApp } from '../app/server.mjs';

async function callTrack(app, { params, body }) {
  const raw = JSON.stringify(body);
  const req = {
    method: 'POST', url: `/proxy/track?${params}`, headers: {},
    socket: { remoteAddress: '203.0.113.9' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(raw); },
  };
  let status; let text = '';
  const res = { writeHead(s) { status = s; }, end(t = '') { text = t; } };
  await app.handle(req, res);
  return { status, json: JSON.parse(text) };
}

test('proxy route: signature required, standalone (unlinked) shop still tracks', async () => {
  const registry = new ShopRegistry({
    file: join(mkdtempSync(join(tmpdir(), 'track-')), 'shops.enc.json'),
    key: generateRegistryKey(),
  });
  // Installed but NOT linked to EcoMate: Shopify-number tracking must work.
  registry.set('demo.myshopify.com', {
    shop: 'demo.myshopify.com', accessToken: 'shpat_demo',
    ecomate: null, settings: defaultSettings(),
  });
  const fetchImpl = async () => ({
    ok: true, status: 200,
    json: async () => ({ data: { orders: { nodes: [ORDER] } } }),
  });
  const app = createApp({
    registry, fetchImpl,
    env: { SHOPIFY_API_KEY: 'key', SHOPIFY_API_SECRET: SECRET, APP_URL: 'https://app.example' },
  });
  const body = { orderNumber: 'ORD-260101-0001', phone: '01712345678' };
  const ok = await callTrack(app, { params: proxyParams(), body });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ecomateOrderNumber, 'ORD-260101-0001');

  const unsigned = proxyParams(); unsigned.delete('signature');
  assert.equal((await callTrack(app, { params: unsigned, body })).status, 401);

  const unknownShop = proxyParams({ shop: 'nope.myshopify.com' });
  const notConnected = await callTrack(app, { params: unknownShop, body });
  assert.deepEqual([notConnected.status, notConnected.json.error], [404, 'app_not_connected']);

  const wrongPhone = await callTrack(app, {
    params: proxyParams(), body: { orderNumber: '#1001', phone: '01812345678' },
  });
  assert.deepEqual([wrongPhone.status, wrongPhone.json.error], [404, 'not_found']);
});
