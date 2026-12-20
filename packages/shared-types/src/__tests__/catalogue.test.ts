import { describe, it, expect } from 'vitest';
import { FEATURES, type FeatureFlag } from '../feature-catalogue';
import { ClientConfig } from '../client-config';

describe('shared-types', () => {
  describe('FEATURES', () => {
    it('has 99 features', () => {
      // 84 + 15 packaging-alignment add-on keys (Boss 2026-12-10):
      // gateway_manual/cod/piprapay, admin_advanced_inventory,
      // inbox_* x5, attribution_* x3, feed_* x3.
      expect(Object.keys(FEATURES).length).toBe(100);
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
      // Packaging-alignment dependencies (Boss 2026-12-10).
      expect(FEATURES['gateway_manual'].dependencies).toBeUndefined();
      expect(FEATURES['gateway_cod'].dependencies).toBeUndefined();
      expect(FEATURES['gateway_piprapay'].dependencies).toEqual([
        'storefront',
      ]);
      expect(FEATURES['admin_advanced_inventory'].dependencies).toEqual([
        'admin_inventory',
      ]);
      for (const key of [
        'inbox_facebook',
        'inbox_instagram',
        'inbox_whatsapp',
        'inbox_tiktok',
      ]) {
        expect(FEATURES[key].dependencies).toEqual(['admin_unified_inbox']);
      }
      expect(FEATURES['inbox_website_chat'].dependencies).toEqual([
        'admin_unified_inbox',
        'storefront',
      ]);
      for (const key of [
        'attribution_meta',
        'attribution_google',
        'attribution_tiktok',
      ]) {
        expect(FEATURES[key].dependencies).toEqual([
          'marketing_attribution',
        ]);
      }
      for (const key of ['feed_meta', 'feed_google', 'feed_tiktok']) {
        expect(FEATURES[key].dependencies).toEqual(['admin_product_feeds']);
      }
    });

    it('registers merged canonical keys, duplicates gone', () => {
      for (const key of ['admin_cms','admin_checkout_leads','admin_courier','admin_email_campaigns','admin_import_products','admin_order_import','admin_users','storefront_reviews','storefront_referral']) {
        expect(FEATURES).toHaveProperty(key);
      }
      for (const key of ['admin_campaigns','admin_cms_pages','admin_import','admin_reviews','admin_staff_users','admin_shipments','admin_print','pwa_setup','seo_suite','admin_help_center','image_resize_proxy','store_product_sync','store_order_sync','store_stock_sync','admin_sync_center']) {
        expect(FEATURES).not.toHaveProperty(key);
      }
      expect(FEATURES['admin_email_campaigns'].dependencies).toBeUndefined();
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
      expect(FEATURES).toHaveProperty('admin_users');
      expect(FEATURES['admin_users'].enabled).toBe(true);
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

    it('registers the four external-stores keys with the exact upstream dependencies (Phase 9, Boss D1)', () => {
      for (const key of [
        'admin_stores',
        'admin_woocommerce_stores',
        'admin_shopify_stores',
        'admin_custom_stores',
      ]) {
        expect(FEATURES).toHaveProperty(key);
        expect(FEATURES[key].enabled).toBe(true);
      }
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
