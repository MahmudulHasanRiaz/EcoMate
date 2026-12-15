/**
 * Commerce provider contract — central-commerce §7 (P1 foundation).
 *
 * Core services branch on `ProviderCapabilities`, never on a provider slug.
 * NATIVE is never a provider: `providerFor()` throws for `kind === 'NATIVE'`
 * (BR-20). Every new surface is double-gated: license feature AND a
 * fail-closed runtime flag (BR-25).
 *
 * P1 ships the contract, the capability matrix and stub adapters for all
 * three slugs. Field/payload shapes (`Normalized*`) grow in P3/P4; the
 * capability flags they gate on are already final here.
 */
import { ProviderErrorCategory } from '../../marketing/ad-provider.adapter';

export { ProviderErrorCategory };

export type ProviderSlug = 'woocommerce' | 'shopify' | 'custom';

/**
 * P13 ERP-STOCK-PROJECTION (operator-directed, SUPERSEDES plan BR-06
 * status-only and BR-08 Shopify zero-write — see
 * docs/central-commerce/P13-ERP-STOCK-PROJECTION.md):
 * "ERP calculates the truth; every integrated store only receives a
 * controlled stock projection." ERP stock = the resolved quantity
 * (INVENTORY_CONTROLLED → inventory-controlled path, else managed-stock
 * quantity). Threshold default 5, per-store override kept.
 * - `faithful` (WooCommerce, quantity-enabled Custom bridge): ERP > 5 →
 *   IN_STOCK status only (no quantity ever); 1–5 → ACTUAL quantity in real
 *   time; 0 → OUT_OF_STOCK.
 * - `quantized-capped` (Shopify): ERP > 5 → capped quantity (threshold,
 *   default 5); 1–5 → actual quantity real-time; 0 → quantity 0 (no sell).
 * - `unsupported`: ZERO writes ever (monitor-only drift audit, BR-08
 *   remainder). Zero-write now applies ONLY to this fidelity.
 */
export type StockStatusFidelity = 'faithful' | 'quantized-capped' | 'unsupported';
export type CategoryModel = 'taxonomy' | 'collection' | 'custom' | 'unsupported';
export type SeoModel = 'native' | 'plugin-meta' | 'unsupported';
export type MediaModel = 'url-fetch' | 'binary-upload' | 'unsupported';

/** How confidently external edits can be attributed. */
export type ExternalEditsDetectable = 'plugin' | 'inferred';

export interface ProviderCapabilities {
  products: boolean;
  variations: boolean;
  variantDelete: boolean;
  categories: boolean;
  media: boolean;
  mediaReuse: boolean;
  delete: boolean;
  seo: boolean;
  costPrice: boolean;
  weight: boolean;
  dimensions: boolean;
  slug: boolean;
  orders: boolean;
  webhooks: boolean;
  orderStatusUpdate: boolean;
  orderStatusUpdateTargets: string[]; // e.g. ['cancelled','completed','on-hold']
  stockStatusFidelity: StockStatusFidelity; // drives P13 projection / BR-08
  /**
   * P13: exact-quantity push support in the 1–5 band (and the capped band
   * for `quantized-capped`). WooCommerce + Shopify: true (native). Custom
   * bridge: manifest-declared via `capabilities.stockQuantity` (default
   * false → status-only when undeclared). False → the engine sends status
   * only, never a quantity.
   */
  stockQuantity: boolean;
  contactCheckExposure: boolean; // may expose block data to the channel (BR-14)
  categoryModel: CategoryModel;
  seoModel: SeoModel;
  mediaModel: MediaModel;
  combos: boolean; // false for all three in phase 1 (BR-22)
  externalEditsDetectable: ExternalEditsDetectable;
}

/** Minimal store shape the provider layer may depend on. */
export interface StoreWithSecrets {
  id: string;
  kind: string;
  settings?: Record<string, unknown> | null;
  /** Decrypted credential payload. Never logged, never returned by any read. */
  secrets?: Record<string, unknown> | null;
}

/**
 * Rotated Shopify OAuth pair (roadmap 2026-12-05): produced by the
 * provider's refresh_token grant, persisted by the credential writer
 * StoresService wires in — without the writer a rotated pair died with
 * the process and a restart fell back to the already-superseded
 * refresh token.
 */
export interface RotatedOAuthTokens {
  oauthAccessToken: string;
  oauthRefreshToken?: string;
  /** ISO timestamp — now + expires_in. */
  oauthAccessTokenExpiresAt: string;
}

export interface TestConnectionResult {
  reachable: boolean;
  authenticated: boolean;
  permissionsOk: boolean;
  mediaReachable?: boolean;
  /**
   * Shopify fix bundle (2026-11-25): best-effort `GET /webhooks.json`
   * probe during testConnection. `true` = the token can list webhooks;
   * `false` = the list call failed (webhook creation will likely fail —
   * check the app's Admin API scopes in Shopify); `undefined` = not
   * probed (network failure, or a provider that does not probe). A
   * warning signal only — it never fails the connection.
   */
  webhooksOk?: boolean;
  providerStoreId?: string;
  existingStoreConflict?: { storeId: string; storeName: string };
  plugin?: { installed: boolean; version?: string };
  capabilities: ProviderCapabilities;
  /**
   * API-version negotiation evidence. `served` comes from the
   * `X-Shopify-API-Version`-style response header; `fallForward` is true
   * when the platform served an older/newer version than requested (the
   * request was silently reinterpreted — never assumed identical).
   */
  apiVersion?: { requested: string; served?: string; fallForward: boolean };
}

/** Field keys are owned by the §8.11 matrix (P3/P4). P1 reserves the type. */
export type FieldKey = string;
export type FieldSnapshot = { hash: string; value?: unknown };
export type CategoryPath = string[];
export interface CategoryInput {
  name: string;
  slug: string;
  parentId?: string | null;
}
export interface RemoteRef {
  providerId: string;
  url?: string;
  /**
   * Variant-image identity (upsertVariants only): the remote product
   * image id attached to this variant + sha256 of the EcoMate source
   * src it was attached for. Persisted on StoreVariantMapping and
   * handed back as __externalImageId/__imageSrcHash on the next push
   * so providers whose CDN rewrites srcs (Shopify) reuse the image
   * instead of uploading a duplicate.
   */
  externalImageId?: string;
  imageSrcHash?: string;
}
/** Normalized shapes are fully specified in P3/P4; kept opaque in P1. */
export type NormalizedProduct = Record<string, unknown>;
export type NormalizedVariant = Record<string, unknown>;
export type NormalizedMedia = Record<string, unknown>;
export type NormalizedOrder = Record<string, unknown>;
export type StockState = 'IN_STOCK' | 'OUT_OF_STOCK';
/**
 * P13 controlled stock projection: the ERP-resolved quantity (already
 * threshold-banded by the engine) a provider renders into its native wire
 * shape. `qty` is an exact unit count the remote must express (Woo
 * `stock_quantity`, Shopify `InventoryLevel.available`, bridge `quantity`);
 * `capped` marks the >threshold quantized band (Shopify writes the cap, not
 * the truth — oversell is impossible since the remote never sees the real
 * count above the band).
 */
export interface StockProjection {
  state: StockState;
  /** Exact ERP units for the 1–5 band, the cap for the above band, 0 for zero. */
  qty: number;
  /** True when `qty` is the quantized cap (remote must not sell past it). */
  capped: boolean;
}
export interface PushResult {
  ok: boolean;
  ref?: RemoteRef;
  skipped?: boolean;
  reason?: string;
}
export interface WebhookRegistrationResult {
  ok: boolean;
  topics: string[];
  reason?: string;
  /**
   * Webhook lifecycle (2026-11-23): what ensureWebhooks actually did, so
   * the health scheduler + store detail can tell "already healthy" from
   * "healed just now". All optional — older callers read ok/topics only.
   */
  /** Topics newly created on this call (no usable hook existed). */
  created?: string[];
  /** Topics deleted + recreated (mismatched URL, non-active, duplicates). */
  recreated?: string[];
  /** Remote hooks deleted in total (duplicates + mismatches + recreates). */
  deleted?: number;
  /** Topics already valid — no remote write made for them. */
  skipped?: string[];
}
/** Options for `CommerceProvider.ensureWebhooks`. */
export interface EnsureWebhooksOptions {
  /**
   * Delete every owned hook for the required topics and recreate them
   * (heal-on-signature-failure, J-01 — used after a secret rotation, when
   * the previously registered secret is no longer the one we verify with).
   */
  forceRecreate?: boolean;
}
/**
 * Bridge v1 extensions (docs/ecomate-bridge-extensions.md): payloads only
 * the Custom bridge adapter implements. Optional on CommerceProvider so
 * WooCommerce/Shopify are unaffected; callers probe
 * `typeof provider.pushBridgeConfig === 'function'` before calling.
 */
export type BridgePaymentStatus = 'paid' | 'rejected' | 'pending_verification';

export interface BridgeReviewPayload {
  id: string;
  product_sku: string;
  author_name: string;
  rating: number;
  title?: string;
  body?: string;
  status: 'approved' | 'pending' | 'rejected';
}

/** Extra order-status context a bridge may render (courier tracking, note). */
export interface BridgeOrderStatusExtra {
  courier?: { name?: string; tracking_id?: string; tracking_url?: string };
  note?: string;
  /**
   * Dual-number tracking (Boss 2026-12-15): EcoMate's own order number
   * (Order.displayId) riding every bridge status push so the starter can
   * store it beside its own number and accept either at tracking time.
   */
  ecomate_order_number?: string;
}

export interface WebhookVerification {
  valid: boolean;
  deliveryId?: string;
  topic?: string;
  reason?: string;
}

/** Options for `CommerceProvider.listProducts` (§6.2). */
export interface ListProductsOpts {
  page: number;
  pageSize: number;
  /** Opaque provider cursor (Shopify page_info). Absent = first page. */
  cursor?: string;
  /** Incremental import: only products modified after this instant. */
  modifiedAfter?: Date;
  /** Remote statuses to include (provider vocabulary, e.g. ['publish','draft']). */
  status?: string[];
  /** Explicit remote ids (selection import). Max one page worth per call. */
  include?: string[];
  /** Free-text search (name/SKU) — provider-side when supported (Woo `search`). */
  search?: string;
}

export interface ListProductsResult {
  products: NormalizedProduct[];
  hasMore: boolean;
  nextCursor?: string;
  /** Total matching products when the provider reports it (Woo X-WP-Total). */
  total?: number;
}

export interface CommerceProvider {
  readonly slug: ProviderSlug;
  readonly declaredCapabilities: ProviderCapabilities;
  /**
   * P2: the §8.11 Table A field keys this adapter can sync. MUST be a
   * subset of the matrix (asserted by the contract suite); the full
   * per-field behaviour matrix lands in P4. Optional on the interface so
   * the contract stays backward-compatible; required by BaseCommerceProvider.
   */
  readonly syncedFields?: FieldKey[];
  resolveCapabilities(store: StoreWithSecrets): Promise<ProviderCapabilities>;
  /**
   * Probe the connection. `opts.forceRefresh` (Shopify token trap,
   * 2026-11-25) forces a real token exchange against the credentials
   * given instead of reusing a cached bearer minted under different
   * (possibly stale) credentials — a probe must prove THESE credentials.
   * Providers without a token cache ignore it.
   */
  testConnection(
    store: StoreWithSecrets,
    opts?: { forceRefresh?: boolean },
  ): Promise<TestConnectionResult>;
  /**
   * Ingest transfer marker (Shopify fix bundle, Boss 2026-11-25): mark a
   * remote order as already ingested by EcoMate when the provider has no
   * hold equivalent for the ingest-time Hold push (Shopify: tag the order
   * `EcoMate`). Optional — providers without a marker omit it and the
   * worker keeps the plain UNSUPPORTED_TARGET skip. The marker itself is
   * idempotent (a second call is a no-op) and best-effort (a failure must
   * never fail the ingest). Only the explicit ingest job calls it, never
   * a derived status push.
   */
  markIngestedOrder?(
    store: StoreWithSecrets,
    ref: RemoteRef,
  ): Promise<PushResult>;
  /**
   * Dual-number tracking write-back (Boss 2026-12-15): write EcoMate's
   * order number (Order.displayId) onto the platform order so guest
   * tracking accepts EITHER number with the matching phone — Woo meta
   * `_ecomate_order_number`, Shopify tag `ecomate-order:<number>` (+
   * `ecomate-status:<slug>` tag + `ecomate.*` metafields), Custom bridge
   * status-push body `ecomate_order_number`. Optional — providers
   * without a write-back omit it and the worker records an explicit
   * skip. MUST be idempotent (same number again = no-op / same value)
   * and best-effort at the caller: a failure never fails ingest, it
   * retries through the order-push job ladder. `ecoStatus` is the live
   * EcoMate status name (Shopify status tag / Custom same-status push).
   */
  writeOrderNumber?(
    store: StoreWithSecrets,
    ref: RemoteRef,
    ecomateOrderNumber: string,
    ecoStatus?: string,
  ): Promise<PushResult>;
  /**
   * Drop a cached bearer for one store (Shopify token trap, 2026-11-25):
   * called after a credential rotation so the next call exchanges with
   * the new credentials instead of serving a token minted under the old
   * ones. Optional — providers without a token cache omit it.
   */
  clearCachedToken?(storeId: string): void;
  ensureCategories(
    store: StoreWithSecrets,
    paths: CategoryPath[],
  ): Promise<Map<string, RemoteRef>>;
  renameCategory(
    store: StoreWithSecrets,
    ref: RemoteRef,
    next: CategoryInput,
  ): Promise<PushResult>;
  moveCategory(
    store: StoreWithSecrets,
    ref: RemoteRef,
    parent: RemoteRef | null,
  ): Promise<PushResult>;
  readProductFields(
    store: StoreWithSecrets,
    ref: RemoteRef,
    fields: FieldKey[],
  ): Promise<Record<FieldKey, FieldSnapshot>>;
  upsertProduct(
    store: StoreWithSecrets,
    input: NormalizedProduct,
    fields: FieldKey[],
  ): Promise<RemoteRef>;
  upsertVariants(
    store: StoreWithSecrets,
    ref: RemoteRef,
    variants: NormalizedVariant[],
  ): Promise<Map<string, RemoteRef>>;
  ensureMedia(
    store: StoreWithSecrets,
    items: NormalizedMedia[],
  ): Promise<Map<string, RemoteRef>>;
  setPublication(
    store: StoreWithSecrets,
    ref: RemoteRef,
    state: 'published' | 'draft',
  ): Promise<PushResult>;
  /** Capability-gated, no mode arg (BR-09). */
  deleteProduct(store: StoreWithSecrets, ref: RemoteRef): Promise<PushResult>;
  readStockState(
    store: StoreWithSecrets,
    ref: RemoteRef,
  ): Promise<StockState>;
  /** Never called when fidelity === 'unsupported' (BR-08 remainder). */
  publishStockState(
    store: StoreWithSecrets,
    ref: RemoteRef,
    state: StockState,
  ): Promise<PushResult>;
  /**
   * P13 quantity projection (1–5 exact band, capped above band, 0 = no
   * sell). Optional so the contract stays backward-compatible; the engine
   * calls these ONLY when `capabilities.stockQuantity === true` AND the
   * method exists, otherwise it falls back to the status-only path above.
   * Never called when fidelity === 'unsupported' (zero writes).
   */
  publishStockQuantity?(
    store: StoreWithSecrets,
    ref: RemoteRef,
    qty: number,
  ): Promise<PushResult>;
  publishVariantStockQuantity?(
    store: StoreWithSecrets,
    parentRef: RemoteRef,
    variantRef: RemoteRef,
    qty: number,
  ): Promise<PushResult>;
  /**
   * P13 quantity read-back for verify-after-push. Optional; `null` means
   * "quantity not observable" and the engine falls back to a status
   * read-back. Never called when fidelity === 'unsupported' except by the
   * read-only drift audit (same as readStockState).
   */
  readStockQuantity?(
    store: StoreWithSecrets,
    ref: RemoteRef,
  ): Promise<number | null>;
  readVariantStockQuantity?(
    store: StoreWithSecrets,
    parentRef: RemoteRef,
    variantRef: RemoteRef,
  ): Promise<number | null>;
  /**
   * P5 variation-scoped stock. Adapters with `variations: true` and true
   * per-variation stock implement these (WooCommerce, Shopify P13,
   * quantity-enabled bridge); the base default throws
   * `VARIANT_STOCK_UNSUPPORTED` so a missing implementation is loud and the
   * stock engine records SKIPPED instead of pushing to the wrong remote
   * object. `parentRef` is the product-level remote ref, `variantRef` the
   * variation-level remote ref.
   */
  readVariantStockState?(
    store: StoreWithSecrets,
    parentRef: RemoteRef,
    variantRef: RemoteRef,
  ): Promise<StockState>;
  publishVariantStockState?(
    store: StoreWithSecrets,
    parentRef: RemoteRef,
    variantRef: RemoteRef,
    state: StockState,
  ): Promise<PushResult>;
  fetchOrders(
    store: StoreWithSecrets,
    opts: {
      since: Date;
      until: Date;
      status?: string[];
      page: number;
      pageSize: number;
      /** Opaque provider cursor (Shopify page_info). Absent = first page. */
      cursor?: string;
    },
  ): Promise<{ orders: NormalizedOrder[]; hasMore: boolean; nextCursor?: string }>;
  /**
   * Product import (§6.2): list remote products for the review screen.
   * Woo-only in v1 — Shopify/Custom inherit the loud base stub until their
   * import adapters land. `total` is present when the provider reports it
   * (Woo X-WP-Total); `modifiedAfter` powers the incremental "New only"
   * filter; `include` fetches an explicit id set (max one page per call).
   */
  listProducts(
    store: StoreWithSecrets,
    opts: ListProductsOpts,
  ): Promise<ListProductsResult>;
  /**
   * Product import (§6.2): list a variable product's variations (Woo child
   * resource — the list payload carries only variation ids). One call per
   * variable product per 100 variations.
   */
  listVariations(
    store: StoreWithSecrets,
    ref: RemoteRef,
    opts: { page: number; pageSize: number; cursor?: string },
  ): Promise<{ variations: NormalizedVariant[]; hasMore: boolean; nextCursor?: string }>;
  /**
   * Product import (§6.2, R10): single-product read. Scoped in v1 to
   * remote-delete detection — a 404 on a mapped product during re-import
   * means the remote is gone (§18.4). NOT a refresh path (R2: Woo never
   * changes an existing EcoMate product).
   */
  fetchProduct(
    store: StoreWithSecrets,
    ref: RemoteRef,
  ): Promise<NormalizedProduct>;
  /**
   * Derive field snapshots from an ALREADY-FETCHED product body (the same
   * opaque shape `listProducts`/`fetchProduct` return), without another
   * provider call. Optional: providers that cannot derive snapshots from a
   * body omit it and callers fall back to `readProductFields`. The import
   * service uses this for baseline seeding on CREATE — the remote body is
   * already in hand, so a second GET per product would double provider
   * traffic for no new information.
   */
  snapshotsFromProductBody?(
    body: NormalizedProduct,
    fields: FieldKey[],
  ): Record<FieldKey, FieldSnapshot>;
  /**
   * P7 (§8.6): push an order's status to the remote store. Canonical
   * targets: `cancelled` (EcoMate Cancelled/Returned), `completed`
   * (EcoMate Delivered), `on-hold` (ingest-time Hold push — Boss
   * decision 2026-11-24: a newly ingested Confirmed order is put on
   * hold remotely so the channel never double-fulfils it). Adapters
   * render the canonical target remotely (Shopify P9:
   * CANCELLED/FULFILLED); an adapter with no equivalent for a target
   * must reject it loudly, never silently map it to another status.
   * Bridge extensions widen `target` to string: a Custom bridge whose
   * manifest declares confirmed/processing/shipped/delivered/returned/
   * refunded accepts those (capability-gated on
   * orderStatusUpdateTargets); Woo/Shopify keep the canonical three.
   * `extra` (courier/note) is bridge-only context, ignored elsewhere.
   */
  pushOrderStatus(
    store: StoreWithSecrets,
    ref: RemoteRef,
    target: string,
    extra?: BridgeOrderStatusExtra,
  ): Promise<PushResult>;
  /**
   * Bridge extensions — Custom bridge only (optional; Woo/Shopify omit).
   * pushBridgeConfig: POST /bridge/v1/config (coupons, delivery, currency).
   * pushOrderPayment: POST /bridge/v1/orders/{id}/payment {status}.
   * pushReview: POST /bridge/v1/reviews.
   */
  pushBridgeConfig?(
    store: StoreWithSecrets,
    config: Record<string, unknown>,
  ): Promise<PushResult>;
  pushOrderPayment?(
    store: StoreWithSecrets,
    ref: RemoteRef,
    status: BridgePaymentStatus,
    ecomateOrderNumber?: string,
  ): Promise<PushResult>;
  pushReview?(
    store: StoreWithSecrets,
    review: BridgeReviewPayload,
  ): Promise<PushResult>;
  /**
   * P7 (§8.6): read the remote order's current status for read-back
   * verification after pushOrderStatus. Optional so the contract stays
   * backward-compatible; the base default throws (loud, never a silent
   * verify-pass). WooCommerce implements live in P7; Shopify/Custom stay
   * stubbed-but-contract-explicit until P9/P10.
   */
  readOrderStatus?(
    store: StoreWithSecrets,
    ref: RemoteRef,
  ): Promise<{ status: string }>;
  /**
   * Ensure the provider's webhooks for this store exist, point at the
   * intake route for this store, and are active — healing duplicates,
   * stale URLs and disabled hooks (webhook lifecycle, J-02). The create
   * payload carries the store's webhook secret wherever the provider API
   * accepts one (WooCommerce; Shopify signs with the app secret instead
   * and the bridge protocol has no secret field — see each adapter).
   * `opts.forceRecreate` deletes every owned hook for the required topics
   * and recreates them (secret rotation).
   */
  ensureWebhooks(
    store: StoreWithSecrets,
    callbackBaseUrl: string,
    opts?: EnsureWebhooksOptions,
  ): Promise<WebhookRegistrationResult>;
  verifyWebhook(
    store: StoreWithSecrets,
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer,
  ): WebhookVerification;
}
