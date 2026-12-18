/**
 * Store order ingest worker — central-commerce P6 (§8.5, BR-11/BR-12/BR-13/
 * BR-16/BR-17).
 *
 * Both funnels (webhook fast path, hourly reconcile safety net) resolve to
 * the SAME job identity (`store:{storeId}:order:{externalId}`) so the two
 * paths cannot double-work (BR-11/BR-12). Identity is DB-enforced:
 * `StoreOrderMapping @@unique([storeId, externalOrderId])` +
 * `Order.idempotencyKey @unique`.
 *
 * Ingest worker steps (§8.5): (1) mapping lookup → metadata refresh only
 * (the external status is mirrored on the mapping; the EcoMate order's
 * status is NEVER applied from the store side — EcoMate is the source of
 * truth, Boss decision 2026-11-24; the old reconcileStatus application
 * was removed, not flagged off); (2) normalizeOrder();
 * (3) SKU resolution via StoreSkuMapping → variant SKU → product SKU →
 * product-less + UNMATCHED_SKU issue + one-click map action; (4) external
 * status → internal status via StoreOrderStatusMap (seeded from the
 * store-effective STORE_STATUS_MAP) — creation only; (5) ordersService.create(dto, buyerIp,
 * undefined, buyerUserAgent, internal) — buyerIp/userAgent from the
 * Shopify payload (browser_ip/client_details) so ipAddress is stored
 * and the BLOCKED_IP flag can fire; undefined when the store sent none; (6) mapping + provenance + ingestFlags
 * + SyncRunItem; (7) ingest-time Hold push (best-effort, never fails the
 * ingest): a newly ingested Confirmed order is put on hold remotely.
 *
 * BR-13 absolute: no blockedPolicy / reject switch exists anywhere in this
 * file — blocking is evaluated read-only inside create() for flagging only.
 * BR-16: allowStockShortfall — shortfalls flagged, never thrown. BR-17
 * (as amended by the Boss 2026-11-24 direction): after ingest, NOTHING
 * about the order is mutable from the store side — status flows EcoMate →
 * store only (push service); the store side may only refresh the mapping's
 * external-status mirror (lastExternalStatus) and note ignored deltas.
 */
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../../prisma/prisma.service';
import { OrdersService } from '../../orders/orders.service';
import { SyncRunService } from '../sync/sync-run.service';
import { ProviderRegistryService } from '../providers/provider-registry.service';
import { StoresService } from '../stores.service';
import { STATUS_MAP } from '../../import/order-import.service';
import { normalizePhone } from '../../common/utils/phone-utils';
import { StoreOrderPushService } from './store-order-push.service';
import {
  normalizeOrder,
  buildStoreOrderIdentity,
  type NormalizedIngestOrder,
} from './normalize-order';
import {
  isOrderDeleteTopic,
  shouldImportWooEvent,
} from './webhook-status-gate';
import { attributionIdentifierKeys } from './external-attribution';
import { DATABASE_SERVICE } from '../../database/database.module';
import type { DatabaseService } from '../../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../../database/flags';
import {
  StoresOrderSyncDrizzleRepository,
  storesOrderIngest,
} from './stores-order-sync-drizzle.repository';

export type IngestTrigger = 'WEBHOOK' | 'RECONCILE' | 'MANUAL';

/**
 * Per-call ingest options. `topic` + `provider` drive the G-15 status
 * gate (create-vs-update matters for missed creation; the gate is
 * Woo-only); `skuContext` carries a shared J-10 batch resolution.
 * All three are optional — callers that omit them get today's behavior
 * (gate fails open to import; SKUs resolve per item).
 *
 * `bypassStatusGate` is the RECONCILE-ONLY carve-out (coordinator
 * decision, fix-round-1): reconcile exists to recover missed real orders,
 * so a `completed` order missed during a webhook outage must NOT be
 * skipped as unimportable. ONLY `StoreOrderReconcileService` sets it;
 * webhook intake/ingest (and the ingest processor) never set it and keep
 * the gate. It bypasses ONLY the G-15 status gate — the P13 zero-stock
 * reject, idempotency, and the existing-order metadata refresh are
 * untouched.
 */
export interface IngestOptions {
  type: IngestTrigger;
  runId?: string;
  actor?: string;
  /** Webhook topic, e.g. `order.created`. Absent for reconcile/manual. */
  topic?: string;
  /** Provider slug (`woocommerce` | `shopify` | `custom`). */
  provider?: string;
  /** Shared J-10 batch SKU context (one reconcile page / burst). */
  skuContext?: SkuResolutionContext;
  /** Reconcile-only: skip the G-15 status gate (recover missed orders). */
  bypassStatusGate?: boolean;
}

export interface IngestResult {
  orderId: string;
  created: boolean;
  status: string;
  /** True when this call changed the order status (create or transition). */
  statusChanged: boolean;
  /** True when the G-15 status gate skipped a never-seen order (no order exists; `orderId` is ''). */
  skipped?: boolean;
  /** Gate reason when `skipped` (e.g. `trash-status=cancelled`). */
  skipReason?: string;
  /**
   * EcoMate order number (Order.displayId) for dual-number tracking
   * (Boss 2026-12-15) — present on create + existing-order results so
   * synchronous callers/acks can hand it back to the platform.
   */
  ecomateOrderNumber?: string;
}

/** One pre-resolved SKU → local ids (J-10 batch context). */
export interface SkuResolution {
  productId?: string;
  variantId?: string;
  resolved: boolean;
}

/**
 * Shared batch SKU maps for a burst of orders (J-10): built once per
 * reconcile page (or burst) by `buildSkuResolutionContext`, passed into
 * each per-order `ingest()` via `IngestOptions.skuContext`. A SKU present
 * in the map is authoritative for the burst (including `resolved: false`
 * — the batch queries already proved no match exists); a SKU absent from
 * the map falls back to the per-SKU DB path, so behavior is identical
 * for out-of-batch SKUs. Staleness window: a mapping created mid-page
 * is picked up by the next page/run, never the current one.
 */
export interface SkuResolutionContext {
  resolutions: Map<string, SkuResolution>;
}

/**
 * P13 ZERO-STOCK REJECT — OPERATOR-DIRECTED DEVIATION from BR-13/BR-16.
 *
 * The plan's BR-13 ("never reject an external order") and BR-16
 * ("shortfall-flag, never discard") are EXPLICITLY SUPERSEDED for one
 * narrow case by operator direction (see
 * docs/central-commerce/P13-ERP-STOCK-PROJECTION.md, "Deviation note"):
 * when the ERP authoritative stock is ZERO (<= 0) for an ordered item, the
 * external order is REJECTED — not created — with this explicit reason code
 * plus a `ZERO_STOCK_REJECT` issue row. Rationale: ERP is the stock truth
 * and there is nothing to sell; creating the order would manufacture a
 * certain shortfall.
 *
 * Scope is deliberately narrow:
 * - per-ITEM: only items whose ERP stock is zero trigger the reject;
 * - insufficient-but-NONZERO stock keeps the BR-16 shortfall-flag behavior
 *   (flagged, never rejected) — untouched in `OrdersService.create()`;
 * - product-less (unmatched-SKU) items cannot resolve ERP stock and are
 *   never reject triggers — they keep the UNMATCHED_SKU path;
 * - native storefront/admin validation is UNCHANGED (still throws via
 *   `assertManagedAvailability` as before).
 */
export const ZERO_STOCK_REJECT = 'ZERO_STOCK_REJECT';

/**
 * Store-layer status overrides (Boss decision 2026-11-23, Woo-only): a Woo
 * refund/return is a CANCEL, never a Return. The CSV importer's STATUS_MAP
 * keeps `refunded → Returned` for CSV rows — that constant is SHARED with
 * the CSV importer and must NOT change — so the store layer overrides it
 * here. `returned` (literal string, custom-status Woo installs) is unmapped
 * in STATUS_MAP and maps here too.
 *
 * Plus Boss decision 2026-11-25 (Woo-only): Woo `processing` lands
 * Pending — new orders arrive Pending and are confirmed by hand. The
 * shared STATUS_MAP keeps `processing → Confirmed` for the CSV importer
 * (frozen by Boss 2026-11-23), so that override lives here and is scoped
 * to Woo in resolveStatusName/ensureStatusMaps — the bridge also emits
 * `processing` and its landing rule was never decided.
 *
 * Consulted by resolveStatusName BEFORE the STATUS_MAP fallback, and the
 * seed source for ensureStatusMaps — so a seeded row can never re-introduce
 * the old mapping. Per-store DB rows still win (operator edits).
 */
export const STORE_STATUS_OVERRIDES: Record<string, string> = {
  refunded: 'Cancelled',
  returned: 'Cancelled',
  // Boss decision 2026-11-25 (Shopify): a store-reported `paid` order lands
  // Pending EXPLICITLY. Previously it landed Pending only because no map
  // row existed (unmapped → default) — a future operator seeding a `paid`
  // row would have silently changed the landing. Woo never emits `paid`,
  // so this is behaviour-neutral there.
  paid: 'Pending',
  // Boss decision 2026-11-25 (Woo-only): a fresh Woo `processing` order
  // lands Pending — new orders arrive Pending and are confirmed by hand.
  // The shared STATUS_MAP keeps `processing → Confirmed` for the CSV
  // importer (frozen by Boss 2026-11-23), so the override lives here and
  // is scoped to Woo in resolveStatusName/ensureStatusMaps below — the
  // bridge also emits `processing` and its landing rule was never decided.
  processing: 'Pending',
};

/** Effective external→internal map for store ingest: STATUS_MAP + overrides. */
export const STORE_STATUS_MAP: Record<string, string> = {
  ...STATUS_MAP,
  ...STORE_STATUS_OVERRIDES,
};

/** ERP authoritative stock for one ordered item (null = unresolvable). */
export interface ErpStockLevel {
  qty: number;
  mode: string | null;
}

/**
 * True when a provider slug (`woocommerce` / `shopify` / `custom`, from
 * the ingest trigger) or a StoreKind (`WOOCOMMERCE` / `SHOPIFY` / `CUSTOM`)
 * is WooCommerce. Unknown/absent means Woo — the historical behaviour
 * (the only live provider is Woo, and the store overrides were applied
 * unscoped before this fix); callers that know the provider pass it
 * explicitly so production never relies on the default.
 */
function isWooProvider(provider?: string | null): boolean {
  if (!provider) return true;
  return String(provider).toLowerCase() === 'woocommerce';
}

/** True when a canonical billing address carries any displayable field. */
function hasBillingAddressContent(
  addr?: Record<string, unknown> | null,
): boolean {
  if (!addr) return false;
  return ['address', 'city', 'state', 'postcode', 'country'].some(
    (k) => typeof addr[k] === 'string' && (addr[k] as string).trim() !== '',
  );
}

@Injectable()
export class StoreOrderIngestService {
  private readonly logger = new Logger(StoreOrderIngestService.name);

  constructor(
    private readonly prisma: PrismaService,
    // Lazily resolved: StoresModule cannot statically import OrdersModule
    // (Stock/Inventory → Stores cycle). Injected directly in tests; in
    // production resolved from the container via ModuleRef on first use.
    @Optional() private readonly ordersServiceOrNull: OrdersService | null,
    private readonly runs: SyncRunService,
    private readonly registry: ProviderRegistryService,
    private readonly stores: StoresService,
    @Optional() private readonly moduleRef?: ModuleRef,
    // Ingest-time Hold push (Boss decision 2026-11-24) — trailing
    // @Optional so specs constructing the service positionally (5 args)
    // keep working; without it, no hold push is attempted (log-only).
    // Production always wires it via StoresModule. One-directional
    // (ingest → push); the push service never injects ingest, so no
    // DI cycle.
    @Optional() private readonly push?: StoreOrderPushService,
    // Packet31-C ('stores.order-ingest', flag OFF, requires
    // orders.create): ingest legs dual-path; orders.create
    // composed via OrdersService.create selection, provider/
    // queue calls outside any tx. Trailing @Optional so
    // positional spec constructions keep working.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleRepo = database
      ? new StoresOrderSyncDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleRepo?: StoresOrderSyncDrizzleRepository;

  private drizzle() {
    return storesOrderIngest(this.flags, this.drizzleRepo);
  }

  private ordersSvc(): OrdersService {
    if (this.ordersServiceOrNull) return this.ordersServiceOrNull;
    if (!this.moduleRef) {
      throw new Error(
        'OrdersService unavailable (no direct instance, no ModuleRef)',
      );
    }
    return this.moduleRef.get(OrdersService, { strict: false });
  }

  /**
   * Seed per-store status rows from the store-effective STORE_STATUS_MAP
   * (STATUS_MAP + the Woo refund/return → Cancelled overrides, §8.5 step 4).
   * Existing rows are never overwritten — operator edits win.
   *
   * Woo-only `processing → Pending` (Boss 2026-11-25): non-Woo stores seed
   * `processing → Confirmed` from STATUS_MAP, because their landing rule
   * was never decided. Rows already seeded with the old value are repaired
   * by the data migration `20261125160000_woo_processing_pending_repair`,
   * not here (this method never overwrites).
   */
  async ensureStatusMaps(storeId: string): Promise<number> {
    const drizzle = this.drizzle();
    if (drizzle) {
      const state = await drizzle.repository
        .statusMapState(drizzle.tenantId, storeId)
        .catch(() => null);
      const isWoo = isWooProvider(state?.kind);
      const existing = new Set(state?.existing ?? []);
      const missing = Object.entries(STORE_STATUS_MAP)
        .filter(([externalStatus]) => !existing.has(externalStatus))
        .map(([externalStatus, internalStatusName]) => ({
          externalStatus,
          internalStatusName:
            externalStatus === 'processing' && !isWoo
              ? 'Confirmed'
              : internalStatusName,
        }));
      return drizzle.repository.seedStatusMaps(
        drizzle.tenantId,
        storeId,
        missing,
      );
    }
    const store = await Promise.resolve(
      this.prisma.store.findUnique({
        where: { id: storeId },
        select: { kind: true },
      }),
    ).catch(() => null);
    const isWoo = isWooProvider((store as any)?.kind);
    let seeded = 0;
    for (const [externalStatus, internalStatusName] of Object.entries(
      STORE_STATUS_MAP,
    )) {
      const existing = await this.prisma.storeOrderStatusMap.findUnique({
        where: { storeId_externalStatus: { storeId, externalStatus } },
      });
      if (existing) continue;
      // Non-Woo stores keep the shared STATUS_MAP value for `processing`
      // (Confirmed); every other entry seeds from the store-effective map.
      const seedName =
        externalStatus === 'processing' && !isWoo
          ? 'Confirmed'
          : internalStatusName;
      await this.prisma.storeOrderStatusMap.create({
        data: { storeId, externalStatus, internalStatusName: seedName },
      });
      seeded += 1;
    }
    return seeded;
  }

  /**
   * External status → internal OrderStatus name (store map, then seed fallback).
   * `provider` is the ingest trigger's provider slug (or a StoreKind);
   * absent means "unknown" and keeps the historical Woo behaviour.
   */
  async resolveStatusName(
    storeId: string,
    externalStatus: string,
    provider?: string,
  ): Promise<string | null> {
    const drizzle = this.drizzle();
    const mapped = drizzle
      ? await drizzle.repository.statusMapName(
          drizzle.tenantId,
          storeId,
          externalStatus,
        )
      : (
          await this.prisma.storeOrderStatusMap.findUnique({
            where: { storeId_externalStatus: { storeId, externalStatus } },
          })
        )?.internalStatusName;
    if (mapped) return mapped;
    const lower = (externalStatus ?? '').toLowerCase();
    // Woo-only `processing → Pending` (Boss 2026-11-25): the bridge also
    // emits `processing` for fresh orders, but its landing rule was never
    // decided — it keeps the shared STATUS_MAP value (Confirmed).
    if (lower === 'processing' && !isWooProvider(provider)) {
      return STATUS_MAP[lower] ?? null;
    }
    if (STORE_STATUS_MAP[lower]) return STORE_STATUS_MAP[lower];
    return null;
  }

  /**
   * Resolve one normalized item to local ids. Precedence: StoreSkuMapping →
   * ProductVariant.sku (unique) → Product.sku (first match). Unresolved →
   * product-less (nulls) — the caller raises UNMATCHED_SKU.
   *
   * J-10: when a batch context is supplied and contains the SKU, the
   * pre-resolved answer is returned with zero queries; a SKU absent from
   * the context falls back to the per-SKU DB path below (identical
   * behavior for out-of-batch SKUs).
   */
  async resolveSku(
    storeId: string,
    sku: string,
    ctx?: SkuResolutionContext,
  ): Promise<{ productId?: string; variantId?: string; resolved: boolean }> {
    if (!sku) return { resolved: false };
    const batched = ctx?.resolutions.get(sku);
    if (batched) return batched;
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.resolveSku(drizzle.tenantId, storeId, sku);
    }
    const mapped = await this.prisma.storeSkuMapping.findUnique({
      where: { storeId_sku: { storeId, sku } },
    });
    if (mapped && (mapped.productId || mapped.variantId)) {
      return {
        productId: mapped.productId ?? undefined,
        variantId: mapped.variantId ?? undefined,
        resolved: true,
      };
    }
    // SaaS: ProductVariant.sku is NOT unique in the tenant schema (only
    // @@index([tenantId, productId])) — findUnique would throw a Prisma
    // validation error, so this is findFirst (first match wins; the
    // explicit StoreSkuMapping above is the deterministic path).
    const variant = await this.prisma.productVariant.findFirst({
      where: { sku },
      select: { id: true, productId: true },
    });
    if (variant) {
      return {
        productId: variant.productId,
        variantId: variant.id,
        resolved: true,
      };
    }
    const product = await this.prisma.product.findFirst({
      where: { sku },
      select: { id: true },
    });
    if (product) return { productId: product.id, resolved: true };
    return { resolved: false };
  }

  /**
   * J-10 batch SKU resolution: resolve MANY SKUs with exactly 3 batched
   * queries (StoreSkuMapping → ProductVariant → Product, same precedence
   * as `resolveSku`) instead of up to 3 queries per SKU. A 50-order page
   * with 2 items each drops from ≤300 lookups to 3. First-match
   * semantics match `findFirst` (first row per SKU in returned order —
   * the same order `findFirst` sees, so no behavior change).
   */
  async buildSkuResolutionContext(
    storeId: string,
    skus: string[],
  ): Promise<SkuResolutionContext> {
    const resolutions = new Map<string, SkuResolution>();
    const unique = [...new Set((skus ?? []).filter(Boolean))];
    if (unique.length === 0) return { resolutions };
    const drizzle = this.drizzle();
    if (drizzle) {
      return {
        resolutions: await drizzle.repository.skuBatch(
          drizzle.tenantId,
          storeId,
          unique,
        ),
      };
    }
    const mappings = (await this.prisma.storeSkuMapping.findMany({
      where: { storeId, sku: { in: unique } },
    })) as any[];
    const mappingBySku = new Map<string, any>();
    for (const m of mappings)
      if (!mappingBySku.has(m.sku)) mappingBySku.set(m.sku, m);
    const variants = (await this.prisma.productVariant.findMany({
      where: { sku: { in: unique } },
      select: { id: true, productId: true, sku: true },
    })) as any[];
    const variantBySku = new Map<string, any>();
    for (const v of variants)
      if (!variantBySku.has(v.sku)) variantBySku.set(v.sku, v);
    const products = (await this.prisma.product.findMany({
      where: { sku: { in: unique } },
      select: { id: true, sku: true },
    })) as any[];
    const productBySku = new Map<string, any>();
    for (const p of products)
      if (!productBySku.has(p.sku)) productBySku.set(p.sku, p);
    for (const sku of unique) {
      const mapped = mappingBySku.get(sku);
      if (mapped && (mapped.productId || mapped.variantId)) {
        resolutions.set(sku, {
          productId: mapped.productId ?? undefined,
          variantId: mapped.variantId ?? undefined,
          resolved: true,
        });
        continue;
      }
      const variant = variantBySku.get(sku);
      if (variant) {
        resolutions.set(sku, {
          productId: variant.productId,
          variantId: variant.id,
          resolved: true,
        });
        continue;
      }
      const product = productBySku.get(sku);
      if (product) {
        resolutions.set(sku, { productId: product.id, resolved: true });
        continue;
      }
      resolutions.set(sku, { resolved: false });
    }
    return { resolutions };
  }

  /**
   * Resolve the ERP authoritative stock for one ordered item — the SAME
   * truth the P13 projection pushes (INVENTORY_CONTROLLED → physical
   * available sum, else managed-stock available). Returns null when the
   * row(s) cannot be resolved (caller must NOT reject on unknown).
   */
  async erpStockForItem(
    productId: string | undefined,
    variantId: string | undefined,
  ): Promise<ErpStockLevel | null> {
    if (!productId && !variantId) return null;
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.erpStock(
        drizzle.tenantId,
        productId,
        variantId,
      );
    }
    const product = productId
      ? await this.prisma.product.findUnique({
          where: { id: productId },
          select: {
            id: true,
            availabilityMode: true,
            managedStockQuantity: true,
            reservedStock: true,
          },
        })
      : null;
    // A variant-only reference resolves its parent for the mode.
    let mode: string | null = (product as any)?.availabilityMode ?? null;
    if (!product && variantId) {
      const parent = (await this.prisma.productVariant
        .findUnique({
          where: { id: variantId },
          select: {
            productId: true,
            product: {
              select: {
                availabilityMode: true,
                managedStockQuantity: true,
                reservedStock: true,
              },
            },
          },
        })
        .catch(() => null)) as any;
      if (!parent) return null;
      mode = parent?.product?.availabilityMode ?? null;
      if (mode === 'INVENTORY_CONTROLLED') {
        const rows = await this.prisma.physicalInventory
          .findMany({
            where: { productId: parent.productId, variantId },
            select: { quantity: true, reservedQuantity: true },
          })
          .catch(() => null);
        if (!rows) return null;
        const qty = rows.reduce(
          (s: number, r: any) =>
            s + ((r.quantity ?? 0) - (r.reservedQuantity ?? 0)),
          0,
        );
        return { qty, mode };
      }
      const v = (await this.prisma.productVariant
        .findUnique({
          where: { id: variantId },
          select: { managedStockQuantity: true, reservedStock: true },
        })
        .catch(() => null)) as any;
      if (!v) return null;
      return {
        qty: (v.managedStockQuantity ?? 0) - (v.reservedStock ?? 0),
        mode,
      };
    }
    if (!product) return null;
    if (mode === 'ALWAYS_IN_STOCK')
      return { qty: Number.POSITIVE_INFINITY, mode };
    if (mode === 'ALWAYS_OUT_OF_STOCK') return { qty: 0, mode };
    if (mode === 'INVENTORY_CONTROLLED') {
      const rows = await this.prisma.physicalInventory
        .findMany({
          where: {
            productId: (product as any).id,
            variantId: variantId ?? null,
          },
          select: { quantity: true, reservedQuantity: true },
        })
        .catch(() => null);
      if (!rows) return null;
      const qty = rows.reduce(
        (s: number, r: any) =>
          s + ((r.quantity ?? 0) - (r.reservedQuantity ?? 0)),
        0,
      );
      return { qty, mode };
    }
    // MANAGED_STOCK and any other mode (fail-closed to managed fields —
    // same rule as the projection's desiredState).
    if (variantId) {
      const v = (await this.prisma.productVariant
        .findUnique({
          where: { id: variantId },
          select: { managedStockQuantity: true, reservedStock: true },
        })
        .catch(() => null)) as any;
      if (!v) return null;
      return {
        qty: (v.managedStockQuantity ?? 0) - (v.reservedStock ?? 0),
        mode,
      };
    }
    return {
      qty:
        ((product as any).managedStockQuantity ?? 0) -
        ((product as any).reservedStock ?? 0),
      mode,
    };
  }

  /**
   * One-click map action for an UNMATCHED_SKU issue: records the operator's
   * chosen target so the NEXT order with this SKU resolves. Never rewrites
   * already-ingested items (BR-17).
   */
  async mapSku(
    storeId: string,
    sku: string,
    target: { productId?: string; variantId?: string },
  ): Promise<unknown> {
    if (!sku) throw new Error('sku is required');
    if (!target.productId && !target.variantId) {
      throw new Error('productId or variantId is required');
    }
    const drizzle = this.drizzle();
    const row = drizzle
      ? await drizzle.repository.mapSkuUpsert(
          drizzle.tenantId,
          storeId,
          sku,
          target,
        )
      : await this.prisma.storeSkuMapping.upsert({
          where: { storeId_sku: { storeId, sku } },
          create: {
            storeId,
            sku,
            productId: target.productId ?? null,
            variantId: target.variantId ?? null,
            lastVerifiedAt: new Date(),
          },
          update: {
            productId: target.productId ?? null,
            variantId: target.variantId ?? null,
            lastVerifiedAt: new Date(),
          },
        });
    await this.runs.upsertIssue({
      storeId,
      code: 'UNMATCHED_SKU',
      objectType: 'ORDER',
      objectKey: `store:${storeId}:sku:${sku}`,
      message: `SKU "${sku}" mapped by operator — future orders resolve; past items unchanged (BR-17).`,
    });
    return row;
  }

  /**
   * Ingest one raw provider order. Idempotent: webhook + reconcile + manual
   * retry of the same external order yield exactly one EcoMate order.
   */
  async ingest(
    storeId: string,
    rawOrder: Record<string, unknown>,
    trigger: IngestOptions,
  ): Promise<IngestResult> {
    const normalized = normalizeOrder(rawOrder);
    const { idempotencyKey, objectKey } = buildStoreOrderIdentity(
      storeId,
      normalized.externalId,
    );

    // G-15: a delete/trashed event carries the order's pre-delete status
    // (or none — normalizeOrder then defaults to `pending`). Force the
    // trash status so the mapping mirror records the deletion truthfully
    // (`lastExternalStatus: 'trash'`). The EcoMate order's status is
    // NEVER changed by this (EcoMate is the source of truth — a remote
    // delete does not cancel the local order). The missing-order path
    // skips delete events outright, so this only affects the mirror.
    if (isOrderDeleteTopic(trigger.topic)) {
      normalized.externalStatus = 'trash';
    }

    // (1) Mapping lookup — existing order → metadata refresh only (BR-17
    // as amended 2026-11-24: totals/items never rewritten, ignored deltas
    // recorded as a note, and the status is NEVER applied from the store
    // side — EcoMate is the source of truth).
    const drizzle = this.drizzle();
    const existing = drizzle
      ? await drizzle.repository.mappingWithOrder(
          drizzle.tenantId,
          storeId,
          normalized.externalId,
        )
      : await this.prisma.storeOrderMapping.findUnique({
          where: {
            storeId_externalOrderId: {
              storeId,
              externalOrderId: normalized.externalId,
            },
          },
          include: { order: { include: { status: true } } },
        });
    if (existing) {
      return this.recordExistingOrder(
        storeId,
        existing as any,
        normalized,
        trigger,
      );
    }

    // G-15 status gate (J-08, keeping reconcile): new orders only — the
    // existing path above already refreshed the metadata. A skip records a SKIPPED
    // run item (visible in Sync Center) and returns without creating
    // anything; it is NOT an error (no throw, no retry). The gate is
    // Woo-only and fails open when provider/topic are unknown.
    //
    // RECONCILE CARVE-OUT: when `bypassStatusGate` is set (ONLY
    // StoreOrderReconcileService sets it), the gate is skipped — reconcile
    // recovers missed real orders, so a `completed` order missed during an
    // outage imports instead of being skipped as unimportable. Webhook
    // intake/ingest never set the flag and keep the gate.
    if (trigger.bypassStatusGate) {
      this.logger.log(
        `ingest status gate bypassed ${objectKey} (reconcile carve-out; status ${normalized.externalStatus})`,
      );
    }
    const decision = trigger.bypassStatusGate
      ? { action: 'import' as const, reason: 'reconcile-bypass' }
      : shouldImportWooEvent({
          topic: trigger.topic,
          externalStatus: normalized.externalStatus,
          orderExists: false,
          provider: trigger.provider,
        });
    if (decision.action === 'skip') {
      this.logger.log(
        `ingest skipped ${objectKey} (${decision.reason}; topic ${trigger.topic ?? 'none'}, status ${normalized.externalStatus})`,
      );
      if (trigger.runId) {
        await this.runs.recordItem(trigger.runId, {
          storeId,
          objectType: 'ORDER',
          externalObjectId: normalized.externalId,
          status: 'SKIPPED',
          reason: `STATUS_GATE_SKIP: ${decision.reason} (topic ${trigger.topic ?? 'none'}, status ${normalized.externalStatus})`,
          auditLevel: 'G',
        });
      }
      return {
        orderId: '',
        created: false,
        status: normalized.externalStatus,
        statusChanged: false,
        skipped: true,
        skipReason: decision.reason,
      };
    }

    // P2002 race net (BR-12): two funnels racing past the lookup collide on
    // the idempotency UNIQUE — the loser reconciles instead of erroring.
    try {
      return await this.createIngested(
        storeId,
        normalized,
        idempotencyKey,
        objectKey,
        trigger,
      );
    } catch (err: any) {
      const isConflict =
        err?.code === 'P2002' ||
        /unique|idempotency|already exists/i.test(err?.message ?? '');
      if (!isConflict) throw err;
      const racedDrizzle = this.drizzle();
      const raced = racedDrizzle
        ? await racedDrizzle.repository.mappingWithOrder(
            racedDrizzle.tenantId,
            storeId,
            normalized.externalId,
          )
        : await this.prisma.storeOrderMapping.findUnique({
            where: {
              storeId_externalOrderId: {
                storeId,
                externalOrderId: normalized.externalId,
              },
            },
            include: { order: { include: { status: true } } },
          });
      if (!raced) throw err;
      this.logger.warn(
        `ingest race on ${objectKey} — refreshing metadata for the existing order`,
      );
      return this.recordExistingOrder(
        storeId,
        raced as any,
        normalized,
        trigger,
      );
    }
  }

  // ── Internals ─────────────────────────────────────────────────────

  private async createIngested(
    storeId: string,
    normalized: NormalizedIngestOrder,
    idempotencyKey: string,
    objectKey: string,
    trigger: IngestOptions,
  ): Promise<IngestResult> {
    const drizzle = this.drizzle();
    const store = drizzle
      ? await drizzle.repository.storeGate(drizzle.tenantId, storeId)
      : await this.prisma.store.findUnique({ where: { id: storeId } });
    const storeKind = (store as any)?.kind ?? 'CUSTOM';
    const storeName = (store as any)?.name ?? storeId;

    const statusName = await this.resolveStatusName(
      storeId,
      normalized.externalStatus,
      // Woo-only `processing → Pending` (Boss 2026-11-25): the trigger's
      // provider slug decides; the store kind is the fallback when the
      // trigger carries none.
      trigger.provider ?? storeKind,
    );
    let initialStatusName: string | undefined;
    if (statusName) {
      const statusExists = drizzle
        ? await drizzle.repository.orderStatusExists(
            drizzle.tenantId,
            statusName,
          )
        : !!(await this.prisma.orderStatus.findFirst({
            where: { name: statusName },
          }));
      if (statusExists) initialStatusName = statusName;
    }

    // (3) SKU resolution per item.
    const unmatchedSkus: string[] = [];
    const items: Array<{
      productId?: string;
      variantId?: string;
      quantity: number;
      price: number;
      skuSnapshot?: string;
    }> = [];
    for (const li of normalized.items) {
      const hit = await this.resolveSku(storeId, li.sku, trigger.skuContext);
      if (!hit.resolved) {
        if (li.sku) unmatchedSkus.push(li.sku);
        items.push({
          quantity: li.quantity,
          price: li.price,
          skuSnapshot: li.sku || undefined,
        });
        continue;
      }
      items.push({
        productId: hit.productId,
        variantId: hit.variantId,
        quantity: li.quantity,
        price: li.price,
        // Freeze the site-advertised SKU (tracking model §4).
        skuSnapshot: li.sku || undefined,
      });
    }
    // P13 ZERO_STOCK_REJECT (operator-directed deviation from BR-13/BR-16 —
    // see ZERO_STOCK_REJECT above): per resolved item, when the ERP
    // authoritative stock is zero the order is NOT created. Product-less
    // (unmatched-SKU) items are unresolvable and never trigger; nonzero
    // shortfalls flow on to create() and keep the BR-16 flag behavior.
    // Born-terminal orders (Woo refunded/returned/cancelled → Cancelled,
    // operator-mapped Returned) need no stock: the P13 zero-stock reject
    // must not discard a faithful terminal record (missed-creation /
    // reconcile import), and create() reserves nothing for them.
    const bornTerminal = ['Cancelled', 'Returned', 'Damaged'].includes(
      initialStatusName ?? '',
    );
    const zeroSkus: string[] = [];
    for (let i = 0; !bornTerminal && i < items.length; i++) {
      const it = items[i] as { productId?: string; variantId?: string };
      if (!it.productId && !it.variantId) continue;
      const erp = await this.erpStockForItem(it.productId, it.variantId);
      if (erp && erp.qty <= 0) {
        zeroSkus.push(
          normalized.items[i]?.sku ||
            it.variantId ||
            it.productId ||
            `line ${i + 1}`,
        );
      }
    }
    if (zeroSkus.length > 0) {
      const reason =
        `${ZERO_STOCK_REJECT}: external order ${normalized.externalId} not created — ` +
        `ERP authoritative stock is zero for: ${zeroSkus.join(', ')}. ` +
        `Restock in EcoMate and re-ingest.`;
      await this.runs.upsertIssue({
        storeId,
        code: ZERO_STOCK_REJECT,
        objectType: 'ORDER',
        objectKey,
        message: reason,
      });
      if (trigger.runId) {
        await this.runs.recordItem(trigger.runId, {
          storeId,
          objectType: 'ORDER',
          externalObjectId: normalized.externalId,
          status: 'FAILED',
          reason,
          auditLevel: 'G',
        });
      }
      // Permanent (not retryable-by-design): a retry re-resolves the same
      // zero stock and re-rejects identically — no order is ever created, no
      // mapping row is written, and the issue row is upserted (one compact
      // row, never N). The reconcile/processor catch-chain records FAILED.
      throw new Error(reason);
    }
    // An external order with zero parseable lines still ingests (BR-13/BR-16
    // spirit: never lose it) — one product-less placeholder keeps the totals.
    const createItems =
      items.length > 0
        ? items
        : [{ quantity: 1, price: normalized.externalTotal }];

    // BD-only checkout validation must not reject foreign numbers (BR-13):
    // pass the phone only when it normalizes, else keep it in metadata.
    const normalizedPhone = normalized.customerPhone
      ? normalizePhone(normalized.customerPhone)
      : null;

    // Packet32-B ('stores.order-ingest', flag OFF, requires
    // orders.create): bridge extras + mapping + attribution
    // snapshot join the orders.create tx via its
    // tx-composable postCreateLeaf — order and mapping commit
    // or roll back together (no orphan order on a mapping
    // race; the P2002 net above reconciles the loser).
    // Bridge/attribution stay best-effort (savepoint-isolated
    // in the leaf, errors logged below); issues/run-item,
    // Purchase fire and hold push stay post-commit. Flag OFF
    // = today's post-commit legs, byte-identical.
    const bridgeInput = this.bridgeExtrasInput(normalized);
    const attributionInput = normalized.attribution
      ? {
          eventTimeSeconds: Math.floor(Date.now() / 1000),
          payload: {
            source: 'external_store',
            storeId,
            externalOrderId: normalized.externalId,
            identifiers: attributionIdentifierKeys(normalized.attribution),
          },
        }
      : null;
    let leafResult: {
      bridgeError: string | null;
      attributionError: string | null;
    } | null = null;
    const postCreateLeaf = drizzle
      ? async (
          tx: {
            query: (
              text: string,
              params?: unknown[],
            ) => Promise<Array<Record<string, unknown>>>;
          },
          tenantId: string,
          order: Record<string, unknown>,
        ) => {
          const result = await drizzle.repository.ingestPostCreateInTx(
            tx,
            tenantId,
            {
              orderId: order.id as string,
              storeId,
              externalOrderId: normalized.externalId,
              lastExternalStatus: normalized.externalStatus,
              externalUpdatedAt: normalized.externalUpdatedAt,
              bridge: bridgeInput,
              attribution: attributionInput
                ? {
                    eventId: `attribution_intake_${order.id as string}`,
                    ...attributionInput,
                  }
                : null,
            },
          );
          leafResult = result;
          // Keep the returned order shape truthful post-extras
          // (exact strings; callers Number() them as today).
          if (result.total !== null) order.total = result.total;
          if (result.appliedDiscount !== null) {
            order.discount = result.appliedDiscount;
            order.discountType = 'flat';
          }
          if (bridgeInput?.proofPatch) {
            order.paymentProof = result.paymentProof;
          }
        }
      : undefined;

    // NOTE: create(dto, clientIp, user, userAgent, internal) — internal is
    // the FIFTH positional arg (userAgent is 4th on main). Passing internal
    // fourth lands in `userAgent` and silently disables the entire
    // external-ingest contract (live-E2E find: product-less throw +
    // native block throw on ingested orders).
    const order = await this.ordersSvc().create(
      {
        items: createItems as any,
        guestName: normalized.customerName ?? undefined,
        guestPhone: normalizedPhone ?? undefined,
        guestEmail: normalized.customerEmail ?? undefined,
        // Shipping/contact detail rides the order (name/phone/email double
        // as fallback contacts when PII-approved reads provide them).
        shippingAddress: (normalized.shippingAddress ?? {}) as any,
        // Billing address at order time (was Null — dto.billingAddress was
        // never passed). Only when the payload actually carried one.
        billingAddress: hasBillingAddressContent(normalized.billingAddress)
          ? (normalized.billingAddress as any)
          : undefined,
        // Customer note from the store (Woo `customer_note` / Shopify
        // `note`). APPEND-style: the parts list is joined, so a future
        // writer that also targets this slot appends instead of
        // overwriting. The old port-invented phone fallback owned this
        // slot — REMOVED (Boss 2026-11-25): an un-normalized phone is
        // surfaced as an unverified phone in the admin (see
        // getUnverifiedCustomerPhone), never as a note.
        customerNotes:
          [normalized.customerNote].filter(Boolean).join('\n') || undefined,
        // Checkout attribution from the site (tracking model §3) — frozen
        // onto Order.attribution by create(); session id doubles as ctxId.
        attribution: normalized.attribution ?? undefined,
        trackingSessionId: normalized.attribution?.sessionId,
        channel: 'WEBSITE',
        channelEntity: storeName,
        sourcePlatform: 'EXTERNAL_STORE',
        sourceType: `EXTERNAL_STORE:${storeKind}`,
        sourceEntity: storeName,
      } as any,
      // Buyer IP (Shopify browser_ip/client_details) — was hardcoded
      // undefined, so ingested orders carried no ipAddress and the
      // BLOCKED_IP flag / IP restriction count could never fire.
      // Undefined only when the store payload carried no valid IP.
      normalized.buyerIp ?? undefined,
      undefined,
      normalized.buyerUserAgent ?? undefined,
      {
        ingest: 'external_store',
        storeId,
        externalOrderId: normalized.externalId,
        initialStatusName,
        idempotencyKey,
        allowStockShortfall: true,
        skipPurchaseTracking: true,
        allowProductlessItems: true,
        // The store's own shipping charge (null = the payload carried no
        // shipping information; create() then keeps the derived charge).
        externalShipping: normalized.externalShipping,
        // The store-reported payment state (Shopify `financial_status` →
        // PAID/PARTIAL_PAID/...; null for Woo, which carries no such
        // field — create() then keeps the default PAYMENT_PENDING, so the
        // Woo COD behaviour is unchanged).
        // Woo carries no financial_status, so a refunded/cancelled Woo
        // order would otherwise land PAYMENT_PENDING (reported as due).
        // The external status itself is the payment truth here; a
        // store-reported signal (Shopify/bridge) still wins when present.
        externalPaymentStatus:
          normalized.externalPaymentStatus ??
          (normalized.externalStatus?.toLowerCase() === 'refunded'
            ? 'REFUNDED'
            : ['cancelled', 'failed', 'trash'].includes(
                  normalized.externalStatus?.toLowerCase() ?? '',
                )
              ? 'CANCELLED'
              : null),
        postCreateLeaf,
        storeMetadata: {
          externalStatus: normalized.externalStatus,
          currency: normalized.currency,
          externalTotal: normalized.externalTotal,
          externalCreatedAt:
            normalized.externalCreatedAt?.toISOString() ?? null,
          externalUpdatedAt:
            normalized.externalUpdatedAt?.toISOString() ?? null,
          rawPhone: normalized.customerPhone,
          itemCount: normalized.items.length,
          unmatchedSkus,
          // Bridge extensions §1/§3 provenance. couponCode has NO Order
          // column (only the CouponUsage relation) and must NOT ride
          // dto.couponCode into create(): that path re-validates against
          // EcoMate's Coupon table and THROWS on unknown/expired/limited
          // codes — an external order must never be lost that way
          // (BR-13). storeMetadata is the existing external-provenance
          // JSON; the monetary discount + manual-payment proof are
          // additionally persisted on Order.discount/paymentProof
          // post-create (applyBridgeOrderExtras, best-effort).
          couponCode: normalized.couponCode,
          discountTotal: normalized.discountTotal,
          externalPayment: normalized.externalPayment,
        },
      },
    );

    if (leafResult) {
      // Leaf already persisted extras + mapping + snapshot in
      // the create tx; surface its best-effort failures with
      // the same wording as the post-commit path.
      const leaf = leafResult as {
        bridgeError: string | null;
        attributionError: string | null;
      };
      if (leaf.bridgeError) {
        this.logger.warn(
          `bridge order extras persist failed for ${objectKey} (order ingested, provenance kept in storeMetadata): ${leaf.bridgeError}`,
        );
      }
      if (leaf.attributionError) {
        this.logger.warn(
          `attribution intake ledger failed for ${objectKey}: ${leaf.attributionError}`,
        );
      }
    } else {
      // Bridge extensions §1/§3: persist discount + manual-payment proof
      // on the created order (existing fields only, best-effort — BR-13).
      await this.applyBridgeOrderExtras(
        (order as any).id,
        order,
        normalized,
        objectKey,
      );
    }

    // (6) Mapping + issues + run item. (Mapping already written
    // in-tx when the packet32-B leaf ran.)
    if (leafResult) {
      // in-tx mapping — nothing to do post-commit
    } else if (drizzle) {
      await drizzle.repository.createOrderMapping(drizzle.tenantId, {
        storeId,
        externalOrderId: normalized.externalId,
        orderId: (order as any).id,
        lastExternalStatus: normalized.externalStatus,
        externalUpdatedAt: normalized.externalUpdatedAt,
      });
    } else {
      await this.prisma.storeOrderMapping.create({
        data: {
          storeId,
          externalOrderId: normalized.externalId,
          orderId: (order as any).id,
          lastExternalStatus: normalized.externalStatus,
          externalUpdatedAt: normalized.externalUpdatedAt,
        },
      });
    }

    // Attribution-intake metering (tracking model §3, Option C hybrid):
    // ONE tracked unit per order carrying attribution, deduped by the
    // snapshot ledger UNIQUE (tenant, orderId, eventType) + deterministic
    // eventId — webhook replays/reconcile never re-count, identifiers and
    // pre-purchase volume never multiply it, and Purchase metering stays
    // per-platform with no intake double-charge. Ledger row only: no
    // outbox/dispatch (nothing is sent to a platform for intake itself).
    if (normalized.attribution && !leafResult) {
      try {
        if (drizzle) {
          await drizzle.repository.createAttributionSnapshot(drizzle.tenantId, {
            eventId: `attribution_intake_${(order as any).id}`,
            orderId: (order as any).id,
            eventTimeSeconds: Math.floor(Date.now() / 1000),
            payload: {
              source: 'external_store',
              storeId,
              externalOrderId: normalized.externalId,
              identifiers: attributionIdentifierKeys(normalized.attribution),
            },
          });
        } else
          await this.prisma.trackingSnapshot.create({
            data: {
              eventId: `attribution_intake_${(order as any).id}`,
              eventType: 'AttributionIntake',
              orderId: (order as any).id,
              eventTime: BigInt(Math.floor(Date.now() / 1000)),
              actionSource: 'website',
              payload: {
                source: 'external_store',
                storeId,
                externalOrderId: normalized.externalId,
                identifiers: attributionIdentifierKeys(normalized.attribution),
              } as any,
            },
          });
      } catch (err: any) {
        if (err?.code !== 'P2002') {
          this.logger.warn(
            `attribution intake ledger failed for ${objectKey}: ${err?.message ?? err}`,
          );
        }
      }
    }
    // EcoMate-sent Purchase (tracking model §2), post-commit so the
    // BR-24 eligibility gate sees the committed order. No-op unless the
    // tenant enabled external-store tracking + a platform is instant;
    // validated mode fires at the configured status transition.
    await this.ordersSvc().fireExternalStorePurchase((order as any).id);

    for (const sku of new Set(unmatchedSkus)) {
      await this.runs.upsertIssue({
        storeId,
        code: 'UNMATCHED_SKU',
        objectType: 'ORDER',
        objectKey: `${objectKey}:sku:${sku}`,
        message: `SKU "${sku}" on external order ${normalized.externalId} matched no local product — item created product-less. Map it to resolve future orders (past items unchanged, BR-17).`,
      });
    }
    if (trigger.runId) {
      await this.runs.recordItem(trigger.runId, {
        storeId,
        objectType: 'ORDER',
        externalObjectId: normalized.externalId,
        status: 'SUCCESS',
        reason: `INGESTED via ${trigger.type} (idempotency ${idempotencyKey})`,
        auditLevel: 'G',
      });
    }
    // (7) Ingest-time Hold push (Boss decision 2026-11-24) — best-effort,
    // AFTER the mapping exists (the push service requires it). A push
    // enqueue failure must NEVER fail the ingest: the notify never
    // throws (R-2), and this catch is defence-in-depth for a push
    // service that misbehaves. The push outcome itself (pushed /
    // skipped / failed) is recorded visibly by the ORDER_PUSH worker.
    if (this.push) {
      try {
        await this.push.notifyIngestedOrder((order as any).id);
      } catch (err) {
        this.logger.warn(
          `ingest-time hold push failed for ${objectKey} (order ingested, push skipped): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return {
      orderId: (order as any).id,
      created: true,
      status: (order as any)?.status?.name ?? initialStatusName ?? 'Pending',
      statusChanged: true,
      ecomateOrderNumber: (order as any)?.displayId ?? undefined,
    };
  }

  /**
   * Bridge extensions §1/§3 post-create persistence (best-effort, BR-13:
   * NEVER fails the ingest — the order already exists and the full
   * provenance is in storeMetadata either way).
   *
   * - discount: `dto.discount` is staff-only in create() (ignored for
   *   external ingest) and `dto.couponCode` would re-validate + throw,
   *   so the store-reported monetary discount lands here on the existing
   *   `Order.discount`/`discountType='flat'` columns, with `total`
   *   reduced by the same amount (clamped at 0; the column is clamped
   *   to the pre-discount total so total = subtotal + shipping −
   *   discount − autoDiscount stays consistent). The unclamped reported
   *   amount remains in storeMetadata.discountTotal.
   * - manual payment: gateway/transaction/sender land on the existing
   *   `Order.paymentProof` JSON (the field submitPaymentProof writes
   *   `{transactionId, screenshot}` into), merged over any existing
   *   proof so nothing already recorded is lost. No Payment row is
   *   fabricated — verification stays an EcoMate-side admin action
   *   (extensions §3 verdict push is the outbound slice).
   */
  /**
   * Pure bridge-extras input (packet32-B): exact discount
   * string + payment-proof patch, or null when neither leg
   * applies. Shared by the in-tx leaf and the post-commit
   * Prisma path so both persist identical values.
   */
  private bridgeExtrasInput(normalized: NormalizedIngestOrder): {
    discountTotal: string | null;
    proofPatch: Record<string, unknown> | null;
  } | null {
    const discountTotal = normalized.discountTotal;
    const payment = normalized.externalPayment;
    const hasDiscount = discountTotal !== null && discountTotal > 0;
    const hasPayment = !!payment && Object.values(payment).some(Boolean);
    if (!hasDiscount && !hasPayment) return null;
    return {
      // Exact-money leg (DEC-13): discountTotal arrives as a
      // JS number from normalize; String() of it is the
      // shortest-roundtrip decimal, bound as ::numeric —
      // no float arithmetic anywhere in this path.
      discountTotal: hasDiscount ? String(discountTotal) : null,
      proofPatch:
        hasPayment && payment
          ? {
              ...(payment.transactionId
                ? { transactionId: payment.transactionId }
                : {}),
              ...(payment.gateway ? { gateway: payment.gateway } : {}),
              ...(payment.senderNumber
                ? { senderNumber: payment.senderNumber }
                : {}),
              ...(payment.method ? { method: payment.method } : {}),
              ...(payment.status ? { status: payment.status } : {}),
              source: 'external_store',
            }
          : null,
    };
  }

  private async applyBridgeOrderExtras(
    orderId: string,
    createdOrder: unknown,
    normalized: NormalizedIngestOrder,
    objectKey: string,
  ): Promise<void> {
    const discountTotal = normalized.discountTotal;
    const payment = normalized.externalPayment;
    const hasDiscount = discountTotal !== null && discountTotal > 0;
    const hasPayment = !!payment && Object.values(payment).some(Boolean);
    if (!hasDiscount && !hasPayment) return;
    try {
      const drizzle = this.drizzle();
      if (drizzle) {
        const input = this.bridgeExtrasInput(normalized);
        if (!input) return;
        await drizzle.repository.applyBridgeExtras(
          drizzle.tenantId,
          orderId,
          input,
        );
        return;
      }
      const data: Record<string, unknown> = {};
      if (hasDiscount) {
        let total = Number((createdOrder as any)?.total);
        if (!Number.isFinite(total)) {
          const row = await this.prisma.order.findUnique({
            where: { id: orderId },
            select: { total: true },
          });
          total = Number((row as any)?.total);
        }
        if (Number.isFinite(total) && total > 0) {
          const applied = Math.min(discountTotal as number, total);
          data.discount = applied;
          data.discountType = 'flat';
          data.total = Math.max(0, total - applied);
        }
      }
      if (hasPayment && payment) {
        const row = await this.prisma.order
          .findUnique({
            where: { id: orderId },
            select: { paymentProof: true },
          })
          .catch(() => null);
        const existingProof =
          (row as any)?.paymentProof &&
          typeof (row as any).paymentProof === 'object' &&
          !Array.isArray((row as any).paymentProof)
            ? (row as any).paymentProof
            : {};
        data.paymentProof = {
          ...existingProof,
          ...(payment.transactionId
            ? { transactionId: payment.transactionId }
            : {}),
          ...(payment.gateway ? { gateway: payment.gateway } : {}),
          ...(payment.senderNumber
            ? { senderNumber: payment.senderNumber }
            : {}),
          ...(payment.method ? { method: payment.method } : {}),
          ...(payment.status ? { status: payment.status } : {}),
          source: 'external_store',
        };
      }
      if (Object.keys(data).length === 0) return;
      await this.prisma.order.update({
        where: { id: orderId },
        data: data as any,
      });
    } catch (err) {
      this.logger.warn(
        `bridge order extras persist failed for ${objectKey} (order ingested, provenance kept in storeMetadata): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Existing-order path (Boss decision 2026-11-24: EcoMate is the source
   * of truth for order status). This REPLACES the old `reconcileStatus`,
   * which applied the store's status to the EcoMate order — that
   * direction was never requested and is now REMOVED, not flagged off
   * (the old method's only duty was the status application, so removal
   * strands nothing; the walk helper went with it). What this path
   * still does:
   *
   * - refreshes the mapping's external-status mirror
   *   (`lastExternalStatus` / `externalUpdatedAt`) — write-only
   *   bookkeeping, no reader decides on it;
   * - notes an ignored totals/items delta on the timeline (BR-17);
   * - records an honest SKIPPED run item naming the kept status.
   *
   * What it NEVER does: call `updateStatus`, resolve the external
   * status to an internal one, or record a failure issue — a status
   * difference between Woo and EcoMate is now NORMAL (EcoMate leads,
   * the push service carries changes outward), not a reconcile
   * failure. Both funnels (webhook + reconcile/manual) share this
   * path, so the turn-off covers both.
   */
  private async recordExistingOrder(
    storeId: string,
    mapping: {
      orderId: string;
      externalOrderId: string;
      order: { status: { name: string }; total: unknown };
    },
    normalized: NormalizedIngestOrder,
    trigger: IngestOptions,
  ): Promise<IngestResult> {
    const currentName = mapping.order?.status?.name;

    // Totals/items are NEVER rewritten (BR-17) — a delta is only noted.
    // (No status gate here: the delta note is about totals, and it
    // fires whenever the totals differ, whatever the remote status.)
    const deltaNote =
      Number(normalized.externalTotal) !== Number((mapping.order as any)?.total)
        ? ` external total ${normalized.externalTotal} differs from ingested ${(mapping.order as any)?.total} — kept ingested values (BR-17).`
        : '';

    const drizzle = this.drizzle();
    if (drizzle) {
      await drizzle.repository.updateMappingMirror(
        drizzle.tenantId,
        storeId,
        normalized.externalId,
        normalized.externalStatus,
        normalized.externalUpdatedAt,
      );
    } else {
      await this.prisma.storeOrderMapping.update({
        where: {
          storeId_externalOrderId: {
            storeId,
            externalOrderId: normalized.externalId,
          },
        },
        data: {
          lastExternalStatus: normalized.externalStatus,
          externalUpdatedAt: normalized.externalUpdatedAt,
        },
      });
    }

    if (deltaNote)
      await this.appendTimelineNote(
        mapping.orderId,
        currentName,
        `Reconcile note:${deltaNote}`,
      );
    if (trigger.runId) {
      await this.runs.recordItem(trigger.runId, {
        storeId,
        objectType: 'ORDER',
        externalObjectId: normalized.externalId,
        status: 'SKIPPED',
        reason: `STATUS_ONLY_RECONCILE: store-side status updates are disabled — EcoMate is the source of truth (Boss 2026-11-24); kept "${currentName}"; totals/items untouched (BR-17).${deltaNote}`,
        auditLevel: 'G',
      });
    }
    return {
      orderId: mapping.orderId,
      created: false,
      status: currentName,
      statusChanged: false,
      ecomateOrderNumber: (mapping.order as any)?.displayId ?? undefined,
    };
  }

  private async appendTimelineNote(
    orderId: string,
    statusName: string,
    note: string,
  ): Promise<void> {
    const drizzle = this.drizzle();
    if (drizzle) {
      await drizzle.repository.appendTimelineNote(
        drizzle.tenantId,
        orderId,
        statusName,
        note,
      );
      return;
    }
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { timeline: true },
    });
    const timeline = Array.isArray((order as any)?.timeline)
      ? [...(order as any).timeline]
      : [];
    // Dedupe: the BR-17 delta note is deterministic text for a given totals
    // pair, and two funnels can hit the existing-order path in the same
    // second (e.g. the `order.updated` webhook our own Hold push fires +
    // the reconcile tick) — each would append an identical note, and every
    // future touch would append it again (unbounded growth). An identical
    // note already on this order's timeline is the same logical event, so
    // it is not appended twice. The note content and BR-17 wording are
    // unchanged.
    if (timeline.some((entry: any) => entry?.note === note)) return;
    timeline.push({
      status: statusName,
      timestamp: new Date().toISOString(),
      note,
    });
    await this.prisma.order.update({
      where: { id: orderId },
      data: { timeline: timeline as any },
    });
  }

  /** Provider handle for fetchOrders — NATIVE throws (BR-20). */
  async providerFor(storeId: string) {
    const store = await this.stores.storeWithSecrets(storeId);
    return this.registry.providerFor({ kind: (store as any).kind });
  }
}
