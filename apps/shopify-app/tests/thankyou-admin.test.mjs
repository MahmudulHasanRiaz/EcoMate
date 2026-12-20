import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShopRegistry, generateRegistryKey, parseRegistryKey } from '../app/lib/registry.mjs';
import {
  defaultSettings, normalizeSettings, applySettingsPatch, trackingEffective,
} from '../app/lib/settings.mjs';
import {
  normalizeThankYouConfig, mergeThankYouConfig, buildThankYouModel, trackingUrl,
} from '../app/lib/thankyou.mjs';
import { buildModel as extBuildModel, configFromMetafield } from '../extensions/thankyou-order-status/src/model.js';
import { verifySessionToken, signAdminRequest } from '../app/lib/session.mjs';
import { normalizeBridgeConfig, pixelSettings, functionConfig } from '../app/lib/config.mjs';
import { createApp } from '../app/server.mjs';

const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'ecomate-reg-')), 'shops.enc.json');

// ---------- durable encrypted registry ----------

test('registry: survives restart, encrypted at rest, uninstall deletes', () => {
  const file = tmpFile();
  const key = generateRegistryKey();
  const reg = new ShopRegistry({ file, key });
  reg.set('demo.myshopify.com', {
    shop: 'demo.myshopify.com',
    accessToken: 'shpat_SECRET_TOKEN',
    ecomate: { baseUrl: 'https://tenant.example/api', storeId: 'store-1', secret: 'bridge-SECRET' },
    settings: defaultSettings(),
    configCache: { at: 1, config: { serverTokens: 'must-not-persist' } },
  });
  const onDisk = readFileSync(file, 'utf8');
  assert.ok(!onDisk.includes('shpat_SECRET_TOKEN'), 'access token must not be plaintext on disk');
  assert.ok(!onDisk.includes('bridge-SECRET'), 'bridge secret must not be plaintext on disk');
  assert.ok(!onDisk.includes('must-not-persist'), 'config cache must not persist');

  const reopened = new ShopRegistry({ file, key }); // simulated restart
  assert.equal(reopened.get('demo.myshopify.com').accessToken, 'shpat_SECRET_TOKEN');
  assert.equal(reopened.get('demo.myshopify.com').ecomate.storeId, 'store-1');
  assert.equal(reopened.get('demo.myshopify.com').configCache, undefined);

  reopened.update('demo.myshopify.com', { lastSyncAt: '2026-12-13T00:00:00Z' });
  assert.equal(new ShopRegistry({ file, key }).get('demo.myshopify.com').lastSyncAt, '2026-12-13T00:00:00Z');

  assert.equal(reopened.delete('demo.myshopify.com'), true); // app/uninstalled
  assert.equal(new ShopRegistry({ file, key }).has('demo.myshopify.com'), false);
});

test('registry: wrong key / corrupt file / missing key fail closed, never wipe', () => {
  const file = tmpFile();
  const key = generateRegistryKey();
  new ShopRegistry({ file, key }).set('a.myshopify.com', { shop: 'a.myshopify.com', accessToken: 't' });
  assert.throws(() => new ShopRegistry({ file, key: generateRegistryKey() }), /decryption failed/);
  assert.throws(() => parseRegistryKey(''), /SHOP_REGISTRY_KEY is required/);
  assert.throws(() => parseRegistryKey('too-short'), /exactly 32 bytes/);
  assert.equal(parseRegistryKey(randomBytes(32).toString('hex')).length, 32);
  writeFileSync(file, 'not json');
  assert.throws(() => new ShopRegistry({ file, key }), /corrupt/);
  assert.equal(readFileSync(file, 'utf8'), 'not json', 'corrupt file is left untouched');
});

// ---------- settings + tracking gate ----------

test('tracking gate: confirmation required to enable, gates tracking only', () => {
  const s = defaultSettings();
  assert.equal(s.codMode, 'both');
  assert.equal(s.failMode, 'open');
  assert.throws(
    () => applySettingsPatch(s, { tracking: { enabled: true } }),
    (e) => e.code === 'tracking_gate_builtin_sharing_not_confirmed_off' && e.status === 422,
  );
  // COD/guards changes need no confirmation.
  const codOnly = applySettingsPatch(s, { codMode: 'popup', failMode: 'closed', guards: { codCeiling: false } });
  assert.equal(codOnly.codMode, 'popup');
  assert.equal(trackingEffective(codOnly), false);

  const on = applySettingsPatch(s, {
    tracking: { builtInDataSharingOffConfirmed: true, enabled: true },
  }, { actor: 'staff-42' });
  assert.equal(trackingEffective(on), true);
  assert.equal(on.tracking.confirmedBy, 'staff-42');
  assert.ok(on.tracking.confirmedAt);

  const revoked = applySettingsPatch(on, { tracking: { builtInDataSharingOffConfirmed: false } });
  assert.equal(revoked.tracking.enabled, false, 'revoking confirmation stops tracking');
  assert.equal(revoked.tracking.confirmedAt, null);

  // Stored-data invariant: enabled without confirmation normalises to off.
  assert.equal(normalizeSettings({ tracking: { enabled: true } }).tracking.enabled, false);
  assert.throws(() => applySettingsPatch(s, { codMode: 'sometimes' }), /codMode/);
  assert.throws(() => applySettingsPatch(s, { failMode: 'shrug' }), /failMode/);
});

// ---------- thank-you model ----------

const TY = {
  enabled: true,
  deliveryGuidance: 'Delivery in 2-3 days. Our team will call to confirm.',
  supportPhone: '01712345678',
  trackingUrlTemplate: 'https://track.example/orders/{confirmation}',
  upsells: [
    { title: 'Add-on A', url: '/products/a', price: 299 },
    { title: 'No link', url: 'javascript:alert(1)' },
    { title: 'Add-on B', url: 'https://shop.example/products/b', price: 499 },
  ],
};

test('thank-you model: COD amount, support, tracking, upsell filtering', () => {
  const m = buildThankYouModel({
    config: TY, surface: 'thank-you', totalAmount: 1250, currency: 'BDT',
    paymentTypes: ['manualPayment'], confirmationNumber: 'AB C/1',
  });
  assert.equal(m.visible, true);
  assert.match(m.cod.message, /1,250 BDT/);
  assert.equal(m.support.whatsappUrl, 'https://wa.me/8801712345678');
  assert.equal(m.tracking.url, 'https://track.example/orders/AB%20C%2F1');
  assert.deepEqual(m.upsells.map((u) => u.title), ['Add-on A', 'Add-on B']);

  // Prepaid: no COD block. Manual-as-bank-transfer: no COD block.
  assert.equal(buildThankYouModel({ config: TY, totalAmount: 10, paymentTypes: ['creditCard'] }).cod, null);
  assert.equal(buildThankYouModel({
    config: { ...TY, manualPaymentIsCod: false }, totalAmount: 10, paymentTypes: ['manualPayment'],
  }).cod, null);
  assert.ok(buildThankYouModel({ config: TY, totalAmount: 10, paymentTypes: ['paymentOnDelivery'] }).cod);

  // Order-status: no amount (platform exposes neither total nor payment
  // method), generic reminder only alongside merchant guidance.
  const os = buildThankYouModel({ config: TY, surface: 'order-status', confirmationNumber: 'X1' });
  assert.equal(os.cod, null);
  assert.match(os.codReminder, /Cash on delivery/);
  assert.equal(os.tracking.url, 'https://track.example/orders/X1');
  assert.equal(buildThankYouModel({ config: {}, surface: 'order-status' }).visible, false);
  assert.equal(buildThankYouModel({ config: { ...TY, enabled: false }, totalAmount: 5, paymentTypes: ['manualPayment'] }).visible, false);

  // Unsafe tracking templates are dropped, not rendered.
  assert.equal(normalizeThankYouConfig({ trackingUrlTemplate: 'javascript:alert(1)' }).trackingUrlTemplate, '');
  assert.equal(trackingUrl({ trackingUrlTemplate: 'http://track.example/{order}' }, { orderName: '#1001' }), '');

  // Bridge (tenant-admin) config wins field-wise over local settings.
  const merged = mergeThankYouConfig(
    { deliveryGuidance: 'local', supportPhone: '01712345678' },
    { deliveryGuidance: 'from EcoMate' },
  );
  assert.equal(merged.deliveryGuidance, 'from EcoMate');
  assert.equal(merged.supportPhone, '01712345678');
});

test('extension model copy behaves the same (drift guard)', () => {
  const m = extBuildModel({
    config: TY, surface: 'thank-you', totalAmount: 1250, currency: 'BDT',
    paymentTypes: ['manualPayment'], confirmationNumber: 'X1',
  });
  assert.match(m.cod.message, /1,250 BDT/);
  assert.equal(m.upsells.length, 2);
  const fromMeta = configFromMetafield([{
    metafield: { namespace: 'ecomate', key: 'thank_you', value: JSON.stringify({ currency: 'BDT', thankYou: TY }) },
  }]);
  assert.equal(fromMeta.thankYou.deliveryGuidance, TY.deliveryGuidance);
  assert.equal(configFromMetafield([]), null);
});

test('pixel settings + function config honour tracking/guard toggles', () => {
  const config = normalizeBridgeConfig({
    platforms: { meta: { enabled: true, pixelIds: ['123'] } },
    shopifyCompanion: { codCeiling: { enabled: true, maxAmount: 3000 }, thankYou: TY },
  });
  assert.equal(config.thankYou.deliveryGuidance, TY.deliveryGuidance);
  const gated = JSON.parse(pixelSettings(config, { appServerUrl: 'https://app.example', shop: 's.myshopify.com', settings: defaultSettings() }));
  assert.deepEqual(gated.metaPixelIds, [], 'no pixel ids before tracking confirmation');
  assert.equal(gated.trackingEnabled, false);
  const on = applySettingsPatch(defaultSettings(), { tracking: { builtInDataSharingOffConfirmed: true, enabled: true } });
  assert.deepEqual(JSON.parse(pixelSettings(config, { settings: on })).metaPixelIds, ['123']);
  const guardsOff = applySettingsPatch(defaultSettings(), { guards: { codCeiling: false, phoneValidation: false } });
  assert.equal(functionConfig(config, guardsOff).codCeiling.enabled, false);
  assert.equal(functionConfig(config, guardsOff).phoneValidation.enabled, false);
});

// ---------- session token ----------

const API_KEY = 'test-client-id';
const API_SECRET = 'test-client-secret';
function mintToken(claims = {}, { secret = API_SECRET, alg = 'HS256' } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg, typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: 'https://demo.myshopify.com/admin',
    dest: 'https://demo.myshopify.com',
    aud: API_KEY, sub: 'staff-1', sid: 'sid-1', exp: now + 60, nbf: now - 5, iat: now,
    ...claims,
  })).toString('base64url');
  const sig = alg === 'none' ? '' : createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

test('session token: valid passes; expired/aud/iss-dest/alg/tamper rejected', () => {
  const opts = { apiKey: API_KEY, apiSecret: API_SECRET };
  assert.equal(verifySessionToken(mintToken(), opts).shop, 'demo.myshopify.com');
  const now = Math.floor(Date.now() / 1000);
  assert.throws(() => verifySessionToken(mintToken({ exp: now - 3600 }), opts), /expired/);
  assert.throws(() => verifySessionToken(mintToken({ aud: 'other-app' }), opts), /audience/);
  assert.throws(() => verifySessionToken(mintToken({ iss: 'https://evil.myshopify.com/admin' }), opts), /iss\/dest/);
  assert.throws(() => verifySessionToken(mintToken({}, { alg: 'none' }), opts), /alg/);
  assert.throws(() => verifySessionToken(mintToken({}, { secret: 'wrong' }), opts), /signature/);
  assert.throws(() => verifySessionToken('not-a-jwt', opts), /malformed/);
});

// ---------- server integration ----------

function fakeFetch(calls = []) {
  return async (url, opts = {}) => {
    const u = String(url);
    calls.push(u);
    const jsonRes = (obj, status = 200) => ({
      ok: status < 300, status, json: async () => obj,
    });
    if (u.includes('/store-bridge/v1/config')) {
      return jsonRes({
        currency: 'BDT',
        platforms: { meta: { entitled: true, enabled: true, pixelIds: ['123'] } },
        shopifyCompanion: { thankYou: TY, codCeiling: { enabled: true, maxAmount: 3000 } },
      });
    }
    if (u.includes('/store-bridge/v1/contact-check')) return jsonRes({ blocked: false, reasons: [] });
    if (u.includes('/store-bridge/v1/restriction-check')) return jsonRes({ allowed: true, enabled: true });
    if (u.includes('/admin/oauth/access_token')) return jsonRes({ access_token: 'shpat_new', scope: 'read_orders' });
    if (u.includes('/admin/api/')) {
      const body = JSON.parse(opts.body || '{}');
      if (body.query.includes('webPixels') && body.query.includes('scriptTags')) {
        return jsonRes({ data: { webPixels: { nodes: [] }, scriptTags: { nodes: [] } } });
      }
      if (body.query.includes('webPixels')) return jsonRes({ data: { webPixels: { nodes: [{ id: 'gid://pixel/1' }] } } });
      if (body.query.includes('webPixelUpdate') || body.query.includes('webPixelCreate')) {
        return jsonRes({ data: { webPixelUpdate: { webPixel: { id: 'gid://pixel/1' }, userErrors: [] } } });
      }
      if (body.query.includes('metafieldsSet')) {
        return jsonRes({ data: { metafieldsSet: { metafields: [{ id: 'gid://meta/1' }], userErrors: [] } } });
      }
      if (body.query.includes('shop { id }')) return jsonRes({ data: { shop: { id: 'gid://shop/1' } } });
      return jsonRes({ data: {} });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
}

async function call(app, { method = 'GET', path, headers = {}, body } = {}) {
  const raw = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = {
    method, url: path, headers, socket: { remoteAddress: '203.0.113.7' },
    async *[Symbol.asyncIterator]() { if (raw) yield Buffer.from(raw); },
  };
  let status; let outHeaders; let text = '';
  const res = {
    writeHead(s, h) { status = s; outHeaders = h; },
    end(t = '') { text = t; },
  };
  await app.handle(req, res);
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* html */ }
  return { status, headers: outHeaders, text, json: parsed };
}

function makeApp() {
  const file = tmpFile();
  const key = generateRegistryKey();
  const registry = new ShopRegistry({ file, key });
  registry.set('demo.myshopify.com', {
    shop: 'demo.myshopify.com',
    accessToken: 'shpat_demo',
    ecomate: { baseUrl: 'https://tenant.example/api', storeId: 'store-1', secret: 'bridge-secret-1' },
    settings: defaultSettings(),
  });
  const env = {
    SHOPIFY_API_KEY: API_KEY, SHOPIFY_API_SECRET: API_SECRET, APP_URL: 'https://app.example',
  };
  const calls = [];
  const app = createApp({ registry, env, fetchImpl: fakeFetch(calls) });
  return { app, registry, file, key, env, calls };
}

const bearer = () => ({ authorization: `Bearer ${mintToken()}` });

test('admin API: unauthenticated refused; session token works; shop mismatch 403', async () => {
  const { app } = makeApp();
  for (const [method, path, body] of [
    ['GET', '/api/admin/status?shop=demo.myshopify.com'],
    ['POST', '/api/admin/settings', { shop: 'demo.myshopify.com', codMode: 'popup' }],
    ['POST', '/api/admin/sync', { shop: 'demo.myshopify.com' }],
    ['POST', '/api/admin/link', { shop: 'demo.myshopify.com', baseUrl: 'https://x.example/api', storeId: 's', secret: 'long-enough' }],
  ]) {
    const r = await call(app, { method, path, body });
    assert.equal(r.status, 401, `${method} ${path} must require auth`);
  }
  const ok = await call(app, { path: '/api/admin/status?shop=demo.myshopify.com', headers: bearer() });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.linked, true);
  assert.equal(ok.json.settings.trackingEnabled, false);
  assert.ok(!JSON.stringify(ok.json).includes('bridge-secret-1'), 'status never leaks bridge secret');
  assert.ok(!JSON.stringify(ok.json).includes('shpat_demo'), 'status never leaks access token');

  const mismatch = await call(app, {
    method: 'POST', path: '/api/admin/settings', headers: bearer(),
    body: { shop: 'other.myshopify.com', codMode: 'popup' },
  });
  assert.equal(mismatch.status, 403);
});

test('admin settings: tracking gate 422, then confirm+enable persists across restart', async () => {
  const { app, file, key } = makeApp();
  const gated = await call(app, {
    method: 'POST', path: '/api/admin/settings', headers: bearer(),
    body: { tracking: { enabled: true } },
  });
  assert.equal(gated.status, 422);
  assert.equal(gated.json.code, 'tracking_gate_builtin_sharing_not_confirmed_off');

  const saved = await call(app, {
    method: 'POST', path: '/api/admin/settings', headers: bearer(),
    body: {
      codMode: 'both', failMode: 'open',
      tracking: { builtInDataSharingOffConfirmed: true, enabled: true },
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.settings.trackingEnabled, true);
  const reopened = new ShopRegistry({ file, key });
  assert.equal(reopened.get('demo.myshopify.com').settings.tracking.enabled, true);
  assert.ok(reopened.get('demo.myshopify.com').lastSyncAt, 'settings save auto-syncs when linked');
});

test('operator HMAC admin auth: valid syncs, bad signature refused', async () => {
  const { app } = makeApp();
  const body = JSON.stringify({ shop: 'demo.myshopify.com' });
  const ts = Math.floor(Date.now() / 1000);
  const sig = signAdminRequest(API_SECRET, {
    method: 'POST', path: '/api/admin/sync', shop: 'demo.myshopify.com', timestamp: ts, rawBody: body,
  });
  const ok = await call(app, {
    method: 'POST', path: '/api/admin/sync', body,
    headers: { 'x-ecomate-admin-timestamp': String(ts), 'x-ecomate-admin-hmac': sig },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.synced, true);
  const bad = await call(app, {
    method: 'POST', path: '/api/admin/sync', body,
    headers: { 'x-ecomate-admin-timestamp': String(ts), 'x-ecomate-admin-hmac': 'deadbeef' },
  });
  assert.equal(bad.status, 401);
});

test('link form: unverifiable EcoMate link is not persisted; valid link is', async () => {
  const { app, registry } = makeApp();
  registry.update('demo.myshopify.com', { ecomate: null });
  const bad = await call(app, {
    method: 'POST', path: '/api/admin/link', headers: bearer(),
    body: { baseUrl: 'http://insecure.example/api', storeId: 's', secret: 'long-enough' },
  });
  assert.equal(bad.status, 400);
  assert.equal(registry.get('demo.myshopify.com').ecomate, null);
  const ok = await call(app, {
    method: 'POST', path: '/api/admin/link', headers: bearer(),
    body: { baseUrl: 'https://tenant.example/api', storeId: 'store-9', secret: 'bridge-secret-9' },
  });
  assert.equal(ok.status, 200);
  assert.equal(registry.get('demo.myshopify.com').ecomate.storeId, 'store-9');
});

test('tracking gate blocks pixel events only; checkout guard still answers', async () => {
  const { app } = makeApp();
  const pixel = await call(app, {
    method: 'POST', path: '/api/pixel-event',
    body: { shop: 'demo.myshopify.com', shopifyEventName: 'product_viewed', eventId: 'e1' },
  });
  assert.deepEqual(
    { accepted: pixel.json.accepted, status: pixel.json.status },
    { accepted: false, status: 'tracking_not_enabled' },
  );
  const guard = await call(app, {
    method: 'POST', path: '/api/checkout-check',
    body: { shop: 'demo.myshopify.com', phone: '01712345678' },
  });
  assert.equal(guard.json.allowed, true);
  assert.equal(guard.json.codMode, 'both');
});

test('thankyou-config public endpoint: merged config, no secrets', async () => {
  const { app } = makeApp();
  const r = await call(app, { path: '/api/thankyou-config?shop=demo.myshopify.com' });
  assert.equal(r.status, 200);
  assert.equal(r.json.thankYou.deliveryGuidance, TY.deliveryGuidance);
  assert.equal(r.json.thankYou.upsells.length, 2);
  assert.equal(r.json.settings.trackingEnabled, false);
  assert.ok(!JSON.stringify(r.json).includes('secret'));
  assert.equal((await call(app, { path: '/api/thankyou-config?shop=nope.myshopify.com' })).status, 404);
});

test('embedded home: shell with main toggles + tracking warning + frame CSP', async () => {
  const { app } = makeApp();
  const r = await call(app, { path: '/?shop=demo.myshopify.com' });
  assert.equal(r.status, 200);
  assert.match(r.headers['content-security-policy'], /frame-ancestors https:\/\/admin\.shopify\.com https:\/\/demo\.myshopify\.com/);
  for (const needle of ['COD popup form', 'Shopify native checkout', 'Fail open', 'built-in data sharing', 'Link EcoMate store', 'Sync config']) {
    assert.ok(r.text.includes(needle), `home missing: ${needle}`);
  }
  assert.ok(!r.text.includes('bridge-secret-1'));
});

test('uninstall webhook deletes registry entry durably', async () => {
  const { app, file, key } = makeApp();
  const raw = JSON.stringify({ id: 1 });
  const hmac = createHmac('sha256', API_SECRET).update(raw).digest('base64');
  const r = await call(app, {
    method: 'POST', path: '/webhooks', body: raw,
    headers: {
      'x-shopify-hmac-sha256': hmac,
      'x-shopify-topic': 'app/uninstalled',
      'x-shopify-shop-domain': 'demo.myshopify.com',
    },
  });
  assert.equal(r.status, 200);
  assert.equal(new ShopRegistry({ file, key }).has('demo.myshopify.com'), false);
  const forged = await call(app, {
    method: 'POST', path: '/webhooks', body: raw,
    headers: { 'x-shopify-hmac-sha256': 'bad', 'x-shopify-topic': 'app/uninstalled', 'x-shopify-shop-domain': 'demo.myshopify.com' },
  });
  assert.equal(forged.status, 401);
});

test('oauth callback: state mismatch refused; success preserves settings', async () => {
  const { app, registry } = makeApp();
  registry.update('demo.myshopify.com', {
    settings: applySettingsPatch(defaultSettings(), { codMode: 'popup' }),
  });
  const q = { shop: 'demo.myshopify.com', code: 'abc', state: 'state-1', timestamp: '1' };
  q.hmac = createHmac('sha256', API_SECRET)
    .update(Object.keys(q).sort().map((k) => `${k}=${q[k]}`).join('&')).digest('hex');
  const path = `/auth/callback?${new URLSearchParams(q)}`;
  const noCookie = await call(app, { path });
  assert.equal(noCookie.status, 401);
  const ok = await call(app, { path, headers: { cookie: 'ecomate_oauth_state=state-1' } });
  assert.equal(ok.status, 302);
  assert.match(ok.headers.location, /demo\.myshopify\.com\/admin\/apps\//);
  const entry = registry.get('demo.myshopify.com');
  assert.equal(entry.accessToken, 'shpat_new');
  assert.equal(entry.settings.codMode, 'popup', 'reinstall keeps merchant settings');
  assert.equal(entry.ecomate.storeId, 'store-1', 'reinstall keeps EcoMate link');
});
