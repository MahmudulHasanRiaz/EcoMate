import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { normalizeBdPhone, phoneVariants } from '../app/lib/phone.mjs';
import {
  signContactCheck, signConfig, signRestriction, signTracking, signIncomplete, BridgeClient,
} from '../app/lib/bridge.mjs';
import {
  canonicalEvent, buildEvent, contentId, metaCapiPayload, tiktokPayload, ga4Payload, serverMode, googleAdsConversionUrl,
} from '../app/lib/events.mjs';
import {
  sanitizeAttribution, mergeAttribution, cartAttributes, attributionFromNoteAttributes,
} from '../app/lib/attribution.mjs';
import {
  consentAllows, codAllowed, siteOnlyRestriction, checkoutDecision, duplicateWarnings, clientIpFrom,
} from '../app/lib/guards.mjs';
import { normalizeBridgeConfig, pixelSettings, functionConfig, publicConfig, normalizePhoneBlocklist, phoneBlocklistStatus } from '../app/lib/config.mjs';
import { verifyWebhookHmac, verifyOAuthHmac, isValidShopDomain, SCOPES } from '../app/lib/shopify.mjs';
import { run as validationRun, sha256Hex } from '../extensions/checkout-validation/src/run.js';
import { run as paymentRun } from '../extensions/payment-customization/src/run.js';

test('phone: BD normalisation forms', () => {
  assert.equal(normalizeBdPhone('01712345678'), '+8801712345678');
  assert.equal(normalizeBdPhone('+880 1712-345678'), '+8801712345678');
  assert.equal(normalizeBdPhone('8801712345678'), '+8801712345678');
  assert.equal(normalizeBdPhone('008801712345678'), '+8801712345678');
  assert.equal(normalizeBdPhone('01212345678'), null); // invalid operator prefix
  assert.equal(normalizeBdPhone('0171234567'), null);
  assert.equal(normalizeBdPhone(''), null);
  assert.ok(phoneVariants('01712345678').includes('+8801712345678'));
});

test('bridge signatures match backend domain-separated formats', () => {
  const secret = 's3cret';
  const h = (m) => createHmac('sha256', secret).update(m).digest('hex');
  assert.equal(signContactCheck(secret, '+8801', '1.2.3.4', '123'), h('+8801.1.2.3.4.123'));
  assert.equal(signConfig(secret, 'store1', '123'), h('config.store1.123'));
  assert.equal(signRestriction(secret, 'store1', '+8801', '', '123'), h('restriction.store1.+8801..123'));
  assert.equal(signTracking(secret, 'store1', '123', '{"a":1}'), h('store1.123.{"a":1}'));
  assert.equal(signIncomplete(secret, 'store1', '123', '{"a":1}'), h('incomplete.store1.123.{"a":1}'));
});

test('bridge client refuses Purchase tracking events', async () => {
  const client = new BridgeClient({ baseUrl: 'https://x/api', storeId: 's', secret: 'k', fetchImpl: async () => { throw new Error('must not fetch'); } });
  assert.throws(() => client.trackingEvent({ eventName: 'purchase' }), /never send Purchase/);
});

test('events: checkout_completed never maps; SKU content_id with fallback', () => {
  assert.equal(canonicalEvent('checkout_completed'), null);
  assert.equal(canonicalEvent('product_viewed'), 'ViewContent');
  assert.equal(contentId({ sku: ' ABC-1 ' }), 'ABC-1');
  assert.equal(contentId({ variantId: 'gid://shopify/ProductVariant/42' }), 'shopify-variant:42');
  assert.throws(() => buildEvent({ shopifyEventName: 'checkout_completed', eventId: 'e1' }), /Purchase is EcoMate-only/);
  const ev = buildEvent({
    shopifyEventName: 'product_added_to_cart', eventId: 'evt-1', currency: 'bdt',
    items: [{ sku: 'SKU1', quantity: 2, price: 500 }, { variantId: '9', quantity: 1, price: 100 }],
  });
  assert.deepEqual(ev.contentIds, ['SKU1', 'shopify-variant:9']);
  assert.equal(ev.value, 1100);
  assert.equal(ev.skuMissingCount, 1);
  assert.equal(metaCapiPayload(ev, { fbp: 'fb.1.2.3' }).data[0].event_name, 'AddToCart');
  assert.equal(tiktokPayload(ev, { pixelCode: 'P' }).data[0].properties.contents[0].content_id, 'SKU1');
  assert.equal(ga4Payload(ev, {}).events[0].name, 'add_to_cart');
  assert.throws(() => metaCapiPayload({ eventName: 'Purchase' }, {}), /Never send Purchase/);
});

test('server mode: direct needs tokens, bridge only when explicit', () => {
  assert.equal(serverMode({}, undefined), 'direct-unconfigured');
  assert.equal(serverMode({ serverTokens: {} }, undefined), 'direct-unconfigured');
  assert.equal(serverMode({ serverTokens: { metaDestinations: [{ pixelId: '1', accessToken: 't' }] } }, undefined), 'direct');
  assert.equal(serverMode({ serverTokens: { tiktokAccessToken: 't' } }, undefined), 'direct');
  assert.equal(serverMode({}, 'bridge'), 'bridge');
  assert.equal(serverMode({ serverTokens: { ga4ApiSecret: 's' } }, 'off'), 'off');
});

test('attribution: fbc synthesis, first-touch merge, note_attributes round-trip', () => {
  assert.match(sanitizeAttribution({ fbclid: 'abc' }).fbc, /^fb\.1\.\d+\.abc$/);
  const merged = mergeAttribution({ utm_source: 'fb', fbp: 'old' }, { utm_source: 'google', fbp: 'new' });
  assert.equal(merged.utm_source, 'fb');
  assert.equal(merged.fbp, 'new');
  const attrs = cartAttributes({ fbp: 'fb.1.1.1', fbc: 'fb.1.2.c', gclid: 'g1', ctx_id: 'ctx_1' });
  // Per-key shape EcoMate ingest reads (external-attribution.ts): a JSON
  // blob alone would be ignored there, losing fbp/fbc/gclid.
  assert.equal(attrs._ecomate_fbp, 'fb.1.1.1');
  assert.equal(attrs._ecomate_fbc, 'fb.1.2.c');
  assert.equal(attrs._ecomate_gclid, 'g1');
  assert.equal(attrs._ecomate_ctx_id, 'ctx_1');
  const back = attributionFromNoteAttributes(
    Object.entries(attrs).map(([name, value]) => ({ name, value })),
  );
  assert.equal(back.fbp, 'fb.1.1.1');
  assert.equal(back.ctx_id, 'ctx_1');
});

test('guards: consent, COD ceiling, site_only count, decision, duplicates', () => {
  assert.equal(consentAllows({ required: true, marketingAllowed: false, analyticsAllowed: false }), false);
  assert.equal(consentAllows({ required: false }), true);
  assert.equal(consentAllows({ required: false, optedOut: true }), false);
  assert.equal(codAllowed(5000, { enabled: true, maxAmount: 3000 }), false);
  assert.equal(codAllowed(2000, { enabled: true, maxAmount: 3000 }), true);
  const now = Date.now();
  const orders = [
    { createdAt: new Date(now - 3600e3).toISOString(), phone: '01712345678' },
    { createdAt: new Date(now - 48 * 3600e3).toISOString(), phone: '+8801712345678' },
  ];
  assert.deepEqual(
    siteOnlyRestriction({ orders, phone: '+8801712345678', maxOrders: 1, timeWindowMinutes: 1440, now }),
    { allowed: false, count: 1 },
  );
  assert.equal(checkoutDecision({ bridgeError: true }).allowed, true); // fail-open default
  assert.equal(checkoutDecision({ bridgeError: true, failClosed: true }).allowed, false);
  assert.equal(checkoutDecision({ contact: { blocked: true, reasons: ['phone_blocked'] } }).allowed, false);
  const warnings = duplicateWarnings({
    webPixels: [{ app: { id: 'other', title: 'Other Pixel' } }],
    scriptTags: [{ src: 'https://connect.facebook.net/en_US/fbevents.js' }],
  });
  assert.equal(warnings.length, 3); // other pixel + script tag + manual built-in check
});

test('config normalisation from staging bridge shape', () => {
  const cfg = normalizeBridgeConfig({
    version: 1, storeId: 's1', currency: 'BDT',
    platforms: {
      meta: { entitled: true, enabled: true, pixelIds: ['111'] },
      tiktok: { entitled: true, enabled: false, pixelCode: null },
      ga4: { entitled: true, enabled: true, measurementId: 'G-1', serverEvents: true },
      clarity: { entitled: true, enabled: true, projectId: 'abc' },
      googleAds: { entitled: true, enabled: true, conversionId: 'AW-123', conversionLabel: 'PURCHASE-LABEL', labels: { add_to_cart: 'ATC-LABEL', purchase: 'PURCHASE-LABEL' } },
    },
    externalTracking: { model: 'direct_pre_purchase_ecomate_purchase', suppressPurchaseOnSite: true, contentId: 'sku' },
    serverCredentials: {
      meta: [{ pixelId: '111', accessToken: 'META-T' }, { pixelId: '222', accessToken: 'META-T2' }],
      tiktok: null,
      ga4: { measurementId: 'G-1', apiSecret: 'GA4-S' },
      googleAds: { conversionId: 'AW-123', conversionLabel: 'PURCHASE-LABEL', labels: {} },
    },
    consent: { required: false },
    blocking: {
      messages: { orderBlockPhone: 'Blocked msg' },
      phoneBlocklist: {
        version: 1, algorithm: 'sha256',
        generatedAt: '2026-12-13T00:00:00.000Z', expiresAt: '2026-12-16T00:00:00.000Z',
        phoneHashes: [createHash('sha256').update('+8801712345678').digest('hex')],
        truncated: false,
      },
    },
    wordpressCompanion: {
      orderRestriction: { enabled: true, mode: 'site_only', maxOrders: 2, timeWindowMinutes: 720 },
      incompleteCapture: { enabled: true },
      phoneValidation: { enabled: true },
      codCeiling: { enabled: true, maxAmount: 5000 },
    },
  });
  assert.equal(cfg.guards.orderRestriction.mode, 'site_only');
  assert.equal(cfg.guards.codCeiling.maxAmount, 5000);
  const pixel = JSON.parse(pixelSettings(cfg, { appServerUrl: 'https://app', shop: 'x.myshopify.com' }));
  assert.deepEqual(pixel.metaPixelIds, ['111']);
  assert.equal(pixel.tiktokPixelCode, null);
  assert.equal(functionConfig(cfg).codCeiling.maxAmount, 5000);
  assert.deepEqual(cfg.serverTokens.metaDestinations, [
    { pixelId: '111', accessToken: 'META-T' },
    { pixelId: '222', accessToken: 'META-T2' },
  ]);
  assert.equal(cfg.serverTokens.ga4ApiSecret, 'GA4-S');
  assert.equal(cfg.serverTokens.tiktokAccessToken, null);
  assert.equal(cfg.platforms.googleAds.conversionId, 'AW-123');
  // Only pre-purchase labels survive; a purchase label is dropped.
  assert.deepEqual(cfg.platforms.googleAds.labels, { add_to_cart: 'ATC-LABEL' });
  assert.deepEqual(pixel.googleAds, { conversionId: 'AW-123', labels: { add_to_cart: 'ATC-LABEL' } });
  assert.ok(!JSON.stringify(pixel).includes('PURCHASE-LABEL'));
  assert.equal(cfg.externalTracking.suppressPurchaseOnSite, true);
  assert.equal(serverMode(cfg, undefined), 'direct');
  // No credentials in config -> direct-unconfigured, never silent bridge.
  assert.equal(normalizeBridgeConfig({ platforms: {} }).serverTokens, null);
});

test('google ads beacon: label-gated, purchase never; checkout client IP', () => {
  const ev = buildEvent({ shopifyEventName: 'product_added_to_cart', eventId: 'evt-9', currency: 'BDT', items: [{ sku: 'S1', price: 100 }] });
  assert.equal(googleAdsConversionUrl(ev, { conversionId: 'AW-123', labels: {} }), null); // no label configured for this event
  const url = googleAdsConversionUrl(ev, { conversionId: 'AW-123', labels: { add_to_cart: 'ATC' } });
  assert.match(url, /^https:\/\/www\.googleadservices\.com\/pagead\/conversion\/123\/\?/);
  assert.match(url, /label=ATC/);
  assert.match(url, /oid=evt-9/);
  assert.throws(() => googleAdsConversionUrl({ eventName: 'Purchase', eventId: 'x' }, { conversionId: 'AW-1', labels: {} }), /Never send Purchase/);
  assert.equal(clientIpFrom({ forwardedFor: '203.0.113.9, 10.0.0.1' }), '203.0.113.9');
  assert.equal(clientIpFrom({ bodyIp: '198.51.100.2', forwardedFor: '203.0.113.9' }), '198.51.100.2');
  assert.equal(clientIpFrom({ remoteAddress: '::ffff:192.0.2.5' }), '192.0.2.5');
  assert.equal(clientIpFrom({ forwardedFor: 'not-an-ip!' }), '');
});

test('shopify HMAC verification', () => {
  const body = Buffer.from('{"id":1}');
  const hmac = createHmac('sha256', 'secret').update(body).digest('base64');
  assert.equal(verifyWebhookHmac(body, hmac, 'secret'), true);
  assert.equal(verifyWebhookHmac(body, hmac, 'wrong'), false);
  const q = { shop: 'x.myshopify.com', code: 'abc', timestamp: '1' };
  q.hmac = createHmac('sha256', 'secret').update('code=abc&shop=x.myshopify.com&timestamp=1').digest('hex');
  assert.equal(verifyOAuthHmac(q, 'secret'), true);
  assert.equal(isValidShopDomain('x.myshopify.com'), true);
  assert.equal(isValidShopDomain('evil.com'), false);
});

test('functions: validation phone + payment COD hide', () => {
  const meta = { shop: { metafield: { value: JSON.stringify({ phoneValidation: { enabled: true }, codCeiling: { enabled: true, maxAmount: 3000 } }) } } };
  assert.equal(validationRun({ ...meta, cart: { deliveryGroups: [{ deliveryAddress: { phone: '0123' } }] } }).errors.length, 1);
  assert.equal(validationRun({ ...meta, cart: { deliveryGroups: [{ deliveryAddress: { phone: '01712345678' } }] } }).errors.length, 0);
  const pay = paymentRun({
    ...meta,
    cart: { cost: { totalAmount: { amount: '4500.00' } } },
    paymentMethods: [{ id: '1', name: 'Cash on Delivery (COD)' }, { id: '2', name: 'bKash' }],
  });
  assert.deepEqual(pay.operations, [{ hide: { paymentMethodId: '1' } }]);
  const under = paymentRun({
    ...meta,
    cart: { cost: { totalAmount: { amount: '100.00' } } },
    paymentMethods: [{ id: '1', name: 'Cash on Delivery (COD)' }],
  });
  assert.deepEqual(under.operations, []);
});

test('blocklist snapshot: config validation, function metafield, no public leak', () => {
  const hash = createHash('sha256').update('+8801712345678').digest('hex');
  const cfg = normalizeBridgeConfig({
    platforms: {},
    blocking: {
      messages: { orderBlockPhone: 'Blocked msg' },
      phoneBlocklist: {
        version: 1, algorithm: 'sha256',
        generatedAt: '2026-12-13T00:00:00.000Z', expiresAt: '2026-12-16T00:00:00.000Z',
        phoneHashes: [hash, hash], truncated: false,
      },
    },
  });
  assert.deepEqual(cfg.phoneBlocklist.phoneHashes, [hash]); // deduped
  const fn = functionConfig(cfg);
  assert.equal(fn.phoneBlocklist.expiresAt, '2026-12-16T00:00:00.000Z'); // expiry preserved, never extended
  assert.equal(fn.blockMessage, 'Blocked msg');
  assert.ok(!JSON.stringify(publicConfig(cfg)).includes(hash)); // hashes never to browser surface
  const fresh = phoneBlocklistStatus(cfg, Date.parse('2026-12-14T00:00:00Z'));
  assert.deepEqual(
    { count: fresh.count, stale: fresh.stale, guardActive: fresh.guardActive },
    { count: 1, stale: false, guardActive: true },
  );
  const stale = phoneBlocklistStatus(cfg, Date.parse('2026-12-17T00:00:00Z'));
  assert.equal(stale.guardActive, false);
  // Malformed / plaintext / unknown-algorithm snapshots are refused.
  assert.equal(normalizePhoneBlocklist(null), null);
  assert.equal(normalizePhoneBlocklist({ version: 1, algorithm: 'sha256', expiresAt: '2026-12-16T00:00:00Z', phoneHashes: ['01712345678'] }), null);
  assert.equal(normalizePhoneBlocklist({ version: 1, algorithm: 'md5', expiresAt: '2026-12-16T00:00:00Z', phoneHashes: [hash] }), null);
  assert.equal(normalizePhoneBlocklist({ version: 1, algorithm: 'sha256', expiresAt: 'junk', phoneHashes: [hash] }), null);
  // Known-empty snapshot is valid (nobody blocked), distinct from null.
  assert.deepEqual(
    normalizePhoneBlocklist({ version: 1, algorithm: 'sha256', expiresAt: '2026-12-16T00:00:00Z', phoneHashes: [] }).phoneHashes,
    [],
  );
  assert.equal(phoneBlocklistStatus({ phoneBlocklist: null }).synced, false);
});

test('validation function: synced blocklist, expiry fail-open, sha256 vectors', () => {
  assert.equal(sha256Hex(''), createHash('sha256').update('').digest('hex'));
  assert.equal(sha256Hex('+8801712345678'), createHash('sha256').update('+8801712345678').digest('hex'));
  assert.equal(sha256Hex('a'.repeat(200)), createHash('sha256').update('a'.repeat(200)).digest('hex'));
  const hash = sha256Hex('+8801712345678');
  const now = Date.parse('2026-12-14T00:00:00Z');
  const meta = (snap) => ({
    shop: { metafield: { value: JSON.stringify({ phoneValidation: { enabled: true }, blockMessage: 'Blocked msg', phoneBlocklist: snap }) } },
  });
  const freshSnap = { version: 1, algorithm: 'sha256', expiresAt: '2026-12-16T00:00:00.000Z', phoneHashes: [hash] };
  const cart = { deliveryGroups: [{ deliveryAddress: { phone: '01712-345678' } }] };
  // Fresh snapshot blocks the listed phone (any input format).
  const blocked = validationRun({ ...meta(freshSnap), cart }, now);
  assert.equal(blocked.errors.length, 1);
  assert.equal(blocked.errors[0].localizedMessage, 'Blocked msg');
  // Buyer-identity phone is checked too.
  assert.equal(validationRun({ ...meta(freshSnap), cart: { buyerIdentity: { phone: '+8801712345678' }, deliveryGroups: [] } }, now).errors.length, 1);
  // Unlisted phone passes.
  assert.equal(validationRun({ ...meta(freshSnap), cart: { deliveryGroups: [{ deliveryAddress: { phone: '01812345678' } }] } }, now).errors.length, 0);
  // Stale snapshot fails OPEN; missing/malformed snapshot fails open.
  const staleSnap = { ...freshSnap, expiresAt: '2026-12-13T00:00:00.000Z' };
  assert.equal(validationRun({ ...meta(staleSnap), cart }, now).errors.length, 0);
  assert.equal(validationRun({ ...meta(null), cart }, now).errors.length, 0);
  assert.equal(validationRun({ shop: { metafield: { value: 'not-json' } }, cart }, now).errors.length, 0);
  // Blocklist still applies when format validation is disabled.
  const noFormat = { shop: { metafield: { value: JSON.stringify({ phoneValidation: { enabled: false }, phoneBlocklist: freshSnap }) } } };
  assert.equal(validationRun({ ...noFormat, cart }, now).errors.length, 1);
});

test('scopes in code match shopify.app.toml', () => {
  const toml = readFileSync(new URL('../shopify.app.toml', import.meta.url), 'utf8');
  const match = toml.match(/^scopes = "([^"]+)"/m);
  assert.ok(match, 'toml scopes line present');
  assert.deepEqual(match[1].split(',').sort(), [...SCOPES].sort());
  assert.ok(SCOPES.includes('write_draft_orders'));
  assert.ok(!SCOPES.includes('write_orders'));
});
