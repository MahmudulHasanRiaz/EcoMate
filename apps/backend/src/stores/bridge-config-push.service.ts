/**
 * Bridge v1 extensions (docs/ecomate-bridge-extensions.md §1/§2/§3/§5) —
 * EcoMate → custom-store pushes that are NOT order-status pushes:
 *
 *  - config (coupons + currency + shipping) via
 *    `provider.pushBridgeConfig` (POST /bridge/v1/config);
 *  - manual-payment verdicts via `provider.pushOrderPayment`
 *    (POST /bridge/v1/orders/{id}/payment);
 *  - approved reviews via `provider.pushReview` (POST /bridge/v1/reviews).
 *
 * Provider methods are OPTIONAL on the contract (slice A): every entry
 * point here checks the method exists AND the store kind is CUSTOM
 * before calling, so Woo/Shopify stores are never touched. All methods
 * are best-effort: they log and swallow failures, never throw into the
 * caller (coupon/settings/payment/review mutations must not fail
 * because a bridge store is down).
 *
 * Money units (verified in code): EcoMate stores decimal TAKA —
 * Coupon.value/minOrderValue/percentageCap, ShippingOption.amount and
 * ShippingZoneGroup.amount are Prisma Decimal(10,2); system-setting
 * values (delivery_charge, free_delivery_min, district_charges JSON)
 * are taka numbers parsed with parseFloat in
 * system-settings.controller.ts getStorefrontConfig. The bridge wire
 * format is integer POISHA for fixed/min/max/shipping amounts, so every
 * taka amount is converted with `toPoisha` (round(taka * 100)).
 * Percentage coupon values stay plain percents (10 = 10%).
 */
import { forwardRef, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ProviderRegistryService } from './providers/provider-registry.service';
import { StoresService } from './stores.service';
import { getTenantContext, runWithTenant } from '../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  StoresBridgeDistributionDrizzleRepository,
  storesBridgeConfigPush,
} from './stores-bridge-distribution-drizzle.repository';
import type { PushResult, RemoteRef } from './providers/provider.contract';

/** Slice-A optional provider surface (not yet on provider.contract.ts). */
interface BridgeExtensionProvider {
  pushBridgeConfig?(
    store: unknown,
    config: Record<string, unknown>,
  ): Promise<PushResult>;
  pushOrderPayment?(
    store: unknown,
    ref: RemoteRef,
    status: 'paid' | 'rejected' | 'pending_verification',
    ecomateOrderNumber?: string,
  ): Promise<PushResult>;
  pushReview?(
    store: unknown,
    review: {
      id: string;
      product_sku: string;
      author_name: string;
      rating: number | null;
      title?: string;
      body?: string;
      status: 'approved' | 'pending' | 'rejected';
    },
  ): Promise<PushResult>;
}

export type BridgePaymentVerdict = 'paid' | 'rejected' | 'pending_verification';

/** Decimal taka (Prisma Decimal | number | string) → integer poisha. */
export function toPoisha(taka: unknown): number {
  const n = Number(taka ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

export interface BridgeConfigSources {
  coupons: Array<Record<string, any>>;
  /** systemSetting key → value map (only the keys read below). */
  settings: Record<string, string | undefined>;
  shippingOptions: Array<Record<string, any>>;
  zoneGroups: Array<Record<string, any>>;
  now?: Date;
}

/**
 * Pure payload builder (unit-testable without DB/provider).
 *
 * Coupons: ALL coupons are sent, inactive/expired/not-yet-started ones
 * with `active:false`, so a disable in EcoMate disables on the bridge
 * (upsert-by-code semantics, spec §1). A DELETED coupon cannot be
 * signalled this way — it simply stops appearing; the starter upsert
 * keeps its last row. Deleting a coupon that must die on bridge stores
 * needs a deactivate-then-delete or a starter full-replace change
 * (known gap, see report).
 *
 * Shipping districtCharges: `district_charges` setting (taka map) is
 * the base; active ShippingZoneGroups of type `custom_amount` overlay
 * their districts (zone groups are the newer admin surface). Zone
 * groups of type `no_delivery` have no bridge representation and are
 * skipped (known gap). `defaultCharge` (delivery_charge setting) is
 * sent as a superset field: the starter's ShippingConfig requires it
 * as the auto_district fallback.
 */
export function buildBridgeConfigPayload(
  sources: BridgeConfigSources,
): Record<string, unknown> {
  const now = sources.now ?? new Date();
  const map = sources.settings;

  const coupons = (sources.coupons ?? []).map((c) => {
    const isPercent = c.type === 'percentage';
    const inWindow =
      (!c.startsAt || new Date(c.startsAt) <= now) &&
      (!c.expiresAt || new Date(c.expiresAt) > now);
    return {
      code: String(c.code),
      type: isPercent ? 'percent' : 'fixed',
      // Percent stays a percent; fixed is poisha.
      value: isPercent ? Number(c.value ?? 0) : toPoisha(c.value),
      min_subtotal: toPoisha(c.minOrderValue ?? 0),
      max_discount:
        c.percentageCap === null || c.percentageCap === undefined
          ? null
          : toPoisha(c.percentageCap),
      active: c.isActive !== false && inWindow,
      usage_limit: c.maxUses ?? null,
    };
  });

  let districtChargesTaka: Record<string, number> = {};
  try {
    const parsed = JSON.parse(map['district_charges'] || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      districtChargesTaka = parsed;
    }
  } catch {
    districtChargesTaka = {};
  }
  const districtCharges: Record<string, number> = {};
  for (const [district, taka] of Object.entries(districtChargesTaka)) {
    districtCharges[district] = toPoisha(taka);
  }
  for (const zone of sources.zoneGroups ?? []) {
    if (zone.isActive === false || zone.type !== 'custom_amount') continue;
    const districts = Array.isArray(zone.districts) ? zone.districts : [];
    for (const district of districts) {
      districtCharges[String(district)] = toPoisha(zone.amount ?? 0);
    }
  }

  const mode = map['shipping_mode'] === 'options' ? 'options' : 'auto_district';

  return {
    coupons,
    currency: {
      code: map['currency'] || 'BDT',
      symbol: map['currency_symbol'] || '৳',
    },
    shipping: {
      mode,
      options: (sources.shippingOptions ?? [])
        .filter((o) => o.isActive !== false)
        .map((o) => ({
          id: String(o.id),
          label: String(o.name ?? ''),
          charge: toPoisha(o.amount ?? 0),
        })),
      districtCharges,
      defaultCharge: toPoisha(parseFloat(map['delivery_charge'] || '0')),
      freeDeliveryMin: toPoisha(parseFloat(map['free_delivery_min'] || '0')),
      // Same defaults as getStorefrontConfig: district/thana enabled
      // unless explicitly 'false'; required only when explicitly 'true'.
      districtEnabled: map['checkout_district_enabled'] !== 'false',
      districtRequired: map['checkout_district_required'] === 'true',
      thanaEnabled: map['checkout_thana_enabled'] !== 'false',
      thanaRequired: map['checkout_thana_required'] === 'true',
    },
  };
}

const CONFIG_SETTING_KEYS = [
  'currency',
  'currency_symbol',
  'shipping_mode',
  'delivery_charge',
  'free_delivery_min',
  'district_charges',
  'checkout_district_enabled',
  'checkout_district_required',
  'checkout_thana_enabled',
  'checkout_thana_required',
];

@Injectable()
export class BridgeConfigPushService {
  private readonly logger = new Logger(BridgeConfigPushService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ProviderRegistryService,
    // Trailing @Optional + forwardRef: StoresService injects this
    // service for the test-connection trigger, so the pair is circular;
    // unit constructions without StoresService keep working (secrets
    // fall back to the settings-only shape, same as order-push).
    @Optional()
    @Inject(forwardRef(() => StoresService))
    private readonly stores?: StoresService,
    // Packet31-E ('stores.bridge-config-push', flag OFF):
    // non-secret read legs only; storeWithSecrets stays Prisma.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    // Packet64-G shadow (OFF): config-payload dual-read
    // compare only; StoresModule imports ShadowModule.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleRepo = database
      ? new StoresBridgeDistributionDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleRepo?: StoresBridgeDistributionDrizzleRepository;

  private drizzle(explicitTenantId?: string) {
    return storesBridgeConfigPush(this.flags, this.drizzleRepo, explicitTenantId);
  }

  // ── Config push (§1 coupons + §2 currency/shipping) ─────────────────

  /**
   * Push the full config payload to every CONNECTED custom store of the
   * tenant. `tenantId` is optional: inside a request the tenant context
   * already scopes every query; pass it when calling from a context
   * that has none (the work then runs under that tenant). Best-effort,
   * never throws.
   */
  async pushConfigToCustomStores(tenantId?: string): Promise<void> {
    try {
      await this.withTenant(tenantId, async () => {
        const drizzle = this.drizzle(tenantId);
        const stores = drizzle
          ? await drizzle.repository.connectedCustomStores(drizzle.tenantId)
          : await this.prisma.store.findMany({
          where: {
            kind: 'CUSTOM' as any,
            status: 'CONNECTED' as any,
            ...(tenantId ? { tenantId } : {}),
          },
            select: { id: true, kind: true, status: true, settings: true },
          });
        if (stores.length === 0) return;
        const payload = await this.buildPayload();
        for (const store of stores) {
          await this.pushConfigToStoreRow(store, payload);
        }
      });
    } catch (err) {
      this.logger.warn(
        `bridge config push (all stores) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Push config to one store (connect/test-connection trigger). Never throws. */
  async pushConfigToStore(storeId: string): Promise<void> {
    try {
      const store = await this.prisma.store.findUnique({
        where: { id: storeId },
        select: { id: true, kind: true, status: true, settings: true, tenantId: true },
      });
      if (!store || store.kind !== 'CUSTOM') return;
      await this.withTenant((store as any).tenantId, async () => {
        const payload = await this.buildPayload();
        await this.pushConfigToStoreRow(store, payload);
      });
    } catch (err) {
      this.logger.warn(
        `bridge config push to store ${storeId} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async buildPayload(): Promise<Record<string, unknown>> {
    const drizzle = this.drizzle();
    if (drizzle) {
      const sources = await drizzle.repository.configSources(
        drizzle.tenantId,
        CONFIG_SETTING_KEYS,
      );
      return buildBridgeConfigPayload(sources as BridgeConfigSources);
    }
    // Packet64-G shadow (OFF): built config-payload
    // dual-read compare only (payload builder normalises
    // both legs; diffs hashed, amounts never logged);
    // provider push and store secrets are never
    // dual-executed — the push sends the Prisma payload
    // exactly once.
    const prismaLeg = async () => {
      const [coupons, settingRows, shippingOptions, zoneGroups] =
        await Promise.all([
          this.prisma.coupon.findMany({ orderBy: { createdAt: 'desc' } }),
          this.prisma.systemSetting.findMany({
            where: { key: { in: CONFIG_SETTING_KEYS } },
          }),
          this.prisma.shippingOption.findMany({
            where: { isActive: true },
            orderBy: { sortOrder: 'asc' },
          }),
          this.prisma.shippingZoneGroup.findMany({
            where: { isActive: true },
          }),
        ]);
      const settings: Record<string, string> = {};
      for (const row of settingRows as any[]) settings[row.key] = row.value;
      return buildBridgeConfigPayload({
        coupons: coupons as any[],
        settings,
        shippingOptions: shippingOptions as any[],
        zoneGroups: zoneGroups as any[],
      });
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleRepo;
    return (
      (await shadowReadOrNull(
        this.shadow,
        'stores.bridge-config-push',
        tenantId,
        prismaLeg,
        repo && tenantId
          ? async () =>
              buildBridgeConfigPayload(
                (await repo.configSources(
                  tenantId,
                  CONFIG_SETTING_KEYS,
                )) as BridgeConfigSources,
              )
          : null,
      )) ?? (await prismaLeg())
    );
  }

  private async pushConfigToStoreRow(
    store: { id: string; kind: string; settings?: unknown },
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      const provider = this.customProvider(store, 'pushBridgeConfig');
      if (!provider?.pushBridgeConfig) return;
      const secrets = await this.storeWithSecrets(store);
      const result = await provider.pushBridgeConfig(secrets, payload);
      if (result && result.skipped) {
        this.logger.warn(
          `bridge config push skipped for store ${store.id}: ${result.reason ?? 'no-reason'}`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `bridge config push to store ${store.id} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ── Manual payment verdict (§3) ─────────────────────────────────────

  /**
   * Push a manual-payment verdict for a mapped custom-store order.
   * Call AFTER the verify transaction commits (PaymentsService.verify:
   * PAID → 'paid', FAILED → 'rejected'). Non-mapped / non-custom orders
   * are a silent no-op. Never throws.
   */
  async pushPaymentVerdict(
    orderId: string,
    status: BridgePaymentVerdict,
  ): Promise<void> {
    try {
      const drizzle = this.drizzle();
      let mapping: { storeId: string; externalOrderId: string } | null;
      let store: { id: string; kind: string; settings?: unknown } | null;
      let displayId: string | null | undefined;
      if (drizzle) {
        const inputs = await drizzle.repository.paymentVerdictInputs(
          drizzle.tenantId,
          orderId,
        );
        mapping = inputs.mapping;
        store = inputs.store;
        displayId = inputs.displayId;
      } else {
        mapping = await this.prisma.storeOrderMapping.findUnique({
          where: { orderId },
        });
        if (!mapping) return;
        store = await this.prisma.store.findUnique({
          where: { id: mapping.storeId },
          select: { id: true, kind: true, settings: true },
        });
      }
      if (!mapping) return;
      if (!store || store.kind !== 'CUSTOM') return;
      const provider = this.customProvider(store, 'pushOrderPayment');
      if (!provider?.pushOrderPayment) return;
      const secrets = await this.storeWithSecrets(store);
      // Dual-number tracking (Boss 2026-12-15): the verdict body also
      // carries EcoMate's order number for the starter to store.
      // Best-effort lookup — a missing order row never blocks the verdict.
      if (!drizzle) {
        const orderRow = await (this.prisma as any).order
          ?.findUnique?.({ where: { id: orderId }, select: { displayId: true } })
          .catch(() => null);
        displayId = orderRow?.displayId ?? undefined;
      }
      const result = await provider.pushOrderPayment(
        secrets,
        { providerId: mapping.externalOrderId },
        status,
        displayId ?? undefined,
      );
      if (result && result.skipped) {
        this.logger.warn(
          `bridge payment verdict skipped for order ${orderId}: ${result.reason ?? 'no-reason'}`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `bridge payment verdict push for order ${orderId} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ── Review moderation (§5) ──────────────────────────────────────────

  /**
   * Push one review's moderation state to every CONNECTED custom store.
   * Call after ReviewsService.approve (status derived from the row:
   * approved → 'approved', otherwise 'pending'; pass 'rejected'
   * explicitly from a reject/remove path — EcoMate has no rejected
   * state, remove() deletes). Reviews whose product has no SKU cannot
   * be addressed on the bridge and are skipped with a log. Never throws.
   */
  async pushReviewById(
    reviewId: string,
    statusOverride?: 'approved' | 'pending' | 'rejected',
  ): Promise<void> {
    try {
      const drizzle = this.drizzle();
      let review: any;
      let drizzleStores: any[] | null = null;
      if (drizzle) {
        const inputs = await drizzle.repository.reviewPushInputs(
          drizzle.tenantId,
          reviewId,
        );
        review = inputs.review
          ? { ...inputs.review, product: { sku: inputs.review.productSku } }
          : null;
        drizzleStores = inputs.stores;
      } else {
        review = await this.prisma.review.findFirst({
          where: { id: reviewId },
          include: { product: { select: { sku: true } } },
        });
      }
      if (!review) return;
      const sku = review.product?.sku;
      if (!sku) {
        this.logger.warn(
          `bridge review push skipped for review ${reviewId}: product has no SKU`,
        );
        return;
      }
      const stores =
        drizzleStores ??
        (await this.prisma.store.findMany({
          where: { kind: 'CUSTOM' as any, status: 'CONNECTED' as any },
          select: { id: true, kind: true, settings: true },
        }));
      const payload = {
        id: String(review.id),
        product_sku: String(sku),
        author_name: String(review.customerName ?? 'Verified Buyer'),
        rating: review.rating ?? null,
        ...(review.text ? { body: String(review.text) } : {}),
        status: statusOverride ?? (review.approved ? 'approved' : 'pending'),
      } as const;
      for (const store of stores) {
        try {
          const provider = this.customProvider(store, 'pushReview');
          if (!provider?.pushReview) continue;
          const secrets = await this.storeWithSecrets(store);
          const result = await provider.pushReview(secrets, payload);
          if (result && result.skipped) {
            this.logger.warn(
              `bridge review push skipped for store ${store.id}: ${result.reason ?? 'no-reason'}`,
            );
          }
        } catch (err) {
          this.logger.warn(
            `bridge review push to store ${store.id} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      this.logger.warn(
        `bridge review push for review ${reviewId} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ── Internals ───────────────────────────────────────────────────────

  private async withTenant<T>(
    tenantId: string | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    const current = getTenantContext()?.tenantId;
    if (!tenantId || current === tenantId) return work();
    return runWithTenant({ tenantId, slug: '' }, work);
  }

  /**
   * Resolve the provider only for CUSTOM stores and only when the
   * optional slice-A method exists; otherwise null (silent no-op —
   * Woo/Shopify and pre-slice-A bridges are untouched).
   */
  private customProvider(
    store: { id: string; kind: string },
    method: keyof BridgeExtensionProvider,
  ): BridgeExtensionProvider | null {
    if (store.kind !== 'CUSTOM') return null;
    let provider: unknown;
    try {
      provider = this.registry.providerFor({ kind: store.kind });
    } catch (err) {
      this.logger.warn(
        `bridge push: provider unresolvable for store ${store.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
    const candidate = provider as BridgeExtensionProvider;
    return typeof candidate[method] === 'function' ? candidate : null;
  }

  private async storeWithSecrets(store: {
    id: string;
    kind: string;
    settings?: unknown;
  }): Promise<unknown> {
    if (this.stores) {
      try {
        return await this.stores.storeWithSecrets(store.id);
      } catch {
        // fall through to the settings-only shape (tests / no credentials)
      }
    }
    return {
      id: store.id,
      kind: store.kind,
      settings: (store.settings as Record<string, unknown> | null) ?? {},
      secrets: {},
    };
  }
}
