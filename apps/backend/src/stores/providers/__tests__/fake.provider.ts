/**
 * FakeProvider — central-commerce P2 (§13 provider contract suite).
 *
 * In-memory, deterministic, latency-free `CommerceProvider` for kind
 * 'custom'. TEST-ONLY: never registered in `StoresModule`, never wired to
 * a route; instantiated directly by the contract suite (and later P4/P9/P10
 * engine tests). Implements the FULL contract so the suite is green here
 * and is the gate every real adapter must satisfy.
 *
 * Scripted behaviour: products/variants/media/categories/orders seeded via
 * `directSeed*` (see `__tests__/fixtures.seedFakeProvider`), stock states
 * per product, failure injection (auth/permission/transient) via
 * `injectFailure`, and a `calls` log every vector asserts against.
 *
 * Order pagination convention (P2 fixture contract): `page` is 1-based.
 */
import { ProviderError, ProviderErrorCategory } from '../../../marketing/ad-provider.adapter';
import type {
  CategoryInput,
  CategoryPath,
  CommerceProvider,
  FieldKey,
  FieldSnapshot,
  ListProductsOpts,
  ListProductsResult,
  NormalizedMedia,
  NormalizedOrder,
  NormalizedProduct,
  NormalizedVariant,
  ProviderCapabilities,
  PushResult,
  RemoteRef,
  StockState,
  StoreWithSecrets,
  TestConnectionResult,
  WebhookRegistrationResult,
  WebhookVerification,
} from '../provider.contract';
import { snapshotField } from '../field-snapshot';
import { wooProductToSnapshots } from '../woocommerce.provider';
import {
  getHeader,
  isTimestampFresh,
  safeEqualString,
  signCustomDelivery,
} from '../webhook-crypto';
import type { FixtureVariantInput } from './fixtures';

export interface FakeFailureSpec {
  /** Omit to fail the next call to ANY method. */
  method?: string;
  times: number;
  category: ProviderErrorCategory;
  message?: string;
}

export interface FakeCall {
  method: string;
  detail: Record<string, unknown>;
}

interface FakeRemoteProduct {
  ref: RemoteRef;
  fields: Record<string, unknown>;
  publication: 'published' | 'draft';
  stockState: StockState;
  /** P13: remote countable units (exact band / capped band / 0). */
  stockQuantity: number | null;
  /**
   * Woo `manage_stock`: true once a quantity push arms management (zero /
   * low band), false after an untick+status write. A status write against
   * a managed-0 record is re-derived back to OUT (the live trap) — see
   * publishStockState.
   */
  manageStock: boolean;
  variants: Map<string, { ref: RemoteRef; data: Record<string, unknown>; stockState: StockState; stockQuantity: number | null; manageStock: boolean }>;
}

function skuOf(input: Record<string, unknown>): string {
  const sku = input.sku;
  if (typeof sku !== 'string' || sku.length === 0) {
    throw new ProviderError(
      '[fake] upsert requires a non-empty sku',
      ProviderErrorCategory.INVALID_REQUEST,
      'custom',
    );
  }
  return sku;
}

export class FakeProvider implements CommerceProvider {
  readonly slug = 'custom' as const;

  readonly declaredCapabilities: ProviderCapabilities = {
    products: true,
    variations: true,
    variantDelete: true,
    categories: true,
    media: true,
    mediaReuse: true,
    delete: true,
    seo: true,
    costPrice: false, // never customer-facing (BR-23)
    weight: true,
    dimensions: true,
    slug: true,
    orders: true,
    webhooks: true,
    orderStatusUpdate: true,
    orderStatusUpdateTargets: ['cancelled', 'completed'],
    stockStatusFidelity: 'faithful', // P13 projection-capable (status + exact qty)
    stockQuantity: true, // exact-quantity band supported
    contactCheckExposure: true,
    categoryModel: 'custom',
    seoModel: 'native',
    mediaModel: 'url-fetch',
    combos: false, // BR-22
    externalEditsDetectable: 'inferred',
  };

  readonly syncedFields: FieldKey[] = [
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
    'weight',
    'dimensions',
    'seoTitle',
    'seoDescription',
    'slug',
    'publicationState',
    'customFields',
  ];

  /** Append-only call log — stock-fidelity and zero-write vectors read this. */
  readonly calls: FakeCall[] = [];

  private products = new Map<string, FakeRemoteProduct>();
  private productsBySku = new Map<string, string>();
  private categories = new Map<string, RemoteRef>();
  private mediaByHash = new Map<string, RemoteRef>();
  private mediaBySrc = new Map<string, RemoteRef>();
  /** Uploads only (dedup hits are not uploads) — media-reuse vector reads this. */
  readonly uploads: { src: string; hash: string }[] = [];
  private orders: NormalizedOrder[] = [];
  private failures: FakeFailureSpec[] = [];
  private counters = { product: 0, variant: 0, media: 0, category: 0 };
  /**
   * P7: remote order statuses keyed by external order id. `pushOrderStatus`
   * writes, `readOrderStatus` reads — the read-back verification vector.
   */
  private remoteOrderStatuses = new Map<string, string>();

  constructor(readonly webhookSecret = 'fake-webhook-secret') {}

  /**
   * P13 test seam: stage the fake as a `quantized-capped` (Shopify-like)
   * provider. `resolveCapabilities` reports the override; the quantity
   * methods then cap writes at `capQty` (default 5) exactly like the
   * engine's wire-qty rule, so the stock suite can assert the capped band
   * without HTTP.
   */
  private fidelityOverride: 'faithful' | 'quantized-capped' | 'unsupported' | null = null;
  private capQty = 5;

  setFidelity(
    fidelity: 'faithful' | 'quantized-capped' | 'unsupported' | null,
    capQty = 5,
  ): void {
    this.fidelityOverride = fidelity;
    this.capQty = capQty;
  }

  // ── Seeding (fixtures only) ─────────────────────────────────────────

  directSeed(
    providerId: string,
    input: Record<string, unknown>,
    stockState: StockState = 'IN_STOCK',
    publication: 'published' | 'draft' = 'draft',
    variants: FixtureVariantInput[] = [],
  ): RemoteRef {
    const ref = { providerId };
    const record: FakeRemoteProduct = {
      ref,
      fields: { ...input },
      publication,
      stockState,
      stockQuantity: stockState === 'IN_STOCK' ? null : 0,
      // An OUT seed is the trap state: the zero-band push armed management
      // at quantity 0. An IN seed is unmanaged (above-band state).
      manageStock: stockState !== 'IN_STOCK',
      variants: new Map(),
    };
    for (const v of variants) {
      this.counters.variant += 1;
      record.variants.set(v.sku, {
        ref: { providerId: `fake-var-${this.counters.variant}` },
        data: { ...v },
        stockState: 'IN_STOCK',
        stockQuantity: null,
        manageStock: false,
      });
    }
    this.products.set(providerId, record);
    this.productsBySku.set(skuOf(input), providerId);
    return ref;
  }

  directSeedOrder(order: NormalizedOrder): void {
    this.orders.push({ ...order });
  }

  /**
   * P7: seed a remote order status (the value `readOrderStatus` returns).
   * Lets tests stage verify-pass AND verify-mismatch without HTTP.
   */
  directSeedOrderStatus(externalOrderId: string, status: string): void {
    this.remoteOrderStatuses.set(externalOrderId, status);
  }

  /** P7: white-box read of the last pushed remote status. */
  remoteOrderStatus(externalOrderId: string): string | undefined {
    return this.remoteOrderStatuses.get(externalOrderId);
  }

  // ── Failure injection ───────────────────────────────────────────────

  /** The next `times` calls to `method` (or any method) throw `category`. */
  injectFailure(spec: FakeFailureSpec): void {
    this.failures.push({ ...spec });
  }

  private maybeFail(method: string): void {
    const idx = this.failures.findIndex(
      (f) => f.times > 0 && (!f.method || f.method === method),
    );
    if (idx === -1) return;
    const spec = this.failures[idx] as FakeFailureSpec;
    spec.times -= 1;
    throw new ProviderError(
      spec.message ?? `[fake] injected ${spec.category} in ${method}`,
      spec.category,
      this.slug,
    );
  }

  private log(method: string, detail: Record<string, unknown> = {}): void {
    this.calls.push({ method, detail });
  }

  // ── Introspection (white-box assertions for the suite) ──────────────

  productCount(): number {
    return this.products.size;
  }

  getProduct(providerId: string): FakeRemoteProduct | undefined {
    return this.products.get(providerId);
  }

  findBySku(sku: string): FakeRemoteProduct | undefined {
    const id = this.productsBySku.get(sku);
    return id ? this.products.get(id) : undefined;
  }

  // ── Contract: capabilities / connection ─────────────────────────────

  async resolveCapabilities(): Promise<ProviderCapabilities> {
    this.maybeFail('resolveCapabilities');
    this.log('resolveCapabilities');
    return {
      ...this.declaredCapabilities,
      ...(this.fidelityOverride ? { stockStatusFidelity: this.fidelityOverride } : {}),
    };
  }

  async testConnection(): Promise<TestConnectionResult> {
    this.maybeFail('testConnection');
    this.log('testConnection');
    return {
      reachable: true,
      authenticated: true,
      permissionsOk: true,
      mediaReachable: true,
      providerStoreId: 'fake-store-1',
      capabilities: { ...this.declaredCapabilities },
    };
  }

  // ── Contract: categories ────────────────────────────────────────────

  async ensureCategories(
    store: StoreWithSecrets,
    paths: CategoryPath[],
  ): Promise<Map<string, RemoteRef>> {
    void store;
    this.maybeFail('ensureCategories');
    const out = new Map<string, RemoteRef>();
    for (const path of paths) {
      const key = path.join(' / ');
      let ref = this.categories.get(key);
      if (!ref) {
        this.counters.category += 1;
        ref = { providerId: `fake-cat-${this.counters.category}` };
        this.categories.set(key, ref);
      }
      out.set(key, ref);
    }
    this.log('ensureCategories', { paths });
    return out;
  }

  async renameCategory(
    store: StoreWithSecrets,
    ref: RemoteRef,
    next: CategoryInput,
  ): Promise<PushResult> {
    void store;
    this.maybeFail('renameCategory');
    this.log('renameCategory', { ref, next });
    return { ok: true, ref };
  }

  async moveCategory(
    store: StoreWithSecrets,
    ref: RemoteRef,
    parent: RemoteRef | null,
  ): Promise<PushResult> {
    void store;
    this.maybeFail('moveCategory');
    this.log('moveCategory', { ref, parent });
    return { ok: true, ref };
  }

  // ── Contract: products / variants / media / publication ─────────────

  async readProductFields(
    store: StoreWithSecrets,
    ref: RemoteRef,
    fields: FieldKey[],
  ): Promise<Record<FieldKey, FieldSnapshot>> {
    void store;
    this.maybeFail('readProductFields');
    const record = this.products.get(ref.providerId);
    if (!record) {
      throw new ProviderError(
        `[fake] unknown product ${ref.providerId}`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        this.slug,
      );
    }
    const out: Record<FieldKey, FieldSnapshot> = {};
    for (const field of fields) {
      out[field] = snapshotField(record.fields[field]);
    }
    this.log('readProductFields', { ref, fields });
    return out;
  }

  /**
   * Baseline snapshots from an already-fetched body. The fake renders
   * Woo-shaped bodies (renderRemoteProduct), so the Woo snapshot mapper
   * applies directly.
   */
  snapshotsFromProductBody(
    body: NormalizedProduct,
    fields: FieldKey[],
  ): Record<FieldKey, FieldSnapshot> {
    return wooProductToSnapshots(body, fields);
  }

  async upsertProduct(
    store: StoreWithSecrets,
    input: NormalizedProduct,
    fields: FieldKey[],
  ): Promise<RemoteRef> {
    void store;
    this.maybeFail('upsertProduct');
    const sku = skuOf(input);
    const existingId = this.productsBySku.get(sku);
    if (existingId) {
      // Idempotent: same sku → same ref; only the listed fields are written.
      const record = this.products.get(existingId) as FakeRemoteProduct;
      for (const field of fields) {
        if (field in input) record.fields[field] = input[field];
      }
      this.log('upsertProduct', { sku, fields, created: false });
      return record.ref;
    }
    this.counters.product += 1;
    const ref = { providerId: `fake-prod-${this.counters.product}` };
    const initial: Record<string, unknown> = {};
    for (const field of fields) {
      if (field in input) initial[field] = input[field];
    }
    initial.sku = sku;
    this.products.set(ref.providerId, {
      ref,
      fields: initial,
      publication: 'draft',
      stockState: 'IN_STOCK',
      stockQuantity: null,
      manageStock: false,
      variants: new Map(),
    });
    this.productsBySku.set(sku, ref.providerId);
    this.log('upsertProduct', { sku, fields, created: true });
    return ref;
  }

  async upsertVariants(
    store: StoreWithSecrets,
    ref: RemoteRef,
    variants: NormalizedVariant[],
  ): Promise<Map<string, RemoteRef>> {
    void store;
    this.maybeFail('upsertVariants');
    const record = this.products.get(ref.providerId);
    if (!record) {
      throw new ProviderError(
        `[fake] unknown product ${ref.providerId}`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        this.slug,
      );
    }
    const out = new Map<string, RemoteRef>();
    for (const v of variants) {
      const data = v as Record<string, unknown>;
      const sku = skuOf(data);
      let slot = record.variants.get(sku);
      if (!slot) {
        this.counters.variant += 1;
        slot = {
          ref: { providerId: `fake-var-${this.counters.variant}` },
          data: {},
          stockState: 'IN_STOCK',
          stockQuantity: null,
          manageStock: false,
        };
        record.variants.set(sku, slot);
      }
      slot.data = { ...data };
      out.set(sku, slot.ref);
    }
    this.log('upsertVariants', {
      ref,
      skus: variants.map((v) => (v as Record<string, unknown>).sku),
    });
    return out;
  }

  async ensureMedia(
    store: StoreWithSecrets,
    items: NormalizedMedia[],
  ): Promise<Map<string, RemoteRef>> {
    void store;
    this.maybeFail('ensureMedia');
    const out = new Map<string, RemoteRef>();
    for (const item of items) {
      const entry = item as unknown as { src: string; hash: string };
      const byHash = this.mediaByHash.get(entry.hash);
      if (byHash) {
        // Reuse: no new upload, same remote id.
        this.mediaBySrc.set(entry.src, byHash);
        out.set(entry.src, byHash);
        continue;
      }
      this.counters.media += 1;
      const ref = { providerId: `fake-media-${this.counters.media}` };
      this.mediaByHash.set(entry.hash, ref);
      this.mediaBySrc.set(entry.src, ref);
      this.uploads.push({ src: entry.src, hash: entry.hash });
      out.set(entry.src, ref);
    }
    this.log('ensureMedia', { srcs: items.map((i) => (i as unknown as { src: string }).src) });
    return out;
  }

  async setPublication(
    store: StoreWithSecrets,
    ref: RemoteRef,
    state: 'published' | 'draft',
  ): Promise<PushResult> {
    void store;
    this.maybeFail('setPublication');
    const record = this.products.get(ref.providerId);
    if (!record) {
      throw new ProviderError(
        `[fake] unknown product ${ref.providerId}`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        this.slug,
      );
    }
    record.publication = state;
    this.log('setPublication', { ref, state });
    return { ok: true, ref };
  }

  async deleteProduct(
    store: StoreWithSecrets,
    ref: RemoteRef,
  ): Promise<PushResult> {
    void store;
    this.maybeFail('deleteProduct');
    const record = this.products.get(ref.providerId);
    if (!record) {
      throw new ProviderError(
        `[fake] unknown product ${ref.providerId}`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        this.slug,
      );
    }
    const sku = record.fields.sku;
    this.products.delete(ref.providerId);
    if (typeof sku === 'string') this.productsBySku.delete(sku);
    this.log('deleteProduct', { ref });
    return { ok: true };
  }

  // ── Contract: stock (P13 projection: status + exact/capped qty) ─────

  async readStockState(
    store: StoreWithSecrets,
    ref: RemoteRef,
  ): Promise<StockState> {
    void store;
    this.maybeFail('readStockState');
    const record = this.products.get(ref.providerId);
    if (!record) {
      throw new ProviderError(
        `[fake] unknown product ${ref.providerId}`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        this.slug,
      );
    }
    this.log('readStockState', { ref });
    return record.stockState;
  }

  /**
   * Woo untick+status model (Boss-approved fix, 2026-11-26). The 4th arg is
   * the wire `manage_stock` the provider sends with the status write.
   * Default `false` — the Woo provider's untick+status shape: management is
   * disarmed, the written status sticks, the quantity is cleared.
   * `true` — the legacy status-only write, which leaves management armed:
   * WooCommerce re-derives the status from the quantity on save
   * (WC_Product::validate_props, default notify threshold 0, backorders
   * off), so a managed-0 record keeps OUT_OF_STOCK no matter what status
   * was written, and a managed record with qty > 0 keeps IN_STOCK. The
   * quantity is never wiped by a status write.
   */
  async publishStockState(
    store: StoreWithSecrets,
    ref: RemoteRef,
    state: StockState,
    manageStock = false,
  ): Promise<PushResult> {
    void store;
    this.maybeFail('publishStockState');
    const record = this.products.get(ref.providerId);
    if (!record) {
      throw new ProviderError(
        `[fake] unknown product ${ref.providerId}`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        this.slug,
      );
    }
    // Above-band path: the logged detail carries { ref, state } and MUST
    // never carry a quantity (asserted by the P13 matrix suite). The disarm
    // itself is asserted on the record (manageStock === false).
    if (manageStock === true) {
      // Status-only write on an armed record: Woo re-derives the status.
      record.manageStock = true;
      record.stockState = (record.stockQuantity ?? 0) > 0 ? 'IN_STOCK' : 'OUT_OF_STOCK';
    } else {
      // Untick+status: disarm management, the written status sticks.
      record.manageStock = false;
      record.stockQuantity = null;
      record.stockState = state;
    }
    this.log('publishStockState', { ref, state });
    return { ok: true, ref };
  }

  /**
   * P13 exact/capped quantity push. In `quantized-capped` override mode the
   * fake enforces the cap itself (writes min(qty, cap)) so the suite
   * observes the same quantized semantics as Shopify without HTTP.
   */
  async publishStockQuantity(
    store: StoreWithSecrets,
    ref: RemoteRef,
    qty: number,
  ): Promise<PushResult> {
    void store;
    this.maybeFail('publishStockQuantity');
    const record = this.products.get(ref.providerId);
    if (!record) {
      throw new ProviderError(
        `[fake] unknown product ${ref.providerId}`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        this.slug,
      );
    }
    const n = Math.max(0, Math.floor(qty));
    const effective =
      this.fidelityOverride === 'quantized-capped' ? Math.min(n, this.capQty) : n;
    record.stockQuantity = effective;
    record.stockState = effective > 0 ? 'IN_STOCK' : 'OUT_OF_STOCK';
    // A quantity push arms management (as the real Woo triple does) — the
    // zero-band push is what later traps a status-only flip.
    record.manageStock = true;
    this.log('publishStockQuantity', { ref, qty: effective });
    return { ok: true, ref };
  }

  async publishVariantStockQuantity(
    store: StoreWithSecrets,
    parentRef: RemoteRef,
    variantRef: RemoteRef,
    qty: number,
  ): Promise<PushResult> {
    void store;
    this.maybeFail('publishVariantStockQuantity');
    const slot = this.findVariantSlot(parentRef, variantRef);
    const n = Math.max(0, Math.floor(qty));
    const effective =
      this.fidelityOverride === 'quantized-capped' ? Math.min(n, this.capQty) : n;
    slot.stockQuantity = effective;
    slot.stockState = effective > 0 ? 'IN_STOCK' : 'OUT_OF_STOCK';
    slot.manageStock = true;
    this.log('publishVariantStockQuantity', { parentRef, variantRef, qty: effective });
    return { ok: true, ref: variantRef };
  }

  async readStockQuantity(
    store: StoreWithSecrets,
    ref: RemoteRef,
  ): Promise<number | null> {
    void store;
    this.maybeFail('readStockQuantity');
    const record = this.products.get(ref.providerId);
    if (!record) {
      throw new ProviderError(
        `[fake] unknown product ${ref.providerId}`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        this.slug,
      );
    }
    this.log('readStockQuantity', { ref });
    return record.stockQuantity;
  }

  async readVariantStockQuantity(
    store: StoreWithSecrets,
    parentRef: RemoteRef,
    variantRef: RemoteRef,
  ): Promise<number | null> {
    void store;
    this.maybeFail('readVariantStockQuantity');
    const slot = this.findVariantSlot(parentRef, variantRef);
    this.log('readVariantStockQuantity', { parentRef, variantRef });
    return slot.stockQuantity;
  }

  async readVariantStockState(
    store: StoreWithSecrets,
    parentRef: RemoteRef,
    variantRef: RemoteRef,
  ): Promise<StockState> {
    void store;
    this.maybeFail('readVariantStockState');
    const slot = this.findVariantSlot(parentRef, variantRef);
    this.log('readVariantStockState', { parentRef, variantRef });
    return slot.stockState;
  }

  async publishVariantStockState(
    store: StoreWithSecrets,
    parentRef: RemoteRef,
    variantRef: RemoteRef,
    state: StockState,
    manageStock = false,
  ): Promise<PushResult> {
    void store;
    this.maybeFail('publishVariantStockState');
    const slot = this.findVariantSlot(parentRef, variantRef);
    // Above-band path: { parentRef, variantRef, state } MUST never carry a
    // quantity (P13 matrix suite). Same Woo derivation as publishStockState:
    // `manageStock: true` leaves management armed and the status is
    // re-derived from the quantity; default (false) disarms and the written
    // status sticks.
    if (manageStock === true) {
      slot.manageStock = true;
      slot.stockState = (slot.stockQuantity ?? 0) > 0 ? 'IN_STOCK' : 'OUT_OF_STOCK';
    } else {
      slot.manageStock = false;
      slot.stockQuantity = null;
      slot.stockState = state;
    }
    this.log('publishVariantStockState', { parentRef, variantRef, state });
    return { ok: true, ref: variantRef };
  }

  private findVariantSlot(
    parentRef: RemoteRef,
    variantRef: RemoteRef,
  ): { ref: RemoteRef; data: Record<string, unknown>; stockState: StockState; stockQuantity: number | null; manageStock: boolean } {
    const record = this.products.get(parentRef.providerId);
    for (const slot of record?.variants.values() ?? []) {
      if (slot.ref.providerId === variantRef.providerId) return slot;
    }
    throw new ProviderError(
      `[fake] unknown variant ${variantRef.providerId} of ${parentRef.providerId}`,
      ProviderErrorCategory.REMOTE_NOT_FOUND,
      this.slug,
    );
  }

  // ── Contract: orders ────────────────────────────────────────────────

  /**
   * Product import (§6.2): in-memory list over seeded products, rendered
   * in Woo raw-body shape (id/name/slug/sku/type/status/prices/stock/
   * images/categories/attributes/variations ids). `page` is 1-based (P2
   * fixture contract); `total` is always reported (the fake knows its
   * size, like Woo's X-WP-Total). Products without a date_modified are
   * included by a modifiedAfter filter (the fake cannot prove them old).
   */
  async listProducts(
    store: StoreWithSecrets,
    opts: ListProductsOpts,
  ): Promise<ListProductsResult> {
    void store;
    this.maybeFail('listProducts');
    const all = [...this.products.values()]
      .map((p) => this.renderRemoteProduct(p))
      .filter((p) => {
        if (opts.include && opts.include.length > 0) {
          return opts.include.includes(String(p.id));
        }
        return true;
      })
      .filter((p) => {
        if (opts.status && opts.status.length > 0) {
          return opts.status.includes(String(p.status));
        }
        return true;
      })
      .filter((p) => {
        if (!opts.modifiedAfter) return true;
        const modified = (p as Record<string, unknown>).date_modified;
        if (typeof modified !== 'string' || !modified) return true;
        return new Date(modified).getTime() > opts.modifiedAfter.getTime();
      })
      .filter((p) => {
        if (!opts.search?.trim()) return true;
        const q = opts.search.trim().toLowerCase();
        const hay = `${String((p as Record<string, unknown>).name ?? '')} ${String((p as Record<string, unknown>).sku ?? '')}`.toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const page = Math.max(1, opts.page);
    const pageSize = Math.max(1, opts.pageSize);
    const start = (page - 1) * pageSize;
    const slice = all.slice(start, start + pageSize);
    this.log('listProducts', {
      page,
      pageSize,
      status: opts.status,
      include: opts.include,
      returned: slice.length,
      total: all.length,
    });
    return {
      products: slice.map((p) => ({ ...(p as Record<string, unknown>) })),
      hasMore: start + pageSize < all.length,
      total: all.length,
    };
  }

  async listVariations(
    store: StoreWithSecrets,
    ref: RemoteRef,
    opts: { page: number; pageSize: number; cursor?: string },
  ): Promise<{ variations: NormalizedVariant[]; hasMore: boolean; nextCursor?: string }> {
    void store;
    void opts.cursor;
    this.maybeFail('listVariations');
    const product = this.products.get(ref.providerId);
    if (!product) {
      throw new ProviderError(
        `[fake] unknown product ${ref.providerId}`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        this.slug,
      );
    }
    // Rendered as Woo variation rows (the import normalizer reads the Woo
    // shape: regular_price/sale_price, manage_stock/stock_quantity,
    // attributes as [{name, option}]). FixtureVariantInput carries the
    // short form (price/salePrice/attributes record) — mapped here.
    const all = [...product.variants.values()].map((v) => {
      const d = v.data as Record<string, unknown>;
      const attrs = d['attributes'];
      const attrList = Array.isArray(attrs)
        ? attrs
        : attrs && typeof attrs === 'object'
          ? Object.entries(attrs as Record<string, string>).map(([name, option]) => ({ name, option }))
          : [];
      return {
        id: v.ref.providerId,
        sku: d['sku'] ?? '',
        regular_price:
          d['regular_price'] ?? (d['price'] !== undefined ? String(d['price']) : ''),
        sale_price:
          d['sale_price'] ?? (d['salePrice'] !== undefined ? String(d['salePrice']) : ''),
        manage_stock: d['manage_stock'] ?? true,
        stock_quantity: d['stock_quantity'] ?? 0,
        stock_status: d['stock_status'] ?? 'instock',
        status: d['status'] ?? 'publish',
        attributes: attrList,
        image: d['image'] ?? null,
      };
    });
    const page = Math.max(1, opts.page);
    const pageSize = Math.max(1, opts.pageSize);
    const start = (page - 1) * pageSize;
    const slice = all.slice(start, start + pageSize);
    this.log('listVariations', { ref, page, pageSize, returned: slice.length });
    return {
      variations: slice.map((v) => ({ ...(v as Record<string, unknown>) })),
      hasMore: start + pageSize < all.length,
    };
  }

  async fetchProduct(
    store: StoreWithSecrets,
    ref: RemoteRef,
  ): Promise<NormalizedProduct> {
    void store;
    this.maybeFail('fetchProduct');
    const product = this.products.get(ref.providerId);
    if (!product) {
      throw new ProviderError(
        `[fake] unknown product ${ref.providerId}`,
        ProviderErrorCategory.REMOTE_NOT_FOUND,
        this.slug,
      );
    }
    this.log('fetchProduct', { ref });
    return { ...(this.renderRemoteProduct(product) as Record<string, unknown>) };
  }

  /** Test seam: remove a seeded product (remote-delete detection). */
  directDelete(providerId: string): void {
    const record = this.products.get(providerId);
    if (record) {
      const sku = record.fields['sku'];
      if (typeof sku === 'string') this.productsBySku.delete(sku);
    }
    this.products.delete(providerId);
  }

  /** Render one seeded product as a Woo raw product body. */
  private renderRemoteProduct(p: FakeRemoteProduct): NormalizedProduct {
    const f = p.fields as Record<string, unknown>;
    const variationIds = [...p.variants.values()].map((v) => v.ref.providerId);
    const stockQuantity =
      typeof f['stock_quantity'] === 'number'
        ? (f['stock_quantity'] as number)
        : (p.stockQuantity ?? 0);
    return {
      id: p.ref.providerId,
      name: f['name'] ?? '',
      slug: f['slug'] ?? `product-${p.ref.providerId}`,
      sku: f['sku'] ?? '',
      type: variationIds.length > 0 ? 'variable' : ((f['type'] as string) ?? 'simple'),
      status: p.publication === 'published' ? 'publish' : 'draft',
      regular_price: f['regular_price'] ?? (f['price'] !== undefined ? String(f['price']) : ''),
      sale_price: f['sale_price'] ?? (f['salePrice'] !== undefined ? String(f['salePrice']) : ''),
      description: f['description'] ?? f['fullDescription'] ?? '',
      short_description: f['short_description'] ?? f['shortDescription'] ?? '',
      categories: f['categories'] ?? [],
      tags: f['tags'] ?? [],
      images: f['images'] ?? [],
      attributes: f['attributes'] ?? [],
      variations: variationIds,
      stock_quantity: stockQuantity,
      stock_status: p.stockState === 'IN_STOCK' ? 'instock' : 'outofstock',
      manage_stock: f['manage_stock'] ?? true,
      weight: f['weight'] ?? '',
      dimensions: f['dimensions'] ?? { length: '', width: '', height: '' },
      permalink: f['permalink'] ?? `https://fake.test/product/${p.ref.providerId}`,
      date_created: f['date_created'] ?? null,
      date_modified: f['date_modified'] ?? f['date_created'] ?? null,
    };
  }

  async fetchOrders(
    store: StoreWithSecrets,
    opts: { since: Date; until: Date; status?: string[]; page: number; pageSize: number },
  ): Promise<{ orders: NormalizedOrder[]; hasMore: boolean }> {
    void store;
    this.maybeFail('fetchOrders');
    const sinceMs = opts.since.getTime();
    const untilMs = opts.until.getTime();
    const filtered = this.orders
      .filter((o) => {
        const created = new Date(
          (o as unknown as { createdAt: string }).createdAt,
        ).getTime();
        // Window is inclusive on both edges (P2 fixture contract).
        if (Number.isNaN(created) || created < sinceMs || created > untilMs) return false;
        if (opts.status && opts.status.length > 0) {
          return opts.status.includes((o as unknown as { status: string }).status);
        }
        return true;
      })
      .sort(
        (a, b) =>
          new Date((a as unknown as { createdAt: string }).createdAt).getTime() -
          new Date((b as unknown as { createdAt: string }).createdAt).getTime(),
      );
    // `page` is 1-based (P2 fixture contract).
    const start = (Math.max(1, opts.page) - 1) * opts.pageSize;
    const slice = filtered.slice(start, start + opts.pageSize);
    this.log('fetchOrders', {
      since: opts.since.toISOString(),
      until: opts.until.toISOString(),
      status: opts.status,
      page: opts.page,
      pageSize: opts.pageSize,
      returned: slice.length,
    });
    return { orders: slice.map((o) => ({ ...o })), hasMore: start + opts.pageSize < filtered.length };
  }

  async pushOrderStatus(
    store: StoreWithSecrets,
    ref: RemoteRef,
    target: 'cancelled' | 'completed' | 'on-hold',
  ): Promise<PushResult> {
    void store;
    this.maybeFail('pushOrderStatus');
    this.log('pushOrderStatus', { ref, target });
    if (!this.declaredCapabilities.orderStatusUpdateTargets.includes(target)) {
      return { ok: false, skipped: true, reason: `unsupported-target:${target}` };
    }
    // P7: a real push lands remotely — the read-back vector observes it.
    this.remoteOrderStatuses.set(ref.providerId, target);
    return { ok: true, ref };
  }

  /** Dual-number write-back: records the EcoMate number per remote order. */
  readonly remoteOrderNumbers = new Map<string, string>();

  async writeOrderNumber(
    store: StoreWithSecrets,
    ref: RemoteRef,
    ecomateOrderNumber: string,
    ecoStatus?: string,
  ): Promise<PushResult> {
    void store;
    this.maybeFail('writeOrderNumber');
    this.log('writeOrderNumber', { ref, ecomateOrderNumber, ecoStatus });
    if (this.remoteOrderNumbers.get(ref.providerId) === ecomateOrderNumber) {
      return { ok: true, ref, skipped: true, reason: 'ALREADY_WRITTEN' };
    }
    this.remoteOrderNumbers.set(ref.providerId, ecomateOrderNumber);
    return { ok: true, ref };
  }

  /** P7 read-back: returns the last pushed/seeded remote status ('' = unknown). */
  async readOrderStatus(
    store: StoreWithSecrets,
    ref: RemoteRef,
  ): Promise<{ status: string }> {
    void store;
    this.maybeFail('readOrderStatus');
    this.log('readOrderStatus', { ref });
    return { status: this.remoteOrderStatuses.get(ref.providerId) ?? '' };
  }

  // ── Contract: webhooks (custom-bridge HMAC scheme) ───────────────────

  async ensureWebhooks(
    store: StoreWithSecrets,
    callbackBaseUrl: string,
  ): Promise<WebhookRegistrationResult> {
    void store;
    this.maybeFail('ensureWebhooks');
    this.log('ensureWebhooks', { callbackBaseUrl });
    return {
      ok: true,
      topics: ['order.created', 'order.updated', 'product.updated'],
    };
  }

  verifyWebhook(
    store: StoreWithSecrets,
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer,
  ): WebhookVerification {
    this.maybeFail('verifyWebhook');
    const secret =
      String(store.secrets?.webhookSecret ?? this.webhookSecret ?? '');
    if (!secret) return { valid: false, reason: 'no-secret-configured' };
    const signature = getHeader(headers, 'X-EcoMate-Signature');
    const deliveryId = getHeader(headers, 'X-EcoMate-Delivery-Id');
    const timestamp = getHeader(headers, 'X-EcoMate-Timestamp');
    if (!signature) return { valid: false, reason: 'missing-signature' };
    if (!deliveryId) return { valid: false, reason: 'missing-delivery-id' };
    if (!isTimestampFresh(timestamp)) {
      return { valid: false, reason: 'stale-timestamp' };
    }
    const expected = signCustomDelivery(secret, deliveryId, timestamp as string, rawBody);
    if (!safeEqualString(signature, expected)) {
      return { valid: false, reason: 'bad-signature' };
    }
    this.log('verifyWebhook', { deliveryId });
    return { valid: true, deliveryId, topic: getHeader(headers, 'X-EcoMate-Topic') };
  }
}
