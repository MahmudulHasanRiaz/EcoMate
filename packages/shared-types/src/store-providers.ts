import type { LimitKey } from './limits';
import type { StoreLimitKey } from './limits';

/**
 * Per-provider entitlement map — the extension point for central
 * commerce licensing (Boss D1/D10/D16, 2026-11-30).
 *
 * Each connectable store kind maps to exactly one grantable feature
 * key (can this tenant connect a store of this provider at all?) and
 * one limit key (how many such stores may it connect?). The four sync
 * keys (`store_product_sync`, `store_order_sync`, `store_stock_sync`,
 * `admin_sync_center`) are deliberately NOT in this map: they stay
 * shared and provider-agnostic, and are gated per-provider at runtime
 * by checking the provider's store key for the store in question
 * (connect in StoresService, enqueue in SyncQueuesService).
 *
 * Adding a future provider = one entry here + its feature key in
 * feature-catalogue.ts + its limit key in limits.ts + one add-on row
 * in the platform-api seed. No enforcement code changes: connect,
 * counting, and queue gating all read this map.
 *
 * NATIVE is intentionally absent: the native website is never a
 * sync provider target (BR-20) and never counts toward any limit.
 */
export type StoreProviderKind = 'WOOCOMMERCE' | 'SHOPIFY' | 'CUSTOM';

export interface StoreProviderEntitlement {
  /** Grantable feature key gating connects of this provider. */
  featureKey: string;
  /** Per-provider store cap. */
  limitKey: StoreLimitKey;
}

export const STORE_PROVIDER_ENTITLEMENTS: Record<
  StoreProviderKind,
  StoreProviderEntitlement
> = {
  WOOCOMMERCE: {
    featureKey: 'admin_woocommerce_stores',
    limitKey: 'woocommerce_stores',
  },
  SHOPIFY: {
    featureKey: 'admin_shopify_stores',
    limitKey: 'shopify_stores',
  },
  CUSTOM: {
    featureKey: 'admin_custom_stores',
    limitKey: 'custom_stores',
  },
};

/** Provider URL slugs (`woocommerce` / `shopify` / `custom`) per kind. */
export const STORE_PROVIDER_SLUGS: Record<StoreProviderKind, string> = {
  WOOCOMMERCE: 'woocommerce',
  SHOPIFY: 'shopify',
  CUSTOM: 'custom',
};

export const STORE_PROVIDER_KIND_BY_SLUG: Record<string, StoreProviderKind> = {
  woocommerce: 'WOOCOMMERCE',
  shopify: 'SHOPIFY',
  custom: 'CUSTOM',
};

export function isStoreProviderKind(value: unknown): value is StoreProviderKind {
  return (
    typeof value === 'string' && value in STORE_PROVIDER_ENTITLEMENTS
  );
}

/** The entitlement for a store kind, or null for NATIVE / unknown kinds. */
export function entitlementForStoreKind(
  kind: string,
): StoreProviderEntitlement | null {
  return isStoreProviderKind(kind) ? STORE_PROVIDER_ENTITLEMENTS[kind] : null;
}

/** The entitlement for a provider URL slug, or null for unknown slugs. */
export function entitlementForProviderSlug(
  slug: string,
): StoreProviderEntitlement | null {
  const kind = STORE_PROVIDER_KIND_BY_SLUG[slug];
  return kind ? STORE_PROVIDER_ENTITLEMENTS[kind] : null;
}
