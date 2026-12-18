import { describe, it, expect } from 'vitest';
import { FeatureFlagsService } from '../index';

describe('FeatureFlagsService', () => {
  describe('setFeatures / canUse', () => {
    it('allows feature in active set', () => {
      const svc = new FeatureFlagsService();
      svc.setFeatures(['storefront', 'admin_products']);
      expect(svc.canUse('storefront')).toBe(true);
      expect(svc.canUse('admin_products')).toBe(true);
    });

    it('denies feature not in active set', () => {
      const svc = new FeatureFlagsService();
      svc.setFeatures(['storefront']);
      expect(svc.canUse('pos_system')).toBe(false);
    });

    it('returns empty array before any features are set', () => {
      const svc = new FeatureFlagsService();
      expect(svc.getActiveFeatures()).toEqual([]);
    });

    it('getActiveFeatures returns active features', () => {
      const svc = new FeatureFlagsService();
      svc.setFeatures(['a', 'b', 'c']);
      expect(svc.getActiveFeatures()).toEqual(['a', 'b', 'c']);
    });

    it('denies a child granted without its catalogue parent', () => {
      const svc = new FeatureFlagsService();
      svc.setFeatures(['admin_inventory_valuation']);
      expect(svc.canUse('admin_inventory_valuation')).toBe(false);
      expect(svc.getActiveFeatures()).toEqual([]);
    });

    it('denies a child whose grandparent is missing (transitive)', () => {
      const svc = new FeatureFlagsService();
      // admin_inventory_valuation -> admin_inventory -> admin_products
      svc.setFeatures(['admin_inventory_valuation', 'admin_inventory']);
      expect(svc.canUse('admin_inventory_valuation')).toBe(false);
      svc.setFeatures([
        'admin_inventory_valuation',
        'admin_inventory',
        'admin_products',
      ]);
      expect(svc.canUse('admin_inventory_valuation')).toBe(true);
    });

    it('wildcard satisfies every prerequisite', () => {
      const svc = new FeatureFlagsService();
      svc.setFeatures(['*']);
      expect(svc.canUse('admin_inventory_valuation')).toBe(true);
    });
  });

  describe('initialize', () => {
    it('sets active features and returns validated list', () => {
      const svc = new FeatureFlagsService();
      const result = svc.initialize(['storefront', 'admin_products']);
      expect(result).toEqual(['storefront', 'admin_products']);
      expect(svc.canUse('storefront')).toBe(true);
    });
  });

  describe('validateDependencies', () => {
    it('keeps features with met dependencies', () => {
      const svc = new FeatureFlagsService();
      const result = svc.validateDependencies(['storefront', 'gateway_bkash']);
      expect(result).toContain('storefront');
      expect(result).toContain('gateway_bkash');
    });

    it('excludes features with unmet dependencies', () => {
      const svc = new FeatureFlagsService();
      // storefront_reviews -> storefront. (gateway_bkash declares no
      // dependencies in the catalogue, so it cannot prove this.)
      const result = svc.validateDependencies(['storefront_reviews']);
      expect(result).not.toContain('storefront_reviews');
    });

    it('handles chain dependency — removes cascading features', () => {
      const svc = new FeatureFlagsService();
      // Two-level chain: admin_discount_campaigns -> admin_coupons ->
      // admin_products + admin_orders. Grandparents missing -> the
      // parent is removed first, then the child (iteration needed).
      const result = svc.validateDependencies([
        'admin_discount_campaigns',
        'admin_coupons',
      ]);
      expect(result).not.toContain('admin_coupons');
      expect(result).not.toContain('admin_discount_campaigns');
    });

    it('keeps features with no dependencies', () => {
      const svc = new FeatureFlagsService();
      const result = svc.validateDependencies(['storefront', 'admin_products', 'admin_orders']);
      expect(result).toEqual(['storefront', 'admin_products', 'admin_orders']);
    });

    it('iterate until stable — deps resolved when feature with shared dep excluded', () => {
      const svc = new FeatureFlagsService();
      // Both storefront_reviews and storefront_referral depend on storefront
      // Input has all deps met → all kept
      const result = svc.validateDependencies([
        'storefront',
        'storefront_reviews',
        'storefront_referral',
      ]);
      expect(result).toEqual([
        'storefront',
        'storefront_reviews',
        'storefront_referral',
      ]);
    });
  });
});
