import { describe, it, expect } from 'vitest';
import { FEATURES, type FeatureFlag } from '../feature-catalogue';
import { ClientConfig } from '../client-config';

describe('shared-types', () => {
  describe('FEATURES', () => {
    it('has 99 features', () => {
      // Was 93 in the mirror / 94 on staging (both stale — the catalogue
      // already held 95 before this addition) + two_factor_auth (Account
      // & Security 2FA, Boss 2026-12-07).
      expect(Object.keys(FEATURES).length).toBe(99);
      // Discount Campaigns micro add-on depends on base Coupons.
      expect(FEATURES['admin_discount_campaigns'].dependencies).toEqual([
        'admin_coupons',
      ]);
      // Custom Landing Page micro add-on depends on the main builder.
      expect(FEATURES['admin_landing_custom_code'].dependencies).toEqual([
        'admin_landing_pages',
      ]);
      expect(FEATURES).toHaveProperty('two_factor_auth');
      expect(FEATURES['two_factor_auth'].enabled).toBe(true);
      expect(FEATURES['two_factor_auth'].dependencies).toBeUndefined();
    });

    it('registers the six backend-gated admin keys (fix #3)', () => {
      for (const key of [
        'admin_cms',
        'admin_checkout_leads',
        'admin_courier',
        'admin_shipments',
        'admin_campaigns',
        'admin_import',
      ]) {
        expect(FEATURES).toHaveProperty(key);
        expect(FEATURES[key].enabled).toBe(true);
      }
      // Dependencies derived from the gating code, not invented:
      // checkout leads convert to orders; shipments are per-order;
      // courier management is order-driven; the import engine injects
      // both the product and the order import service. Campaigns and
      // CMS have no dependency (the campaigns service never reads the
      // customers module; CMS pages + store locations stand alone).
      expect(FEATURES['admin_checkout_leads'].dependencies).toEqual([
        'admin_orders',
      ]);
      expect(FEATURES['admin_shipments'].dependencies).toEqual([
        'admin_orders',
      ]);
      expect(FEATURES['admin_courier'].dependencies).toEqual(['admin_orders']);
      expect(FEATURES['admin_import'].dependencies).toEqual([
        'admin_products',
        'admin_orders',
      ]);
      expect(FEATURES['admin_campaigns'].dependencies).toBeUndefined();
      expect(FEATURES['admin_cms'].dependencies).toBeUndefined();
    });

    it('has storefront and admin features', () => {
      expect(FEATURES).toHaveProperty('storefront');
      expect(FEATURES).toHaveProperty('admin_products');
      expect(FEATURES).toHaveProperty('admin_accounting');
    });

    it('registers HR umbrella + staff-user features (P0-I)', () => {
      expect(FEATURES).toHaveProperty('admin_hr');
      expect(FEATURES['admin_hr'].enabled).toBe(true);
      expect(FEATURES['admin_hr'].dependencies).toBeUndefined();
      expect(FEATURES).toHaveProperty('admin_staff_users');
      expect(FEATURES['admin_staff_users'].enabled).toBe(true);
      expect(FEATURES).toHaveProperty('admin_access_presets');
      expect(FEATURES['admin_access_presets'].enabled).toBe(true);
    });

    it('storefront has no dependencies', () => {
      const f = FEATURES['storefront'];
      expect(f.key).toBe('storefront');
      expect(f.dependencies).toBeUndefined();
    });

    it('admin_purchases depends on admin_suppliers + admin_inventory', () => {
      const f = FEATURES['admin_purchases'];
      expect(f.key).toBe('admin_purchases');
      expect(f.dependencies).toContain('admin_suppliers');
      expect(f.dependencies).toContain('admin_inventory');
    });

    it('all courier features depend on admin_products + admin_orders', () => {
      const f = FEATURES['courier_steadfast'];
      expect(f.dependencies).toContain('admin_products');
      expect(f.dependencies).toContain('admin_orders');
    });

    it('pos_system depends only on admin_products', () => {
      const f = FEATURES['pos_system'];
      expect(f.dependencies).toEqual(['admin_products']);
    });

    it('registers the eight external-stores keys with the exact upstream dependencies (Phase 9, Boss D1)', () => {
      for (const key of [
        'admin_stores',
        'admin_woocommerce_stores',
        'admin_shopify_stores',
        'admin_custom_stores',
        'store_product_sync',
        'store_order_sync',
        'store_stock_sync',
        'admin_sync_center',
      ]) {
        expect(FEATURES).toHaveProperty(key);
        expect(FEATURES[key].enabled).toBe(true);
      }
      // Upstream license-types.ts: admin_stores funnels through the
      // product + order admin keys; the four sync keys funnel through
      // admin_stores only (never directly to admin_products/admin_orders).
      expect(FEATURES['admin_stores'].dependencies).toEqual([
        'admin_products',
        'admin_orders',
      ]);
      // Per-provider store keys (Boss D1): same parents as the umbrella.
      for (const key of [
        'admin_woocommerce_stores',
        'admin_shopify_stores',
        'admin_custom_stores',
      ]) {
        expect(FEATURES[key].dependencies).toEqual([
          'admin_products',
          'admin_orders',
        ]);
      }
      for (const key of [
        'store_product_sync',
        'store_order_sync',
        'store_stock_sync',
        'admin_sync_center',
      ]) {
        expect(FEATURES[key].dependencies).toEqual(['admin_stores']);
      }
    });
  });

  describe('ClientConfig interface', () => {
    it('creates a minimal client config', () => {
      const config: ClientConfig = {
        clientId: 'client-1',
        displayName: 'Test Client',
        features: { storefront: true },
        overrides: {},
      };
      expect(config.clientId).toBe('client-1');
      expect(config.displayName).toBe('Test Client');
    });

    it('creates a full client config with branding', () => {
      const config: ClientConfig = {
        clientId: 'client-2',
        displayName: 'Branded Client',
        features: { storefront: true, admin_products: true },
        overrides: {
          admin: { theme: { primary: '#000' } },
          storefront: { theme: { accent: '#fff' } },
        },
        branding: {
          primaryColor: '#ff6600',
          logo: '/logo.png',
          favicon: '/favicon.ico',
        },
      };
      expect(config.branding?.primaryColor).toBe('#ff6600');
      expect(config.branding?.logo).toBe('/logo.png');
    });
  });
});
