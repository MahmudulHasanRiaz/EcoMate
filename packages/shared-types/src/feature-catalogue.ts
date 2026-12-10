export interface FeatureFlag {
  key: string;
  enabled: boolean;
  dependencies?: string[];
}

export const FEATURES: Record<string, FeatureFlag> = {
  // ── A: Storefront (1 feature) ──
  storefront: { key: 'storefront', enabled: true },

  // ── B: Public Add-ons (5) ──
  storefront_order_tracking: { key: 'storefront_order_tracking', enabled: true, dependencies: ['storefront'] },
  storefront_flying_cart: { key: 'storefront_flying_cart', enabled: true, dependencies: ['storefront'] },
  storefront_reviews: { key: 'storefront_reviews', enabled: true, dependencies: ['storefront'] },
  storefront_wishlist: { key: 'storefront_wishlist', enabled: true, dependencies: ['storefront'] },
  storefront_referral: { key: 'storefront_referral', enabled: true, dependencies: ['storefront'] },

  // ── C: Storefront Enhancements (3) ──
  pwa_setup: { key: 'pwa_setup', enabled: true, dependencies: ['storefront'] },
  seo_suite: { key: 'seo_suite', enabled: true, dependencies: ['storefront'] },
  offline_conversion: { key: 'offline_conversion', enabled: true },

  // ── D: Tracking & Analytics Integrations (5) ──
  integration_ga4: { key: 'integration_ga4', enabled: true, dependencies: ['storefront'] },
  integration_tiktok: { key: 'integration_tiktok', enabled: true, dependencies: ['storefront'] },
  integration_meta: { key: 'integration_meta', enabled: true, dependencies: ['storefront'] },
  integration_google_ads: { key: 'integration_google_ads', enabled: true, dependencies: ['storefront'] },
  integration_clarity: { key: 'integration_clarity', enabled: true, dependencies: ['storefront'] },

  // ── E: Core Admin — Operation (13) ──
  admin_products: { key: 'admin_products', enabled: true },
  admin_orders: { key: 'admin_orders', enabled: true },
  admin_customers: { key: 'admin_customers', enabled: true },
  admin_brands: { key: 'admin_brands', enabled: true, dependencies: ['admin_products'] },
  admin_settings: { key: 'admin_settings', enabled: true },
  admin_media: { key: 'admin_media', enabled: true },
  admin_users: { key: 'admin_users', enabled: true },
  admin_staff_users: { key: 'admin_staff_users', enabled: true },
  admin_access_presets: { key: 'admin_access_presets', enabled: true },
  admin_print: { key: 'admin_print', enabled: true, dependencies: ['admin_orders'] },
  // Coupons are base unlock (included for everyone, flag-scoped).
  admin_coupons: { key: 'admin_coupons', enabled: true, dependencies: ['admin_products', 'admin_orders'] },
  // Discount Campaigns (automatic discounts): separate paid micro
  // add-on on top of Coupons. Coupons always work without it; the
  // Automatic Discounts tab + discounts API need this flag.
  admin_discount_campaigns: { key: 'admin_discount_campaigns', enabled: true, dependencies: ['admin_coupons'] },
  // Checkout leads (checkout-leads.controller: list/summary/convert to
  // order/assign/status). Depends on admin_orders: convert-to-order
  // creates an order. Added 2026-11-22 — the key was backend-gated
  // but missing from the catalogue, so no SaaS tenant could hold it.
  admin_checkout_leads: { key: 'admin_checkout_leads', enabled: true, dependencies: ['admin_orders'] },

  // ── F: Product Enhancement (6) ──
  admin_size_charts: { key: 'admin_size_charts', enabled: true, dependencies: ['admin_products'] },
  admin_combos: { key: 'admin_combos', enabled: true, dependencies: ['admin_products'] },
  admin_reviews: { key: 'admin_reviews', enabled: true, dependencies: ['storefront_reviews'] },
  admin_import_products: { key: 'admin_import_products', enabled: true, dependencies: ['admin_products'] },
  // Generic CSV import engine (import.controller, class-level): product
  // import + order import + job status. Depends on admin_products AND
  // admin_orders — the controller injects both the product and the
  // order import service. Added 2026-11-22 (was backend-gated but
  // missing from the catalogue).
  admin_import: { key: 'admin_import', enabled: true, dependencies: ['admin_products', 'admin_orders'] },
  admin_price_tags: { key: 'admin_price_tags', enabled: true, dependencies: ['admin_products'] },

  // ── G: Supply Chain (3) ──
  admin_suppliers: { key: 'admin_suppliers', enabled: true, dependencies: ['admin_products'] },
  admin_purchases: { key: 'admin_purchases', enabled: true, dependencies: ['admin_suppliers', 'admin_inventory'] },
  admin_order_import: { key: 'admin_order_import', enabled: true, dependencies: ['admin_orders'] },

  // ── H: Financial (5) ──
  admin_expenses: { key: 'admin_expenses', enabled: true },
  admin_payments: { key: 'admin_payments', enabled: true, dependencies: ['admin_orders'] },
  admin_refunds: { key: 'admin_refunds', enabled: true, dependencies: ['admin_orders'] },
  admin_accounting: { key: 'admin_accounting', enabled: true },
  admin_financial_periods: { key: 'admin_financial_periods', enabled: true, dependencies: ['admin_accounting'] },

  // ── I: HR & Operations (5) ──
  admin_payroll: { key: 'admin_payroll', enabled: true },
  admin_employees: { key: 'admin_employees', enabled: true },
  admin_tasks: { key: 'admin_tasks', enabled: true },
  admin_hr: { key: 'admin_hr', enabled: true },
  // Careers (storefront dynamic-pages round 2026-11-13, Option B split gate):
  // gates ONLY the HR-panel side (job postings + application management).
  // The storefront /careers page stays ungated; only its apply affordance
  // is conditional. Dependency is documentation only — the FeatureGuard
  // ignores dependencies, so the parent is enforced explicitly in code
  // (see careers-feature.ts in the backend job-postings module).
  admin_hr_careers: { key: 'admin_hr_careers', enabled: true, dependencies: ['admin_hr'] },

  // ── J: Marketing & Content (10) ──
  admin_email_campaigns: { key: 'admin_email_campaigns', enabled: true, dependencies: ['admin_customers'] },
  // Email campaigns API (campaigns.controller, class-level): email
  // templates + campaigns + send via the email queue. Different key
  // from admin_email_campaigns, which only gates the sidebar Marketing
  // nav. No admin_customers dependency: the service sends to ad-hoc
  // recipient lists, it never reads the customers module. Added
  // 2026-11-22 (was backend-gated but missing from the catalogue).
  admin_campaigns: { key: 'admin_campaigns', enabled: true },
  // Landing Pages (Boss 2026-12-06): Storefront-family feature with a
  // configurable maximum landing-page limit; landing-only purchase
  // without full Storefront is allowed, so NO storefront dependency.
  // Resource/pricing measured like Storefront. Polish post-production.
  admin_landing_pages: { key: 'admin_landing_pages', enabled: true },
  // Custom Landing Page (micro add-on): full custom HTML/CSS/JS mode of
  // the landing builder. Template/ready-made mode stays in the main
  // admin_landing_pages feature; custom code needs this flag on top.
  // Depends on admin_landing_pages — no builder, no custom mode.
  admin_landing_custom_code: { key: 'admin_landing_custom_code', enabled: true, dependencies: ['admin_landing_pages'] },
  admin_cms_pages: { key: 'admin_cms_pages', enabled: true },
  // CMS pages + store locations (cms-pages.controller + store-locations.
  // controller — 5 gated routes each). Different key from
  // admin_cms_pages, which no backend route gates. Added 2026-11-22
  // (was backend-gated but missing from the catalogue).
  admin_cms: { key: 'admin_cms', enabled: true },
  admin_product_feeds: { key: 'admin_product_feeds', enabled: true, dependencies: ['admin_products'] },
  marketing_attribution: { key: 'marketing_attribution', enabled: true },
  // Unified Inbox V1 (roadmap §7): Messenger/Instagram/WhatsApp/TikTok/
  // Website chat in one admin workplace. Separate add-on — never in the
  // default/trial bundle (excluded in the platform seed's trial v1).
  admin_unified_inbox: { key: 'admin_unified_inbox', enabled: true },
  // Website live chat (Boss 2026-12-06): Unified Inbox feature that
  // additionally requires Storefront. Default ON when both exist;
  // enforced in backend websiteChatEnabled(), not by blocking the
  // Inbox add-on purchase itself.
  storefront_live_chat: { key: 'storefront_live_chat', enabled: true, dependencies: ['storefront', 'admin_unified_inbox'] },

  // ── K: Inventory & Fulfillment (10) ──
  admin_inventory: { key: 'admin_inventory', enabled: true, dependencies: ['admin_products'] },
  admin_warehouses: { key: 'admin_warehouses', enabled: true, dependencies: ['admin_inventory'] },
  admin_inventory_valuation: { key: 'admin_inventory_valuation', enabled: true, dependencies: ['admin_inventory'] },
  admin_dispatch: { key: 'admin_dispatch', enabled: true, dependencies: ['admin_products', 'admin_orders'] },
  admin_packing: { key: 'admin_packing', enabled: true, dependencies: ['admin_orders'] },
  admin_barcode_search: { key: 'admin_barcode_search', enabled: true, dependencies: ['admin_products'] },
  admin_incomplete_orders: { key: 'admin_incomplete_orders', enabled: true, dependencies: ['admin_orders'] },
  admin_global_search: { key: 'admin_global_search', enabled: true },
  admin_tracking: { key: 'admin_tracking', enabled: true },
  // Shipments + shipping setup (shipment.controller + shipping.
  // controller, class-level): per-order shipment records, shipping
  // options, and delivery zones. Depends on admin_orders: shipments
  // are recorded per order. Added 2026-11-22 (was backend-gated but
  // missing from the catalogue).
  admin_shipments: { key: 'admin_shipments', enabled: true, dependencies: ['admin_orders'] },

  // ── L: Courier Services (7) ──
  courier_steadfast: { key: 'courier_steadfast', enabled: true, dependencies: ['admin_products', 'admin_orders'] },
  courier_pathao: { key: 'courier_pathao', enabled: true, dependencies: ['admin_products', 'admin_orders'] },
  courier_redx: { key: 'courier_redx', enabled: true, dependencies: ['admin_products', 'admin_orders'] },
  courier_carrybee: { key: 'courier_carrybee', enabled: true, dependencies: ['admin_products', 'admin_orders'] },

  // Courier Settlement & Invoice Management (PRD §5–§14) — depends on accounting + orders
  admin_courier_settlement: { key: 'admin_courier_settlement', enabled: true, dependencies: ['admin_accounting', 'admin_orders'] },

  // Courier management (courier-manager, courier-customer-history, and
  // courier controllers, class-level): courier accounts + credentials,
  // consignment tracking, delivery webhooks, and the customer-history
  // phone lookup. Depends on admin_orders: tracking and history are
  // per-order / per-delivery. Added 2026-11-22 (was backend-gated but
  // missing from the catalogue).
  admin_courier: { key: 'admin_courier', enabled: true, dependencies: ['admin_orders'] },

  // Multiple Courier Accounts (add-on): more than one named credential
  // account per courier (CourierCredentialSet), with per-account dispatch
  // selection and settlement reporting. Depends on admin_courier — the
  // accounts live inside courier management; without it there is no
  // courier surface to multiply. The per-plan count cap is the
  // `courier_accounts_per_courier` limit key (packages/shared-types/src/limits.ts);
  // absent/blank = unlimited, existing accounts are grandfathered.
  multiple_courier_accounts: { key: 'multiple_courier_accounts', enabled: true, dependencies: ['admin_courier'] },

  // ── M: Payment Gateways (6) ──
  gateway_bkash: { key: 'gateway_bkash', enabled: true, dependencies: ['storefront'] },
  gateway_nagad: { key: 'gateway_nagad', enabled: true, dependencies: ['storefront'] },
  gateway_rocket: { key: 'gateway_rocket', enabled: true, dependencies: ['storefront'] },
  gateway_sslcommerz: { key: 'gateway_sslcommerz', enabled: true, dependencies: ['storefront'] },
  gateway_surjopay: { key: 'gateway_surjopay', enabled: true, dependencies: ['storefront'] },
  gateway_aamarpay: { key: 'gateway_aamarpay', enabled: true, dependencies: ['storefront'] },

  // ── N: Admin Tools (5) ──
  admin_notifications: { key: 'admin_notifications', enabled: true },
  admin_blocking: { key: 'admin_blocking', enabled: true },
  admin_analytics: { key: 'admin_analytics', enabled: true },
  admin_activity_logs: { key: 'admin_activity_logs', enabled: true },
  admin_help_center: { key: 'admin_help_center', enabled: true },

  // ── O: Infrastructure (6) ──
  image_resize_proxy: { key: 'image_resize_proxy', enabled: true },
  pos_system: { key: 'pos_system', enabled: true, dependencies: ['admin_products'] },
  smtp_server: { key: 'smtp_server', enabled: true },
  s3_storage: { key: 's3_storage', enabled: true },
  db_backup: { key: 'db_backup', enabled: true },
  custom_domain: { key: 'custom_domain', enabled: true },

  // ── P: External Stores (8) ──
  // Central commerce (Phase 9, multi-tenant first): connecting external
  // WooCommerce / Shopify / custom-bridge stores and syncing products,
  // orders and stock with them. Dependencies are the EXACT upstream
  // mapping (license-types.ts): everything funnels through admin_stores.
  // Note: FeatureGuard ignores dependencies today (ruling D11) — the
  // per-provider add-on bundles (one per provider, each granting its
  // provider store key + the four shared sync keys) mitigate that in
  // practice; do not rely on the guard to enforce these parents.
  //
  // Per-provider split (Boss D1/D10, 2026-11-30): WooCommerce, Shopify
  // and custom-bridge stores are SEPARATE features, each independently
  // grantable with its own store limit — the old single shared
  // `external-stores` add-on / `external_stores` limit pool is gone.
  // The four sync keys stay SHARED (provider-agnostic): the sync engine
  // branches on capabilities, never on slug, so splitting them per
  // provider would fork the gating for no gain. Per-provider gating of
  // the shared keys happens at runtime instead — connect checks the
  // provider's store key, and the sync queues check it per store
  // (see STORE_PROVIDER_ENTITLEMENTS in store-providers.ts).
  //
  // D9 (grant constraint, recorded not code-enforced — there is no
  // separate dependency-enforcement system): no plan or add-on may
  // grant a sync key without that provider's store feature. In
  // practice that means a sync key is only ever granted inside a
  // per-provider bundle that also grants the provider's store key.
  admin_stores: { key: 'admin_stores', enabled: true, dependencies: ['admin_products', 'admin_orders'] },
  admin_woocommerce_stores: { key: 'admin_woocommerce_stores', enabled: true, dependencies: ['admin_products', 'admin_orders'] },
  admin_shopify_stores: { key: 'admin_shopify_stores', enabled: true, dependencies: ['admin_products', 'admin_orders'] },
  admin_custom_stores: { key: 'admin_custom_stores', enabled: true, dependencies: ['admin_products', 'admin_orders'] },
  store_product_sync: { key: 'store_product_sync', enabled: true, dependencies: ['admin_stores'] },
  store_order_sync: { key: 'store_order_sync', enabled: true, dependencies: ['admin_stores'] },
  store_stock_sync: { key: 'store_stock_sync', enabled: true, dependencies: ['admin_stores'] },
  admin_sync_center: { key: 'admin_sync_center', enabled: true, dependencies: ['admin_stores'] },

  // ── Q: Account & Security (1) ──
  // Two-factor authentication (TOTP) for every tenant user/staff
  // (Boss 2026-12-07): enrolment/verify/disable/backup codes in the
  // tenant admin Account & Security page only — user scope, never the
  // employee profile (Boss 2026-12-07). Wired to the central Better
  // Auth twoFactor plugin (auth-service). No dependencies: account
  // security is per-user, not a module. Initial (in the trial bundle):
  // a security control, not an add-on — an operator can still exclude
  // it per plan from the console plan editor, and the UI hides it at
  // runtime when absent.
  two_factor_auth: { key: 'two_factor_auth', enabled: true },
};

export const FEATURE_KEYS = Object.keys(FEATURES);

/**
 * Dependency lookup, derived from the FEATURES record — the single source
 * of truth. A hand-maintained copy used to live here and disagreed with
 * FEATURES on 5 keys (admin_barcode_search + the four couriers); the
 * derived map cannot drift. Keys without dependencies are absent.
 */
export const DEPENDENCY_MAP: Record<string, string[]> = Object.fromEntries(
  Object.values(FEATURES)
    .filter((feature) => feature.dependencies?.length)
    .map((feature) => [feature.key, [...(feature.dependencies as string[])]]),
);
