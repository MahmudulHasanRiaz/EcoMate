import { FEATURES } from '@ecomate/shared-types';
import {
  ADD_ON_BATCH,
  ADD_ON_SEED_ROWS,
  FEATURE_CONTENT,
} from './feature-content';

describe('feature-content', () => {
  it('covers every catalogue key exactly once (100 features)', () => {
    const catalogueKeys = Object.keys(FEATURES).sort();
    const contentKeys = Object.keys(FEATURE_CONTENT).sort();
    expect(contentKeys).toEqual(catalogueKeys);
    expect(contentKeys).toHaveLength(100);
  });

  // 68/28 (2026-12-09): integration_clarity added as a Tracking add-on
  // (+1 add-on) and admin_referrals merged into the single
  // storefront_referral flag (-1 initial); net catalogue stayed 96.
  // 68/29: multiple_courier_accounts added as a Courier add-on (+1).
  // 67/30: admin_activity_logs reclassified initial -> micro add-on.
  // 67/31: admin_landing_custom_code added as a micro add-on.
  // 67/32: admin_discount_campaigns split from base Coupons as a micro add-on.
  // 57/27: catalogue dedupe — duplicates merged (email/cms/import/reviews/
  // users), shipments/print/PWA/SEO/help/image-resize built-in, external
  // sync internal to provider add-ons (-15 keys).
  // 29/70 (Boss 2026-12-10 packaging alignment): 28 initial -> add-on
  // reclassifications + 15 new add-on keys (gateway_manual/cod/piprapay,
  // admin_advanced_inventory, inbox_* x5, attribution_* x3, feed_* x3);
  // catalogue 84 -> 99.
  it('classifies 29 initial / 71 add-on', () => {
    const kinds = Object.values(FEATURE_CONTENT).map((c) => c.kind);
    expect(kinds.filter((k) => k === 'initial')).toHaveLength(29);
    expect(kinds.filter((k) => k === 'add-on')).toHaveLength(71);
  });

  it('classifies merged canonical keys as initial', () => {
    for (const key of ['admin_cms', 'admin_checkout_leads', 'admin_courier', 'admin_import_products', 'admin_order_import', 'admin_users']) {
      expect(FEATURE_CONTENT[key].kind).toBe('initial');
    }
    expect(FEATURE_CONTENT.admin_cms.category).toBe('J: Marketing & Content');
    expect(FEATURE_CONTENT.admin_email_campaigns.category).toBe('J: Marketing & Content');
  });

  it('gives every feature a kind, category, scope, and withoutAccess text', () => {
    for (const [key, content] of Object.entries(FEATURE_CONTENT)) {
      expect(['initial', 'add-on']).toContain(content.kind);
      expect(content.category).toMatch(/^[A-Q]: /);
      expect(content.scope.trim().length).toBeGreaterThan(10);
      expect(content.withoutAccess.trim().length).toBeGreaterThan(10);
    }
  });

  it('classifies two_factor_auth as initial in Q: Account & Security (Boss 2026-12-07)', () => {
    expect(FEATURE_CONTENT.two_factor_auth.kind).toBe('initial');
    expect(FEATURE_CONTENT.two_factor_auth.category).toBe(
      'Q: Account & Security',
    );
    expect(FEATURE_CONTENT.two_factor_auth.scope.trim().length).toBeGreaterThan(
      10,
    );
  });

  it('classifies the Boss §0 add-on batch as add-on (19 keys) + the 4 External Stores keys + Unified Inbox', () => {
    expect(ADD_ON_BATCH.sort()).toEqual(
      [
        'storefront',
        'storefront_order_tracking',
        'storefront_flying_cart',
        'storefront_reviews',
        'storefront_wishlist',
        'storefront_referral',
        'offline_conversion',
        'integration_ga4',
        'integration_tiktok',
        'integration_meta',
        'integration_google_ads',
        'integration_clarity',
        'marketing_attribution',
        's3_storage',
        'db_backup',
        'pos_system',
        'custom_domain',
        'smtp_server',
        // Phase 9 (Boss D1): the four External Stores keys — the
        // umbrella + three per-provider store keys + the four shared
        // sync keys, sold as one add-on row per provider.
        'admin_stores',
        'admin_woocommerce_stores',
        'admin_shopify_stores',
        'admin_custom_stores',
        // Unified Inbox V1 (roadmap §7): separate add-on.
        'admin_unified_inbox',
        'multiple_courier_accounts',
        'admin_activity_logs',
        'admin_landing_custom_code',
        'admin_discount_campaigns',
        // Packaging alignment (Boss 2026-12-10): 28 reclassified
        // initial -> add-on.
        'admin_access_presets',
        'admin_size_charts',
        'admin_combos',
        'admin_price_tags',
        'admin_suppliers',
        'admin_purchases',
        'admin_accounting',
        'admin_financial_periods',
        'admin_payroll',
        'admin_employees',
        'admin_tasks',
        'admin_hr',
        'admin_hr_careers',
        'admin_email_campaigns',
        'admin_landing_pages',
        'admin_warehouses',
        'admin_inventory_valuation',
        'courier_steadfast',
        'courier_pathao',
        'courier_redx',
        'courier_carrybee',
        'admin_courier_settlement',
        'gateway_bkash',
        'gateway_nagad',
        'gateway_rocket',
        'gateway_sslcommerz',
        'gateway_surjopay',
        'gateway_aamarpay',
        // Packaging alignment (Boss 2026-12-10): 15 new add-on keys.
        'gateway_manual',
        'gateway_cod',
        'gateway_piprapay',
        'admin_advanced_inventory',
        'inbox_facebook',
        'inbox_instagram',
        'inbox_whatsapp',
        'inbox_tiktok',
        'inbox_website_chat',
        'attribution_meta',
        'attribution_google',
        'attribution_tiktok',
        'feed_meta',
        'feed_google',
        'feed_tiktok',
        // Store migration (Boss 2026-12-21): explicit-only add-on.
        'store_migration',
      ].sort(),
    );
  });

  it('records website live chat as requiring storefront, without gating the Inbox add-on (Boss 2026-12-06)', () => {
    // Exact catalogue key: storefront_live_chat, dependencies
    // ['storefront', 'admin_unified_inbox'] in shared-types. Platform
    // content mirrors it as dependency-gated initial, not a separate
    // purchasable add-on.
    expect(FEATURE_CONTENT.storefront_live_chat.kind).toBe('initial');
    // The dependency is channel-activation metadata only: Inbox stays
    // its own add-on row granting just admin_unified_inbox, purchasable
    // without Storefront.
    const row = ADD_ON_SEED_ROWS.find(
      (r) => r.slug === 'admin-unified-inbox',
    );
    expect(row?.features).toEqual(['admin_unified_inbox', 'inbox_facebook', 'inbox_instagram', 'inbox_whatsapp', 'inbox_tiktok', 'inbox_website_chat']);
  });

  it('classifies admin_email_campaigns as add-on (Boss 2026-12-10); PWA/SEO are built-in (no flag)', () => {
    expect(FEATURE_CONTENT.admin_email_campaigns.kind).toBe('add-on');
    expect(FEATURE_CONTENT).not.toHaveProperty('pwa_setup');
    expect(FEATURE_CONTENT).not.toHaveProperty('seo_suite');
  });

  it('classifies the four External Stores keys as add-ons in category P (Phase 9, Boss D1)', () => {
    for (const key of [
      'admin_stores',
      'admin_woocommerce_stores',
      'admin_shopify_stores',
      'admin_custom_stores',
    ]) {
      expect(FEATURE_CONTENT[key].kind).toBe('add-on');
      expect(FEATURE_CONTENT[key].category).toBe('P: External Stores');
      expect(FEATURE_CONTENT[key].scope.trim().length).toBeGreaterThan(10);
      expect(FEATURE_CONTENT[key].withoutAccess.trim().length).toBeGreaterThan(
        10,
      );
    }
  });

  it('seeds one private per-provider store row, each granting its provider key (sync internal) + its own 3-store limit (Boss D1/D2/D9/D16)', () => {
    const bySlug = new Map(ADD_ON_SEED_ROWS.map((row) => [row.slug, row]));
    for (const [slug, providerKey, limitKey] of [
      ['woocommerce-stores', 'admin_woocommerce_stores', 'woocommerce_stores'],
      ['shopify-stores', 'admin_shopify_stores', 'shopify_stores'],
      ['custom-stores', 'admin_custom_stores', 'custom_stores'],
    ] as const) {
      const row = bySlug.get(slug);
      expect(row).toBeDefined();
      expect(row?.price).toBe(499);
      expect(row?.features).toEqual([
        'admin_stores',
        providerKey,
      ]);
      expect(row?.limits).toEqual({ [limitKey]: 3 });
      expect(row?.isPublic).toBe(false);
    }
    // No shared row survives: a tenant can be granted Woo without
    // Shopify and vice versa, each with its own store limit.
    expect(bySlug.get('external-stores')).toBeUndefined();
  });

  it('seeds the un-enforced infra add-ons + the three per-provider store rows as private; sellable modules public (fix #5, modules public 2026-12-13)', () => {
    const bySlug = new Map(ADD_ON_SEED_ROWS.map((row) => [row.slug, row]));
    for (const slug of [
      's3-storage',
      'offline-conversion',
      'woocommerce-stores',
      'shopify-stores',
      'custom-stores',
      'multiple-courier-accounts',
      'admin-activity-logs',
      'admin-landing-custom-code',
      'admin-discount-campaigns',
    ]) {
      expect(bySlug.get(slug)?.isPublic).toBe(false);
    }
    for (const row of ADD_ON_SEED_ROWS) {
      if (row.isPublic === false) continue;
      expect(row.isPublic ?? true).toBe(true);
    }
    // 53 private rows before 2026-12-13, minus the four sellable
    // modules flipped public so builder + signup + invoice share the
    // console price (Unified Inbox, HR, Accounting, Landing Pages).
    expect(
      ADD_ON_SEED_ROWS.filter((row) => row.isPublic === false),
    ).toHaveLength(50);
    for (const slug of [
      'admin-unified-inbox',
      'admin-hr',
      'admin-accounting',
      'admin-landing-pages',
    ]) {
      expect(bySlug.get(slug)?.isPublic).toBe(true);
    }
    // db-backup flipped public 2026-12-10: backup/restore enforcement
    // is wired. Price stays the 199 placeholder (console-editable).
    expect(bySlug.get('db-backup')).toMatchObject({
      price: 199,
      features: ['db_backup'],
      isPublic: true,
    });
  });

  it('seeds Custom Landing Page as a private micro add-on granting only the custom-code flag (template stays in Landing Pages)', () => {
    expect(FEATURE_CONTENT.admin_landing_pages.kind).toBe('add-on');
    expect(FEATURE_CONTENT.admin_landing_custom_code.kind).toBe('add-on');
    expect(FEATURES.admin_landing_custom_code.dependencies).toEqual([
      'admin_landing_pages',
    ]);
    const row = ADD_ON_SEED_ROWS.find(
      (r) => r.slug === 'admin-landing-custom-code',
    );
    expect(row).toMatchObject({
      name: 'Custom Landing Page',
      price: 149,
      features: ['admin_landing_custom_code'],
      isPublic: false,
    });
  });

  it('seeds Microsoft Clarity at the Boss-approved placeholder 149 BDT/month (console-editable, create-only seed)', () => {
    const row = ADD_ON_SEED_ROWS.find((r) => r.slug === 'integration-clarity');
    expect(row).toMatchObject({
      name: 'Microsoft Clarity',
      price: 149,
      features: ['integration_clarity'],
    });
    expect(row?.isPublic ?? true).toBe(true);
  });


  it('seeds one add-on row per batch feature with a positive placeholder price', () => {
    // Shared umbrella key appears in several per-provider rows, so coverage is
    // compared as a SET, not a list.
    const covered = [...new Set(ADD_ON_SEED_ROWS.flatMap((row) => row.features))].sort();
    expect(covered).toEqual([...ADD_ON_BATCH].sort());
    const slugs = new Set<string>();
    for (const row of ADD_ON_SEED_ROWS) {
      // store-migration is the deliberate price-0 console unlock.
      if (row.slug === 'store-migration') {
        expect(row.price).toBe(0);
        expect(row.isPublic).toBe(false);
      } else {
        expect(row.price).toBeGreaterThan(0);
      }
      expect(row.slug).toMatch(/^[a-z0-9-]+$/);
      expect(slugs.has(row.slug)).toBe(false);
      slugs.add(row.slug);
      // Slug follows the convert-flow derivation (featureKey _ → -) for
      // single-feature rows. The per-provider store rows are the
      // documented multi-feature exception (Phase 9, Boss D1).
      if (row.features.length === 1) {
        expect(row.slug).toBe(row.features[0].replace(/_/g, '-'));
      }
    }
  });

  it('classifies multiple_courier_accounts as a private Courier add-on with the Clarity-pattern placeholder price', () => {
    expect(FEATURE_CONTENT.multiple_courier_accounts.kind).toBe('add-on');
    expect(FEATURE_CONTENT.multiple_courier_accounts.category).toBe(
      'L: Courier Services',
    );
    const row = ADD_ON_SEED_ROWS.find(
      (r) => r.slug === 'multiple-courier-accounts',
    );
    expect(row?.features).toEqual(['multiple_courier_accounts']);
    expect(row?.price).toBe(149);
    expect(row?.isPublic).toBe(false);
    // No limit grant: the courier_accounts_per_courier cap is per-plan config
    // (blank = unlimited) and must not be capped by the add-on row.
    expect(row?.limits).toBeUndefined();
  });

  it('classifies the 15 packaging-alignment keys as add-ons with catalogue dependencies (Boss 2026-12-10)', () => {
    for (const key of [
      'gateway_manual',
      'gateway_cod',
      'gateway_piprapay',
      'admin_advanced_inventory',
      'inbox_facebook',
      'inbox_instagram',
      'inbox_whatsapp',
      'inbox_tiktok',
      'inbox_website_chat',
      'attribution_meta',
      'attribution_google',
      'attribution_tiktok',
      'feed_meta',
      'feed_google',
      'feed_tiktok',
    ]) {
      expect(FEATURE_CONTENT[key].kind).toBe('add-on');
    }
    expect(FEATURES.gateway_manual.dependencies).toBeUndefined();
    expect(FEATURES.gateway_cod.dependencies).toBeUndefined();
    expect(FEATURES.gateway_piprapay.dependencies).toBeUndefined();
    expect(FEATURES.admin_advanced_inventory.dependencies).toEqual([
      'admin_inventory',
    ]);
    expect(FEATURES.inbox_facebook.dependencies).toEqual([
      'admin_unified_inbox',
    ]);
    expect(FEATURES.inbox_website_chat.dependencies).toEqual([
      'admin_unified_inbox',
      'storefront',
    ]);
    expect(FEATURES.attribution_meta.dependencies).toEqual([
      'marketing_attribution',
    ]);
    expect(FEATURES.feed_meta.dependencies).toEqual(['admin_product_feeds']);
  });
});
