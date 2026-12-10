import {
  assertAttachDependencies,
  assertFeatureDependencyClosure,
  missingFeatureDependencies,
  pruneToDependencyClosure,
} from './feature-dependencies';
import { effectiveTenantFeatures } from './effective-features';

describe('feature dependency closure', () => {
  it('reports transitive missing prerequisites', () => {
    // admin_discount_campaigns -> admin_coupons -> admin_products + admin_orders
    expect(missingFeatureDependencies(['admin_discount_campaigns'])).toEqual([
      'admin_coupons',
      'admin_orders',
      'admin_products',
    ]);
    expect(
      missingFeatureDependencies([
        'admin_discount_campaigns',
        'admin_coupons',
        'admin_products',
        'admin_orders',
      ]),
    ).toEqual([]);
  });

  it('treats * as satisfying every prerequisite', () => {
    expect(missingFeatureDependencies(['admin_discount_campaigns', '*'])).toEqual([]);
    expect(() =>
      assertFeatureDependencyClosure(['*'], 'This plan'),
    ).not.toThrow();
  });

  it('rejects a non-closed plan feature set', () => {
    expect(() =>
      assertFeatureDependencyClosure(['storefront_reviews'], 'This plan'),
    ).toThrow(/missing required feature dependencies: storefront/);
  });

  it('attach: parent held via plan passes, missing parent rejects', () => {
    expect(() =>
      assertAttachDependencies(['admin_discount_campaigns'], [
        'admin_coupons',
        'admin_products',
        'admin_orders',
      ]),
    ).not.toThrow();
    expect(() =>
      assertAttachDependencies(['admin_discount_campaigns'], ['admin_products']),
    ).toThrow(/requires feature\(s\) the tenant does not have/);
  });

  it('prunes children whose prerequisites are missing, transitively', () => {
    expect(
      pruneToDependencyClosure([
        'admin_products',
        'admin_coupons', // needs admin_orders too -> pruned
        'admin_discount_campaigns', // needs admin_coupons -> pruned
      ]),
    ).toEqual(['admin_products']);
    expect(pruneToDependencyClosure(['storefront_reviews', '*'])).toEqual([
      'storefront_reviews',
      '*',
    ]);
  });

  it('registry union prunes a child granted without its parent', () => {
    expect(
      effectiveTenantFeatures({
        planFeatures: ['admin_products', 'admin_orders'],
        addOnFeatures: ['admin_discount_campaigns'],
        unlockFeatures: [],
      }),
    ).toEqual(['admin_products', 'admin_orders']);
    expect(
      effectiveTenantFeatures({
        planFeatures: ['admin_products', 'admin_orders', 'admin_coupons'],
        addOnFeatures: ['admin_discount_campaigns'],
      }),
    ).toContain('admin_discount_campaigns');
  });
});
