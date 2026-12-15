/**
 * Shopify live-HTTP spec — central-commerce P9 deliverable 1–3.
 *
 * Proves every live seam against MockFetch (recorded-fixture style vectors):
 * testConnection (reachability/auth/permissions/media preflight,
 * providerStoreId from myshopify_domain with shop:id fallback),
 * products/variants create+idempotent update (options price pair, weight +
 * weightUnit, handle, vendor, tags), media identity + reuse, collections +
 * product_type adapter-internal, publication ACTIVE/DRAFT, delete via
 * GraphQL productDelete, cost via inventory_item.cost (BR-23), SEO via
 * GraphQL productUpdate, readStockState read-only, P13 capped quantity
 * projection (InventoryLevel available at the first location, tracked +
 * deny; zero stops selling), orders fetch (paged, window),
 * pushOrderStatus CANCELLED/FULFILLED + read-back, HMAC vectors incl.
 * 5-minute replay where timestamped, ensureWebhooks.
 *
 * Write-shape assertions (§13): product/order payloads never carry stock
 * quantities — the projection writes `available` via
 * /inventory_levels/set.json ONLY (P13 SUPERSEDES the BR-06/BR-08
 * zero-write stance; zero-write now applies solely to `unsupported`
 * fidelity, proven in sync/__tests__/stock-status-sync.spec.ts).
 *
 * No local Shopify store exists on this machine and no live credentials
 * exist in env — provider behaviour is proven by fixture-replay here plus
 * the FakeProvider whole-engine suites (§13 E2E clause). The live dev-store
 * smoke remains the single operator prerequisite (see P9-evidence.md).
 */
import { ProviderErrorCategory } from '../../../marketing/ad-provider.adapter';
import {
  SHOPIFY_API_VERSION,
  SHOPIFY_WEBHOOK_TOPICS,
  ShopifyProvider,
  extractShopifyBuyerIp,
  shopifyExcerpt,
  shopifyFieldToPayload,
  shopifyImageSrcHash,
  shopifyProductToSnapshots,
  shopifySlugify,
  shopifyVariantToPayload,
} from '../shopify.provider';
import { snapshotField } from '../field-snapshot';
import {
  MockFetch,
  SHOPIFY_FAKE_ACCESS_TOKEN,
  buildShopifyDelivery,
  buildStoreUnit,
  jsonResponse,
  mockShopifyTokenEndpoint,
  networkError,
} from './fixtures';

const STORE = () => buildStoreUnit('SHOPIFY');
const BASE = 'https://test-shop.myshopify.com/admin/api/2026-10';

function shopifyProductFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 9001,
    title: 'Fixture Tee',
    body_html: '<p>Full description</p>',
    vendor: 'EcoMate',
    product_type: 'T-Shirts',
    tags: 'fixture, tee',
    handle: 'fixture-tee',
    status: 'active',
    options: [{ name: 'Size', values: ['M'] }],
    variants: [
      {
        id: 7001,
        sku: 'SKU-SHOPIFY-001',
        price: '250.00',
        compare_at_price: null,
        weight: 0.5,
        weight_unit: 'kg',
        barcode: 'SKU-SHOPIFY-001',
        inventory_item_id: 8001,
        inventory_quantity: 12,
      },
    ],
    images: [{ src: 'https://cdn.example.test/tee.jpg' }],
    ...overrides,
  };
}

describe('ShopifyProvider live HTTP (P9)', () => {
  // ── Pure mapping units (§8.11 Table A, Shopify target column) ──────────
  describe('payload mapping (pure)', () => {
    it('pins the Admin API version (2026-10, dashboard-aligned)', () => {
      expect(SHOPIFY_API_VERSION).toBe('2026-10');
    });

    it('maps name/description/vendor/tags/handle/publication, never cost/dims/quantity', () => {
      const payload = shopifyFieldToPayload({
        name: 'Tee',
        fullDescription: '<p>Full</p>',
        brand: 'EcoMate',
        tags: ['a', 'b'],
        slug: 'tee',
        publicationState: 'published',
        costPrice: '10',
        dimensions: { length: 1, width: 2, height: 3 },
      });
      expect(payload).toMatchObject({
        title: 'Tee',
        body_html: '<p>Full</p>',
        vendor: 'EcoMate',
        tags: 'a, b',
        handle: 'tee',
        status: 'active',
      });
      const s = JSON.stringify(payload);
      expect(s).not.toMatch(/cost/i);
      expect(s).not.toMatch(/dimension/i);
      expect(s).not.toMatch(/quantity/i);
    });

    it('maps draft publication state', () => {
      expect(shopifyFieldToPayload({ publicationState: 'draft' })).toMatchObject({ status: 'draft' });
    });

    it('variant price pair: price = sale ?? base, compare_at_price = sale ? base : null', () => {
      expect(shopifyVariantToPayload({ sku: 'A', price: '100', salePrice: '80' })).toMatchObject({
        price: '80',
        compare_at_price: '100',
      });
      expect(shopifyVariantToPayload({ sku: 'A', price: '100' })).toMatchObject({
        price: '100',
        compare_at_price: null,
      });
    });

    it('variant weight carries weight_unit (default kg)', () => {
      expect(shopifyVariantToPayload({ sku: 'A', weight: 0.5 })).toMatchObject({
        weight: 0.5,
        weight_unit: 'kg',
      });
      expect(shopifyVariantToPayload({ sku: 'A', weight: 2, weightUnit: 'g' })).toMatchObject({
        weight_unit: 'g',
      });
    });

    it('combo input throws COMBO_SKIPPED, never fabricated (BR-22)', () => {
      expect(() => shopifyFieldToPayload({ productType: 'combo', name: 'C' })).toThrow(/COMBO_SKIPPED/);
    });

    it('slugifies collection handles deterministically', () => {
      expect(shopifySlugify('Men / Shirts!')).toBe('men-shirts');
    });

    it('composes a plain-text excerpt (not native)', () => {
      expect(shopifyExcerpt('<p>Hello <b>world</b></p>')).toBe('Hello world');
      expect(shopifyExcerpt('')).toBeNull();
    });

    it('snapshots derive through the matrix keys (excerpt/price pair/handle)', () => {
      const snaps = shopifyProductToSnapshots(shopifyProductFixture() as any, [
        'name',
        'shortDescription',
        'fullDescription',
        'price',
        'salePrice',
        'slug',
        'brand',
        'publicationState',
      ]);
      expect(snaps.name?.value).toBe('Fixture Tee');
      expect(snaps.shortDescription?.value).toBe('Full description');
      expect(snaps.price?.value).toBe('250.00');
      expect(snaps.salePrice?.value).toBeNull();
      expect(snaps.slug?.value).toBe('fixture-tee');
      expect(snaps.brand?.value).toBe('EcoMate');
      expect(snaps.publicationState?.value).toBe('published');
      // Deterministic hashes (ownership baselines): same value → same hash.
      expect(snaps.name?.hash).toBe(snapshotField('Fixture Tee').hash);
    });
  });

  // ── testConnection ────────────────────────────────────────────────────
  describe('testConnection', () => {
    it('200 with myshopify_domain → providerStoreId for identityFingerprint', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll(() => jsonResponse(200, { shop: { id: 123, myshopify_domain: 'test-shop.myshopify.com' } }));
      const res = await new ShopifyProvider(mock.fetch).testConnection(STORE());
      expect(res).toMatchObject({
        reachable: true,
        authenticated: true,
        permissionsOk: true,
        providerStoreId: 'test-shop.myshopify.com',
      });
      // Client Credentials Grant: token exchange first, then the probe.
      expect(mock.calls[0]?.url).toBe('https://test-shop.myshopify.com/admin/oauth/access_token');
      const probe = mock.calls.find((c) => c.url === `${BASE}/shop.json`);
      expect(probe?.url).toBe(`${BASE}/shop.json`);
      expect(probe?.init?.headers).toMatchObject({ 'X-Shopify-Access-Token': SHOPIFY_FAKE_ACCESS_TOKEN });
    });

    it('200 with id only → shop:{id} fallback (never undefined when identified)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll(() => jsonResponse(200, { shop: { id: 424242 } }));
      const res = await new ShopifyProvider(mock.fetch).testConnection(STORE());
      expect(res.providerStoreId).toBe('shop:424242');
    });

    it('reports served API version; flags silent fall-forward loudly', async () => {
      const same = new MockFetch();
      mockShopifyTokenEndpoint(same);
      same.onAll(() =>
        jsonResponse(
          200,
          { shop: { myshopify_domain: 'test-shop.myshopify.com' } },
          { 'x-shopify-api-version': '2026-10' },
        ),
      );
      await expect(new ShopifyProvider(same.fetch).testConnection(STORE())).resolves.toMatchObject({
        apiVersion: { requested: '2026-10', served: '2026-10', fallForward: false },
      });
      const drifted = new MockFetch();
      mockShopifyTokenEndpoint(drifted);
      drifted.onAll(() =>
        jsonResponse(
          200,
          { shop: { myshopify_domain: 'test-shop.myshopify.com' } },
          { 'x-shopify-api-version': '2026-07' },
        ),
      );
      await expect(
        new ShopifyProvider(drifted.fetch).testConnection(STORE()),
      ).resolves.toMatchObject({
        apiVersion: { requested: '2026-10', served: '2026-07', fallForward: true },
      });
    });

    it('401 → reachable but not authenticated; 403 → permissions fail (never throws)', async () => {
      const unauth = new MockFetch();
      mockShopifyTokenEndpoint(unauth);
      unauth.onAll(() => jsonResponse(401, { errors: 'unauthorized' }));
      await expect(new ShopifyProvider(unauth.fetch).testConnection(STORE())).resolves.toMatchObject({
        reachable: true,
        authenticated: false,
        permissionsOk: false,
      });
      const forbidden = new MockFetch();
      mockShopifyTokenEndpoint(forbidden);
      forbidden.onAll(() => jsonResponse(403, { errors: 'forbidden' }));
      await expect(new ShopifyProvider(forbidden.fetch).testConnection(STORE())).resolves.toMatchObject({
        reachable: true,
        authenticated: true,
        permissionsOk: false,
      });
    });

    it('network failure → unreachable as data; missing credentials → zero HTTP calls', async () => {
      const down = new MockFetch();
      down.onAll(() => {
        throw networkError('ECONNREFUSED');
      });
      await expect(new ShopifyProvider(down.fetch).testConnection(STORE())).resolves.toMatchObject({
        reachable: false,
        authenticated: false,
      });
      const mock = new MockFetch();
      mock.onAll(() => jsonResponse(200, { shop: {} }));
      const bare = buildStoreUnit('SHOPIFY', { secrets: { clientId: '', clientSecret: '' } });
      const res = await new ShopifyProvider(mock.fetch).testConnection(bare);
      expect(res.authenticated).toBe(false);
      expect(mock.calls).toHaveLength(0);
    });

    it('media preflight: HEAD ok → true, failing → false, unset → undefined', async () => {
      const settings = { mediaProbeUrl: 'https://cdn.example.test/probe.jpg' };
      const ok = new MockFetch();
      mockShopifyTokenEndpoint(ok);
      ok.onPrefix(`${BASE}/shop.json`, () => jsonResponse(200, { shop: { myshopify_domain: 'x.myshopify.com' } }))
        .onPrefix('https://cdn.example.test', () => jsonResponse(200, {}));
      await expect(
        new ShopifyProvider(ok.fetch).testConnection(buildStoreUnit('SHOPIFY', { settings })).then((r) => r.mediaReachable),
      ).resolves.toBe(true);
      const fail = new MockFetch();
      mockShopifyTokenEndpoint(fail);
      fail
        .onPrefix(`${BASE}/shop.json`, () => jsonResponse(200, { shop: { myshopify_domain: 'x.myshopify.com' } }))
        .onPrefix('https://cdn.example.test', () => {
          throw networkError();
        });
      await expect(
        new ShopifyProvider(fail.fetch).testConnection(buildStoreUnit('SHOPIFY', { settings })).then((r) => r.mediaReachable),
      ).resolves.toBe(false);
      const plain = new MockFetch();
      mockShopifyTokenEndpoint(plain);
      plain.onAll(() => jsonResponse(200, { shop: {} }));
      await expect(
        new ShopifyProvider(plain.fetch).testConnection(STORE()).then((r) => r.mediaReachable),
      ).resolves.toBeUndefined();
    });
  });

  // ── Products: create + idempotent update ──────────────────────────────
  describe('upsertProduct', () => {
    function createRouter(seen: { bodies: unknown[]; graphql: unknown[] }) {
      return (url: string, init?: { method?: string; body?: string }) => {
        const method = init?.method ?? 'GET';
        if (url.includes('/graphql.json')) {
          seen.graphql.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse(200, { data: { productUpdate: { product: { id: 'gid://shopify/Product/9001' }, userErrors: [] } } });
        }
        if (method === 'GET' && url.includes('/products.json')) {
          return jsonResponse(200, { products: [] });
        }
        if (method === 'POST' && url.endsWith('/products.json')) {
          seen.bodies.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse(201, { product: shopifyProductFixture() });
        }
        if (method === 'POST' && url.endsWith('/collects.json')) {
          return jsonResponse(201, { collect: { id: 1 } });
        }
        if (method === 'POST' && url.includes('/metafields.json')) {
          return jsonResponse(201, { metafield: { id: 5 } });
        }
        return jsonResponse(200, {});
      };
    }

    it('creates when no SKU match; payload carries title/handle/status/images, never cost/quantity/dims', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const seen = { bodies: [] as unknown[], graphql: [] as unknown[] };
      mock.setFallback(createRouter(seen));
      const shopify = new ShopifyProvider(mock.fetch);
      const ref = await shopify.upsertProduct(
        STORE(),
        {
          sku: 'SKU-SHOPIFY-001',
          name: 'Fixture Tee',
          slug: 'fixture-tee',
          price: '250',
          primaryImage: 'https://cdn.example.test/tee.jpg',
          publicationState: 'published',
          costPrice: '10',
        } as any,
        ['name', 'slug', 'price', 'primaryImage', 'publicationState', 'costPrice'],
      );
      expect(ref.providerId).toBe('9001');
      const productBody = (seen.bodies[0] as any).product;
      expect(productBody).toMatchObject({ title: 'Fixture Tee', handle: 'fixture-tee', status: 'active' });
      expect(productBody.images).toEqual([{ src: 'https://cdn.example.test/tee.jpg' }]);
      const wire = JSON.stringify(seen.bodies);
      expect(wire).not.toMatch(/cost/i);
      expect(wire).not.toMatch(/inventory_quantity/i);
      expect(wire).not.toMatch(/"quantity"/i);
      expect(wire).not.toMatch(/dimension/i);
    });

    it('simple product rides sku/price on the default variant at create', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const seen = { bodies: [] as unknown[], graphql: [] as unknown[] };
      mock.setFallback(createRouter(seen));
      await new ShopifyProvider(mock.fetch).upsertProduct(
        STORE(),
        { sku: 'SKU-SIMPLE-1', name: 'Simple', price: '250', salePrice: '200' } as any,
        ['name', 'price', 'salePrice'],
      );
      const variants = (seen.bodies[0] as any).product.variants;
      expect(variants).toHaveLength(1);
      expect(variants[0]).toMatchObject({
        sku: 'SKU-SIMPLE-1',
        price: '200',
        compare_at_price: '250',
      });
    });

    it('price-only update attaches the default variant id (one bounded read)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const puts: unknown[] = [];
      let variantReads = 0;
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('/variants.json')) {
          variantReads += 1;
          return jsonResponse(200, { variants: [{ id: 7001 }] });
        }
        if (method === 'PUT' && url.includes('/products/9001.json')) {
          puts.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse(200, { product: { id: 9001, variants: [] } });
        }
        return jsonResponse(200, {});
      });
      await new ShopifyProvider(mock.fetch).upsertProduct(
        STORE(),
        { sku: 'SKU-SIMPLE-1', price: '300', __externalId: '9001' } as any,
        ['price'],
      );
      expect(variantReads).toBe(1);
      expect((puts[0] as any).product.variants).toEqual([
        expect.objectContaining({ id: 7001, price: '300' }),
      ]);
    });

    it('non-price update issues no variant read and no variants key', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const puts: unknown[] = [];
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'PUT' && url.includes('/products/9001.json')) {
          puts.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse(200, { product: { id: 9001, variants: [] } });
        }
        return jsonResponse(200, {});
      });
      await new ShopifyProvider(mock.fetch).upsertProduct(
        STORE(),
        { name: 'Renamed', __externalId: '9001' } as any,
        ['name'],
      );
      expect(mock.calls.some((c) => c.url.includes('/variants.json'))).toBe(false);
      expect((puts[0] as any).product.variants).toBeUndefined();
    });

    it('attribute-less multi-variant create is blocked pre-HTTP (422 guard)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback(createRouter({ bodies: [], graphql: [] }));
      await expect(
        new ShopifyProvider(mock.fetch).upsertProduct(
          STORE(),
          {
            sku: 'PARENT-1',
            name: 'NoAttr Variable',
            variants: [
              { sku: 'VAR-A', price: '500' },
              { sku: 'VAR-B', price: '600' },
            ],
          } as any,
          ['name', 'variants'],
        ),
      ).rejects.toThrow('VARIANT_ATTRIBUTES_REQUIRED');
      expect(mock.calls.filter((c) => !c.url.includes('/oauth/access_token'))).toHaveLength(0);
    });

    it('single attribute-less variant creates without options (valid Default Title)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const seen = { bodies: [] as unknown[], graphql: [] as unknown[] };
      mock.setFallback(createRouter(seen));
      await new ShopifyProvider(mock.fetch).upsertProduct(
        STORE(),
        {
          sku: 'PARENT-1',
          name: 'Single NoAttr',
          variants: [{ sku: 'VAR-ONLY', price: '500' }],
        } as any,
        ['name', 'variants'],
      );
      const productBody = (seen.bodies[0] as any).product;
      expect(productBody.variants).toHaveLength(1);
      expect(productBody.options).toBeUndefined();
    });

    it('attributed multi-variant create sets positional option values (no 422)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const seen = { bodies: [] as unknown[], graphql: [] as unknown[] };
      mock.setFallback(createRouter(seen));
      await new ShopifyProvider(mock.fetch).upsertProduct(
        STORE(),
        {
          sku: 'PARENT-2',
          name: 'Attributed Variable',
          variants: [
            { sku: 'A-1', price: '10', attributes: { Size: 'S', Color: 'Red' } },
            { sku: 'A-2', price: '20', attributes: { Size: 'M', Color: 'Blue' } },
          ],
        } as any,
        ['name', 'variants'],
      );
      const productBody = (seen.bodies[0] as any).product;
      expect(productBody.options).toEqual([
        { name: 'Size', values: ['S', 'M'] },
        { name: 'Color', values: ['Red', 'Blue'] },
      ]);
      expect(productBody.variants[0]).toMatchObject({
        sku: 'A-1',
        option1: 'S',
        option2: 'Red',
      });
      expect(productBody.variants[1]).toMatchObject({
        sku: 'A-2',
        option1: 'M',
        option2: 'Blue',
      });
    });

    it('cost travels ONLY via inventory_items PUT (BR-23, never customer-facing)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const puts: { url: string; body: unknown }[] = [];
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('/products.json')) return jsonResponse(200, { products: [] });
        if (method === 'POST' && url.endsWith('/products.json')) {
          return jsonResponse(201, { product: shopifyProductFixture() });
        }
        if (method === 'PUT' && url.includes('/inventory_items/')) {
          puts.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
          return jsonResponse(200, { inventory_item: { id: 8001, cost: '10.00' } });
        }
        return jsonResponse(200, {});
      });
      await new ShopifyProvider(mock.fetch).upsertProduct(
        STORE(),
        { sku: 'SKU-SHOPIFY-001', name: 'T', costPrice: '10.00' } as any,
        ['name', 'costPrice'],
      );
      expect(puts).toHaveLength(1);
      expect(puts[0]?.url).toMatch(/\/inventory_items\/8001\.json/);
      expect(puts[0]?.body).toEqual({ inventory_item: { id: '8001', cost: '10.00' } });
    });

    it('seo travels via GraphQL productUpdate (seo.title/description)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const seen = { bodies: [] as unknown[], graphql: [] as unknown[] };
      mock.setFallback(createRouter(seen));
      await new ShopifyProvider(mock.fetch).upsertProduct(
        STORE(),
        { sku: 'S', name: 'T', seoTitle: 'SEO T', seoDescription: 'SEO D' } as any,
        ['name', 'seoTitle', 'seoDescription'],
      );
      // Round 3: findBySku GraphQL probe precedes the SEO mutation.
      const seoCalls = seen.graphql.filter((g) => JSON.stringify(g).includes('productUpdate'));
      expect(seen.graphql).toHaveLength(2);
      expect(JSON.stringify(seen.graphql[0])).toMatch(/productVariants/);
      expect(seoCalls).toHaveLength(1);
      expect(JSON.stringify(seoCalls[0])).toMatch(/seo/);
      expect(JSON.stringify(seoCalls[0])).toMatch(/SEO T/);
    });

    it('updates idempotently on SKU match (PUT, no POST /products.json)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (url.includes('/graphql.json')) {
          // Round 3 findBySku: exact GraphQL productVariants probe.
          return jsonResponse(200, {
            data: { productVariants: { nodes: [{ sku: 'SKU-SHOPIFY-001', product: { id: 'gid://shopify/Product/9001' } }] } },
          });
        }
        if (method === 'GET' && url.includes('/products.json')) {
          return jsonResponse(200, {
            products: [{ id: 9001, variants: [{ id: 7001, sku: 'SKU-SHOPIFY-001', inventory_item_id: 8001 }] }],
          });
        }
        if (method === 'PUT' && url.includes('/products/9001.json')) {
          return jsonResponse(200, { product: shopifyProductFixture() });
        }
        return jsonResponse(200, {});
      });
      const ref = await new ShopifyProvider(mock.fetch).upsertProduct(
        STORE(),
        { sku: 'SKU-SHOPIFY-001', name: 'Renamed', __externalId: undefined } as any,
        ['name'],
      );
      expect(ref.providerId).toBe('9001');
      expect(mock.calls.some((c) => c.init?.method === 'POST' && c.url.endsWith('/products.json'))).toBe(false);
    });

    it('collection membership attaches via collects for numeric ids only (adapter-internal)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const collects: unknown[] = [];
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('/products.json')) return jsonResponse(200, { products: [] });
        if (method === 'POST' && url.endsWith('/products.json')) {
          return jsonResponse(201, { product: shopifyProductFixture() });
        }
        if (method === 'POST' && url.endsWith('/collects.json')) {
          collects.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse(201, { collect: { id: 2 } });
        }
        return jsonResponse(200, {});
      });
      // Unresolved EcoMate UUID → zero collects calls (never a doomed 422).
      await new ShopifyProvider(mock.fetch).upsertProduct(
        STORE(),
        { sku: 'S-1', name: 'T', category: 'c0ffee-uuid' } as any,
        ['name', 'category'],
      );
      expect(collects).toHaveLength(0);
    });

    it('customFields allowlist: material sent, secrets never leave (BR-23-adjacent)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const metafields: unknown[] = [];
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('/products.json')) return jsonResponse(200, { products: [] });
        if (method === 'POST' && url.endsWith('/products.json')) {
          return jsonResponse(201, { product: shopifyProductFixture() });
        }
        if (method === 'POST' && url.includes('/metafields.json')) {
          metafields.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse(201, { metafield: { id: 9 } });
        }
        return jsonResponse(200, {});
      });
      await new ShopifyProvider(mock.fetch).upsertProduct(
        STORE(),
        { sku: 'S-2', name: 'T', customFields: { material: 'cotton', webhookSecret: 'shh' } } as any,
        ['name', 'customFields'],
      );
      expect(metafields).toHaveLength(1);
      expect(JSON.stringify(metafields)).toMatch(/cotton/);
      expect(JSON.stringify(metafields)).not.toMatch(/shh/);
    });

    it('missing connection settings throw INVALID_REQUEST with zero HTTP calls', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      await expect(
        new ShopifyProvider(mock.fetch).upsertProduct(
          { id: 's', kind: 'SHOPIFY', settings: {}, secrets: {} },
          { sku: 'S', name: 'T' } as any,
          ['name'],
        ),
      ).rejects.toMatchObject({ category: ProviderErrorCategory.INVALID_REQUEST });
      expect(mock.calls).toHaveLength(0);
    });
  });

  // ── Variants (options semantics, price pair, per-variant cost) ─────────
  describe('upsertVariants', () => {
    it('creates missing + updates matched by SKU; options/price/weight on the wire', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('/variants.json')) {
          return jsonResponse(200, {
            variants: [{ id: 7001, sku: 'SKU-VAR-A', price: '400.00', inventory_item_id: 8001 }],
          });
        }
        if (method === 'PUT' && url.includes('/variants/7001.json')) {
          return jsonResponse(200, { variant: { id: 7001, inventory_item_id: 8001 } });
        }
        if (method === 'POST' && url.includes('/variants.json')) {
          return jsonResponse(201, { variant: { id: 7002, inventory_item_id: 8002 } });
        }
        return jsonResponse(200, {});
      });
      const out = await new ShopifyProvider(mock.fetch).upsertVariants(
        STORE(),
        { providerId: '9001' },
        [
          { sku: 'SKU-VAR-A', price: '400', attributes: { Size: 'M' } },
          { sku: 'SKU-VAR-B', price: '350', salePrice: '300', weight: 0.2 },
        ] as any,
      );
      expect(out.get('SKU-VAR-A')).toEqual({ providerId: '7001' });
      expect(out.get('SKU-VAR-B')).toEqual({ providerId: '7002' });
      const putBody = JSON.parse(
        String(mock.calls.find((c) => c.init?.method === 'PUT')?.init?.body ?? '{}'),
      );
      expect(putBody.variant.price).toBe('400');
      const postBody = JSON.parse(
        String(
          mock.calls.find((c) => c.init?.method === 'POST' && !c.url.includes('/oauth/access_token'))
            ?.init?.body ?? '{}',
        ),
      );
      expect(postBody.variant).toMatchObject({ price: '300', compare_at_price: '350', weight: 0.2 });
    });

    it('rejects >100 variants with zero HTTP (deprecated REST ceiling)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll(() => jsonResponse(200, { variants: [] }));
      const variants = Array.from({ length: 101 }, (_, i) => ({ sku: `OVER-${i}` }));
      await expect(
        new ShopifyProvider(mock.fetch).upsertVariants(STORE(), { providerId: '9001' }, variants as any),
      ).rejects.toThrow('VARIANT_LIMIT_EXCEEDED');
      expect(mock.calls).toHaveLength(0);
    });

    it('rejects >3 options with zero HTTP (deprecated REST ceiling)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll(() => jsonResponse(200, { variants: [] }));
      const variants = [
        { sku: 'OPT-1', attributes: { Size: 'M', Color: 'Red', Material: 'Cotton', Fit: 'Slim' } },
      ];
      await expect(
        new ShopifyProvider(mock.fetch).upsertVariants(STORE(), { providerId: '9001' }, variants as any),
      ).rejects.toThrow('VARIANT_LIMIT_EXCEEDED');
      expect(mock.calls).toHaveLength(0);
    });

    // Shopify fix bundle (2026-11-25): a variant links to an image through
    // `image_id`, and the image must already exist as a product image —
    // the provider used to drop `v.image` entirely (live: both variant
    // slots showed "Image is not applied"). Two-phase: reuse-or-upload
    // the image, then PUT the variant with `image_id`.
    it('attaches variant images: reuses the product image with the same src, uploads the missing one', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('/variants.json')) {
          return jsonResponse(200, {
            variants: [{ id: 7001, sku: 'SKU-VAR-A', price: '400.00', inventory_item_id: 8001 }],
          });
        }
        if (method === 'GET' && url.includes('/products/9001/images.json')) {
          return jsonResponse(200, {
            images: [{ id: 55, src: 'https://cdn.example.test/a.jpg' }],
          });
        }
        if (method === 'POST' && url.includes('/products/9001/images.json')) {
          return jsonResponse(201, { image: { id: 56, src: 'https://cdn.example.test/b.jpg' } });
        }
        if (method === 'PUT' && url.includes('/variants/7001.json')) {
          return jsonResponse(200, { variant: { id: 7001, inventory_item_id: 8001 } });
        }
        if (method === 'POST' && url.includes('/variants.json')) {
          return jsonResponse(201, { variant: { id: 7002, inventory_item_id: 8002 } });
        }
        return jsonResponse(200, {});
      });
      const out = await new ShopifyProvider(mock.fetch).upsertVariants(
        STORE(),
        { providerId: '9001' },
        [
          { sku: 'SKU-VAR-A', price: '400', image: 'https://cdn.example.test/a.jpg' },
          { sku: 'SKU-VAR-B', price: '350', image: 'https://cdn.example.test/b.jpg' },
        ] as any,
      );
      // Attached image identity rides back on the refs for persistence
      // on StoreVariantMapping.
      expect(out.get('SKU-VAR-A')).toEqual({
        providerId: '7001',
        externalImageId: '55',
        imageSrcHash: shopifyImageSrcHash('https://cdn.example.test/a.jpg'),
      });
      expect(out.get('SKU-VAR-B')).toEqual({
        providerId: '7002',
        externalImageId: '56',
        imageSrcHash: shopifyImageSrcHash('https://cdn.example.test/b.jpg'),
      });
      // A's image already exists as a product image → reused, never
      // re-uploaded: exactly one POST /images.json, for B's src only.
      const imagePosts = mock.calls.filter(
        (c) => c.init?.method === 'POST' && c.url.includes('/products/9001/images.json'),
      );
      expect(imagePosts).toHaveLength(1);
      expect(JSON.parse(String(imagePosts[0]?.init?.body ?? '{}'))).toEqual({
        image: { src: 'https://cdn.example.test/b.jpg' },
      });
      // Each variant is PUT with its image_id (the second PUT per variant —
      // the first carries the price payload).
      const imagePuts = mock.calls.filter((c) => {
        if (c.init?.method !== 'PUT' || !c.url.includes('/variants/')) return false;
        try {
          return JSON.parse(String(c.init?.body ?? '{}')).variant?.image_id !== undefined;
        } catch {
          return false;
        }
      });
      expect(imagePuts).toHaveLength(2);
      expect(JSON.parse(String(imagePuts[0]?.init?.body ?? '{}')).variant).toEqual({
        id: '7001',
        image_id: 55,
      });
      expect(JSON.parse(String(imagePuts[1]?.init?.body ?? '{}')).variant).toEqual({
        id: '7002',
        image_id: 56,
      });
    });

    it('a failed image upload drops only that variant image — the push still succeeds', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('/variants.json')) {
          return jsonResponse(200, { variants: [] });
        }
        if (method === 'GET' && url.includes('/products/9001/images.json')) {
          return jsonResponse(200, { images: [] });
        }
        if (method === 'POST' && url.includes('/products/9001/images.json')) {
          return jsonResponse(500, { errors: 'boom' });
        }
        if (method === 'POST' && url.includes('/variants.json')) {
          return jsonResponse(201, { variant: { id: 7002, inventory_item_id: 8002 } });
        }
        return jsonResponse(200, {});
      });
      const out = await new ShopifyProvider(mock.fetch).upsertVariants(
        STORE(),
        { providerId: '9001' },
        [{ sku: 'SKU-VAR-B', price: '350', image: 'https://cdn.example.test/b.jpg' }] as any,
      );
      expect(out.get('SKU-VAR-B')).toEqual({ providerId: '7002' });
      // No variant PUT carried an image_id (the upload failed first).
      const imagePuts = mock.calls.filter((c) => {
        if (c.init?.method !== 'PUT' || !c.url.includes('/variants/')) return false;
        try {
          return JSON.parse(String(c.init?.body ?? '{}')).variant?.image_id !== undefined;
        } catch {
          return false;
        }
      });
      expect(imagePuts).toHaveLength(0);
    });

    // Realistic CDN shape: Shopify rewrites the uploaded src to
    // cdn.shopify.com with a ?v= version, so the listed src NEVER
    // equals the EcoMate source src. Reuse must come from the stored
    // image id + source-src hash, not src matching.
    it('re-push reuses the stored image id on hash match — no duplicate upload despite CDN src', async () => {
      const sourceSrc = 'https://tenant.example.test/uploads/var-red.jpg';
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('/variants.json')) {
          return jsonResponse(200, {
            variants: [{ id: 7001, sku: 'SKU-VAR-A', price: '400.00', inventory_item_id: 8001 }],
          });
        }
        if (method === 'GET' && url.includes('/products/9001/images.json')) {
          return jsonResponse(200, {
            images: [
              {
                id: 55,
                src: 'https://cdn.shopify.com/s/files/1/0001/0002/files/var-red.jpg?v=1735689600',
              },
            ],
          });
        }
        if (method === 'POST' && url.includes('/products/9001/images.json')) {
          return jsonResponse(201, { image: { id: 99 } });
        }
        return jsonResponse(200, { variant: { id: 7001, inventory_item_id: 8001 } });
      });
      const out = await new ShopifyProvider(mock.fetch).upsertVariants(
        STORE(),
        { providerId: '9001' },
        [
          {
            sku: 'SKU-VAR-A',
            price: '400',
            image: sourceSrc,
            __externalVariantId: '7001',
            __externalImageId: '55',
            __imageSrcHash: shopifyImageSrcHash(sourceSrc),
          },
        ] as any,
      );
      expect(out.get('SKU-VAR-A')).toEqual({
        providerId: '7001',
        externalImageId: '55',
        imageSrcHash: shopifyImageSrcHash(sourceSrc),
      });
      // Zero image uploads and no image-list call: stored identity won.
      expect(
        mock.calls.filter((c) => c.url.includes('/products/9001/images.json')),
      ).toHaveLength(0);
      const imagePuts = mock.calls.filter((c) => {
        if (c.init?.method !== 'PUT' || !c.url.includes('/variants/')) return false;
        try {
          return JSON.parse(String(c.init?.body ?? '{}')).variant?.image_id !== undefined;
        } catch {
          return false;
        }
      });
      expect(imagePuts).toHaveLength(1);
      expect(JSON.parse(String(imagePuts[0]?.init?.body ?? '{}')).variant).toEqual({
        id: '7001',
        image_id: 55,
      });
    });

    it('changed source src (hash mismatch) uploads the new image and returns its identity', async () => {
      const oldSrc = 'https://tenant.example.test/uploads/var-red.jpg';
      const newSrc = 'https://tenant.example.test/uploads/var-blue.jpg';
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('/variants.json')) {
          return jsonResponse(200, {
            variants: [{ id: 7001, sku: 'SKU-VAR-A', price: '400.00', inventory_item_id: 8001 }],
          });
        }
        if (method === 'GET' && url.includes('/products/9001/images.json')) {
          return jsonResponse(200, {
            images: [
              {
                id: 55,
                src: 'https://cdn.shopify.com/s/files/1/0001/0002/files/var-red.jpg?v=1735689600',
              },
            ],
          });
        }
        if (method === 'POST' && url.includes('/products/9001/images.json')) {
          return jsonResponse(201, {
            image: {
              id: 56,
              src: 'https://cdn.shopify.com/s/files/1/0001/0002/files/var-blue.jpg?v=1735689700',
            },
          });
        }
        return jsonResponse(200, { variant: { id: 7001, inventory_item_id: 8001 } });
      });
      const out = await new ShopifyProvider(mock.fetch).upsertVariants(
        STORE(),
        { providerId: '9001' },
        [
          {
            sku: 'SKU-VAR-A',
            price: '400',
            image: newSrc,
            __externalVariantId: '7001',
            __externalImageId: '55',
            __imageSrcHash: shopifyImageSrcHash(oldSrc),
          },
        ] as any,
      );
      expect(out.get('SKU-VAR-A')).toEqual({
        providerId: '7001',
        externalImageId: '56',
        imageSrcHash: shopifyImageSrcHash(newSrc),
      });
      const imagePosts = mock.calls.filter(
        (c) => c.init?.method === 'POST' && c.url.includes('/products/9001/images.json'),
      );
      expect(imagePosts).toHaveLength(1);
      expect(JSON.parse(String(imagePosts[0]?.init?.body ?? '{}'))).toEqual({
        image: { src: newSrc },
      });
    });

    it('stored image deleted remotely falls through to upload instead of dropping', async () => {
      const sourceSrc = 'https://tenant.example.test/uploads/var-red.jpg';
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      let imagePutAttempts = 0;
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('/variants.json')) {
          return jsonResponse(200, {
            variants: [{ id: 7001, sku: 'SKU-VAR-A', price: '400.00', inventory_item_id: 8001 }],
          });
        }
        if (method === 'GET' && url.includes('/products/9001/images.json')) {
          return jsonResponse(200, { images: [] });
        }
        if (method === 'POST' && url.includes('/products/9001/images.json')) {
          return jsonResponse(201, {
            image: {
              id: 57,
              src: 'https://cdn.shopify.com/s/files/1/0001/0002/files/var-red.jpg?v=1735689800',
            },
          });
        }
        if (method === 'PUT' && url.includes('/variants/7001.json')) {
          const body = JSON.parse(String(init?.body ?? '{}'));
          if (body.variant?.image_id !== undefined) {
            imagePutAttempts += 1;
            // First attach (stored id 55, deleted remotely) 422s.
            if (body.variant.image_id === 55) {
              return jsonResponse(422, { errors: { image_id: ['is invalid'] } });
            }
          }
          return jsonResponse(200, { variant: { id: 7001, inventory_item_id: 8001 } });
        }
        return jsonResponse(200, {});
      });
      const out = await new ShopifyProvider(mock.fetch).upsertVariants(
        STORE(),
        { providerId: '9001' },
        [
          {
            sku: 'SKU-VAR-A',
            price: '400',
            image: sourceSrc,
            __externalVariantId: '7001',
            __externalImageId: '55',
            __imageSrcHash: shopifyImageSrcHash(sourceSrc),
          },
        ] as any,
      );
      expect(out.get('SKU-VAR-A')).toEqual({
        providerId: '7001',
        externalImageId: '57',
        imageSrcHash: shopifyImageSrcHash(sourceSrc),
      });
      expect(imagePutAttempts).toBe(2);
    });

    it('variants without an image issue no image calls at all', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('/variants.json')) {
          return jsonResponse(200, { variants: [] });
        }
        if (method === 'POST' && url.includes('/variants.json')) {
          return jsonResponse(201, { variant: { id: 7002, inventory_item_id: 8002 } });
        }
        return jsonResponse(200, {});
      });
      await new ShopifyProvider(mock.fetch).upsertVariants(
        STORE(),
        { providerId: '9001' },
        [{ sku: 'SKU-VAR-B', price: '350' }] as any,
      );
      expect(mock.calls.filter((c) => c.url.includes('/images.json'))).toHaveLength(0);
    });
  });

  // ── Categories (adapter-internal collections) ─────────────────────────
  describe('ensureCategories', () => {
    it('looks up handle before creating; second ensure issues zero POSTs', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      let created = 0;
      mock.setFallback((url, init) => {
        if ((init?.method ?? 'GET') === 'POST') {
          created += 1;
          return jsonResponse(201, { custom_collection: { id: 100 + created } });
        }
        return jsonResponse(200, { custom_collections: [] });
      });
      const out = await new ShopifyProvider(mock.fetch).ensureCategories(STORE(), [['Men', 'Shirts']]);
      expect(out.get('Men / Shirts')?.providerId).toBeDefined();
      expect(created).toBe(2);

      const mock2 = new MockFetch();
      mockShopifyTokenEndpoint(mock2);
      let created2 = 0;
      mock2.setFallback((url, init) => {
        if ((init?.method ?? 'GET') === 'POST') {
          created2 += 1;
          return jsonResponse(201, { custom_collection: { id: 999 } });
        }
        const u = new URL(url);
        const handle = u.searchParams.get('handle');
        if (handle === 'men') return jsonResponse(200, { custom_collections: [{ id: 5, handle: 'men' }] });
        return jsonResponse(200, { custom_collections: [{ id: 6, handle: 'shirts' }] });
      });
      const out2 = await new ShopifyProvider(mock2.fetch).ensureCategories(STORE(), [['Men', 'Shirts']]);
      expect(out2.get('Men / Shirts')).toEqual({ providerId: '6' });
      expect(created2).toBe(0);
    });

    it('renameCategory PUTs the mapped collection; moveCategory is a loud flat-model skip (zero HTTP)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll(() => jsonResponse(200, { custom_collection: { id: 6 } }));
      const renamed = await new ShopifyProvider(mock.fetch).renameCategory(
        STORE(),
        { providerId: '6' },
        { name: 'Tees', slug: 'tees' },
      );
      expect(renamed.ok).toBe(true);
      // calls[0] is the token exchange; the Admin API PUT follows.
      const renamePut = mock.calls.find((c) => c.url.includes('/custom_collections/6.json'));
      expect(JSON.parse(String(renamePut?.init?.body ?? '{}'))).toMatchObject({
        custom_collection: { title: 'Tees', handle: 'tees' },
      });

      const quiet = new MockFetch();
      const moved = await new ShopifyProvider(quiet.fetch).moveCategory(STORE(), { providerId: '6' }, null);
      expect(moved.skipped).toBe(true);
      expect(moved.reason).toMatch(/FLAT_MODEL/);
      expect(quiet.calls).toHaveLength(0);
    });
  });

  // ── Media / publication / delete ──────────────────────────────────────
  describe('media + publication + delete', () => {
    it('ensureMedia resolves stored-id refs with zero HTTP (never re-upload mapped)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const out = await new ShopifyProvider(mock.fetch).ensureMedia(STORE(), [
        { src: 'https://cdn/1.jpg', hash: 'abc' },
      ] as any);
      expect(out.get('https://cdn/1.jpg')).toEqual({ providerId: 'shopify-media:abc' });
      expect(mock.calls).toHaveLength(0);
    });

    it('setPublication maps published/draft to active/draft', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll(() => jsonResponse(200, { product: { id: 9001 } }));
      const shopify = new ShopifyProvider(mock.fetch);
      await shopify.setPublication(STORE(), { providerId: '9001' }, 'draft');
      // calls[0] is the token exchange; the Admin API PUTs follow.
      const puts = mock.calls.filter((c) => !c.url.includes('/oauth/access_token'));
      expect(JSON.parse(String(puts[0]?.init?.body ?? '{}'))).toEqual({
        product: { id: '9001', status: 'draft' },
      });
      await shopify.setPublication(STORE(), { providerId: '9001' }, 'published');
      const putsAfter = mock.calls.filter((c) => !c.url.includes('/oauth/access_token'));
      expect(JSON.parse(String(putsAfter[1]?.init?.body ?? '{}'))).toEqual({
        product: { id: '9001', status: 'active' },
      });
    });

    it('deleteProduct uses the GraphQL productDelete mutation (BR-09)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll(() =>
        jsonResponse(200, { data: { productDelete: { deletedProductId: 'gid://shopify/Product/9001', userErrors: [] } } }),
      );
      const res = await new ShopifyProvider(mock.fetch).deleteProduct(STORE(), { providerId: '9001' });
      expect(res.ok).toBe(true);
      const gql = mock.calls.find((c) => c.url.endsWith('/graphql.json'));
      expect(gql?.url).toMatch(/\/graphql\.json$/);
      expect(JSON.stringify(gql?.init?.body)).toMatch(/productDelete/);
      expect(JSON.stringify(gql?.init?.body)).toMatch(/gid:\/\/shopify\/Product\/9001/);
    });
  });

  // ── Stock: P13 quantized-capped projection (read + InventoryLevel writes) ─
  describe('stock projection (P13 quantized-capped)', () => {
    it('readStockState derives IN/OUT from inventory_quantity with exactly one GET (read-only)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll(() =>
        jsonResponse(200, {
          product: { id: 9001, variants: [{ inventory_quantity: 3 }, { inventory_quantity: 0 }] },
        }),
      );
      await expect(new ShopifyProvider(mock.fetch).readStockState(STORE(), { providerId: '9001' })).resolves.toBe(
        'IN_STOCK',
      );
      // Token exchange + exactly one Admin API GET (zero writes).
      expect(mock.calls).toHaveLength(2);
      const api = mock.calls.filter((c) => !c.url.includes('/oauth/access_token'));
      expect(api).toHaveLength(1);
      expect(api[0]?.init?.method ?? 'GET').not.toBe('PUT');

      const empty = new MockFetch();
      mockShopifyTokenEndpoint(empty);
      empty.onAll(() => jsonResponse(200, { product: { id: 9001, variants: [{ inventory_quantity: 0 }] } }));
      await expect(new ShopifyProvider(empty.fetch).readStockState(STORE(), { providerId: '9001' })).resolves.toBe(
        'OUT_OF_STOCK',
      );
    });

    it('publishStockQuantity writes InventoryLevel available at the first location (tracked + deny); zero stops selling', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onPrefix('https://test-shop.myshopify.com/admin/api', (url, init) => {
        if (url.endsWith('/locations.json?limit=250')) {
          return jsonResponse(200, { locations: [{ id: 111, name: 'Main' }] });
        }
        if (url.includes('/products/9001.json')) {
          return jsonResponse(200, {
            product: {
              id: 9001,
              variants: [{ id: 7001, inventory_item_id: 8001, inventory_quantity: 5, inventory_management: 'shopify' }],
            },
          });
        }
        if (url.endsWith('/variants/7001.json')) return jsonResponse(200, { variant: { id: 7001 } });
        if (url.endsWith('/inventory_items/8001.json')) return jsonResponse(200, { inventory_item: { id: 8001 } });
        if (url.endsWith('/inventory_levels/set.json')) return jsonResponse(200, { inventory_level: {} });
        return jsonResponse(404, { message: `unexpected ${init?.method ?? 'GET'} ${url}` });
      });
      const shopify = new ShopifyProvider(mock.fetch);
      await shopify.publishStockQuantity(STORE(), { providerId: '9001' }, 5);
      const setCall = mock.calls.find((c) => c.url.endsWith('/inventory_levels/set.json'));
      expect(setCall).toBeDefined();
      expect(JSON.parse(String(setCall?.init?.body ?? '{}'))).toEqual({
        location_id: '111',
        inventory_item_id: '8001',
        available: 5,
      });
      // Zero band: available 0 (selling stops) with a deny-tracked variant.
      mock.calls.length = 0;
      shopify.clearLocationCache();
      await shopify.publishStockQuantity(STORE(), { providerId: '9001' }, 0);
      const zeroCall = mock.calls.find((c) => c.url.endsWith('/inventory_levels/set.json'));
      expect(JSON.parse(String(zeroCall?.init?.body ?? '{}'))).toMatchObject({ available: 0 });
      const trackCall = mock.calls.find((c) => c.url.endsWith('/variants/7001.json') && c.init?.method === 'PUT');
      expect(JSON.parse(String(trackCall?.init?.body ?? '{}'))).toMatchObject({
        variant: expect.objectContaining({ inventory_management: 'shopify', inventory_policy: 'deny' }),
      });
    });

    it('publishVariantStockQuantity targets the variant inventory item; unknown variant is loud', async () => {      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onPrefix('https://test-shop.myshopify.com/admin/api', (url, init) => {
        if (url.endsWith('/locations.json?limit=250')) {
          return jsonResponse(200, { locations: [{ id: 111, name: 'Main' }] });
        }
        if (url.includes('/products/9001.json')) {
          return jsonResponse(200, {
            product: {
              id: 9001,
              variants: [
                { id: 7001, inventory_item_id: 8001, inventory_quantity: 2 },
                { id: 7002, inventory_item_id: 8002, inventory_quantity: 0 },
              ],
            },
          });
        }
        if (url.endsWith('/variants/7002.json')) return jsonResponse(200, { variant: { id: 7002 } });
        if (url.endsWith('/inventory_items/8002.json')) return jsonResponse(200, { inventory_item: { id: 8002 } });
        if (url.endsWith('/inventory_levels/set.json')) return jsonResponse(200, { inventory_level: {} });
        return jsonResponse(404, { message: `unexpected ${init?.method ?? 'GET'} ${url}` });
      });
      const shopify = new ShopifyProvider(mock.fetch);
      await shopify.publishVariantStockQuantity(STORE(), { providerId: '9001' }, { providerId: '7002' }, 2);
      const setCall = mock.calls.find((c) => c.url.endsWith('/inventory_levels/set.json'));
      expect(JSON.parse(String(setCall?.init?.body ?? '{}'))).toMatchObject({
        inventory_item_id: '8002',
        available: 2,
      });
      await expect(
        shopify.publishVariantStockQuantity(STORE(), { providerId: '9001' }, { providerId: 'ghost' }, 1),
      ).rejects.toMatchObject({ category: ProviderErrorCategory.REMOTE_NOT_FOUND });
    });

    it('aggregate-correct projection: managed location absorbs other locations (never touched)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onPrefix('https://test-shop.myshopify.com/admin/api', (url, init) => {
        if (url.endsWith('/locations.json?limit=250')) {
          return jsonResponse(200, { locations: [{ id: 111, name: 'Main' }] });
        }
        if (url.includes('/products/9001.json')) {
          return jsonResponse(200, {
            product: {
              id: 9001,
              variants: [{ id: 7001, inventory_item_id: 8001, inventory_quantity: 5, inventory_management: 'shopify' }],
            },
          });
        }
        if (url.includes('/inventory_levels.json')) {
          return jsonResponse(200, {
            inventory_levels: [
              { location_id: 111, inventory_item_id: 8001, available: 0 },
              { location_id: 222, inventory_item_id: 8001, available: -1 },
            ],
          });
        }
        if (url.endsWith('/variants/7001.json')) return jsonResponse(200, { variant: { id: 7001 } });
        if (url.endsWith('/inventory_items/8001.json')) return jsonResponse(200, { inventory_item: { id: 8001 } });
        if (url.endsWith('/inventory_levels/set.json')) return jsonResponse(200, { inventory_level: {} });
        if (url.endsWith('/inventory_levels/disconnect.json')) return jsonResponse(200, {});
        if (url.endsWith('/inventory_levels/connect.json')) return jsonResponse(200, {});
        return jsonResponse(404, { message: `unexpected ${init?.method ?? 'GET'} ${url}` });
      });
      const shopify = new ShopifyProvider(mock.fetch);
      await shopify.publishStockQuantity(STORE(), { providerId: '9001' }, 3);
      // Other locations are never written (no disconnect — merchant state
      // is sacred); the managed location absorbs the delta: 3 − (−1) = 4.
      expect(mock.calls.some((c) => c.url.endsWith('/inventory_levels/disconnect.json'))).toBe(false);
      // Managed location already stocked → no connect call.
      expect(mock.calls.some((c) => c.url.endsWith('/inventory_levels/connect.json'))).toBe(false);
      const setCall = mock.calls.find((c) => c.url.endsWith('/inventory_levels/set.json'));
      expect(JSON.parse(String(setCall?.init?.body ?? '{}'))).toMatchObject({
        location_id: '111',
        available: 4,
      });
    });

    it('no locations → loud SHOPIFY_NO_LOCATION (never a blind write)', async () => {      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onPrefix('https://test-shop.myshopify.com/admin/api', (url) => {
        if (url.endsWith('/locations.json?limit=250')) return jsonResponse(200, { locations: [] });
        return jsonResponse(404, { message: 'unexpected' });
      });
      await expect(
        new ShopifyProvider(mock.fetch).publishStockQuantity(STORE(), { providerId: '9001' }, 3),
      ).rejects.toThrow(/SHOPIFY_NO_LOCATION/);
    });

    it('full product + read flow: product create carries no stock quantities (projection owns all writes)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        const method = init?.method ?? 'GET';
        if (url.includes('/graphql.json')) {
          return jsonResponse(200, {
            data: {
              productUpdate: { product: { id: 'gid://shopify/Product/9001' }, userErrors: [] },
              productDelete: { deletedProductId: 'gid://shopify/Product/9001', userErrors: [] },
            },
          });
        }
        if (method === 'GET' && url.includes('/products.json')) return jsonResponse(200, { products: [] });
        if (method === 'POST' && url.endsWith('/products.json')) {
          return jsonResponse(201, { product: shopifyProductFixture() });
        }
        if (url.includes('/products/9001.json')) {
          return jsonResponse(200, { product: shopifyProductFixture() });
        }
        if (url.includes('/orders.json')) {
          return jsonResponse(200, {
            orders: [
              {
                id: 5001,
                financial_status: 'pending',
                total_price: '250.00',
                currency: 'BDT',
                created_at: '2026-09-21T10:00:00Z',
                line_items: [{ sku: 'SKU-SHOPIFY-001', quantity: 1, price: '250.00', title: 'Tee' }],
              },
            ],
          });
        }
        return jsonResponse(200, {});
      });
      const shopify = new ShopifyProvider(mock.fetch);
      const ref = await shopify.upsertProduct(STORE(), { sku: 'S', name: 'T', price: '250' } as any, ['name', 'price', 'sku']);
      await shopify.readStockState(STORE(), ref);
      await shopify.fetchOrders(STORE(), {
        since: new Date('2026-09-20T00:00:00.000Z'),
        until: new Date('2026-09-24T00:00:00.000Z'),
        page: 1,
        pageSize: 10,
      });
      const writeBodies = mock.calls
        .filter((c) => (c.init?.method ?? 'GET') !== 'GET' && (c.init?.method ?? 'GET') !== 'HEAD')
        .map((c) => String(c.init?.body ?? ''));
      expect(writeBodies.length).toBeGreaterThan(0);
      for (const body of writeBodies) {
        // P13: product/order payloads never carry stock quantities — the
        // read `quantity` inside order line_items travels only in GET
        // responses, never in a write body. (The projection writes
        // `available` via /inventory_levels/set.json only.)
        expect(body).not.toMatch(/inventory_quantity/i);
        expect(body).not.toMatch(/"quantity"/i);
      }
    });
  });

  // ── Orders: cursor-paged fetch, CANCELLED/FULFILLED push, read-back ────
  describe('orders', () => {
    it('fetchOrders uses window (no page param) + follows Link cursors', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const seen: string[] = [];
      mock.setFallback((url, init) => {
        if (!url.includes('/orders.json?')) return jsonResponse(200, {});
        seen.push(url);
        if (url.includes('page_info=')) {
          return jsonResponse(200, {
            orders: [
              { id: 5002, financial_status: 'paid', total_price: '500.00', line_items: [] },
            ],
          });
        }
        return {
          ...jsonResponse(200, {
            orders: [
              { id: 5001, financial_status: 'pending', total_price: '250.00', line_items: [] },
            ],
          }),
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'link'
                ? '<https://test-shop.myshopify.com/admin/api/2026-10/orders.json?limit=2&page_info=CURSOR2>; rel="next"'
                : null,
          },
        };
      });
      const shopify = new ShopifyProvider(mock.fetch);
      const first = await shopify.fetchOrders(STORE(), {
        since: new Date('2026-09-20T00:00:00.000Z'),
        until: new Date('2026-09-24T00:00:00.000Z'),
        page: 1,
        pageSize: 2,
      });
      expect(first.orders).toHaveLength(1);
      expect(first.hasMore).toBe(true);
      expect(first.nextCursor).toBe('CURSOR2');
      expect(seen[0]).toMatch(/created_at_min=.*09-20/);
      expect(seen[0]).toMatch(/status=any/);
      expect(seen[0]).not.toMatch(/[?&]page=/);
      const second = await shopify.fetchOrders(STORE(), {
        since: new Date('2026-09-20T00:00:00.000Z'),
        until: new Date('2026-09-24T00:00:00.000Z'),
        page: 2,
        pageSize: 2,
        cursor: first.nextCursor,
      });
      expect(second.orders).toHaveLength(1);
      expect(second.hasMore).toBe(false);
      expect(seen[1]).toMatch(/page_info=CURSOR2/);
      expect(seen[1]).not.toMatch(/created_at_min/);
    });

    it('non-protected fetch errors still throw (no silent fallback)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll(() => jsonResponse(500, { errors: 'boom' }));
      await expect(
        new ShopifyProvider(mock.fetch).fetchOrders(STORE(), {
          since: new Date('2026-09-20T00:00:00.000Z'),
          until: new Date('2026-09-24T00:00:00.000Z'),
          page: 1,
          pageSize: 10,
        }),
      ).rejects.toThrow();
    });

    it('pushOrderStatus: cancelled → cancel.json, completed → fulfillment-order flow (not the removed /orders/{id}/fulfillments.json)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        if (url.includes('/fulfillment_orders.json') && (init?.method ?? 'GET') === 'GET') {
          return jsonResponse(200, {
            fulfillment_orders: [
              { id: 9001, status: 'open', supported_actions: ['create_fulfillment'] },
            ],
          });
        }
        return jsonResponse(200, {});
      });
      const shopify = new ShopifyProvider(mock.fetch);
      await shopify.pushOrderStatus(STORE(), { providerId: '5001' }, 'cancelled');
      const api = () => mock.calls.filter((c) => !c.url.includes('/oauth/access_token'));
      expect(api()[0]?.url).toMatch(/\/orders\/5001\/cancel\.json$/);
      expect(api()[0]?.init?.method).toBe('POST');
      await shopify.pushOrderStatus(STORE(), { providerId: '5001' }, 'completed');
      // The old POST /orders/{id}/fulfillments.json endpoint no longer
      // exists — the flow lists fulfillment orders, then creates the
      // fulfilment against the open one.
      expect(api().map((c) => c.url).join('\n')).not.toMatch(/\/orders\/5001\/fulfillments\.json/);
      const listCall = api().find((c) => c.url.includes('/orders/5001/fulfillment_orders.json'));
      expect(listCall?.init?.method ?? 'GET').toBe('GET');
      const createCall = api().find((c) => c.url.includes('/fulfillment_orders/9001/fulfillments.json'));
      expect(createCall?.init?.method).toBe('POST');
      expect(JSON.parse(String(createCall?.init?.body ?? '{}'))).toEqual({
        fulfillment: { line_items_by_fulfillment_order: [{ fulfillment_order_id: '9001' }] },
      });
    });

    it('pushOrderStatus completed: empty fulfillment-order list fails loud with the scope names', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url) => {
        if (url.includes('/fulfillment_orders.json')) {
          // No open fulfillment order is visible: without the
          // merchant-managed scopes Shopify returns only the subset the
          // token may see — usually none.
          return jsonResponse(200, { fulfillment_orders: [] });
        }
        return jsonResponse(200, {});
      });
      await expect(
        new ShopifyProvider(mock.fetch).pushOrderStatus(STORE(), { providerId: '5001' }, 'completed'),
      ).rejects.toThrow(/read_merchant_managed_fulfillment_orders/);
    });

    it('pushOrderStatus completed: 403 on the fulfillment-order list fails loud with the scope names', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url) => {
        if (url.includes('/fulfillment_orders.json')) {
          return jsonResponse(403, { errors: 'The api_client does not have the required permission(s).' });
        }
        return jsonResponse(200, {});
      });
      await expect(
        new ShopifyProvider(mock.fetch).pushOrderStatus(STORE(), { providerId: '5001' }, 'completed'),
      ).rejects.toThrow(/write_merchant_managed_fulfillment_orders/);
    });

    it('pushOrderStatus completed: refused fulfillment-order create falls back to classic POST /fulfillments.json', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        if (url.includes('/orders/5001/fulfillment_orders.json')) {
          return jsonResponse(200, {
            fulfillment_orders: [
              { id: 9001, status: 'open', supported_actions: ['create_fulfillment'] },
            ],
          });
        }
        if (url.includes('/fulfillment_orders/9001/fulfillments.json')) {
          return jsonResponse(403, { errors: 'The api_client does not have the required permission(s).' });
        }
        if (url.endsWith('/fulfillments.json') && (init?.method ?? 'GET') === 'POST') {
          return jsonResponse(201, { fulfillment: { id: 777 } });
        }
        return jsonResponse(200, {});
      });
      const shopify = new ShopifyProvider(mock.fetch);
      await expect(
        shopify.pushOrderStatus(STORE(), { providerId: '5001' }, 'completed'),
      ).resolves.toEqual({ ok: true, ref: { providerId: '5001' } });
      const classic = mock.calls.find(
        (c) => c.url.endsWith('/fulfillments.json') && c.init?.method === 'POST',
      );
      expect(classic).toBeDefined();
      expect(JSON.parse(String(classic?.init?.body ?? '{}'))).toEqual({
        fulfillment: { line_items_by_fulfillment_order: [{ fulfillment_order_id: '9001' }] },
      });
    });

    it('fetchOrders requests addresses, note + shipping lines (reconcile parity with webhooks)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      let seen = '';
      mock.setFallback((url) => {
        if (url.includes('/orders.json?')) seen = url;
        return jsonResponse(200, { orders: [] });
      });
      await new ShopifyProvider(mock.fetch).fetchOrders(STORE(), {
        since: new Date('2026-09-20T00:00:00.000Z'),
        until: new Date('2026-09-24T00:00:00.000Z'),
        page: 1,
        pageSize: 10,
      });
      for (const field of [
        'shipping_address',
        'billing_address',
        'note',
        'shipping_lines',
        // Buyer IP + attribution parity with webhook payloads.
        'browser_ip',
        'client_details',
        'note_attributes',
      ]) {
        expect(seen).toContain(field);
      }
    });

    it('extractShopifyBuyerIp: browser_ip, client_details fallback, invalid rejected', () => {
      expect(extractShopifyBuyerIp({ browser_ip: '203.0.113.9' })).toBe(
        '203.0.113.9',
      );
      expect(
        extractShopifyBuyerIp({
          browser_ip: null,
          client_details: { browser_ip: '198.51.100.2', user_agent: 'x' },
        }),
      ).toBe('198.51.100.2');
      expect(extractShopifyBuyerIp({ browser_ip: '::ffff:192.0.2.5' })).toBe(
        '192.0.2.5',
      );
      expect(
        extractShopifyBuyerIp({ browser_ip: '2001:db8::1' }),
      ).toBe('2001:db8::1');
      expect(extractShopifyBuyerIp({ browser_ip: '999.1.1.1' })).toBeUndefined();
      expect(extractShopifyBuyerIp({ browser_ip: 'not-an-ip' })).toBeUndefined();
      expect(extractShopifyBuyerIp({})).toBeUndefined();
      expect(extractShopifyBuyerIp(null)).toBeUndefined();
    });

    it('fetchOrders annotates buyerIp for normalize/ingest', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url) => {
        if (url.includes('/orders.json?')) {
          return jsonResponse(200, {
            orders: [
              {
                id: 5001,
                line_items: [],
                client_details: { browser_ip: '203.0.113.7' },
              },
              { id: 5002, line_items: [] },
            ],
          });
        }
        return jsonResponse(200, {});
      });
      const { orders } = await new ShopifyProvider(mock.fetch).fetchOrders(
        STORE(),
        {
          since: new Date('2026-09-20T00:00:00.000Z'),
          until: new Date('2026-09-24T00:00:00.000Z'),
          page: 1,
          pageSize: 10,
        },
      );
      expect((orders[0] as any).buyerIp).toBe('203.0.113.7');
      expect((orders[1] as any).buyerIp).toBeUndefined();
    });

    it('markIngestedOrder tags EcoMate, preserving existing tags', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        if (url.includes('/orders/5001.json') && (init?.method ?? 'GET') === 'GET') {
          return jsonResponse(200, { order: { id: 5001, tags: 'sale, new' } });
        }
        return jsonResponse(200, { order: { id: 5001 } });
      });
      const shopify = new ShopifyProvider(mock.fetch);
      await expect(
        shopify.markIngestedOrder(STORE(), { providerId: '5001' }),
      ).resolves.toEqual({ ok: true, ref: { providerId: '5001' } });
      const put = mock.calls.find((c) => c.init?.method === 'PUT');
      expect(put?.url).toMatch(/\/orders\/5001\.json$/);
      expect(JSON.parse(String(put?.init?.body ?? '{}'))).toEqual({
        order: { id: '5001', tags: 'sale, new, EcoMate' },
      });
    });

    it('markIngestedOrder is a no-op when the EcoMate tag is already present', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll(() => jsonResponse(200, { order: { id: 5001, tags: 'EcoMate, sale' } }));
      const shopify = new ShopifyProvider(mock.fetch);
      await expect(
        shopify.markIngestedOrder(STORE(), { providerId: '5001' }),
      ).resolves.toMatchObject({ ok: true, skipped: true });
      expect(mock.calls.filter((c) => c.init?.method === 'PUT')).toHaveLength(0);
    });

    it('writeOrderNumber tags ecomate-order:/ecomate-status: + metafields, preserving merchant tags', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        if (url.includes('/orders/5001.json') && (init?.method ?? 'GET') === 'GET') {
          return jsonResponse(200, {
            order: { id: 5001, tags: 'sale, ecomate-status:pending' },
          });
        }
        return jsonResponse(200, { order: { id: 5001 } });
      });
      const shopify = new ShopifyProvider(mock.fetch);
      await expect(
        shopify.writeOrderNumber(
          STORE(),
          { providerId: '5001' },
          'ORD-260101-0001',
          'Confirmed',
        ),
      ).resolves.toEqual({ ok: true, ref: { providerId: '5001' } });
      const put = mock.calls.find((c) => c.init?.method === 'PUT');
      expect(JSON.parse(String(put?.init?.body ?? '{}'))).toEqual({
        order: {
          id: '5001',
          tags: 'sale, EcoMate, ecomate-order:ORD-260101-0001, ecomate-status:confirmed',
          metafields: [
            {
              namespace: 'ecomate',
              key: 'order_number',
              value: 'ORD-260101-0001',
              type: 'single_line_text_field',
            },
            {
              namespace: 'ecomate',
              key: 'status',
              value: 'confirmed',
              type: 'single_line_text_field',
            },
          ],
        },
      });
    });

    it('writeOrderNumber is a no-op when tags already carry number+status', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll((url) =>
        url.includes('/oauth/access_token')
          ? jsonResponse(200, { access_token: 'tok', expires_in: 3600 })
          : jsonResponse(200, {
              order: {
                id: 5001,
                tags: 'EcoMate, ecomate-order:ORD-260101-0001, ecomate-status:confirmed',
              },
            }),
      );
      const shopify = new ShopifyProvider(mock.fetch);
      await expect(
        shopify.writeOrderNumber(
          STORE(),
          { providerId: '5001' },
          'ORD-260101-0001',
          'Confirmed',
        ),
      ).resolves.toMatchObject({ ok: true, skipped: true });
      expect(mock.calls.filter((c) => c.init?.method === 'PUT')).toHaveLength(0);
    });

    it('pushOrderStatus: on-hold throws ORDER_STATUS_TARGET_UNSUPPORTED (no order-level hold in Shopify)', async () => {
      // Shopify has no order-level hold state (fulfilment holds are
      // FulfilmentOrder objects and never surface in order-level
      // read-back), so the adapter fails loud instead of pushing a
      // wrong-status fulfilment. The worker's capability gate skips
      // on-hold for Shopify before it ever reaches here; this throw is
      // defence-in-depth.
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll(() => jsonResponse(200, {}));
      const shopify = new ShopifyProvider(mock.fetch);
      await expect(
        shopify.pushOrderStatus(STORE(), { providerId: '5001' }, 'on-hold'),
      ).rejects.toThrow(/ORDER_STATUS_TARGET_UNSUPPORTED/);
      const api = () => mock.calls.filter((c) => !c.url.includes('/oauth/access_token'));
      expect(api()).toHaveLength(0); // zero writes attempted
    });

    it('push → read-back round-trip (CANCELLED then FULFILLED)', async () => {
      let remote: any = { id: 5001, financial_status: 'pending', fulfillment_status: null, cancelled_at: null };
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.setFallback((url, init) => {
        if (url.endsWith('/cancel.json')) {
          remote = { ...remote, cancelled_at: '2026-09-21T10:00:00Z' };
          return jsonResponse(200, { order: remote });
        }
        if (url.includes('/orders/5001/fulfillment_orders.json')) {
          return jsonResponse(200, {
            fulfillment_orders: [
              { id: 9001, status: 'open', supported_actions: ['create_fulfillment'] },
            ],
          });
        }
        if (url.includes('/fulfillment_orders/9001/fulfillments.json')) {
          remote = { ...remote, fulfillment_status: 'fulfilled' };
          return jsonResponse(200, { fulfillment: { id: 1 } });
        }
        return jsonResponse(200, { order: remote });
      });
      const shopify = new ShopifyProvider(mock.fetch);
      await shopify.pushOrderStatus(STORE(), { providerId: '5001' }, 'cancelled');
      await expect(shopify.readOrderStatus(STORE(), { providerId: '5001' })).resolves.toEqual({
        status: 'CANCELLED',
      });
      await shopify.pushOrderStatus(STORE(), { providerId: '5001' }, 'completed');
      // Cancelled sticks (cancelled_at still set) — the read-back reports
      // truth, never the hoped-for target.
      await expect(shopify.readOrderStatus(STORE(), { providerId: '5001' })).resolves.toEqual({
        status: 'CANCELLED',
      });
    });

    it('readOrderStatus maps fulfilled → FULFILLED', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      mock.onAll(() =>
        jsonResponse(200, { order: { id: 5001, financial_status: 'paid', fulfillment_status: 'fulfilled' } }),
      );
      await expect(new ShopifyProvider(mock.fetch).readOrderStatus(STORE(), { providerId: '5001' })).resolves.toEqual(
        { status: 'FULFILLED' },
      );
    });
  });

  // ── Webhooks: HMAC + delivery id + topic + replay ─────────────────────
  describe('verifyWebhook + ensureWebhooks', () => {
    // No separate webhookSecret in the fixture: HMAC falls back to the
    // OAuth client secret (`webhookSecret ?? clientSecret`).
    const secret = 'test-client-secret-fake';
    const store = () => buildStoreUnit('SHOPIFY');
    const provider = () => new ShopifyProvider();

    it('accepts a correctly signed delivery with topic', () => {
      const d = buildShopifyDelivery(secret, { id: 5001 });
      expect(provider().verifyWebhook(store(), d.headers, d.rawBody)).toMatchObject({
        valid: true,
        deliveryId: 'shopify-delivery-1',
        topic: 'orders/create',
      });
    });

    it('rejects tampered body / missing signature / missing delivery id', () => {
      const d = buildShopifyDelivery(secret, { id: 5001 });
      const tampered = Buffer.from(d.rawBody);
      tampered[tampered.length - 1] ^= 1;
      expect(provider().verifyWebhook(store(), d.headers, tampered)).toEqual({
        valid: false,
        reason: 'bad-signature',
      });
      expect(
        provider().verifyWebhook(store(), { 'X-Shopify-Webhook-Id': 'x' }, d.rawBody),
      ).toEqual({ valid: false, reason: 'missing-signature' });
      const { ['X-Shopify-Webhook-Id']: _drop, ...noId } = d.headers;
      void _drop;
      expect(provider().verifyWebhook(store(), noId, d.rawBody)).toEqual({
        valid: false,
        reason: 'missing-delivery-id',
      });
    });

    it('5-minute replay window applies where a timestamp is supplied', () => {
      const fresh = buildShopifyDelivery(secret, { id: 1 });
      const now = String(Math.floor(Date.now() / 1000));
      expect(
        provider().verifyWebhook(store(), { ...fresh.headers, 'X-Shopify-Timestamp': now }, fresh.rawBody).valid,
      ).toBe(true);
      const stale = buildShopifyDelivery(secret, { id: 1 });
      expect(
        provider().verifyWebhook(store(), { ...stale.headers, 'X-Shopify-Timestamp': '0' }, stale.rawBody),
      ).toEqual({ valid: false, reason: 'stale-timestamp' });
    });

    it('ensureWebhooks registers missing topics only (idempotent)', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const created: unknown[] = [];
      mock.setFallback((url, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          // One valid hook (correct topic + address) — it is skipped, the
          // rest are created. (Matching is by topic AND address since the
          // webhook lifecycle: a topic-only match would keep a hook
          // pointing at a stale URL.)
          return jsonResponse(200, {
            webhooks: [
              {
                id: 1,
                topic: 'orders/create',
                address: 'https://api.example.test/api/webhooks/stores/shopify/store-shopify-1',
              },
            ],
          });
        }
        created.push(JSON.parse(String(init?.body ?? '{}')));
        return jsonResponse(201, { webhook: { id: 1 } });
      });
      const res = await new ShopifyProvider(mock.fetch).ensureWebhooks(STORE(), 'https://api.example.test');
      expect(res).toEqual({
        ok: true,
        topics: SHOPIFY_WEBHOOK_TOPICS,
        created: ['orders/updated', 'orders/delete', 'products/update'],
        recreated: [],
        deleted: 0,
        skipped: ['orders/create'],
      });
      expect(created).toHaveLength(3);
      expect(JSON.stringify(created)).toMatch(/orders\/updated/);
      expect(JSON.stringify(created)).toMatch(/products\/update/);
      // Keyed receiver URL: the canonical public storeKey (store.id) is part
      // of the registered address (receivers REQUIRE :storeKey).
      expect(JSON.stringify(created)).toMatch(/\/api\/webhooks\/stores\/shopify\/store-shopify-1/);
      for (const body of created) {
        expect(body).toMatchObject({
          webhook: {
            address: 'https://api.example.test/api/webhooks/stores/shopify/store-shopify-1',
            format: 'json',
          },
        });
      }
      // api_version is NOT sent (the API rejects it with 422) — payload
      // version comes from the dashboard "Webhooks API version" setting.
      for (const body of created) {
        expect(body?.webhook?.api_version).toBeUndefined();
      }
    });

    it('skips protected-customer-data topics with reason instead of failing registration', async () => {
      const mock = new MockFetch();
      mockShopifyTokenEndpoint(mock);
      const created: string[] = [];
      mock.setFallback((url, init) => {
        if ((init?.method ?? 'GET') === 'GET') return jsonResponse(200, { webhooks: [] });
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (String(body?.webhook?.topic ?? '').startsWith('orders/')) {
          return jsonResponse(403, {
            errors: 'You do not have permission for orders/create topic. Protected customer data approval required.',
          });
        }
        created.push(String(body?.webhook?.topic));
        return jsonResponse(201, { webhook: { id: 7 } });
      });
      const res = await new ShopifyProvider(mock.fetch).ensureWebhooks(STORE(), 'https://api.example.test');
      expect(res.ok).toBe(true);
      expect(res.topics).toEqual(['products/update']);
      expect(String(res.reason)).toMatch(/orders\/create.*orders\/updated/);
      expect(created).toEqual(['products/update']);
    });
  });
});
