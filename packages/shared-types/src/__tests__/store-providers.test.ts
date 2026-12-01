import { describe, expect, it } from 'vitest';
import { FEATURES } from '../feature-catalogue';
import {
  EXAMPLE_PLAN_STORE_LIMITS,
  LIMIT_KEYS,
  STORE_LIMIT_KEYS,
} from '../limits';
import {
  STORE_PROVIDER_ENTITLEMENTS,
  entitlementForProviderSlug,
  entitlementForStoreKind,
  isStoreProviderKind,
} from '../store-providers';

describe('store provider entitlements (Boss D1/D10/D16)', () => {
  it('maps every connectable kind to a feature key + limit key', () => {
    expect(Object.keys(STORE_PROVIDER_ENTITLEMENTS).sort()).toEqual([
      'CUSTOM',
      'SHOPIFY',
      'WOOCOMMERCE',
    ]);
    expect(STORE_PROVIDER_ENTITLEMENTS.WOOCOMMERCE).toEqual({
      featureKey: 'admin_woocommerce_stores',
      limitKey: 'woocommerce_stores',
    });
    expect(STORE_PROVIDER_ENTITLEMENTS.SHOPIFY).toEqual({
      featureKey: 'admin_shopify_stores',
      limitKey: 'shopify_stores',
    });
    expect(STORE_PROVIDER_ENTITLEMENTS.CUSTOM).toEqual({
      featureKey: 'admin_custom_stores',
      limitKey: 'custom_stores',
    });
  });

  it('references only catalogue feature keys and limit keys (no drift)', () => {
    for (const entitlement of Object.values(STORE_PROVIDER_ENTITLEMENTS)) {
      expect(FEATURES).toHaveProperty(entitlement.featureKey);
      expect(LIMIT_KEYS).toContain(entitlement.limitKey);
      expect(STORE_LIMIT_KEYS).toContain(entitlement.limitKey);
    }
    // No two providers share a feature key or a limit key.
    const featureKeys = Object.values(STORE_PROVIDER_ENTITLEMENTS).map(
      (e) => e.featureKey,
    );
    const limitKeys = Object.values(STORE_PROVIDER_ENTITLEMENTS).map(
      (e) => e.limitKey,
    );
    expect(new Set(featureKeys).size).toBe(featureKeys.length);
    expect(new Set(limitKeys).size).toBe(limitKeys.length);
  });

  it('resolves kinds and slugs, and returns null for NATIVE / unknown', () => {
    expect(entitlementForStoreKind('WOOCOMMERCE')?.limitKey).toBe(
      'woocommerce_stores',
    );
    expect(entitlementForStoreKind('NATIVE')).toBeNull();
    expect(entitlementForStoreKind('NOPE')).toBeNull();
    expect(entitlementForProviderSlug('shopify')?.featureKey).toBe(
      'admin_shopify_stores',
    );
    expect(entitlementForProviderSlug('unknown')).toBeNull();
    expect(isStoreProviderKind('SHOPIFY')).toBe(true);
    expect(isStoreProviderKind('NATIVE')).toBe(false);
  });
});

describe('example plan store limits (Boss D2)', () => {
  it('starts Starter 1 / Growth 2 / Scale 3 per integration, PAYG + trial 0', () => {
    expect(EXAMPLE_PLAN_STORE_LIMITS.starter).toEqual({
      woocommerce_stores: 1,
      shopify_stores: 1,
      custom_stores: 1,
    });
    expect(EXAMPLE_PLAN_STORE_LIMITS.growth).toEqual({
      woocommerce_stores: 2,
      shopify_stores: 2,
      custom_stores: 2,
    });
    expect(EXAMPLE_PLAN_STORE_LIMITS.scale).toEqual({
      woocommerce_stores: 3,
      shopify_stores: 3,
      custom_stores: 3,
    });
    expect(EXAMPLE_PLAN_STORE_LIMITS.payg).toEqual({
      woocommerce_stores: 0,
      shopify_stores: 0,
      custom_stores: 0,
    });
    expect(EXAMPLE_PLAN_STORE_LIMITS.trial).toEqual({
      woocommerce_stores: 0,
      shopify_stores: 0,
      custom_stores: 0,
    });
  });
});
