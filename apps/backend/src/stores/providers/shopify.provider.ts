/**
 * Shopify live adapter — central-commerce P9 (§7.1, P9 row).
 *
 * Admin API over Client Credentials Grant (`X-Shopify-Access-Token`;
 * per current Shopify docs the legacy admin-created custom-app static token
 * is no longer creatable — auth is per-store {shop, clientId, clientSecret}
 * → POST https://{shop}/admin/oauth/access_token (form-urlencoded
 * `grant_type=client_credentials`) → short-lived access token, cached per
 * store with 60s early refresh):
 * products/variants/collections(status, publication, delete)/orders fetch +
 * HMAC webhooks (verifyWebhook was P2, extended here with the 5-minute
 * replay check where a timestamp is supplied). Webhook HMAC secret =
 * `secrets.webhookSecret ?? secrets.clientSecret` (Shopify signs with the
 * app's client secret when no separate webhook secret is configured).
 *
 * Token exchange works ONLY when the app and the store share the same
 * Shopify Dev Dashboard organization — an org mismatch surfaces as a
 * PERMANENT (never-retried) `shop_not_permitted`/`invalid_client` error;
 * this constraint is surfaced in error text, never worked around in code.
 *
 * Field mapping (§8.11 Table A, Shopify target column):
 * name→title, shortDescription→composed excerpt (not native — derived from
 * body_html), fullDescription→body_html, sku→variants[].sku,
 * productCode≡sku, barcode→variants[].barcode, primaryImage/galleryImages→
 * images[{src}] (+ POST .../images.json identity, reuse by stored id),
 * category→custom collections per path + product_type (adapter-internal —
 * collection ids and product_type NEVER leak into core models; core only
 * ever sees the `category` field key), brand→vendor, tags→tags[] (comma
 * string on the wire), productType structural (combo → loud
 * COMBO_SKIPPED, never fabricated — BR-22), variants→variants[] with
 * options[]/selectedOptions semantics, price→variants[].price,
 * salePrice→variants[].compare_at_price (price = sale ?? base), costPrice→
 * inventory_item.cost via inventory_items (never customer-facing — BR-23),
 * weight→variants[].weight + weight_unit, dimensions skipped with reason
 * (not native), seoTitle/seoDescription→seo.title/description via GraphQL
 * productUpdate, slug→handle, publicationState→status (active/draft),
 * customFields→metafields (allowlisted namespaces only, never secrets).
 *
 * Stock is the P13 ERP projection (`quantized-capped`, SUPERSEDES the
 * P1–P12 BR-08 zero-write stance — see
 * docs/central-commerce/P13-ERP-STOCK-PROJECTION.md): ERP > threshold →
 * capped quantity (threshold, default 5) via `InventoryLevel.set`
 * (tracked, deny policy — selling stops at the cap, oversell impossible);
 * 1–5 → actual quantity in real time; 0 → quantity 0 (selling stops).
 * Location strategy: first location from `GET /locations.json`, cached per
 * store (a per-store location override is out of scope, noted here).
 * `inventory_management: 'shopify'` (tracked) is set on push when absent.
 * Reads stay read-only (product variants' `inventory_quantity` → IN/OUT)
 * for the drift audit on `unsupported` bridges.
 *
 * Orders: fetchOrders pages REST /orders.json over the reconcile window
 * (requesting shipping/billing addresses, note + shipping lines so a
 * reconciled order carries the same data as a webhook order);
 * pushOrderStatus maps canonical cancelled→POST .../orders/{id}/cancel.json
 * and completed→the FulfillmentOrder flow (GET .../orders/{id}/
 * fulfillment_orders.json → POST .../fulfillment_orders/{id}/
 * fulfillments.json, classic POST /fulfillments.json as fallback — the
 * old POST .../orders/{id}/fulfillments.json endpoint no longer exists).
 * The FulfillmentOrder flow needs read/write_merchant_managed_
 * fulfillment_orders scopes (Shopify labels them approval-required, but
 * for a custom app they are selectable in the store admin); without them
 * the push fails loud with the scope names in the message. readOrderStatus
 * reads GET /orders/{id}.json for read-back verification (cancelled_at →
 * CANCELLED, fulfilled → FULFILLED).
 *
 * Delete is the GraphQL `productDelete` mutation (capability-gated,
 * hard-delete path only — BR-09). Variant removal stays capability-gated
 * (`variantDelete: false` — a variant with orders cannot be deleted →
 * archive + issue, owned by core).
 *
 * Never called from a mutation: adapter methods run only in queued workers
 * (R-2/BR-21). Missing connection settings throw INVALID_REQUEST before
 * any HTTP call (never an unauthed call).
 */
import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { ProviderError, ProviderErrorCategory } from '../../marketing/ad-provider.adapter';
import { BaseCommerceProvider } from './base-provider';
import type {
  CategoryInput,
  CategoryPath,
  EnsureWebhooksOptions,
  FieldKey,
  FieldSnapshot,
  NormalizedMedia,
  NormalizedOrder,
  NormalizedProduct,
  NormalizedVariant,
  ProviderCapabilities,
  PushResult,
  RemoteRef,
  RotatedOAuthTokens,
  StockState,
  StoreWithSecrets,
  TestConnectionResult,
  WebhookRegistrationResult,
  WebhookVerification,
} from './provider.contract';
import {
  getHeader,
  isTimestampFresh,
  safeEqualString,
  signShopifyDelivery,
} from './webhook-crypto';
import { snapshotField } from './field-snapshot';
import { classifyHttpStatus } from './retry-classifier';
import { isAllowedCustomField } from '../sync/field-matrix';

/**
 * Shopify Admin API version pinned for all REST + GraphQL calls and for
 * webhook `api_version`.
 *
 * - `2026-10` is the latest stable (released 2026-10-01, supported until
 *   2027-10-16 per Shopify's 12-month window — re-pin quarterly; verified
 *   against shopify.dev versioning + 2026-10 release notes, 2026-11-14).
 *   It MUST match the version set in the Dev Dashboard app config; a
 *   mismatch means webhooks serialize payloads under a different version
 *   than the code expects.
 * - The previous pin (`2026-07`) stays supported until 2027-07-16, but
 *   requests naming an inaccessible version are fall-forwarded by Shopify
 *   to the oldest accessible stable, silently changing behavior.
 *   testConnection now reports the served version so fall-forward is loud.
 * - 2026-10 needs no provider change beyond the pin: REST
 *   products/orders/inventory endpoints are unchanged; GraphQL
 *   productDelete/productUpdate are unaffected; the metafield-filter error
 *   does not apply (no metafield-filter queries); `ProductVariant.barcode`
 *   deprecation is GraphQL-only (REST `barcode` still served).
 * - REST Admin API is legacy/maintenance-mode since 2024-10 and the
 *   products/variants endpoints are deprecated (functional for custom apps
 *   within the 100-variant / 3-option cap — enforced below via
 *   assertRestVariantLimit; over-cap products raise an explicit issue
 *   instead of a half-written remote product).
 */
/**
 * Buyer IP from a Shopify order payload (webhook or REST fetch):
 * top-level `browser_ip`, falling back to `client_details.browser_ip`.
 * Returns undefined for missing/invalid values — never guesses, so the
 * ingest-side blocked-IP flag only fires on a real address.
 *
 * normalize-order.ts extracts the same fields (extractBuyerIp) on
 * both the webhook and reconcile payloads and store-order-ingest
 * passes the result to ordersSvc.create(dto, buyerIp, …);
 * fetchOrders below requests the fields and annotates `buyerIp`.
 */
export function extractShopifyBuyerIp(order: unknown): string | undefined {
  if (!order || typeof order !== 'object') return undefined;
  const o = order as Record<string, unknown>;
  const details =
    o.client_details && typeof o.client_details === 'object'
      ? (o.client_details as Record<string, unknown>)
      : {};
  for (const candidate of [o.browser_ip, details.browser_ip, o.buyerIp]) {
    if (typeof candidate !== 'string') continue;
    const ip = candidate.trim().replace(/^::ffff:/i, '');
    if (isValidIpAddress(ip)) return ip;
  }
  return undefined;
}

function isValidIpAddress(ip: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    return ip.split('.').every((part) => Number(part) <= 255);
  }
  // IPv6: hex groups + colons (incl. :: compression), no zone ids.
  return (
    ip.includes(':') &&
    /^[0-9a-fA-F:]+$/.test(ip) &&
    ip.split(':').every((part) => part.length <= 4)
  );
}

export const SHOPIFY_API_VERSION = '2026-10';

/** REST variant/option ceiling for deprecated products/variants endpoints. */
export const SHOPIFY_REST_VARIANT_LIMIT = 100;
export const SHOPIFY_REST_OPTION_LIMIT = 3;

/** Webhook topics provisioned by ensureWebhooks (order CRUD + product update). */
export const SHOPIFY_WEBHOOK_TOPICS = ['orders/create', 'orders/updated', 'orders/delete', 'products/update'];

/** Webhook list pagination: REST `since_id` cursor, max 250/page, 10 pages. */
const SHOPIFY_WEBHOOK_LIST_LIMIT = 250;
const SHOPIFY_WEBHOOK_LIST_MAX_PAGES = 10;

/** Default weight unit when EcoMate carries no unit (Shopify requires one). */
export const SHOPIFY_DEFAULT_WEIGHT_UNIT = 'kg';

/** OAuth token endpoint path (Client Credentials Grant). */
export const SHOPIFY_TOKEN_PATH = '/admin/oauth/access_token';

/** Ingest transfer marker tag (Boss 2026-11-25): the order is already in EcoMate. */
export const SHOPIFY_INGEST_TAG = 'EcoMate';

/**
 * FulfillmentOrder scopes (Shopify fix bundle, 2026-11-25): the
 * FulfillmentOrder API is governed by
 * read/write_merchant_managed_fulfillment_orders (the official
 * FulfillmentOrder resource page; the access-scopes page labels them
 * "Shopify approval required"). For a custom app they are selectable in
 * the store admin (Settings → Apps → Develop apps → the app → Configure)
 * — no Shopify review — but the token minted without them cannot see or
 * fulfil merchant-managed fulfillment orders, so a push without them
 * fails loud with this hint instead of retrying blindly.
 */
const SHOPIFY_FULFILLMENT_SCOPES_HINT =
  'the app needs read_merchant_managed_fulfillment_orders + ' +
  'write_merchant_managed_fulfillment_orders (store admin → Settings → Apps → ' +
  'Develop apps → EcoMate Staging → Configure → Admin API scopes), then re-run the push';

/** Fallback token lifetime (the endpoint always returns `expires_in: 86399`). */
export const SHOPIFY_TOKEN_EXPIRY_SECONDS = 86399;

/** Cached tokens refresh this far before expiry (stale tokens never ship). */
const SHOPIFY_TOKEN_EARLY_REFRESH_MS = 60_000;

/**
 * Org-mismatch constraint (authoritative per current Shopify docs): Client
 * Credentials tokens issue ONLY when the app and the store share a Dev
 * Dashboard organization. Surfaced in error text, never worked around.
 */
const SHOPIFY_ORG_MISMATCH_HINT =
  'the app and the store must belong to the same Shopify Dev Dashboard organization ' +
  '(verify the Client ID/Secret belong to an app in the store\u2019s org)';

interface ShopifyContext {
  shop: string;
  baseUrl: string;
}

interface ShopifyTokenEntry {
  token: string;
  expiresAtMs: number;
  scope?: string;
}

function ctxOf(store: StoreWithSecrets): ShopifyContext {
  const secrets = store.secrets ?? {};
  const settings = store.settings ?? {};
  // Legacy static custom-app tokens are no longer creatable and are never
  // silently used: a stored accessToken is an explicit reconnect signal.
  if (String(secrets.accessToken ?? '').trim()) {
    throw new ProviderError(
      '[shopify] client credentials required: reconnect with Client ID + Client Secret (Client Credentials Grant)',
      ProviderErrorCategory.INVALID_REQUEST,
      'shopify',
    );
  }
  const rawShop = String(secrets.shop ?? settings.shop ?? '').trim();
  // Accept `shop.myshopify.com`, `https://shop.myshopify.com/` or a custom
  // domain — strip protocol and trailing slashes only.
  const shop = rawShop.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const clientId = String(secrets.clientId ?? '').trim();
  const clientSecret = String(secrets.clientSecret ?? '').trim();
  // One-click OAuth stores (Boss D5) authenticate with the offline access
  // token from the authorization-code exchange (`oauthAccessToken`) — no
  // per-store client credentials exist for them, so they are not required.
  const oauthAccessToken = String(secrets.oauthAccessToken ?? '').trim();
  if (!shop || (!oauthAccessToken && (!clientId || !clientSecret))) {
    throw new ProviderError(
      '[shopify] missing connection settings (shop/clientId/clientSecret)',
      ProviderErrorCategory.INVALID_REQUEST,
      'shopify',
    );
  }
  return { shop, baseUrl: `https://${shop}/admin/api/${SHOPIFY_API_VERSION}` };
}

function toProviderError(slug: string, status: number, body: unknown, path: string): ProviderError {
  const decision = classifyHttpStatus(status);
  return new ProviderError(
    `[${slug}] ${path} → http-${status}: ${JSON.stringify(body ?? null).slice(0, 300)}`,
    decision.category,
    slug,
  );
}

/**
 * Rate-limit handling (Round 3). Shopify REST is a leaky bucket
 * (40 req/app/store, leaks 2/s standard) answering 429 + `Retry-After`
 * (seconds); GraphQL is cost-based and answers HTTP 200 with a
 * `THROTTLED` error + `extensions.cost.throttleStatus`. The old client
 * had neither: a 429 fell straight to the engine retry ladder
 * (30s→6h), turning a 1–2s bucket refill into a half-minute stall per
 * product. Now: honour Retry-After / throttleStatus in-call for a
 * bounded number of retries; a wait longer than the cap is NOT slept
 * through — it throws RATE_LIMITED to the engine ladder, which owns
 * long backoff. Exported for specs.
 */
export const SHOPIFY_RATE_LIMIT_MAX_RETRIES = 2;
export const SHOPIFY_RATE_LIMIT_MAX_WAIT_MS = 10_000;
/** Bounded in-flight tail calls per product push (bucket-aware: small). */
export const SHOPIFY_TAIL_CONCURRENCY = 3;

export function parseRetryAfterMs(header: string | null | undefined): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const at = Date.parse(header);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return null;
}

/** Wait before retry `attempt` (0-based), or null = do not retry in-call. */
export function shopifyRateLimitWaitMs(
  retryAfterHeader: string | null | undefined,
  attempt: number,
): number | null {
  const wait = parseRetryAfterMs(retryAfterHeader) ?? 1000 * 2 ** attempt;
  return wait <= SHOPIFY_RATE_LIMIT_MAX_WAIT_MS ? wait : null;
}

/** GraphQL THROTTLED wait from extensions.cost, or null = ladder owns it. */
export function shopifyGraphqlThrottleWaitMs(parsed: any, attempt: number): number | null {
  const cost = parsed?.extensions?.cost;
  const throttle = cost?.throttleStatus;
  const requested = Number(cost?.requestedQueryCost);
  const available = Number(throttle?.currentlyAvailable);
  const restoreRate = Number(throttle?.restoreRate);
  let wait = 1000 * 2 ** attempt;
  if (Number.isFinite(requested) && Number.isFinite(available) && restoreRate > 0) {
    wait = Math.max(wait, Math.ceil(((requested - available) / restoreRate) * 1000));
  }
  return wait <= SHOPIFY_RATE_LIMIT_MAX_WAIT_MS ? wait : null;
}

export function isShopifyGraphqlThrottled(parsed: any): boolean {
  return Array.isArray(parsed?.errors)
    && parsed.errors.some((e: any) => e?.extensions?.code === 'THROTTLED');
}

/**
 * Bounded-concurrency map preserving input order. Every item is
 * attempted; the first error (input order) is thrown after all settle
 * — callers that swallow tail failures keep swallowing, with more of
 * the independent tail completed than the sequential form managed.
 */
export async function shopifyBoundedMap<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const errors = new Array<unknown>(items.length).fill(null);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      try {
        results[i] = await fn(items[i]);
      } catch (err) {
        errors[i] = err;
      }
    }
  });
  await Promise.all(workers);
  const firstError = errors.find((e) => e !== null);
  if (firstError) throw firstError;
  return results;
}

/**
 * Identity hash for a variant image source src. Persisted with the
 * remote image id on StoreVariantMapping: Shopify rewrites uploaded
 * srcs to cdn.shopify.com, so the source src can never be matched
 * against the listed product images — hash equality is what proves
 * the stored image id still represents this exact source.
 */
export function shopifyImageSrcHash(src: string): string {
  return createHash('sha256').update(src.trim()).digest('hex');
}

export function shopifySlugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function stripHtml(html: unknown): string {
  return String(html ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * REST products/variants endpoints are deprecated (maintenance mode) and
 * refuse more than 100 variants / 3 options per product. Fail loudly with
 * an explicit issue instead of a half-written remote product.
 */
function assertRestVariantLimit(variants: Record<string, unknown>[]): void {
  if (variants.length > SHOPIFY_REST_VARIANT_LIMIT) {
    throw new ProviderError(
      `[shopify] VARIANT_LIMIT_EXCEEDED: product has ${variants.length} variants, REST supports ${SHOPIFY_REST_VARIANT_LIMIT} (GraphQL migration required)`,
      ProviderErrorCategory.INVALID_REQUEST,
      'shopify',
    );
  }
  if (uniqueOptionNames(variants).length > SHOPIFY_REST_OPTION_LIMIT) {
    throw new ProviderError(
      `[shopify] VARIANT_LIMIT_EXCEEDED: product has more than ${SHOPIFY_REST_OPTION_LIMIT} options (GraphQL migration required)`,
      ProviderErrorCategory.INVALID_REQUEST,
      'shopify',
    );
  }
}

/**
 * Simple-product default variant. EcoMate carries sku/price at the product
 * level for simple products, but Shopify nests them on (auto-created)
 * variants — without this synthesis a simple-product push lands with an
 * empty SKU and price 0.00. Returns null when the input carries neither.
 */
function defaultVariantFromProduct(rec: Record<string, unknown>): Record<string, unknown> | null {
  if (rec.sku === undefined && rec.price === undefined && rec.salePrice === undefined) {
    return null;
  }
  return shopifyVariantToPayload({
    sku: rec.sku,
    price: rec.price,
    salePrice: rec.salePrice,
    barcode: rec.barcode,
    weight: rec.weight,
  });
}

/** Composed excerpt (not native on Shopify): plain-text head of body_html. */export function shopifyExcerpt(bodyHtml: unknown, maxLen = 160): string | null {
  const text = stripHtml(bodyHtml);
  if (!text) return null;
  return text.length > maxLen ? `${text.slice(0, maxLen).trimEnd()}…` : text;
}

function tagsToString(tags: unknown): string | undefined {
  if (tags === undefined || tags === null) return undefined;
  const list = (Array.isArray(tags) ? tags : [tags])
    .map((t) => (typeof t === 'string' ? t : String((t as any)?.name ?? t ?? '')).trim())
    .filter(Boolean);
  return list.join(', ');
}

function tagsFromString(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((t) => String(t));
  if (typeof raw === 'string') {
    return raw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return [];
}

function imagesOf(input: Record<string, unknown>): { src: string }[] {
  const images: { src: string }[] = [];
  if (input.primaryImage) images.push({ src: String(input.primaryImage) });
  if (Array.isArray(input.galleryImages)) {
    for (const src of input.galleryImages as unknown[]) {
      if (src) images.push({ src: String(src) });
    }
  }
  return images;
}

/**
 * Normalized EcoMate fields → Shopify REST product payload.
 * NEVER includes: costPrice (BR-23 — inventory_item only), dimensions
 * (unsupported — skipped with reason), quantities (BR-06), secrets
 * (customFields are allowlisted before this point).
 *
 * Price semantics: `price` = sale ?? base; `compare_at_price` = sale set ?
 * base : null. Sale price is never written to a customer-facing field other
 * than the variant price pair itself.
 */
export function shopifyFieldToPayload(input: Record<string, unknown>): Record<string, unknown> {
  if (input.productType !== undefined && String(input.productType) === 'combo') {
    throw new ProviderError(
      '[shopify] COMBO_SKIPPED: combos are not representable by phase-1 providers (BR-22)',
      ProviderErrorCategory.INVALID_REQUEST,
      'shopify',
    );
  }
  const product: Record<string, unknown> = {};
  if (input.name !== undefined) product.title = input.name;
  if (input.fullDescription !== undefined || input.shortDescription !== undefined) {
    const full = input.fullDescription ?? input.shortDescription ?? '';
    product.body_html = full === null ? '' : String(full);
  }
  if (input.brand !== undefined && input.brand !== null) product.vendor = String(input.brand);
  if (input.tags !== undefined) {
    const tags = tagsToString(input.tags);
    if (tags !== undefined) product.tags = tags;
  }
  if (input.slug !== undefined && input.slug !== null) product.handle = String(input.slug);
  if (input.publicationState !== undefined) {
    product.status = input.publicationState === 'published' ? 'active' : 'draft';
  }
  // Adapter-internal: an explicitly supplied leaf product_type travels with
  // the payload; collection membership is attached via collects after
  // create/update (never leaks to core — core only sees `category`).
  if (input.__productTypeLeaf !== undefined && input.__productTypeLeaf !== null) {
    product.product_type = String(input.__productTypeLeaf);
  }
  const images = imagesOf(input);
  if (images.length > 0) product.images = images;
  return product;
}

/** Single-variant REST payload (price pair + weight + identifiers). */
export function shopifyVariantToPayload(v: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (v.sku !== undefined) out.sku = v.sku;
  // price = sale ?? base; compare_at_price = sale ? base : null.
  const base = v.price === null || v.price === undefined || v.price === '' ? null : String(v.price);
  const sale =
    v.salePrice === null || v.salePrice === undefined || v.salePrice === '' ? null : String(v.salePrice);
  if (v.price !== undefined || v.salePrice !== undefined) {
    out.price = sale ?? base ?? '0.00';
    out.compare_at_price = sale !== null && base !== null ? base : null;
  }
  if (v.barcode !== undefined) out.barcode = v.barcode;
  if (v.weight !== undefined && v.weight !== null && v.weight !== '') out.weight = v.weight;
  if (v.weight !== undefined) {
    out.weight_unit =
      typeof (v as any).weightUnit === 'string' && (v as any).weightUnit
        ? String((v as any).weightUnit)
        : SHOPIFY_DEFAULT_WEIGHT_UNIT;
  }
  if (v.isActive !== undefined) {
    // Variant publish state travels inside the adapter only; the product
    // status remains the publication authority (§8.8).
    out.inventory_management = (v as any).isActive === false ? null : 'shopify';
  }
  return out;
}

/**
 * Shopify REST product JSON → §8.11 field snapshots (ownership baselines).
 * `product_type` + collection membership stay adapter-internal: the
 * `category` snapshot carries the product_type string (never a core id).
 */
export function shopifyProductToSnapshots(
  body: Record<string, unknown>,
  fields: FieldKey[],
): Record<FieldKey, FieldSnapshot> {
  const variants = (Array.isArray(body.variants) ? body.variants : []) as Record<string, unknown>[];
  const images = (Array.isArray(body.images) ? body.images : []) as { src?: string }[];
  const first = variants[0] ?? {};
  const derived: Record<string, unknown> = {
    name: body.title ?? null,
    shortDescription: shopifyExcerpt(body.body_html),
    fullDescription: typeof body.body_html === 'string' ? body.body_html : (body.body_html ?? null),
    sku: first.sku ?? null,
    productCode: first.sku ?? null,
    barcode: first.barcode ?? first.sku ?? null,
    primaryImage: images[0]?.src ?? null,
    galleryImages: images
      .slice(1)
      .map((i) => i.src)
      .filter(Boolean),
    category: body.product_type ?? null,
    brand: body.vendor ?? null,
    tags: tagsFromString(body.tags),
    productType: Array.isArray(body.options) && (body.options as unknown[]).length > 0 ? 'variable' : 'simple',
    variants: variants.map((v) => ({ sku: v.sku ?? null, price: v.price ?? null })),
    variantAttributes: (Array.isArray(body.options) ? body.options : []).map((o: any) => ({
      name: o?.name ?? null,
      values: o?.values ?? [],
    })),
    price: first.price ?? null,
    salePrice: (first.compare_at_price as unknown) ?? null,
    costPrice: null, // push-only via inventory_item (BR-23); never read back as truth.
    weight: first.weight ?? null,
    dimensions: null, // not native → skipped with reason.
    seoTitle: (body as any).seoTitle ?? null,
    seoDescription: (body as any).seoDescription ?? null,
    slug: body.handle ?? null,
    publicationState: body.status === 'active' ? 'published' : 'draft',
    customFields: (() => {
      const out: Record<string, unknown> = {};
      const metafields = Array.isArray((body as any).metafields) ? ((body as any).metafields as any[]) : [];
      for (const m of metafields) {
        const key = String(m?.key ?? '');
        if (key && isAllowedCustomField(key)) out[key] = m.value;
      }
      return out;
    })(),
  };
  const out: Record<FieldKey, FieldSnapshot> = {};
  for (const f of fields) out[f] = snapshotField(derived[f]);
  return out;
}

@Injectable()
export class ShopifyProvider extends BaseCommerceProvider {
  readonly slug = 'shopify' as const;
  private readonly logger = new Logger(ShopifyProvider.name);
  /** Injectable for specs (rate-limit waits must not slow the suite). */
  private sleepFn: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * Credential writer for rotated OAuth pairs (roadmap 2026-12-05).
   * Optional — tests and contract suites construct the provider bare;
   * production wires it in StoresService.onModuleInit so a rotated pair
   * survives a restart (encrypted StoreCredential row, newest-wins).
   */
  private credentialWriter?: (
    store: StoreWithSecrets,
    rotated: RotatedOAuthTokens,
  ) => Promise<void>;

  /** Wire the persistence callback (StoresService owns the impl). */
  setCredentialWriter(
    writer?: (store: StoreWithSecrets, rotated: RotatedOAuthTokens) => Promise<void>,
  ): void {
    this.credentialWriter = writer;
  }

  readonly declaredCapabilities: ProviderCapabilities = {
    products: true,
    variations: true,
    variantDelete: false, // cannot delete a variant with orders → archive + issue
    categories: true, // collections per path + product_type (adapter-internal)
    media: true,
    mediaReuse: true, // via stored media id
    delete: true,
    seo: true, // seo.title / seo.description via GraphQL productUpdate
    costPrice: true, // inventory_item.cost (never customer-facing — BR-23)
    weight: true,
    dimensions: false, // not native → skipped with reason
    slug: true, // handle
    orders: true,
    webhooks: true,
    orderStatusUpdate: true,
    orderStatusUpdateTargets: ['CANCELLED', 'FULFILLED'],
    stockStatusFidelity: 'quantized-capped', // P13: capped qty (see header)
    stockQuantity: true, // native InventoryLevel projection
    contactCheckExposure: true, // via bridge / app proxy
    categoryModel: 'collection',
    seoModel: 'native',
    mediaModel: 'url-fetch', // G-5 fix: imagesOf() sends {src} URLs — never a binary upload.
    combos: false, // BR-22
    externalEditsDetectable: 'inferred',
  };

  /**
   * P2: §8.11 Table A subset. Excludes `dimensions` (not native → skipped
   * with reason). Includes `costPrice` (`inventory_item.cost`, never
   * customer-facing — BR-23).
   */
  readonly syncedFields = [
    'name',
    'shortDescription',
    'fullDescription',
    'sku',
    'productCode',
    'barcode',
    'primaryImage',
    'galleryImages',
    'category',
    'brand',
    'tags',
    'productType',
    'variants',
    'variantAttributes',
    'price',
    'salePrice',
    'costPrice',
    'weight',
    'seoTitle',
    'seoDescription',
    'slug',
    'publicationState',
    'customFields',
  ];

  // ── Client Credentials token acquisition (per-store cache) ──────────

  /**
   * Short-lived Admin API tokens, cached per store id with 60s early
   * refresh. Maps are instance-scoped (each test constructs its own
   * provider, so token state never leaks between tests or stores).
   */
  private readonly tokenCache = new Map<string, ShopifyTokenEntry>();
  private readonly tokenInflight = new Map<string, Promise<string>>();
  private readonly oauthTokenCache = new Map<string, { token: string; refreshToken: string; expiresAtMs: number }>();

  /**
   * Drop the cached bearer (and any in-flight exchange) for one store —
   * called after a credential rotation so the next call exchanges with
   * the NEW credentials instead of serving a token minted under the old
   * ones (token trap, 2026-11-25). The worker process holds its own
   * cache; its token stays valid until expiry, and the stored probe's
   * force-refresh is what proves the new credentials there.
   */
  clearCachedToken(storeId: string): void {
    this.tokenCache.delete(storeId);
    this.tokenInflight.delete(storeId);
  }

  /**
   * Resolve the bearer for one store. Concurrent callers coalesce onto a
   * single in-flight exchange (single flight); `forceRefresh` bypasses a
   * fresh cache entry (the 401 retry path) but still joins an in-flight
   * exchange rather than opening a second one.
   */
  private async resolveAccessToken(
    store: StoreWithSecrets,
    opts?: { forceRefresh?: boolean },
  ): Promise<string> {
    const secrets = store.secrets ?? {};
    if (String(secrets.accessToken ?? '').trim()) {
      throw new ProviderError(
        '[shopify] client credentials required: reconnect with Client ID + Client Secret (Client Credentials Grant)',
        ProviderErrorCategory.INVALID_REQUEST,
        'shopify',
      );
    }
    // One-click OAuth stores (Boss D5): the offline access token from
    // the authorization-code exchange is the bearer — it is stored,
    // long-lived, and never re-exchanged (there is no code to replay).
    // A revoked token surfaces as a 401 from the API call, never as a
    // silent client-credentials fallback.
    const oauthAccessToken = String(secrets.oauthAccessToken ?? '').trim();
    if (oauthAccessToken) {
      // Expiring offline token (1 h): refresh via the stored refresh
      // token when near/past expiry or on a 401 force-refresh. The
      // rotated pair is cached in-memory; the presented refresh token
      // stays usable until the new one is presented (Shopify docs),
      // so a restart can still refresh from the stored pair.
      const cachedOauth = this.oauthTokenCache.get(store.id);
      if (cachedOauth && !opts?.forceRefresh && Date.now() < cachedOauth.expiresAtMs - SHOPIFY_TOKEN_EARLY_REFRESH_MS) {
        return cachedOauth.token;
      }
      const refreshToken = cachedOauth?.refreshToken ?? String(secrets.oauthRefreshToken ?? '').trim();
      const expiresAtMs = cachedOauth?.expiresAtMs ?? Date.parse(String(secrets.oauthAccessTokenExpiresAt ?? ''));
      const nearExpiry = Number.isFinite(expiresAtMs) && Date.now() >= expiresAtMs - SHOPIFY_TOKEN_EARLY_REFRESH_MS;
      if (refreshToken && (opts?.forceRefresh || nearExpiry)) {
        return this.refreshOAuthToken(store, refreshToken);
      }
      return cachedOauth?.token ?? oauthAccessToken;
    }
    const inflight = this.tokenInflight.get(store.id);
    if (inflight) return inflight;
    if (!opts?.forceRefresh) {
      const cached = this.tokenCache.get(store.id);
      if (cached && Date.now() < cached.expiresAtMs - SHOPIFY_TOKEN_EARLY_REFRESH_MS) {
        return cached.token;
      }
    }
    const exchange = this.exchangeToken(store).finally(() => {
      this.tokenInflight.delete(store.id);
    });
    this.tokenInflight.set(store.id, exchange);
    return exchange;
  }

  /**
   * POST https://{shop}/admin/oauth/access_token (form-urlencoded
   * `grant_type=client_credentials`) → `{access_token, expires_in
   * (always 86399), scope}`. Exchange failure is TEMPORARY (retryable)
   * EXCEPT `shop_not_permitted`/`invalid_client`, which is PERMANENT
   * (org mismatch — no retry loop). The request body carries the client
   * secret and is never echoed in any error.
   */
  private async exchangeToken(store: StoreWithSecrets): Promise<string> {
    const ctx = ctxOf(store);
    const secrets = store.secrets ?? {};
    const clientId = String(secrets.clientId ?? '').trim();
    const clientSecret = String(secrets.clientSecret ?? '').trim();
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }).toString();
    let res: { status: number; ok: boolean; json(): Promise<unknown>; text(): Promise<string> };
    try {
      res = await this.fetchFn(`https://${ctx.shop}${SHOPIFY_TOKEN_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
    } catch (err) {
      throw new ProviderError(
        `[shopify] token exchange failed: ${err instanceof Error ? err.message : String(err)}`,
        ProviderErrorCategory.TEMPORARY_FAILURE,
        'shopify',
        err,
      );
    }
    // NOTE: fetch bodies are single-use — read text ONCE, then JSON-parse
    // manually. Calling res.json() first consumes the stream; a later
    // res.text() throws, which hid HTML OAuth refusals as TEMPORARY.
    let rawText = '';
    try {
      rawText = await res.text();
    } catch {
      rawText = '';
    }
    let parsed: any = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const detail = JSON.stringify(parsed ?? null).slice(0, 300);
      if (/invalid_client|shop_not_permitted/i.test(detail)) {
        throw new ProviderError(
          `[shopify] token exchange failed (org mismatch): ${SHOPIFY_ORG_MISMATCH_HINT} — ${detail}`,
          ProviderErrorCategory.INVALID_REQUEST,
          'shopify',
        );
      }
      // Shopify renders some OAuth refusals (e.g. app_not_installed) as an
      // HTML error page with `Oauth error <code>` in the <title> — sniff the
      // code so the wizard shows an actionable message instead of a retry.
      // (rawText was read once above; the stream is already consumed.)
      const oauthCode = /Oauth error ([A-Za-z0-9_]+)/.exec(rawText)?.[1];
      if (oauthCode) {
        // NOTE (Shopify fix bundle, 2026-11-25): the old guidance said
        // "approve the app version" — there is no version/approval step
        // for a legacy custom app created in the store admin, so the
        // message now points at the real trap instead: the STORED secret
        // differing from the probed one (reconnect with the values from
        // the store admin, then retest).
        throw new ProviderError(
          `[shopify] token exchange refused: ${oauthCode} — install the app on the store (same Dev Dashboard organization) and check the stored Client ID/Secret match the installed app (reconnect with the values from the store admin), then retry`,
          ProviderErrorCategory.INVALID_REQUEST,
          'shopify',
        );
      }
      throw new ProviderError(
        `[shopify] token exchange → http-${res.status}: ${detail}`,
        ProviderErrorCategory.TEMPORARY_FAILURE,
        'shopify',
      );
    }
    const token = typeof parsed?.access_token === 'string' ? parsed.access_token : '';
    if (!token) {
      throw new ProviderError(
        '[shopify] token exchange returned no access_token',
        ProviderErrorCategory.TEMPORARY_FAILURE,
        'shopify',
      );
    }
    const ttl = Number(parsed?.expires_in);
    const expiresIn = Number.isFinite(ttl) && ttl > 0 ? ttl : SHOPIFY_TOKEN_EXPIRY_SECONDS;
    this.tokenCache.set(store.id, {
      token,
      expiresAtMs: Date.now() + expiresIn * 1000,
      ...(typeof parsed?.scope === 'string' ? { scope: parsed.scope } : {}),
    });
    return token;
  }

  /** Refresh an expiring offline token (grant_type=refresh_token). */
  private async refreshOAuthToken(store: StoreWithSecrets, refreshToken: string): Promise<string> {
    const ctx = ctxOf(store);
    const secrets = store.secrets ?? {};
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: String(secrets.clientId ?? '').trim(),
      client_secret: String(secrets.clientSecret ?? '').trim(),
    }).toString();
    const res = await this.fetchFn(`https://${ctx.shop}${SHOPIFY_TOKEN_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    let parsed: any = null;
    try { parsed = JSON.parse(await res.text()); } catch { parsed = null; }
    const token = typeof parsed?.access_token === 'string' ? parsed.access_token : '';
    if (!res.ok || !token) {
      const shopifyError = (typeof parsed?.error === 'string' && parsed.error) || `http-${res.status}`;
      throw new ProviderError(
        `[shopify] offline token refresh refused shopify_error=${shopifyError} — reconnect the store from EcoMate`,
        ProviderErrorCategory.INVALID_REQUEST,
        'shopify',
      );
    }
    const ttl = Number(parsed?.expires_in);
    const rotatedRefreshToken =
      typeof parsed?.refresh_token === 'string' ? parsed.refresh_token : refreshToken;
    const expiresAtMs = Date.now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : 3600) * 1000;
    this.oauthTokenCache.set(store.id, {
      token,
      refreshToken: rotatedRefreshToken,
      expiresAtMs,
    });
    // Persist the rotated pair (roadmap 2026-12-05): the in-memory cache
    // dies with the process, and the ORIGINAL refresh token in the last
    // stored row was already presented for this rotation — a restart
    // must find the ROTATED pair. Never logged (credentials), and a
    // persistence failure never fails the customer call — but it is
    // loud, because the fallback-after-restart is a reconnect.
    if (this.credentialWriter) {
      try {
        await this.credentialWriter(store, {
          oauthAccessToken: token,
          ...(rotatedRefreshToken
            ? { oauthRefreshToken: rotatedRefreshToken }
            : {}),
          oauthAccessTokenExpiresAt: new Date(expiresAtMs).toISOString(),
        });
      } catch (err) {
        this.logger.error(
          `[shopify] rotated OAuth pair could NOT be persisted store=${store.id} — a restart will need a store reconnect: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return token;
  }

  /**
   * Authorization-code exchange (Boss D5 one-click OAuth — NOT the
   * manual flow's client_credentials grant).
   *
   * POST https://{shop}/admin/oauth/access_token (form-urlencoded
   * `client_id` + `client_secret` + `code` + `expiring=1` — no
   * `grant_type`/`redirect_uri` in this grant. `expiring=1` is
   * REQUIRED for apps created on/after 2026-12-01 (our Partner app
   * was created 2026-12-03): without it Shopify mints a
   * non-expiring token the Admin API then rejects, which surfaced
   * live as a callback 502 at the identity check)
   * → `{access_token, scope, expires_in, refresh_token,
   * refresh_token_expires_in}`. The expiring offline token (1 h)
   * + refresh pair are stored on the
   * store's credential row (`oauthAccessToken`); it is deliberately
   * NOT put in the in-memory token cache, which belongs to the
   * client-credentials grant. `invalid_grant` (stale/replayed code)
   * is PERMANENT; transport/5xx failures are TEMPORARY.
   */
  async exchangeAuthorizationCode(
    app: { shop: string; clientId: string; clientSecret: string },
    code: string,
  ): Promise<{ accessToken: string; scope?: string; refreshToken?: string; expiresIn?: number; refreshTokenExpiresIn?: number }> {
    const shop = String(app.shop ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (!shop || !app.clientId || !app.clientSecret || !code) {
      throw new ProviderError(
        '[shopify] missing OAuth authorization-code exchange settings',
        ProviderErrorCategory.INVALID_REQUEST,
        'shopify',
      );
    }
    const body = new URLSearchParams({
      code,
      expiring: '1',
      client_id: app.clientId,
      client_secret: app.clientSecret,
    }).toString();
    let res: { status: number; ok: boolean; text(): Promise<string> };
    try {
      res = await this.fetchFn(`https://${shop}${SHOPIFY_TOKEN_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
    } catch (err) {
      throw new ProviderError(
        `[shopify] authorization-code exchange failed: ${err instanceof Error ? err.message : String(err)}`,
        ProviderErrorCategory.TEMPORARY_FAILURE,
        'shopify',
        err,
      );
    }
    let rawText = '';
    try {
      rawText = await res.text();
    } catch {
      rawText = '';
    }
    let parsed: any = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const detail = JSON.stringify(parsed ?? null).slice(0, 300);
      const shopifyError =
        (typeof parsed?.error === 'string' && parsed.error) ||
        /Oauth error ([A-Za-z0-9_]+)/.exec(rawText)?.[1] ||
        `http-${res.status}`;
      if (/invalid_grant/i.test(detail)) {
        throw new ProviderError(
          `[shopify] authorization-code exchange refused (invalid_grant): the authorization code is expired or already used — restart the connect from EcoMate → Sales Channels. ${detail}`,
          ProviderErrorCategory.INVALID_REQUEST,
          'shopify',
        );
      }
      throw new ProviderError(
        `[shopify] authorization-code exchange refused shopify_error=${shopifyError} http-${res.status}: ${detail}`,
        ProviderErrorCategory.TEMPORARY_FAILURE,
        'shopify',
      );
    }
    const token = typeof parsed?.access_token === 'string' ? parsed.access_token : '';
    if (!token) {
      throw new ProviderError(
        '[shopify] authorization-code exchange returned no access_token',
        ProviderErrorCategory.TEMPORARY_FAILURE,
        'shopify',
      );
    }
    return {
      accessToken: token,
      ...(typeof parsed?.scope === 'string' ? { scope: parsed.scope } : {}),
      ...(typeof parsed?.refresh_token === 'string' ? { refreshToken: parsed.refresh_token } : {}),
      ...(Number.isFinite(Number(parsed?.expires_in)) ? { expiresIn: Number(parsed.expires_in) } : {}),
      ...(Number.isFinite(Number(parsed?.refresh_token_expires_in))
        ? { refreshTokenExpiresIn: Number(parsed.refresh_token_expires_in) }
        : {}),
    };
  }

  /**
   * GraphQL shop identity check (Boss D5, GraphQL-first): proves the
   * freshly exchanged OAuth token against the Admin GraphQL API and
   * returns the shop's canonical identity for the store row. Runs
   * before anything is stored — a token that cannot read the shop
   * never becomes a credential row.
   */
  async fetchShopIdentity(
    store: StoreWithSecrets,
  ): Promise<{ name: string; myshopifyDomain: string }> {
    const res = await this.graphql<{
      data?: { shop?: { name?: string; myshopifyDomain?: string } };
    }>(store, '{ shop { name myshopifyDomain } }');
    const shop = res?.data?.shop;
    if (!shop?.myshopifyDomain) {
      throw new ProviderError(
        '[shopify] shop identity query returned no shop',
        ProviderErrorCategory.TEMPORARY_FAILURE,
        'shopify',
      );
    }
    return { name: shop.name ?? '', myshopifyDomain: shop.myshopifyDomain };
  }

  // ── HTTP seams (REST + GraphQL, Client Credentials bearer) ─────────────

  /**
   * Shared executor for the REST + GraphQL seams: ONE 401 re-exchange
   * (stale/revoked bearer) plus bounded 429 / GraphQL-THROTTLED retries
   * honouring Retry-After / throttleStatus (see helpers above). A wait
   * beyond the in-call cap, or retries exhausted, returns the final
   * response for the caller to classify — RATE_LIMITED stays retryable
   * on the engine ladder, never silently swallowed here.
   */
  private async shopifyCall(
    store: StoreWithSecrets,
    call: (token: string) => Promise<{ res: any; parsed: any }>,
    opts: { graphql?: boolean } = {},
  ): Promise<{ res: any; parsed: any }> {
    let token = await this.resolveAccessToken(store);
    let refreshed = false;
    let rateLimitRetries = 0;
    for (;;) {
      const { res, parsed } = await call(token);
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        this.tokenCache.delete(store.id);
        token = await this.resolveAccessToken(store, { forceRefresh: true });
        continue;
      }
      const throttled = opts.graphql && res.ok && isShopifyGraphqlThrottled(parsed);
      if ((res.status === 429 || throttled) && rateLimitRetries < SHOPIFY_RATE_LIMIT_MAX_RETRIES) {
        const wait = throttled
          ? shopifyGraphqlThrottleWaitMs(parsed, rateLimitRetries)
          : shopifyRateLimitWaitMs(res.headers?.get?.('retry-after'), rateLimitRetries);
        if (wait !== null) {
          rateLimitRetries += 1;
          this.logger.warn(
            `[shopify] rate limited (store=${store.id}) — retry ${rateLimitRetries}/${SHOPIFY_RATE_LIMIT_MAX_RETRIES} after ${wait}ms`,
          );
          await this.sleepFn(wait);
          continue;
        }
      }
      return { res, parsed };
    }
  }

  private async rest<T>(
    store: StoreWithSecrets,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const ctx = ctxOf(store);
    const call = async (token: string) => {
      const res = await this.fetchFn(`${ctx.baseUrl}${path}`, {
        method,
        headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let parsed: unknown = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      return { res, parsed };
    };
    const { res, parsed } = await this.shopifyCall(store, call);
    if (!res.ok) throw toProviderError(this.slug, res.status, parsed, `${method} ${path}`);
    return parsed as T;
  }

  /**
   * GET variant returning response headers (cursor pagination reads the
   * RFC5988 `Link` header — `rest()` discards headers by design).
   */
  private async getWithHeaders<T>(
    store: StoreWithSecrets,
    path: string,
  ): Promise<{ data: T; link?: string }> {
    const ctx = ctxOf(store);
    const call = async (token: string) => {
      const res = await this.fetchFn(`${ctx.baseUrl}${path}`, {
        method: 'GET',
        headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
      });
      let parsed: unknown = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      return { res, parsed };
    };
    const { res, parsed } = await this.shopifyCall(store, call);
    if (!res.ok) throw toProviderError(this.slug, res.status, parsed, `GET ${path}`);
    return { data: parsed as T, link: res.headers?.get?.('link') ?? undefined };
  }

  /** Next-page cursor from an RFC5988 Link header (`rel="next"`). */
  private nextPageInfo(link: string | undefined): string | null {
    if (!link) return null;
    const m = /<[^>]*[?&]page_info=([^>&]+)>;\s*rel="next"/.exec(link);
    return m ? decodeURIComponent(m[1]) : null;
  }

  private async graphql<T>(store: StoreWithSecrets, query: string, variables?: unknown): Promise<T> {
    const ctx = ctxOf(store);
    const call = async (token: string) => {
      const res = await this.fetchFn(`${ctx.baseUrl}/graphql.json`, {
        method: 'POST',
        headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      });
      let parsed: any = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }
      return { res, parsed };
    };
    const { res, parsed } = await this.shopifyCall(store, call, { graphql: true });
    if (!res.ok) throw toProviderError(this.slug, res.status, parsed, 'POST /graphql.json');
    if (parsed?.errors?.length) {
      // THROTTLED that outlived the in-call retries is RATE_LIMITED
      // (engine ladder retries it), not INVALID_REQUEST (permanent) —
      // the old classification dead-lettered throttled pushes.
      throw new ProviderError(
        `[shopify] graphql errors: ${JSON.stringify(parsed.errors).slice(0, 300)}`,
        isShopifyGraphqlThrottled(parsed)
          ? ProviderErrorCategory.RATE_LIMITED
          : ProviderErrorCategory.INVALID_REQUEST,
        'shopify',
      );
    }
    return parsed as T;
  }

  // ── testConnection (reachability, auth, permissions, media preflight) ─

  /**
   * Probe `GET shop.json` (Client Credentials bearer). providerStoreId prefers
   * `myshopify_domain`, falling back to `shop:{id}` — either feeds
   * Store.identityFingerprint (§8.10 duplicate protection).
   *
   * A stored legacy static `accessToken` throws INVALID_REQUEST (reconnect
   * with Client ID + Client Secret) instead of probing — it is never
   * silently used. A failed token exchange maps to unreachable data when
   * TEMPORARY, but a PERMANENT org mismatch rethrows loud (the wizard must
   * surface the Dev Dashboard constraint).
   *
   * Token trap (Shopify fix bundle, 2026-11-25): `opts.forceRefresh`
   * forces a REAL exchange against the credentials given. Without it the
   * per-store cache (keyed by store id, not by credentials) lets a probe
   * pass off a token minted under DIFFERENT credentials — the stored row
   * is never validated until a worker job fails with it. The service
   * always passes forceRefresh for probes (stored AND override).
   */
  async testConnection(
    store: StoreWithSecrets,
    opts?: { forceRefresh?: boolean },
  ): Promise<TestConnectionResult> {
    const secrets = store.secrets ?? {};
    const settings = store.settings ?? {};
    if (String(secrets.accessToken ?? '').trim()) {
      throw new ProviderError(
        '[shopify] client credentials required: reconnect with Client ID + Client Secret (Client Credentials Grant)',
        ProviderErrorCategory.INVALID_REQUEST,
        'shopify',
      );
    }
    const rawShop = String(secrets.shop ?? settings.shop ?? '').trim();
    if (!rawShop || !secrets.clientId || !secrets.clientSecret) {
      return {
        reachable: false,
        authenticated: false,
        permissionsOk: false,
        capabilities: this.declaredCapabilities,
      };
    }
    const shop = rawShop.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    let token: string;
    try {
      token = await this.resolveAccessToken(store, {
        forceRefresh: opts?.forceRefresh,
      });
    } catch (err) {
      if (err instanceof ProviderError && err.category === ProviderErrorCategory.INVALID_REQUEST) {
        throw err;
      }
      return {
        reachable: false,
        authenticated: false,
        permissionsOk: false,
        capabilities: this.declaredCapabilities,
      };
    }
    const probed = await this.tryProbe(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/shop.json`, {
      headers: { 'X-Shopify-Access-Token': token },
    });
    // Network failure → unreachable as data, never a throw (see WooCommerce).
    if (!probed) {
      return {
        reachable: false,
        authenticated: false,
        permissionsOk: false,
        capabilities: this.declaredCapabilities,
      };
    }
    const { status, body, headers } = probed;
    const shopNode = (body as any)?.shop as Record<string, unknown> | undefined;
    const providerStoreId =
      shopNode?.myshopify_domain !== undefined
        ? String(shopNode.myshopify_domain)
        : shopNode?.id !== undefined && shopNode?.id !== null
          ? `shop:${String(shopNode.id)}`
          : undefined;
    // Fall-forward detection: an unsupported pin is silently served by the
    // oldest accessible stable. The wizard surfaces served !== requested.
    const served = headers?.get('x-shopify-api-version') ?? undefined;
    const apiVersion = {
      requested: SHOPIFY_API_VERSION,
      ...(served ? { served } : {}),
      fallForward: served !== undefined && served !== SHOPIFY_API_VERSION,
    };
    const result = this.connectionFromProbe(
      status,
      body,
      providerStoreId,
      this.declaredCapabilities,
      await this.mediaPreflight(settings as Record<string, unknown>),
      apiVersion,
    );
    // Best-effort webhook-list probe (token-trap batch §7c.4): warn up
    // front when the token cannot list webhooks instead of discovering it
    // in Sync Center after connect. Only when the shop probe authenticated
    // (otherwise there is no bearer worth probing with). Never fails the
    // probe — `webhooksOk: false` is a warning signal, not a refusal.
    if (result.authenticated) {
      const webhooksOk = await this.probeWebhooksList(shop, token);
      if (webhooksOk !== undefined) result.webhooksOk = webhooksOk;
    }
    return result;
  }

  /**
   * `GET /webhooks.json?limit=1` with the probed bearer. 2xx → the token
   * can list webhooks; any HTTP refusal → false; network failure →
   * undefined (unknown, not a refusal). No separate read/write_webhooks
   * scopes exist in Shopify's current model — webhook access follows the
   * topic's resource scope — so the result names no scope; the wizard
   * warns generically to check the app's Admin API scopes.
   */
  private async probeWebhooksList(shop: string, token: string): Promise<boolean | undefined> {
    try {
      const res = await this.fetchFn(
        `https://${shop}/admin/api/${SHOPIFY_API_VERSION}/webhooks.json?limit=1`,
        { headers: { 'X-Shopify-Access-Token': token } },
      );
      return res.ok;
    } catch {
      return undefined;
    }
  }

  /** Media preflight (plan §12): HEAD the configured probe URL when set. */
  private async mediaPreflight(settings: Record<string, unknown>): Promise<boolean | undefined> {
    const probeUrl = settings.mediaProbeUrl;
    if (typeof probeUrl !== 'string' || probeUrl.length === 0) return undefined;
    try {
      const res = await this.fetchFn(probeUrl, { method: 'HEAD' });
      return res.ok;
    } catch {
      return false;
    }
  }

  // ── verifyWebhook (HMAC + delivery id + topic, replay where dated) ────

  /**
   * `X-Shopify-Hmac-Sha256` (base64 HMAC-SHA256 over the raw body) +
   * delivery id (`X-Shopify-Webhook-Id`) + topic (`X-Shopify-Topic`).
   * The HMAC secret is `secrets.webhookSecret ?? secrets.clientSecret`
   * (Shopify signs with the app's client secret when no separate webhook
   * secret is configured). Where a timestamp is supplied
   * (`X-Shopify-Timestamp`, e.g. via an app proxy) the 5-minute replay
   * window applies; absent timestamps rely on the authoritative
   * `deliveryKey` dedupe in StoreWebhookService (§8.7).
   */
  verifyWebhook(
    store: StoreWithSecrets,
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer,
  ): WebhookVerification {
    const secret = String(store.secrets?.webhookSecret ?? store.secrets?.clientSecret ?? '');
    if (!secret) return { valid: false, reason: 'no-secret-configured' };
    const signature = getHeader(headers, 'X-Shopify-Hmac-Sha256');
    if (!signature) return { valid: false, reason: 'missing-signature' };
    if (!safeEqualString(signature, signShopifyDelivery(secret, rawBody))) {
      return { valid: false, reason: 'bad-signature' };
    }
    const deliveryId = getHeader(headers, 'X-Shopify-Webhook-Id');
    if (!deliveryId) return { valid: false, reason: 'missing-delivery-id' };
    const timestamp = getHeader(headers, 'X-Shopify-Timestamp');
    if (timestamp !== undefined && !isTimestampFresh(timestamp)) {
      return { valid: false, reason: 'stale-timestamp' };
    }
    return {
      valid: true,
      deliveryId,
      topic: getHeader(headers, 'X-Shopify-Topic'),
    };
  }

  // ── Categories (adapter-internal collections + product_type) ──────────

  /**
   * One custom_collection per level name (flat model — no hierarchy to
   * re-parent; rename updates the mapped collection in place). Lookup is by
   * handle before create (duplicate prevention, §8.9). Returns the leaf ref
   * keyed by the full path. product_type + collects membership stay inside
   * the adapter (upsertProduct) and never leak to core.
   */
  override async ensureCategories(store: StoreWithSecrets, paths: CategoryPath[]): Promise<Map<string, RemoteRef>> {
    const out = new Map<string, RemoteRef>();
    for (const path of paths) {
      let leaf: RemoteRef | null = null;
      for (const level of path) {
        const handle = shopifySlugify(String(level));
        const found = await this.rest<{ custom_collections?: any[] }>(
          store,
          'GET',
          `/custom_collections.json?handle=${encodeURIComponent(handle)}&limit=250`,
        );
        const match = (found.custom_collections ?? []).find((c: any) => c.handle === handle);
        if (match) {
          leaf = { providerId: String(match.id) };
          continue;
        }
        const created = await this.rest<{ custom_collection?: any }>(store, 'POST', '/custom_collections.json', {
          custom_collection: { title: String(level), handle },
        });
        leaf = { providerId: String(created.custom_collection.id) };
      }
      if (leaf) out.set(path.join(' / '), leaf);
    }
    return out;
  }

  override async renameCategory(store: StoreWithSecrets, ref: RemoteRef, next: CategoryInput): Promise<PushResult> {
    const updated = await this.rest<{ custom_collection?: any }>(
      store,
      'PUT',
      `/custom_collections/${encodeURIComponent(ref.providerId)}.json`,
      { custom_collection: { id: ref.providerId, title: next.name, handle: next.slug } },
    );
    return { ok: true, ref: { providerId: String(updated.custom_collection.id) } };
  }

  override async moveCategory(store: StoreWithSecrets, ref: RemoteRef, parent: RemoteRef | null): Promise<PushResult> {
    // Flat collection model: no re-parent exists. Loud skip (never a
    // duplicate, never silence) — core raises an actionable issue (§8.9).
    void store;
    void parent;
    return { ok: true, skipped: true, ref, reason: 'COLLECTION_FLAT_MODEL: custom collections have no parent — membership unchanged' };
  }

  /**
   * First-contact lookup by SKU (BR-05 adopt_existing probe).
   *
   * GraphQL `productVariants(query: "sku:'…'")` first (Round 3): the
   * old REST form downloaded the first 250 products on EVERY first
   * contact and never found a SKU beyond page one — the engine then
   * created a duplicate. `sku:` is a search filter (tokenised /
   * wildcard-capable), so returned nodes are re-verified for an EXACT
   * SKU match before adopting. Fallback to the legacy scan when
   * GraphQL errors, or when the SKU carries characters outside the
   * plain search-safe set and GraphQL found no exact match (escaping
   * uncertainty must never become a duplicate create). A plain-SKU
   * no-match is authoritative — no 250-product download per create.
   */
  async findBySku(store: StoreWithSecrets, sku: string): Promise<RemoteRef | null> {
    const searchSafe = /^[A-Za-z0-9._/-]+$/.test(sku);
    try {
      const escaped = sku.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      const res = await this.graphql<{
        data?: { productVariants?: { nodes?: Array<{ sku?: string; product?: { id?: string } }> } };
      }>(
        store,
        'query ($q: String!) { productVariants(first: 10, query: $q) { nodes { sku product { id } } } }',
        { q: `sku:'${escaped}'` },
      );
      for (const node of res.data?.productVariants?.nodes ?? []) {
        if (String(node.sku ?? '') === sku && node.product?.id) {
          const gid = String(node.product.id);
          return { providerId: gid.replace('gid://shopify/Product/', '') };
        }
      }
      if (searchSafe) return null;
    } catch (err) {
      this.logger.warn(
        `[shopify] findBySku GraphQL lookup failed, falling back to REST scan: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const list = await this.rest<{ products?: any[] }>(
      store,
      'GET',
      '/products.json?limit=250&fields=id,variants',
    );
    for (const p of list.products ?? []) {
      for (const v of (p.variants ?? []) as any[]) {
        if (String(v.sku ?? '') === sku) return { providerId: String(p.id) };
      }
    }
    return null;
  }

  // ── Products / variants / media / publication / delete ────────────────

  override async readProductFields(
    store: StoreWithSecrets,
    ref: RemoteRef,
    fields: FieldKey[],
  ): Promise<Record<FieldKey, FieldSnapshot>> {
    const needsSeo = fields.includes('seoTitle') || fields.includes('seoDescription');
    // REST product + GraphQL SEO are independent reads — concurrent
    // (was sequential). SEO failure still degrades to no-SEO, and a
    // REST failure still propagates exactly as before.
    const [body, seo] = await Promise.all([
      this.rest<{ product?: Record<string, unknown> }>(
        store,
        'GET',
        `/products/${encodeURIComponent(ref.providerId)}.json`,
      ),
      needsSeo ? this.readSeo(store, ref).catch(() => null) : Promise.resolve(null),
    ]);
    const product = { ...((body.product ?? {}) as Record<string, unknown>) };
    if (seo) {
      product.seoTitle = seo.title;
      product.seoDescription = seo.description;
    }
    return shopifyProductToSnapshots(product, fields);
  }

  private async readSeo(store: StoreWithSecrets, ref: RemoteRef): Promise<{ title: string | null; description: string | null } | null> {
    const gid = `gid://shopify/Product/${ref.providerId}`;
    const res = await this.graphql<{ data?: { product?: { seo?: { title?: string; description?: string } } } }>(
      store,
      'query ($id: ID!) { product(id: $id) { seo { title description } } }',
      { id: gid },
    );
    const seo = res.data?.product?.seo;
    if (!seo) return null;
    return { title: seo.title ?? null, description: seo.description ?? null };
  }

  override async upsertProduct(store: StoreWithSecrets, input: NormalizedProduct, fields: FieldKey[]): Promise<RemoteRef> {
    const rec = { ...(input as Record<string, unknown>) };
    const payload = shopifyFieldToPayload(rec);
    const externalId = typeof rec.__externalId === 'string' ? rec.__externalId : undefined;

    // Variants ride the product payload on create (options/selectedOptions
    // semantics); standalone variant syncs land in upsertVariants.
    const variantsInput = Array.isArray(rec.variants) ? (rec.variants as Record<string, unknown>[]) : null;
    if (!externalId && variantsInput && variantsInput.length > 0) {
      assertRestVariantLimit(variantsInput);
      // Structural gate (Table B row 14 spirit): Shopify requires options
      // for multi-variant products. Attribute-less variant sets 422 either
      // way (empty options, or option-less variants under options) — block
      // pre-HTTP with an actionable issue instead of a half-written remote
      // product. Single attribute-less variants omit `options` (valid).
      if (variantsInput.length > 1 && !variantsHaveAttributes(variantsInput)) {
        throw new ProviderError(
          '[shopify] VARIANT_ATTRIBUTES_REQUIRED: multi-variant products need variant attributes (options) — assign attributes to the variants in EcoMate before distribution',
          ProviderErrorCategory.INVALID_REQUEST,
          'shopify',
        );
      }
      // Option order is positional: optionN on each variant must match the
      // Nth product-level option, or Shopify 422s ("options must have
      // corresponding variants").
      const optionNames = variantsHaveAttributes(variantsInput)
        ? uniqueOptionNames(variantsInput)
        : [];
      payload.variants = variantsInput.map((v) => {
        const base = shopifyVariantToPayload(v);
        const attrs = ((v as any).attributes ?? (v as any).variantAttributes) as
          | Record<string, unknown>
          | undefined;
        optionNames.forEach((name, i) => {
          const val =
            attrs && typeof attrs === 'object' && !Array.isArray(attrs)
              ? (attrs as Record<string, unknown>)[name]
              : undefined;
          if (val !== undefined && val !== null && String(val) !== '') {
            (base as any)[`option${i + 1}`] = String(val);
          }
        });
        return base;
      });
      if (optionNames.length > 0) {
        payload.options = optionNames.map((name) => ({
          name,
          values: uniqueOptionValues(variantsInput, name),
        }));
      }
    } else if (!externalId) {
      // Simple product: ride sku/price on the default variant.
      const fallback = defaultVariantFromProduct(rec);
      if (fallback) payload.variants = [fallback];
    }

    let productId: string;
    let variantInventory: { sku: string; inventoryItemId: string }[] = [];
    // Simple-product price/sku ride the default variant (read live: PUT
    // needs the remote variant id, so one bounded read per update).
    const attachDefaultVariant = async (pid: string): Promise<void> => {
      if (variantsInput || !fields.some((f) => f === 'price' || f === 'salePrice' || f === 'sku')) {
        return;
      }
      const fallback = defaultVariantFromProduct(rec);
      if (!fallback) return;
      const remote = await this.rest<{ variants?: any[] }>(
        store,
        'GET',
        `/products/${encodeURIComponent(pid)}/variants.json?limit=250&fields=id`,
      ).catch(() => ({ variants: [] as any[] }));
      const first = (remote.variants ?? [])[0];
      if (first?.id !== undefined) {
        (payload as any).variants = [{ id: first.id, ...fallback }];
      }
    };
    if (externalId) {
      await attachDefaultVariant(externalId);
      const updated = await this.rest<{ product?: any }>(
        store,
        'PUT',
        `/products/${encodeURIComponent(externalId)}.json`,
        { product: { id: externalId, ...payload } },
      );
      productId = String(updated.product?.id ?? externalId);
      variantInventory = collectInventory(updated.product?.variants);
    } else {
      // Idempotent create: SKU match first (same sku → same ref).
      const sku = typeof rec.sku === 'string' && rec.sku.length > 0 ? rec.sku : undefined;
      if (sku) {
        const existing = await this.findBySku(store, sku).catch(() => null);
        if (existing) {
          await attachDefaultVariant(existing.providerId);
          const updated = await this.rest<{ product?: any }>(
            store,
            'PUT',
            `/products/${encodeURIComponent(existing.providerId)}.json`,
            { product: { id: existing.providerId, ...payload } },
          );
          productId = String(updated.product?.id ?? existing.providerId);
          variantInventory = collectInventory(updated.product?.variants);
        } else {
          const created = await this.rest<{ product?: any }>(store, 'POST', '/products.json', {
            product: payload,
          });
          productId = String(created.product.id);
          variantInventory = collectInventory(created.product?.variants);
        }
      } else {
        const created = await this.rest<{ product?: any }>(store, 'POST', '/products.json', {
          product: payload,
        });
        productId = String(created.product.id);
        variantInventory = collectInventory(created.product?.variants);
      }
    }

    // Independent tail calls (Round 3): collects / cost / SEO /
    // metafields touch disjoint Shopify resources, so they run
    // concurrently (collects bounded) instead of as a sequential
    // chain after the product write. Partial-success semantics are
    // preserved exactly: every tail failure is swallowed per-group,
    // never fail-all, and per-store serialisation in the sync
    // processors still prevents same-store product races.
    const collectionIds = [...new Set(collectionIdsOf(rec))];
    const tail: Array<Promise<unknown>> = [
      shopifyBoundedMap(collectionIds, SHOPIFY_TAIL_CONCURRENCY, async (collectionId) => {
        await this.rest(store, 'POST', '/collects.json', {
          collect: { product_id: productId, collection_id: collectionId },
        }).catch(() => null);
      }),
    ];
    // Cost is push-only via inventory_item (BR-23 — never customer-facing,
    // never in the product payload, never read back as truth).
    if (fields.includes('costPrice') && rec.costPrice !== undefined && rec.costPrice !== null) {
      tail.push(
        this.pushCost(store, productId, variantInventory, rec).catch((err) => {
          // Partial-success stays, silent does not: a swallowed tail
          // failure leaves Shopify cost stale with no trace.
          this.logger.warn(
            `[shopify] cost push failed for product ${productId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return null;
        }),
      );
    }
    // SEO via GraphQL productUpdate (native seo.title/description).
    if (fields.includes('seoTitle') || fields.includes('seoDescription')) {
      tail.push(
        this.pushSeo(store, productId, rec).catch((err) => {
          // Partial-success stays, silent does not: a swallowed tail
          // failure leaves Shopify SEO stale with no trace.
          this.logger.warn(
            `[shopify] SEO push failed for product ${productId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return null;
        }),
      );
    }
    // Allowlisted metafields only (never secrets — enforced by the allowlist).
    if (rec.customFields !== undefined && rec.customFields !== null && typeof rec.customFields === 'object') {
      tail.push(
        this.pushMetafields(store, productId, rec.customFields as Record<string, unknown>).catch((err) => {
          this.logger.warn(
            `[shopify] metafields push failed for product ${productId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return null;
        }),
      );
    }
    await Promise.all(tail);

    return { providerId: productId };
  }

  private async pushCost(
    store: StoreWithSecrets,
    productId: string,
    variantInventory: { sku: string; inventoryItemId: string }[],
    rec: Record<string, unknown>,
  ): Promise<void> {
    const cost = String(rec.costPrice);
    let inventory = variantInventory;
    if (inventory.length === 0) {
      const variants = await this.rest<{ variants?: any[] }>(
        store,
        'GET',
        `/products/${encodeURIComponent(productId)}/variants.json?limit=250&fields=id,sku,inventory_item_id`,
      ).catch(() => ({ variants: [] as any[] }));
      inventory = collectInventory(variants.variants);
    }
    const targets =
      inventory.length > 0
        ? inventory
        : typeof rec.sku === 'string'
          ? [{ sku: rec.sku, inventoryItemId: '' }]
          : [];
    const uniqueTargets = [...new Map(
      targets.filter((t) => t.inventoryItemId).map((t) => [t.inventoryItemId, t]),
    ).values()];
    await shopifyBoundedMap(uniqueTargets, SHOPIFY_TAIL_CONCURRENCY, async (t) => {
      await this.rest(store, 'PUT', `/inventory_items/${encodeURIComponent(t.inventoryItemId)}.json`, {
        inventory_item: { id: t.inventoryItemId, cost },
      });
    });
  }

  private async pushSeo(store: StoreWithSecrets, productId: string, rec: Record<string, unknown>): Promise<void> {
    const seo: Record<string, string> = {};
    if (rec.seoTitle !== undefined && rec.seoTitle !== null) seo.title = String(rec.seoTitle);
    if (rec.seoDescription !== undefined && rec.seoDescription !== null) seo.description = String(rec.seoDescription);
    if (Object.keys(seo).length === 0) return;
    await this.graphql(store, 'mutation ($input: ProductUpdateInput!) { productUpdate(input: $input) { product { id } userErrors { field message } } }', {
      input: { id: `gid://shopify/Product/${productId}`, seo },
    });
  }

  private async pushMetafields(store: StoreWithSecrets, productId: string, fields: Record<string, unknown>): Promise<void> {
    const entries = Object.entries(fields).filter(([k]) => isAllowedCustomField(k));
    await shopifyBoundedMap(entries, SHOPIFY_TAIL_CONCURRENCY, async ([key, value]) => {
      await this.rest(store, 'POST', `/products/${encodeURIComponent(productId)}/metafields.json`, {
        metafield: { namespace: 'ecomate', key, value: String(value), type: 'single_line_text_field' },
      });
    });
  }

  override async upsertVariants(
    store: StoreWithSecrets,
    ref: RemoteRef,
    variants: NormalizedVariant[],
  ): Promise<Map<string, RemoteRef>> {
    assertRestVariantLimit(
      (variants as unknown[]).map((v) => ({ ...(v as Record<string, unknown>) })),
    );
    const out = new Map<string, RemoteRef>();
    const remote = await this.rest<{ variants?: any[] }>(
      store,
      'GET',
      `/products/${encodeURIComponent(ref.providerId)}/variants.json?limit=250&fields=id,sku,price,inventory_item_id`,
    ).catch(() => ({ variants: [] as any[] }));
    const bySku = new Map((remote.variants ?? []).map((v: any) => [String(v.sku ?? ''), v]));
    // Round 3: variants are independent remote rows — bounded-parallel
    // (was 2N sequential calls). Candidate order per variant is
    // unchanged. Duplicate SKUs in one payload keep the sequential
    // form (parallel creates could double-create the same SKU), and a
    // combo anywhere rejects before ANY variant write (was: earlier
    // variants already pushed when the combo was reached).
    for (const v of variants) {
      if ((v as any).productType !== undefined && String((v as any).productType) === 'combo') {
        throw new ProviderError(
          '[shopify] COMBO_SKIPPED: combos are not representable by phase-1 providers (BR-22)',
          ProviderErrorCategory.INVALID_REQUEST,
          'shopify',
        );
      }
    }
    const skus = variants.map((v) => String((v as any).sku ?? ''));
    const hasDuplicateSku = new Set(skus).size !== skus.length;
    const upsertOne = async (v: NormalizedVariant): Promise<readonly [string, RemoteRef]> => {
      const rec = { ...(v as Record<string, unknown>) };
      if (rec.productType !== undefined && String(rec.productType) === 'combo') {
        throw new ProviderError(
          '[shopify] COMBO_SKIPPED: combos are not representable by phase-1 providers (BR-22)',
          ProviderErrorCategory.INVALID_REQUEST,
          'shopify',
        );
      }
      const sku = String(rec.sku ?? '');
      const payload = shopifyVariantToPayload(rec);
      const existingId = typeof rec.__externalVariantId === 'string' ? rec.__externalVariantId : undefined;
      // Update candidates in order: the mapped id first, then the
      // SKU-matched remote variant. A stale mapped id (variation deleted
      // out-of-band) 404s and falls through to the next candidate, then
      // to create below — never a duplicate, never a dead-end failure.
      const candidates: string[] = [];
      if (existingId) candidates.push(existingId);
      const skuMatch = bySku.get(sku);
      if (skuMatch?.id !== undefined && String(skuMatch.id) !== existingId) {
        candidates.push(String(skuMatch.id));
      }
      let updated = false;
      let updatedRef: RemoteRef | null = null;
      for (const id of candidates) {
        try {
          const res = await this.rest<{ variant?: any }>(
            store,
            'PUT',
            `/variants/${encodeURIComponent(id)}.json`,
            { variant: { id, ...payload } },
          );
          updatedRef = { providerId: String(res.variant?.id ?? id) };
          // Cost follows the variant (push-only, BR-23).
          if (rec.costPrice !== undefined && rec.costPrice !== null && res.variant?.inventory_item_id) {
            await this.rest(store, 'PUT', `/inventory_items/${encodeURIComponent(String(res.variant.inventory_item_id))}.json`, {
              inventory_item: { id: res.variant.inventory_item_id, cost: String(rec.costPrice) },
            }).catch(() => null);
          }
          updated = true;
          break;
        } catch (err) {
          if (!(err instanceof ProviderError) || err.category !== ProviderErrorCategory.REMOTE_NOT_FOUND) throw err;
          // Stale id — try the next candidate, else create below.
        }
      }
      if (updated) return [sku, updatedRef!] as const;
      const created = await this.rest<{ variant?: any }>(
        store,
        'POST',
        `/products/${encodeURIComponent(ref.providerId)}/variants.json`,
        { variant: payload },
      );
      const createdRef = { providerId: String(created.variant.id) };
      if (rec.costPrice !== undefined && rec.costPrice !== null && created.variant?.inventory_item_id) {
        await this.rest(store, 'PUT', `/inventory_items/${encodeURIComponent(String(created.variant.inventory_item_id))}.json`, {
          inventory_item: { id: created.variant.inventory_item_id, cost: String(rec.costPrice) },
        }).catch(() => null);
      }
      return [sku, createdRef] as const;
    };
    const results = await shopifyBoundedMap(
      variants,
      hasDuplicateSku ? 1 : SHOPIFY_TAIL_CONCURRENCY,
      upsertOne,
    );
    for (const [sku, variantRef] of results) out.set(sku, variantRef);
    // Variant images (Shopify fix bundle, 2026-11-25): the variant payload
    // carries no image — a variant links to an image through `image_id`,
    // and the image must already exist as a product image. Two-phase, per
    // variant with a verified image URL (the sync engine absolutizes +
    // HEAD-verifies them): reuse the stored image id while its source-src
    // hash still matches (Shopify rewrites srcs to its CDN, so listed
    // srcs never equal the EcoMate src — src matching alone re-uploaded
    // a duplicate on every push), else reuse the product image with the
    // same `src`, else POST it, then PUT the variant with `image_id`.
    // The attached identity rides back on the variant ref for
    // persistence. A failure drops ONLY that variant's image — never the
    // push (mirror of the Woo GAP-3 rule).
    const imageIdentity = await this.attachVariantImages(
      store,
      ref.providerId,
      (variants as Record<string, unknown>[])
        .map((v) => {
          const sku = String(v.sku ?? '');
          const src = typeof v.image === 'string' ? v.image.trim() : '';
          const variantRef = out.get(sku);
          return variantRef && src
            ? {
                sku,
                src,
                variantId: variantRef.providerId,
                storedImageId:
                  typeof v.__externalImageId === 'string' ? v.__externalImageId : undefined,
                storedHash:
                  typeof v.__imageSrcHash === 'string' ? v.__imageSrcHash : undefined,
              }
            : null;
        })
        .filter(
          (
            p,
          ): p is {
            sku: string;
            src: string;
            variantId: string;
            storedImageId: string | undefined;
            storedHash: string | undefined;
          } => p !== null,
        ),
    );
    for (const [sku, identity] of imageIdentity) {
      const variantRef = out.get(sku);
      if (variantRef) out.set(sku, { ...variantRef, ...identity });
    }
    return out;
  }

  /**
   * Two-phase variant-image attach (see upsertVariants). Reuse order:
   * (1) the stored image id, when its persisted source-src hash still
   * matches this src — the only reuse that works once Shopify has
   * rewritten the src to its CDN; (2) a listed product image with the
   * exact same `src`; (3) POST the image once per distinct src.
   * The image list is fetched lazily, only when some pair actually
   * needs it. Returns the attached identity per SKU for persistence;
   * each variant's failure is swallowed with a warning — the image is
   * dropped, the push stands.
   */
  private async attachVariantImages(
    store: StoreWithSecrets,
    productId: string,
    pairs: {
      sku: string;
      src: string;
      variantId: string;
      storedImageId?: string;
      storedHash?: string;
    }[],
  ): Promise<Map<string, { externalImageId: string; imageSrcHash: string }>> {
    const attached = new Map<string, { externalImageId: string; imageSrcHash: string }>();
    if (pairs.length === 0) return attached;
    const bySrc = new Map<string, string>();
    let listed: Promise<void> | null = null;
    const ensureListed = (): Promise<void> => {
      listed ??= (async () => {
        try {
          const res = await this.rest<{ images?: { id?: unknown; src?: unknown }[] }>(
            store,
            'GET',
            `/products/${encodeURIComponent(productId)}/images.json?limit=250&fields=id,src`,
          );
          for (const img of res.images ?? []) {
            if (img?.src !== undefined && img?.id !== undefined && !bySrc.has(String(img.src))) {
              bySrc.set(String(img.src), String(img.id));
            }
          }
        } catch (err) {
          this.logger.warn(
            `[shopify] variant image list failed for product ${productId} (attach continues via upload): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      })();
      return listed;
    };
    const putImageId = async (variantId: string, imageId: string): Promise<void> => {
      const numericId = Number(imageId);
      await this.rest(store, 'PUT', `/variants/${encodeURIComponent(variantId)}.json`, {
        variant: {
          id: variantId,
          image_id: Number.isFinite(numericId) ? numericId : imageId,
        },
      });
    };
    for (const pair of pairs) {
      const imageSrcHash = shopifyImageSrcHash(pair.src);
      try {
        // (1) Stored identity: same source src as last attach.
        if (pair.storedImageId && pair.storedHash === imageSrcHash) {
          try {
            await putImageId(pair.variantId, pair.storedImageId);
            bySrc.set(pair.src, pair.storedImageId);
            attached.set(pair.sku, { externalImageId: pair.storedImageId, imageSrcHash });
            continue;
          } catch {
            // Stored image deleted remotely — fall through to
            // list/upload so the variant still gets its image.
          }
        }
        // (2) Exact-src product image, else (3) upload once per src.
        let imageId = bySrc.get(pair.src);
        if (!imageId) {
          await ensureListed();
          imageId = bySrc.get(pair.src);
        }
        if (!imageId) {
          const created = await this.rest<{ image?: { id?: unknown } }>(
            store,
            'POST',
            `/products/${encodeURIComponent(productId)}/images.json`,
            { image: { src: pair.src } },
          );
          imageId = created.image?.id !== undefined ? String(created.image.id) : '';
          if (!imageId) continue;
          bySrc.set(pair.src, imageId);
        }
        await putImageId(pair.variantId, imageId);
        attached.set(pair.sku, { externalImageId: imageId, imageSrcHash });
      } catch (err) {
        this.logger.warn(
          `[shopify] variant image attach failed for SKU ${pair.sku} (image dropped, push continues): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return attached;
  }

  override async ensureMedia(store: StoreWithSecrets, items: NormalizedMedia[]): Promise<Map<string, RemoteRef>> {
    void store;
    // Stored-id reuse model: identity = content hash. The bytes travel inside
    // the product images payload (upsertProduct) / the images endpoint —
    // mapped media is never re-uploaded (Table B rows 7–8).
    const out = new Map<string, RemoteRef>();
    for (const item of items) {
      const rec = item as unknown as { src: string; hash: string };
      out.set(rec.src, { providerId: `shopify-media:${rec.hash}` });
    }
    return out;
  }

  override async setPublication(store: StoreWithSecrets, ref: RemoteRef, state: 'published' | 'draft'): Promise<PushResult> {
    await this.rest(store, 'PUT', `/products/${encodeURIComponent(ref.providerId)}.json`, {
      product: { id: ref.providerId, status: state === 'published' ? 'active' : 'draft' },
    });
    return { ok: true, ref };
  }

  /**
   * Capability-gated deletion (BR-09: hard-delete path only) via the
   * GraphQL `productDelete` mutation.
   */
  override async deleteProduct(store: StoreWithSecrets, ref: RemoteRef): Promise<PushResult> {
    const res = await this.graphql<{
      data?: { productDelete?: { deletedProductId?: string; userErrors?: { field?: string[]; message?: string }[] } };
    }>(
      store,
      'mutation ($input: ProductDeleteInput!) { productDelete(input: $input) { deletedProductId userErrors { field message } } }',
      { input: { id: `gid://shopify/Product/${ref.providerId}` } },
    );
    const errors = res.data?.productDelete?.userErrors ?? [];
    if (errors.length > 0) {
      throw new ProviderError(
        `[shopify] productDelete failed: ${errors.map((e) => e.message).join('; ').slice(0, 300)}`,
        ProviderErrorCategory.INVALID_REQUEST,
        'shopify',
      );
    }
    return { ok: true };
  }

  // ── Stock: P13 quantized-capped projection (read + quantity write) ───

  /**
   * Read-only stock state for the drift audit: product variants'
   * `inventory_quantity` summed — any unit available → IN_STOCK, else
   * OUT_OF_STOCK.
   */
  override async readStockState(store: StoreWithSecrets, ref: RemoteRef): Promise<StockState> {
    const body = await this.rest<{ product?: { variants?: any[] } }>(
      store,
      'GET',
      `/products/${encodeURIComponent(ref.providerId)}.json?fields=id,variants`,
    );
    const variants = body.product?.variants ?? [];
    // NOTE: read path only — `inventory_quantity` is observed here; writes
    // travel exclusively through publishStockQuantity below (P13).
    const total = variants.reduce((sum: number, v: any) => sum + Number(v?.inventory_quantity ?? 0), 0);
    return total > 0 ? 'IN_STOCK' : 'OUT_OF_STOCK';
  }

  /**
   * P13 quantity read-back for verify-after-push: summed
   * `inventory_quantity` across the product's variants, or null when the
   * product cannot be read (engine falls back to a status read-back).
   */
  async readStockQuantity(
    store: StoreWithSecrets,
    ref: RemoteRef,
  ): Promise<number | null> {
    try {
      const body = await this.rest<{ product?: { variants?: any[] } }>(
        store,
        'GET',
        `/products/${encodeURIComponent(ref.providerId)}.json?fields=id,variants`,
      );
      const variants = body.product?.variants ?? [];
      if (!Array.isArray(variants) || variants.length === 0) return null;
      return variants.reduce((sum: number, v: any) => sum + Number(v?.inventory_quantity ?? 0), 0);
    } catch {
      return null;
    }
  }

  async readVariantStockQuantity(
    store: StoreWithSecrets,
    parentRef: RemoteRef,
    variantRef: RemoteRef,
  ): Promise<number | null> {
    try {
      const item = await this.variantNode(store, parentRef, variantRef);
      const q = Number((item as any)?.inventory_quantity);
      return Number.isFinite(q) ? q : null;
    } catch {
      return null;
    }
  }

  /**
   * Location strategy (P13): the FIRST location from `GET /locations.json`,
   * cached per store id (instance-scoped like the token cache, so tests
   * never leak locations between stores). A per-store location override is
   * explicitly out of scope — noted here so a future override has one seam
   * to extend (`resolveLocationId`).
   */
  private readonly locationCache = new Map<string, string>();

  async resolveLocationId(store: StoreWithSecrets): Promise<string> {
    const cached = this.locationCache.get(store.id);
    if (cached) return cached;
    const body = await this.rest<{ locations?: any[] }>(store, 'GET', '/locations.json?limit=250');
    const first = (body.locations ?? [])[0];
    if (first?.id === undefined || first?.id === null) {
      throw new ProviderError(
        '[shopify] SHOPIFY_NO_LOCATION: the store exposes no locations — stock projection has no target',
        ProviderErrorCategory.INVALID_REQUEST,
        'shopify',
      );
    }
    const id = String(first.id);
    this.locationCache.set(store.id, id);
    return id;
  }

  /** Test seam: forget the cached location (tests assert the re-fetch). */
  clearLocationCache(storeId?: string): void {
    if (storeId) this.locationCache.delete(storeId);
    else this.locationCache.clear();
  }

  private async variantNode(
    store: StoreWithSecrets,
    parentRef: RemoteRef,
    variantRef: RemoteRef,
  ): Promise<Record<string, unknown>> {
    const body = await this.rest<{ product?: { variants?: any[] } }>(
      store,
      'GET',
      `/products/${encodeURIComponent(parentRef.providerId)}.json?fields=id,variants`,
    );
    const variants = (body.product?.variants ?? []) as any[];
    const hit = variants.find((v: any) => String(v?.id) === String(variantRef.providerId));
    if (!hit) {
      throw new ProviderError(
        `[shopify] unknown variant ${variantRef.providerId} of ${parentRef.providerId}`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        'shopify',
      );
    }
    return hit as Record<string, unknown>;
  }

  /**
   * Ensure the variant is tracked (`inventory_management: 'shopify'`).
   * Set on push when absent — untracked variants ignore InventoryLevel, so
   * without this the projection would silently not apply. Deny policy:
   * tracked inventory with `inventory_policy: 'deny'` stops selling at 0
   * (the 0-band guarantee); the policy travels on the same update when the
   * remote accepts it, and is best-effort otherwise (the quantity itself is
   * the enforcement — a 0 available sells nothing regardless).
   */
  private async ensureTracked(
    store: StoreWithSecrets,
    variantId: string,
    inventoryItemId: string,
  ): Promise<void> {
    await this.rest(store, 'PUT', `/variants/${encodeURIComponent(variantId)}.json`, {
      variant: { id: variantId, inventory_management: 'shopify', inventory_policy: 'deny' },
    }).catch(() => null);
    // Inventory-item tracking flag (older stores gate levels on it).
    await this.rest(store, 'PUT', `/inventory_items/${encodeURIComponent(inventoryItemId)}.json`, {
      inventory_item: { id: inventoryItemId, tracked: true },
    }).catch(() => null);
  }

  /**
   * P13 capped quantity push. The engine passes the already-banded wire
   * qty (cap for the above band, exact units for 1–5, 0 for zero) — the
   * adapter writes exactly what it is given via `InventoryLevel.set`
   * (`available`, disconnect-if-necessary semantics), never the ERP truth
   * above the cap. One bounded product read stages the variant's
   * `inventory_item_id`; tracked + deny are ensured on every push (cheap,
   * idempotent, and required for the 0-band no-sell guarantee).
   */
  async publishStockQuantity(
    store: StoreWithSecrets,
    ref: RemoteRef,
    qty: number,
  ): Promise<PushResult> {
    const n = Math.max(0, Math.floor(qty));
    const locationId = await this.resolveLocationId(store);
    const body = await this.rest<{ product?: { variants?: any[] } }>(
      store,
      'GET',
      `/products/${encodeURIComponent(ref.providerId)}.json?fields=id,variants`,
    );
    const variants = (body.product?.variants ?? []) as any[];
    if (variants.length === 0) {
      throw new ProviderError(
        `[shopify] SHOPIFY_NO_VARIANTS: product ${ref.providerId} exposes no variants to project stock onto`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        'shopify',
      );
    }
    // Simple products project onto their single (default) variant; variable
    // products are projected per-variant via publishVariantStockQuantity —
    // a product-level call spreads nothing, it targets the default variant.
    const target = variants[0] as any;
    await this.setLevel(store, locationId, String(target.id), String(target.inventory_item_id), n);
    return { ok: true, ref };
  }

  async publishVariantStockQuantity(
    store: StoreWithSecrets,
    parentRef: RemoteRef,
    variantRef: RemoteRef,
    qty: number,
  ): Promise<PushResult> {
    const n = Math.max(0, Math.floor(qty));
    const locationId = await this.resolveLocationId(store);
    const node = await this.variantNode(store, parentRef, variantRef);
    await this.setLevel(
      store,
      locationId,
      String((node as any).id ?? variantRef.providerId),
      String((node as any).inventory_item_id ?? ''),
      n,
    );
    return { ok: true, ref: variantRef };
  }

  private async setLevel(
    store: StoreWithSecrets,
    locationId: string,
    variantId: string,
    inventoryItemId: string,
    qty: number,
  ): Promise<void> {
    if (!inventoryItemId) {
      throw new ProviderError(
        `[shopify] SHOPIFY_NO_INVENTORY_ITEM: variant ${variantId} exposes no inventory_item_id`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        'shopify',
      );
    }
    await this.ensureTracked(store, variantId, inventoryItemId);
    // Aggregate-correct projection: the variant's sellable quantity is the
    // SUM across every stocked location, and merchant locations are never
    // touched (disconnect is rejected for managed locations and would
    // destroy merchant state anyway). So the managed location absorbs the
    // delta: managed = max(0, target − others). Later merchant changes
    // re-surface as drift and the next evaluation re-adjusts; the read-back
    // verify arbitrates the final truth.
    const levels = await this.rest<{ inventory_levels?: any[] }>(
      store,
      'GET',
      `/inventory_levels.json?inventory_item_ids=${encodeURIComponent(inventoryItemId)}`,
    ).catch(() => ({ inventory_levels: [] as any[] }));
    let othersSum = 0;
    let managedStocked = false;
    for (const l of ((levels as any).inventory_levels ?? []) as any[]) {
      if (String(l?.location_id) === String(locationId)) {
        managedStocked = true;
        continue;
      }
      const a = Number(l?.available);
      if (Number.isFinite(a)) othersSum += a;
    }
    if (!managedStocked) {
      await this.rest(store, 'POST', '/inventory_levels/connect.json', {
        location_id: locationId,
        inventory_item_id: inventoryItemId,
      }).catch(() => null);
    }
    const managedQty = Math.max(0, qty - othersSum);
    await this.rest(store, 'POST', '/inventory_levels/set.json', {
      location_id: locationId,
      inventory_item_id: inventoryItemId,
      available: managedQty,
    });
  }

  // NOTE: publishStockState / publishVariantStockState are INTENTIONALLY
  // inherited from BaseCommerceProvider (P13): the engine never calls them
  // on a `quantized-capped` provider — quantity projection owns every band
  // (status is derived from the level, not pushed alongside it).

  // ── Orders: paged fetch, CANCELLED/FULFILLED push, read-back ──────────

  override async fetchOrders(
    store: StoreWithSecrets,
    opts: { since: Date; until: Date; status?: string[]; page: number; pageSize: number; cursor?: string },
  ): Promise<{ orders: NormalizedOrder[]; hasMore: boolean; nextCursor?: string }> {
    // Cursor pagination (RFC5988 Link header): the `page` param was removed
    // by the platform (422 "page cannot be passed"). First page carries the
    // window; follow-ups carry ONLY limit + page_info.
    const params = new URLSearchParams({
      limit: String(Math.min(Math.max(opts.pageSize, 1), 250)),
    });
    if (opts.cursor) {
      params.set('page_info', opts.cursor);
    } else {
      params.set('status', 'any');
      params.set('created_at_min', opts.since.toISOString());
      params.set('created_at_max', opts.until.toISOString());
      params.set(
        'fields',
        // browser_ip + client_details: buyer IP for the ingest-side
        // blocked-IP flag (webhook payloads carry them by default;
        // without them here a reconciled order would lose the IP).
        'id,name,financial_status,fulfillment_status,cancelled_at,cancel_reason,total_price,currency,created_at,updated_at,line_items,customer,phone,email,shipping_address,billing_address,note,note_attributes,shipping_lines,browser_ip,client_details',
      );
      if (opts.status && opts.status.length > 0) params.set('financial_status', opts.status.join(','));
    }
    const { data, link } = await this.getWithHeaders<{ orders?: unknown[] }>(
      store,
      `/orders.json?${params.toString()}`,
    );
    // Annotate buyerIp (extracted + validated) beside the raw
    // browser_ip/client_details so normalize/ingest has one field to
    // pass to ordersSvc.create. Orders without a usable IP are left
    // untouched — no fabricated address.
    const orders = ((data.orders ?? []) as Record<string, unknown>[]).map(
      (order) => {
        const buyerIp = extractShopifyBuyerIp(order);
        return (buyerIp ? { ...order, buyerIp } : order) as NormalizedOrder;
      },
    );
    const nextCursor = this.nextPageInfo(link);
    return {
      orders,
      hasMore: nextCursor !== null,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  override async pushOrderStatus(store: StoreWithSecrets, ref: RemoteRef, target: 'cancelled' | 'completed' | 'on-hold'): Promise<PushResult> {
    if (target === 'cancelled') {
      await this.rest(store, 'POST', `/orders/${encodeURIComponent(ref.providerId)}/cancel.json`, {});
      return { ok: true, ref };
    }
    if (target === 'completed') {
      await this.createFulfillment(store, ref.providerId);
      return { ok: true, ref };
    }
    // Shopify has no order-level hold state in its Admin API (fulfilment
    // holds are FulfilmentOrder objects and never surface in the
    // order-level read-back) — reject loudly instead of falling through
    // to a fulfilment, which would be a wrong-status push. The worker's
    // capability gate (targets CANCELLED/FULFILLED) skips 'on-hold'
    // before reaching here; this is defence-in-depth.
    throw new ProviderError(
      `[shopify] ORDER_STATUS_TARGET_UNSUPPORTED: no hold equivalent for target '${target}' (§8.6: explicit skip, never silent)`,
      ProviderErrorCategory.INVALID_REQUEST,
      'shopify',
    );
  }

  /**
   * Delivered → Fulfilled (Shopify fix bundle, 2026-11-25): the old
   * `POST /orders/{id}/fulfillments.json` endpoint no longer exists in
   * the Shopify REST API — the call 404'd (or silently did nothing) and
   * the order stayed Unfulfilled. The current flow is fulfillment-order
   * based:
   *
   * 1. `GET /orders/{id}/fulfillment_orders.json` → the open fulfillment
   *    order(s) with `create_fulfillment` in `supported_actions`.
   * 2. `POST /fulfillment_orders/{id}/fulfillments.json` with
   *    `{ fulfillment: { line_items_by_fulfillment_order: [{ fulfillment_order_id }] } }`
   *    (no per-line quantities = fulfil the whole fulfillment order).
   *
   * Fallback: if the fulfillment-order-scoped create is refused for
   * permissions, one attempt at the classic `POST /fulfillments.json`
   * with the same body. Scope pre-check (verified against the official
   * FulfillmentOrder resource page + access-scopes page, 2026-11-25):
   * the FulfillmentOrder API is governed by
   * read/write_merchant_managed_fulfillment_orders — the classic create
   * needs them too, so the fallback cannot rescue a missing scope; a
   * 403 or an empty fulfillment-order list fails loud with the scope
   * names in the message (INVALID_REQUEST — retrying without the scope
   * change is pointless) instead of looping the retry ladder.
   */
  private async createFulfillment(store: StoreWithSecrets, orderId: string): Promise<void> {
    let fulfillmentOrders: any[];
    try {
      const listed = await this.rest<{ fulfillment_orders?: any[] }>(
        store,
        'GET',
        `/orders/${encodeURIComponent(orderId)}/fulfillment_orders.json`,
      );
      fulfillmentOrders = Array.isArray(listed.fulfillment_orders) ? listed.fulfillment_orders : [];
    } catch (err) {
      // A 403 here is the missing-scope case (classifies INVALID_REQUEST);
      // anything else (404 order gone, 401 auth, network) is not a scope
      // problem — rethrow it as-is instead of mislabeling it.
      if (!(err instanceof ProviderError) || err.category !== ProviderErrorCategory.INVALID_REQUEST) {
        throw err;
      }
      throw new ProviderError(
        `[shopify] cannot list fulfillment orders for order ${orderId} (Delivered → Fulfilled needs the FulfillmentOrder API): ${err.message} — ${SHOPIFY_FULFILLMENT_SCOPES_HINT}`,
        ProviderErrorCategory.INVALID_REQUEST,
        'shopify',
        err,
      );
    }
    const open = fulfillmentOrders.filter((fo) => {
      if (String(fo?.status ?? '').toLowerCase() !== 'open') return false;
      const actions = (fo as any)?.supported_actions;
      if (Array.isArray(actions)) {
        return actions.some((a: unknown) => String(a).toLowerCase() === 'create_fulfillment');
      }
      return true;
    });
    if (open.length === 0) {
      // No open fulfillment order is visible: either the app lacks the
      // merchant-managed scopes (Shopify returns only the subset the
      // token may see) or the order genuinely has nothing fulfillable.
      // Either way there is nothing to fulfil — fail loud, never a blind
      // fulfilment-shaped guess.
      throw new ProviderError(
        `[shopify] no open fulfillment order for order ${orderId} — ${SHOPIFY_FULFILLMENT_SCOPES_HINT} (or the order has nothing fulfillable)`,
        ProviderErrorCategory.INVALID_REQUEST,
        'shopify',
      );
    }
    for (const fo of open) {
      const foId = String(fo.id);
      const body = {
        fulfillment: {
          line_items_by_fulfillment_order: [{ fulfillment_order_id: foId }],
        },
      };
      try {
        await this.rest(
          store,
          'POST',
          `/fulfillment_orders/${encodeURIComponent(foId)}/fulfillments.json`,
          body,
        );
      } catch (err) {
        if (!this.isPermissionError(err)) throw err;
        // Fallback: the classic create endpoint with the same body.
        try {
          await this.rest(store, 'POST', '/fulfillments.json', body);
        } catch (fallbackErr) {
          throw new ProviderError(
            `[shopify] cannot create a fulfillment for fulfillment order ${foId} (fulfillment-order create refused, classic create refused too): ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)} — ${SHOPIFY_FULFILLMENT_SCOPES_HINT}`,
            ProviderErrorCategory.INVALID_REQUEST,
            'shopify',
            fallbackErr instanceof Error ? fallbackErr : undefined,
          );
        }
      }
    }
  }

  /** A 403 / permission refusal (INVALID_REQUEST from a 403) is the only error the classic-create fallback can rescue. */
  private isPermissionError(err: unknown): boolean {
    if (err instanceof ProviderError) return err.category === ProviderErrorCategory.INVALID_REQUEST;
    return /403|permission/i.test(err instanceof Error ? err.message : String(err));
  }

  /**
   * Ingest transfer marker (Boss 2026-11-25): Shopify has no order-level
   * hold, so an ingested order is marked with the `EcoMate` tag instead —
   * visible in the order list, filterable, touching no business state.
   * Read-then-append preserves existing tags; a second call is a no-op
   * (idempotent). Called only by the explicit ingest job, best-effort.
   */
  async markIngestedOrder(store: StoreWithSecrets, ref: RemoteRef): Promise<PushResult> {
    const body = await this.rest<{ order?: { tags?: unknown } }>(
      store,
      'GET',
      `/orders/${encodeURIComponent(ref.providerId)}.json?fields=id,tags`,
    );
    const existing = String(body.order?.tags ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (existing.some((t) => t.toLowerCase() === SHOPIFY_INGEST_TAG.toLowerCase())) {
      return { ok: true, ref, skipped: true, reason: 'TAG_ALREADY_PRESENT' };
    }
    await this.rest(store, 'PUT', `/orders/${encodeURIComponent(ref.providerId)}.json`, {
      order: { id: ref.providerId, tags: [...existing, SHOPIFY_INGEST_TAG].join(', ') },
    });
    return { ok: true, ref };
  }

  /**
   * Dual-number tracking write-back (Boss 2026-12-15): EcoMate order
   * number + live EcoMate status onto the Shopify order — searchable
   * tags `ecomate-order:<number>` / `ecomate-status:<slug>` (the app
   * proxy tracking lookup keys; Admin search cannot reliably find
   * metafields) plus display metafields `ecomate.order_number` /
   * `ecomate.status`. Read-then-replace ONLY our own ecomate-*
   * tags: merchant tags and the `EcoMate` ingest tag are preserved,
   * a stale status tag is swapped for the current one, and writing
   * the same number+status again is a no-op.
   */
  async writeOrderNumber(
    store: StoreWithSecrets,
    ref: RemoteRef,
    ecomateOrderNumber: string,
    ecoStatus?: string,
  ): Promise<PushResult> {
    const number = String(ecomateOrderNumber ?? '').trim();
    if (!number) return { ok: true, ref, skipped: true, reason: 'EMPTY_ORDER_NUMBER' };
    const statusSlug = String(ecoStatus ?? '')
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_');
    const body = await this.rest<{ order?: { tags?: unknown } }>(
      store,
      'GET',
      `/orders/${encodeURIComponent(ref.providerId)}.json?fields=id,tags`,
    );
    const existing = String(body.order?.tags ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const kept = existing.filter(
      (t) => !/^ecomate-(order|status):/i.test(t),
    );
    if (!kept.some((t) => t.toLowerCase() === SHOPIFY_INGEST_TAG.toLowerCase())) {
      kept.push(SHOPIFY_INGEST_TAG);
    }
    const wanted = [
      ...kept,
      `ecomate-order:${number}`,
      ...(statusSlug ? [`ecomate-status:${statusSlug}`] : []),
    ];
    const sameTags =
      wanted.length === existing.length &&
      wanted.every((t) => existing.some((e) => e.toLowerCase() === t.toLowerCase()));
    if (sameTags) {
      return { ok: true, ref, skipped: true, reason: 'TAGS_ALREADY_PRESENT' };
    }
    await this.rest(store, 'PUT', `/orders/${encodeURIComponent(ref.providerId)}.json`, {
      order: {
        id: ref.providerId,
        tags: wanted.join(', '),
        metafields: [
          {
            namespace: 'ecomate',
            key: 'order_number',
            value: number,
            type: 'single_line_text_field',
          },
          ...(statusSlug
            ? [
                {
                  namespace: 'ecomate',
                  key: 'status',
                  value: statusSlug,
                  type: 'single_line_text_field',
                },
              ]
            : []),
        ],
      },
    });
    return { ok: true, ref };
  }

  /**
   * Read-back verification seam (§8.6): cancelled_at → CANCELLED,
   * fulfilled → FULFILLED, else the raw status string. Read-only.
   */
  override async readOrderStatus(store: StoreWithSecrets, ref: RemoteRef): Promise<{ status: string }> {
    const body = await this.rest<{ order?: any }>(
      store,
      'GET',
      `/orders/${encodeURIComponent(ref.providerId)}.json?fields=id,financial_status,fulfillment_status,cancelled_at`,
    );
    const order = body.order ?? {};
    if (order.cancelled_at) return { status: 'CANCELLED' };
    if (String(order.fulfillment_status ?? '').toLowerCase() === 'fulfilled') return { status: 'FULFILLED' };
    return { status: String(order.fulfillment_status ?? order.financial_status ?? '') };
  }

  /**
   * Webhook lifecycle (J-02 adapted, G-01/G-05/G-06): `since_id` pagination
   * of the remote hooks, then per topic — exactly one valid hook (our
   * address) is kept; duplicates and stale-address hooks are deleted and
   * recreated; missing topics are created.
   *
   * Shopify differences from Woo (documented, not gaps):
   * - No per-hook secret: Shopify signs every delivery with the APP secret
   *   (`webhookSecret ?? clientSecret` in verifyWebhook), so no secret is
   *   generated for Shopify stores and none is sent here.
   * - No hook status: REST webhooks have no active/paused field (a webhook
   *   exists or it does not), so there is nothing to re-enable — a missing
   *   hook is recreated, which is the same healing.
   * - Ownership scope is the same as Woo: a hook is OURS only when its
   *   address ends with this store's intake path; other integrations'
   *   hooks are never touched.
   *
   * Order topics carry protected customer data: without dashboard
   * approval Shopify 403s the subscription — the topic is skipped with a
   * reason (reconcile still covers ingestion) instead of failing the
   * whole registration. Any other error still throws.
   */
  override async ensureWebhooks(
    store: StoreWithSecrets,
    callbackBaseUrl: string,
    opts?: EnsureWebhooksOptions,
  ): Promise<WebhookRegistrationResult> {
    const base = callbackBaseUrl.replace(/\/+$/, '');
    const address = `${base}/api/webhooks/stores/shopify/${store.id}`;
    const storePath = `/api/webhooks/stores/shopify/${store.id}`;
    const existing = await this.listWebhooks(store);
    const registered: string[] = [];
    const created: string[] = [];
    const recreated: string[] = [];
    const skipped: string[] = [];
    const failed: string[] = [];
    let deleted = 0;
    for (const topic of SHOPIFY_WEBHOOK_TOPICS) {
      const ours = existing.filter(
        (h: any) => h.topic === topic && String(h.address ?? '').endsWith(storePath),
      );
      const valid = ours.filter((h: any) => h.address === address);
      if (!opts?.forceRecreate && valid.length === 1 && ours.length === 1) {
        registered.push(topic);
        skipped.push(topic);
        continue;
      }
      const hadOurs = ours.length > 0;
      try {
        for (const hook of ours) {
          await this.rest(store, 'DELETE', `/webhooks/${encodeURIComponent(String(hook.id))}.json`);
          deleted += 1;
        }
        await this.rest(store, 'POST', '/webhooks.json', {
          webhook: {
            topic,
            address,
            format: 'json',
            // NOTE: api_version is intentionally NOT sent — the API rejects
            // it (422). Payload version comes from the app's "Webhooks API
            // version" dashboard setting, which must match
            // SHOPIFY_API_VERSION (currently 2026-10).
          },
        });
        registered.push(topic);
        if (hadOurs) recreated.push(topic);
        else created.push(topic);
      } catch (err) {
        // Order topics carry protected customer data: without dashboard
        // approval Shopify 403s the subscription. Skip the topic with a
        // reason (reconcile still covers ingestion) instead of failing the
        // whole registration. Any other error still throws.
        const msg = String((err as any)?.message ?? '');
        if (/protected customer data|protected_data/i.test(msg)) {
          failed.push(topic);
          continue;
        }
        throw err;
      }
    }
    if (registered.length === 0) {
      return {
        ok: false,
        topics: [],
        reason: `no topics registered (skipped: ${failed.join(', ') || 'none'} — protected customer data approval required)`,
        created,
        recreated,
        deleted,
        skipped,
      };
    }
    return {
      ok: true,
      topics: registered,
      ...(failed.length > 0
        ? { reason: `skipped: ${failed.join(', ')} — protected customer data approval required; order ingestion continues via reconcile` }
        : {}),
      created,
      recreated,
      deleted,
      skipped,
    };
  }

  /**
   * Full webhook list via the REST `since_id` cursor (limit=250, up to 10
   * pages). `rest()` drops response headers, so the Link-header cursor is
   * unavailable — `since_id` (last id of the previous page) is the
   * supported equivalent. Stops early on a short page. Throws on a failed
   * page: a partial list would create duplicates for unseen hooks.
   */
  private async listWebhooks(store: StoreWithSecrets): Promise<any[]> {
    const all: any[] = [];
    let sinceId: string | undefined;
    for (let page = 1; page <= SHOPIFY_WEBHOOK_LIST_MAX_PAGES; page++) {
      const query =
        `/webhooks.json?limit=${SHOPIFY_WEBHOOK_LIST_LIMIT}` +
        (sinceId ? `&since_id=${encodeURIComponent(sinceId)}` : '');
      const res = await this.rest<{ webhooks?: any[] }>(store, 'GET', query);
      const hooks = Array.isArray(res.webhooks) ? res.webhooks : [];
      all.push(...hooks);
      if (hooks.length < SHOPIFY_WEBHOOK_LIST_LIMIT) break;
      const last = hooks[hooks.length - 1];
      if (last?.id === undefined || last?.id === null) break;
      sinceId = String(last.id);
    }
    return all;
  }
}

// ── Adapter-internal helpers (no core leakage) ───────────────────────────

function collectInventory(variants: unknown): { sku: string; inventoryItemId: string }[] {
  if (!Array.isArray(variants)) return [];
  return (variants as any[])
    .filter((v) => v?.inventory_item_id !== undefined && v?.inventory_item_id !== null)
    .map((v) => ({ sku: String(v.sku ?? ''), inventoryItemId: String(v.inventory_item_id) }));
}

/** `category` values are already-resolved remote collection ids (mirror Woo). */
function collectionIdsOf(rec: Record<string, unknown>): string[] {
  const raw = rec.category;
  const list = raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : [raw];
  const explicit = rec.__collectionIds;
  const extra = explicit === undefined || explicit === null ? [] : Array.isArray(explicit) ? explicit : [explicit];
  return [...list, ...extra]
    .map((id) => String(id))
    // Shopify collection ids are numeric: unresolved EcoMate UUIDs are never
    // sent (a doomed call would 422); membership for mapped categories flows
    // once the caller supplies resolved numeric ids via `category`.
    .filter((id) => /^\d+$/.test(id));
}

function uniqueOptionNames(variants: Record<string, unknown>[]): string[] {
  const names = new Set<string>();
  for (const v of variants) {
    const attrs = (v.attributes ?? v.variantAttributes) as Record<string, unknown> | undefined;
    if (attrs && typeof attrs === 'object' && !Array.isArray(attrs)) {
      for (const k of Object.keys(attrs)) names.add(k);
    }
  }
  if (names.size === 0 && variants.length > 1) return ['Title'];
  return [...names];
}

/**
 * True when at least one variant carries real attribute entries. The
 * 'Title' fallback above exists so multi-variant creates satisfy Shopify's
 * options requirement — but with empty values Shopify rejects the push
 * ("options must have corresponding variants"). Attribute-less variant
 * sets must omit `options` entirely (Shopify auto-creates Default Title).
 */
function variantsHaveAttributes(variants: Record<string, unknown>[]): boolean {
  return variants.some((v) => {
    const attrs =
      (v as any).attributes ?? (v as any).variantAttributes;
    if (attrs && typeof attrs === 'object' && !Array.isArray(attrs)) {
      return Object.keys(attrs).length > 0;
    }
    if (Array.isArray(attrs)) {
      return attrs.some(
        (a: any) =>
          (a?.attrs && Object.keys(a.attrs).length > 0) ||
          (a?.values && a.values.length > 0),
      );
    }
    return false;
  });
}

function uniqueOptionValues(variants: Record<string, unknown>[], name: string): string[] {
  const values = new Set<string>();
  for (const v of variants) {
    const attrs = (v.attributes ?? v.variantAttributes) as Record<string, unknown> | undefined;
    if (attrs && typeof attrs === 'object' && !Array.isArray(attrs) && attrs[name] !== undefined) {
      values.add(String(attrs[name]));
    } else if (name === 'Title') {
      values.add(String((v as any).name ?? (v as any).sku ?? 'Default'));
    }
  }
  return [...values];
}
