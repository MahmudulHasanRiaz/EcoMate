import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBdPhone } from '../app/lib/phone.mjs';
import { DISTRICTS, districtsPayload, canonicalThana } from '../app/lib/districts.mjs';
import { normalizeCodConfig, normalizeBridgeConfig, publicConfig } from '../app/lib/config.mjs';
import {
  validateCodSubmission, variantGid, priceItems, buildDraftOrderInput,
  createCodOrder, evaluateCodGuard, captureCodLead, placeCodOrder,
  RateLimiter, IdempotencyStore, idempotencyTag,
} from '../app/lib/cod.mjs';

const SHOP = 'test.myshopify.com';
const baseBody = (over = {}) => ({
  name: 'Abdul Karim', phone: '01712345678', address: 'House 1, Road 2, Mirpur',
  district: 'Dhaka', thana: 'Mirpur',
  items: [{ variantId: '111', quantity: 2 }],
  idempotencyKey: 'test-key-12345678',
  attribution: { fbp: 'fb.1.1.1', ctx_id: 'ctx_9' },
  ...over,
});
const codCfg = (over = {}) => normalizeCodConfig({ mode: 'both', ...over });
const appCfg = (codOver = {}, guardOver = {}) => ({
  currency: 'BDT', cod: codCfg(codOver),
  guards: {
    codCeiling: { enabled: false, maxAmount: 0 },
    incompleteCapture: { enabled: true },
    ...guardOver,
  },
  blockingMessages: {},
});

test('phone: Bangla digits normalise like ASCII', () => {
  assert.equal(normalizeBdPhone('০১৭১২৩৪৫৬৭৮'), '+8801712345678');
  assert.equal(normalizeBdPhone('+৮৮০ ১৭১২-৩৪৫৬৭৮'), '+8801712345678');
  assert.equal(normalizeBdPhone('০১২১২৩৪৫৬৭৮'), null);
});

test('districts: 64 districts / 557 thanas, pair validation data', () => {
  assert.equal(DISTRICTS.length, 64);
  assert.equal(Object.values(districtsPayload()).flat().length, 557);
  assert.equal(canonicalThana('dhaka', ' mirpur '), 'Mirpur');
  assert.equal(canonicalThana('Gazipur', 'Mirpur'), null);
});

test('cod config: modes, field modes, fail-open default', () => {
  assert.equal(normalizeCodConfig({}).mode, 'both');
  assert.equal(normalizeCodConfig({}).failClosed, false);
  assert.equal(normalizeCodConfig({ mode: 'cod-popup' }).popupEnabled, true);
  assert.equal(normalizeCodConfig({ mode: 'cod_popup' }).nativeEnabled, false);
  assert.equal(normalizeCodConfig({ mode: 'native' }).popupEnabled, false);
  assert.equal(normalizeCodConfig({ enabled: false }).mode, 'native');
  const cfg = normalizeBridgeConfig({
    wordpressCompanion: { cod: { mode: 'cod_popup', districtField: 'required', thanaField: 'disabled', failClosed: true } },
  });
  assert.equal(cfg.cod.mode, 'cod_popup');
  assert.equal(cfg.cod.districtField, 'required');
  assert.equal(cfg.cod.thanaField, 'disabled');
  assert.equal(publicConfig(cfg).cod.failClosed, true);
});

test('validate: happy path canonicalises district/thana/phone, merges items', () => {
  const { ok, value } = validateCodSubmission(baseBody({
    phone: '০১৭১২৩৪৫৬৭৮', district: ' dhaka ', thana: 'mirpur',
    items: [{ variantId: 111, quantity: 1 }, { variantId: 'gid://shopify/ProductVariant/111', quantity: 2, price: 1 }],
    total: 1, // client total must be ignored entirely
  }), codCfg({ districtField: 'required', thanaField: 'required' }));
  assert.equal(ok, true);
  assert.equal(value.phone, '+8801712345678');
  assert.equal(value.district, 'Dhaka');
  assert.equal(value.thana, 'Mirpur');
  assert.deepEqual(value.items, [{ variantId: 'gid://shopify/ProductVariant/111', quantity: 3 }]);
  assert.equal('total' in value, false);
});

test('validate: thana must belong to district when both enabled', () => {
  const bad = validateCodSubmission(baseBody({ district: 'Gazipur', thana: 'Mirpur' }), codCfg());
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.thana, 'thana_not_in_district');
  const unknown = validateCodSubmission(baseBody({ district: 'Nowhere' }), codCfg());
  assert.equal(unknown.errors.district, 'district_unknown');
});

test('validate: optional/disabled district-thana, required enforcement', () => {
  const none = validateCodSubmission(baseBody({ district: '', thana: '' }), codCfg());
  assert.equal(none.ok, true);
  const disabled = validateCodSubmission(
    baseBody({ district: 'Gazipur', thana: 'Mirpur' }),
    codCfg({ districtField: 'disabled', thanaField: 'disabled' }),
  );
  assert.equal(disabled.ok, true);
  assert.equal(disabled.value.district, null);
  assert.equal(disabled.value.thana, null);
  const required = validateCodSubmission(
    baseBody({ district: '', thana: '' }),
    codCfg({ districtField: 'required', thanaField: 'required' }),
  );
  assert.equal(required.errors.district, 'district_required');
  assert.equal(required.errors.thana, 'thana_required');
  // District disabled, thana enabled: free-text thana kept.
  const loneThana = validateCodSubmission(
    baseBody({ district: '', thana: 'Mirpur' }),
    codCfg({ districtField: 'disabled', thanaField: 'required' }),
  );
  assert.equal(loneThana.ok, true);
  assert.equal(loneThana.value.thana, 'Mirpur');
});

test('validate: bad phone/name/address/items/idempotency key', () => {
  const { ok, errors } = validateCodSubmission(baseBody({
    name: 'A', phone: '0123', address: 'x', items: [], idempotencyKey: '',
  }), codCfg());
  assert.equal(ok, false);
  assert.deepEqual(Object.keys(errors).sort(),
    ['address', 'idempotencyKey', 'items', 'name', 'phone']);
  assert.equal(variantGid('abc'), null);
  assert.equal(variantGid('42'), 'gid://shopify/ProductVariant/42');
});

// --- Admin API stub -------------------------------------------------------
function adminStub({ variants, draftsByTag = [], onCreate, onComplete } = {}) {
  const calls = [];
  const graphqlImpl = async ({ query, variables }) => {
    calls.push({ query, variables });
    if (query.includes('nodes(ids')) {
      return { nodes: variables.ids.map((id) => variants[id] ?? null) };
    }
    if (query.includes('draftOrders(')) return { draftOrders: { nodes: draftsByTag } };
    if (query.includes('draftOrderCreate')) {
      return onCreate ? onCreate(variables) : {
        draftOrderCreate: {
          draftOrder: { id: 'gid://shopify/DraftOrder/7', name: '#D7', totalPriceSet: { shopMoney: { amount: '1000.00', currencyCode: 'BDT' } } },
          userErrors: [],
        },
      };
    }
    if (query.includes('draftOrderComplete')) {
      assert.match(query, /paymentPending: true/);
      return onComplete ? onComplete(variables) : {
        draftOrderComplete: {
          draftOrder: {
            id: variables.id, name: '#D7',
            order: { id: 'gid://shopify/Order/99', name: '#1001', totalPriceSet: { shopMoney: { amount: '1000.00', currencyCode: 'BDT' } } },
          },
          userErrors: [],
        },
      };
    }
    throw new Error(`unexpected query ${query.slice(0, 60)}`);
  };
  return { graphqlImpl, calls };
}
const VARIANTS = {
  'gid://shopify/ProductVariant/111': {
    id: 'gid://shopify/ProductVariant/111', title: 'Default', sku: 'SKU-1',
    price: '500.00', availableForSale: true,
    product: { id: 'gid://shopify/Product/1', title: 'Panjabi', status: 'ACTIVE' },
  },
};
const bridgeStub = (over = {}) => {
  const calls = { incomplete: [] };
  return {
    calls,
    contactCheck: over.contactCheck ?? (async () => ({ blocked: false, reasons: [] })),
    restrictionCheck: over.restrictionCheck ?? (async () => ({ allowed: true, enabled: false })),
    incompleteOrder: over.incompleteOrder ?? (async (b) => { calls.incomplete.push(b); return { accepted: true, status: 'created' }; }),
  };
};

test('priceItems: server price wins, unknown/unavailable rejected', async () => {
  const { graphqlImpl } = adminStub({ variants: VARIANTS });
  const priced = await priceItems({
    shop: SHOP, accessToken: 't', graphqlImpl,
    items: [{ variantId: 'gid://shopify/ProductVariant/111', quantity: 2 }],
  });
  assert.equal(priced.subtotal, 1000);
  assert.equal(priced.lines[0].sku, 'SKU-1');
  await assert.rejects(
    priceItems({ shop: SHOP, accessToken: 't', graphqlImpl, items: [{ variantId: 'gid://shopify/ProductVariant/404', quantity: 1 }] }),
    (e) => e.code === 'variant_not_found',
  );
  const soldOut = adminStub({
    variants: { 'gid://shopify/ProductVariant/111': { ...VARIANTS['gid://shopify/ProductVariant/111'], availableForSale: false } },
  });
  await assert.rejects(
    priceItems({ shop: SHOP, accessToken: 't', graphqlImpl: soldOut.graphqlImpl, items: [{ variantId: 'gid://shopify/ProductVariant/111', quantity: 1 }] }),
    (e) => e.code === 'variant_unavailable',
  );
});

test('draft input: attribution note attributes, address, idempotency tag', () => {
  const { value } = validateCodSubmission(baseBody(), codCfg());
  const input = buildDraftOrderInput({ shop: SHOP, value, currency: 'BDT' });
  const attrs = Object.fromEntries(input.customAttributes.map((a) => [a.key, a.value]));
  assert.equal(attrs._ecomate_fbp, 'fb.1.1.1');
  assert.equal(attrs._ecomate_ctx_id, 'ctx_9');
  assert.equal(attrs._ecomate_source, 'cod_popup');
  assert.equal(attrs._ecomate_district, 'Dhaka');
  assert.equal(attrs._ecomate_thana, 'Mirpur');
  assert.equal(input.shippingAddress.city, 'Mirpur');
  assert.equal(input.shippingAddress.province, 'Dhaka');
  assert.equal(input.shippingAddress.country, 'BD');
  assert.ok(input.tags.includes(idempotencyTag(SHOP, value.idempotencyKey)));
  assert.deepEqual(input.lineItems, [{ variantId: 'gid://shopify/ProductVariant/111', quantity: 2 }]);
});

test('createCodOrder: create + complete paymentPending; tag replay', async () => {
  const { value } = validateCodSubmission(baseBody(), codCfg());
  const stub = adminStub({ variants: VARIANTS });
  const out = await createCodOrder({ shop: SHOP, accessToken: 't', value, graphqlImpl: stub.graphqlImpl });
  assert.equal(out.orderName, '#1001');
  assert.equal(out.paymentStatus, 'pending');
  assert.deepEqual(stub.calls.map((c) => (
    c.query.includes('draftOrders(') ? 'lookup'
      : c.query.includes('draftOrderCreate') ? 'create' : 'complete')),
  ['lookup', 'create', 'complete']);

  const replay = adminStub({
    variants: VARIANTS,
    draftsByTag: [{
      id: 'gid://shopify/DraftOrder/7', name: '#D7',
      order: { id: 'gid://shopify/Order/99', name: '#1001', totalPriceSet: { shopMoney: { amount: '1000.00', currencyCode: 'BDT' } } },
    }],
  });
  const again = await createCodOrder({ shop: SHOP, accessToken: 't', value, graphqlImpl: replay.graphqlImpl });
  assert.equal(again.replayed, true);
  assert.equal(again.orderId, 'gid://shopify/Order/99');
  assert.equal(replay.calls.length, 1); // no second draft created
});

test('guard: blocked phone, restriction, ceiling, fail-open vs fail-closed', async () => {
  const cfg = appCfg();
  const blocked = await evaluateCodGuard({
    bridge: bridgeStub({ contactCheck: async () => ({ blocked: true, reasons: ['phone_blocked'] }) }),
    config: cfg, phone: '+8801712345678', subtotal: 100,
  });
  assert.equal(blocked.allowed, false);
  const down = bridgeStub({
    contactCheck: async () => { throw new Error('bridge down'); },
    restrictionCheck: async () => { throw new Error('bridge down'); },
  });
  assert.equal((await evaluateCodGuard({ bridge: down, config: cfg, phone: '+8801712345678', subtotal: 100 })).allowed, true);
  assert.equal((await evaluateCodGuard({
    bridge: down, config: cfg, phone: '+8801712345678', subtotal: 100, failClosed: true,
  })).allowed, false);
  const ceiling = await evaluateCodGuard({
    bridge: bridgeStub(), config: appCfg({}, { codCeiling: { enabled: true, maxAmount: 500 } }),
    phone: '+8801712345678', subtotal: 1000,
  });
  assert.equal(ceiling.reason, 'cod_ceiling');
});

test('lead: valid phone captures, invalid captures nothing, native mode off', async () => {
  const bridge = bridgeStub();
  const ok = await captureCodLead({ bridge, config: appCfg(), body: baseBody() });
  assert.equal(ok.status, 200);
  assert.equal(bridge.calls.incomplete[0].action, 'capture');
  assert.equal(bridge.calls.incomplete[0].phone, '+8801712345678');
  assert.equal(bridge.calls.incomplete[0].fingerprint, 'ctx_9');
  const bad = await captureCodLead({ bridge, config: appCfg(), body: baseBody({ phone: '123' }) });
  assert.equal(bad.status, 422);
  assert.equal(bridge.calls.incomplete.length, 1);
  const native = await captureCodLead({ bridge, config: appCfg({ mode: 'native' }), body: baseBody() });
  assert.equal(native.status, 403);
});

test('placeCodOrder: end-to-end, lead capture then close, client total ignored', async () => {
  const bridge = bridgeStub();
  const stub = adminStub({ variants: VARIANTS });
  const out = await placeCodOrder({
    shop: SHOP, accessToken: 't', bridge, config: appCfg(),
    body: baseBody({ total: 1, items: [{ variantId: '111', quantity: 2, price: 0.5 }] }),
    ip: '203.0.113.9', graphqlImpl: stub.graphqlImpl,
  });
  assert.equal(out.status, 201);
  assert.equal(out.body.orderName, '#1001');
  assert.equal(out.body.subtotal, 1000); // Admin price, not client 0.5
  assert.deepEqual(bridge.calls.incomplete.map((c) => c.action), ['capture', 'complete']);
  assert.equal(bridge.calls.incomplete[1].externalOrderId, '99');
});

test('placeCodOrder: native mode, validation, guard block, idempotent replay', async () => {
  const stub = adminStub({ variants: VARIANTS });
  const native = await placeCodOrder({
    shop: SHOP, accessToken: 't', bridge: bridgeStub(), config: appCfg({ mode: 'native' }),
    body: baseBody(), graphqlImpl: stub.graphqlImpl,
  });
  assert.equal(native.status, 403);
  assert.equal(native.body.error, 'cod_popup_disabled');

  const invalid = await placeCodOrder({
    shop: SHOP, accessToken: 't', bridge: bridgeStub(), config: appCfg(),
    body: baseBody({ district: 'Gazipur', thana: 'Mirpur' }), graphqlImpl: stub.graphqlImpl,
  });
  assert.equal(invalid.status, 422);
  assert.equal(invalid.body.errors.thana, 'thana_not_in_district');

  const blockedBridge = bridgeStub({
    contactCheck: async () => ({ blocked: true, reasons: ['phone_blocked'] }),
  });
  const blocked = await placeCodOrder({
    shop: SHOP, accessToken: 't', bridge: blockedBridge, config: appCfg(),
    body: baseBody(), graphqlImpl: stub.graphqlImpl,
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error, 'guard_blocked');
  // Lead was captured before the guard, and NOT closed.
  assert.deepEqual(blockedBridge.calls.incomplete.map((c) => c.action), ['capture']);

  const idempotency = new IdempotencyStore();
  const first = await placeCodOrder({
    shop: SHOP, accessToken: 't', bridge: bridgeStub(), config: appCfg(),
    body: baseBody(), graphqlImpl: stub.graphqlImpl, idempotency,
  });
  const second = await placeCodOrder({
    shop: SHOP, accessToken: 't', bridge: bridgeStub(), config: appCfg(),
    body: baseBody(), graphqlImpl: stub.graphqlImpl, idempotency,
  });
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.replayed, true);
  assert.equal(second.body.orderId, first.body.orderId);
  const conflict = await placeCodOrder({
    shop: SHOP, accessToken: 't', bridge: bridgeStub(), config: appCfg(),
    body: baseBody({ address: 'Different address 123' }),
    graphqlImpl: stub.graphqlImpl, idempotency,
  });
  assert.equal(conflict.status, 409);
});

test('placeCodOrder: guard outage fail-open default, merchant fail-closed', async () => {
  const stub = adminStub({ variants: VARIANTS });
  const down = () => bridgeStub({
    contactCheck: async () => { throw new Error('down'); },
    restrictionCheck: async () => { throw new Error('down'); },
  });
  const open = await placeCodOrder({
    shop: SHOP, accessToken: 't', bridge: down(), config: appCfg(),
    body: baseBody(), graphqlImpl: stub.graphqlImpl,
  });
  assert.equal(open.status, 201);
  const closed = await placeCodOrder({
    shop: SHOP, accessToken: 't', bridge: down(), config: appCfg({ failClosed: true }),
    body: baseBody({ idempotencyKey: 'test-key-87654321' }), graphqlImpl: stub.graphqlImpl,
  });
  assert.equal(closed.status, 403);
  assert.equal(closed.body.reason, 'bridge_unavailable');
});

test('rate limiter + idempotency store units', async () => {
  let now = 0;
  const limiter = new RateLimiter({ limit: 2, windowMs: 1000, now: () => now });
  assert.equal(limiter.check('k').allowed, true);
  assert.equal(limiter.check('k').allowed, true);
  assert.equal(limiter.check('k').allowed, false);
  now = 1001;
  assert.equal(limiter.check('k').allowed, true);

  const store = new IdempotencyStore();
  let runs = 0;
  const fn = async () => { runs += 1; return runs; };
  assert.equal((await store.run('k', 'f', fn)).result, 1);
  assert.equal((await store.run('k', 'f', fn)).replayed, true);
  assert.equal(runs, 1);
  await assert.rejects(store.run('k', 'other', fn), (e) => e.code === 'idempotency_conflict');
});
