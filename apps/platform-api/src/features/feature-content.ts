/**
 * Feature content for the console Features page (Boss point 1, 2026-11-21).
 *
 * Single source of truth for the SEED + MIGRATION BACKFILL defaults:
 * - `kind`: Boss's final classification (spec §0) — 'initial' = in the
 *   base plan, 'add-on' = sold separately. The seed sets it on create;
 *   the operator may change it from the console afterwards (the seed
 *   never overwrites it).
 * - `category`: the A–Q catalogue grouping (spec §2). Stored on the
 *   Feature row; the console groups the list by it.
 * - `scope` / `withoutAccess`: EN-ONLY text for the i-button (Boss
 *   decision 7 — Bangla comes with the future multi-lingual system).
 *   Drafted from what each feature actually gates (RequiresFeature
 *   usages in apps/backend, the admin feature-unavailable messages,
 *   and the catalogue). Three catalogue flags have no direct code gate
 *   today (s3_storage, offline_conversion) —
 *   their text follows the flag's name and
 *   purpose; it stays editable from the console.
 *
 * The DB row is the source of truth once set; this file only supplies
 * the defaults. The backfill migration
 * (20261121170100_features_kind_backfill) is generated from this file
 * so the two can never disagree.
 */

export type FeatureKindLabel = 'initial' | 'add-on';

export interface FeatureContent {
  kind: FeatureKindLabel;
  /** 'A: Storefront' … 'O: Infrastructure' — sorts alphabetically A–O. */
  category: string;
  /** What the feature covers. */
  scope: string;
  /** What a tenant WITHOUT the feature cannot see or do. */
  withoutAccess: string;
}

const INITIAL: FeatureKindLabel = 'initial';
const ADD_ON: FeatureKindLabel = 'add-on';

export const FEATURE_CONTENT: Record<string, FeatureContent> = {
  // ── A: Storefront (1) ──
  storefront: {
    kind: ADD_ON,
    category: 'A: Storefront',
    scope:
      "The public online store: product pages, cart, checkout, and customer ordering on the tenant's storefront URL.",
    withoutAccess:
      "The public storefront URL shows a 'storefront not enabled' page — visitors cannot browse products or place orders. The admin panel and POS keep working.",
  },

  // ── B: Public Add-ons (5) ──
  storefront_order_tracking: {
    kind: ADD_ON,
    category: 'B: Public Add-ons',
    scope:
      'Public order tracking: customers look up their order status from the storefront without signing in.',
    withoutAccess:
      'Customers cannot track orders from the storefront; order status is only visible to staff in the admin panel.',
  },
  storefront_flying_cart: {
    kind: ADD_ON,
    category: 'B: Public Add-ons',
    scope:
      'The flying-cart drawer: a slide-out mini cart on the storefront so customers review and edit the cart without leaving the page.',
    withoutAccess:
      'No slide-out cart drawer; customers manage the cart only on the cart page.',
  },
  storefront_reviews: {
    kind: ADD_ON,
    category: 'B: Public Add-ons',
    scope:
      'Public product reviews on the storefront: customers submit star ratings and written reviews, staff moderate them from the admin panel.',
    withoutAccess:
      'No review form or review list on product pages; the admin review moderation screens are hidden too.',
  },
  storefront_wishlist: {
    kind: ADD_ON,
    category: 'B: Public Add-ons',
    scope:
      'The customer wishlist: shoppers save products to a personal wishlist on the storefront.',
    withoutAccess:
      'No wishlist button on products and no wishlist page for customers.',
  },
  storefront_referral: {
    kind: ADD_ON,
    category: 'B: Public Add-ons',
    scope:
      'The public referral program: customers share referral links and earn rewards when friends order.',
    withoutAccess:
      'No referral links or rewards on the storefront; the admin referral screens are hidden too.',
  },

  // ── C: Storefront Enhancements (1) ──
  offline_conversion: {
    kind: ADD_ON,
    category: 'C: Storefront Enhancements',
    scope:
      'Server-side offline conversion tracking: order events are sent from the server to ad platforms (Meta CAPI and similar) so ads are measured even when browser tracking is blocked.',
    withoutAccess:
      'No server-side conversion events are sent; ad platforms only see browser-side events, so reported conversions can undercount.',
  },

  // ── D: Tracking & Analytics Integrations (5) ──
  integration_ga4: {
    kind: ADD_ON,
    category: 'D: Tracking & Analytics Integrations',
    scope:
      'Google Analytics 4 on the storefront: page views, product views, and purchase events sent to GA4.',
    withoutAccess:
      'No GA4 tracking on the storefront; traffic and sales do not appear in Google Analytics.',
  },
  integration_tiktok: {
    kind: ADD_ON,
    category: 'D: Tracking & Analytics Integrations',
    scope:
      'TikTok Pixel and events on the storefront: page views and purchases sent to TikTok for ad measurement.',
    withoutAccess:
      'No TikTok Pixel on the storefront; TikTok ads cannot measure storefront purchases.',
  },
  integration_meta: {
    kind: ADD_ON,
    category: 'D: Tracking & Analytics Integrations',
    scope:
      'Meta Pixel and Conversions API on the storefront: page views and purchases sent to Meta for ad measurement and optimisation.',
    withoutAccess:
      'No Meta Pixel or Conversions API on the storefront; Meta ads cannot measure storefront purchases.',
  },
  integration_google_ads: {
    kind: ADD_ON,
    category: 'D: Tracking & Analytics Integrations',
    scope:
      'Google Ads conversion tracking on the storefront: purchases reported back to Google Ads.',
    withoutAccess:
      'No Google Ads conversion tracking; purchases are not reported to Google Ads.',
  },
  integration_clarity: {
    kind: ADD_ON,
    category: 'D: Tracking & Analytics Integrations',
    scope:
      'Microsoft Clarity on the storefront: heatmaps and session recordings of shopper behaviour.',
    withoutAccess:
      'No Microsoft Clarity on the storefront; no heatmaps or session recordings.',
  },

  // ── E: Core Admin — Operation (11) ──
  admin_products: {
    kind: INITIAL,
    category: 'E: Core Admin — Operation',
    scope:
      'Product management in the admin panel: create and edit products, variants, prices, and stock.',
    withoutAccess:
      'No product screens in the admin panel; products cannot be created, edited, or stocked.',
  },
  admin_orders: {
    kind: INITIAL,
    category: 'E: Core Admin — Operation',
    scope:
      'Order management in the admin panel: view, confirm, dispatch, and cancel orders, and take phone orders.',
    withoutAccess:
      'No order screens in the admin panel; orders cannot be viewed or managed by staff.',
  },
  admin_customers: {
    kind: INITIAL,
    category: 'E: Core Admin — Operation',
    scope:
      'Customer management in the admin panel: customer records, order history, and notes.',
    withoutAccess:
      'No customer screens in the admin panel; customer records and history are hidden.',
  },
  admin_brands: {
    kind: INITIAL,
    category: 'E: Core Admin — Operation',
    scope:
      'Brand management: brands linked to products and shown on the storefront.',
    withoutAccess:
      'No brand screens; products cannot be grouped or filtered by brand.',
  },
  admin_settings: {
    kind: INITIAL,
    category: 'E: Core Admin — Operation',
    scope:
      'Store settings in the admin panel: store profile, checkout, notifications, and general configuration.',
    withoutAccess:
      'No settings screens; store configuration cannot be changed.',
  },
  admin_media: {
    kind: INITIAL,
    category: 'E: Core Admin — Operation',
    scope: 'The media library: upload and organise product images and files.',
    withoutAccess:
      'No media library; images can only be attached per product, not managed centrally.',
  },
  admin_users: {
    kind: INITIAL,
    category: 'E: Core Admin — Operation',
    scope:
      'User management: staff accounts, roles, and access for the admin panel.',
    withoutAccess:
      'No user management; no new staff accounts can be created and roles cannot be changed.',
  },
  admin_access_presets: {
    kind: ADD_ON,
    category: 'E: Core Admin — Operation',
    scope:
      'Access presets: reusable permission bundles assigned to staff roles.',
    withoutAccess:
      'No access presets; permissions must be set per user.',
  },
  admin_coupons: {
    kind: INITIAL,
    category: 'E: Core Admin — Operation',
    scope:
      'Coupons (base unlock): create promo codes customers enter at checkout on the storefront and POS.',
    withoutAccess:
      'No coupon screens; promo codes cannot be created or applied.',
  },
  // Discount Campaigns: separate paid micro add-on on top of Coupons.
  // Coupons stay base unlock; only automatic campaign discounts are
  // locked behind this flag (tab hidden + discounts API blocked).
  admin_discount_campaigns: {
    kind: ADD_ON,
    category: 'E: Core Admin — Operation',
    scope:
      'Discount Campaigns: automatic discounts that apply without a code (product/category/order rules, thresholds, caps) on the storefront and POS, on top of Coupons.',
    withoutAccess:
      'Coupons only; automatic discount campaigns cannot be created, edited, or applied at checkout.',
  },
  admin_checkout_leads: {
    kind: INITIAL,
    category: 'E: Core Admin — Operation',
    scope:
      'Checkout leads: shoppers who started checkout but did not finish — follow them up, assign them to staff, and convert them into orders.',
    withoutAccess:
      'No checkout-lead list; abandoned checkouts cannot be followed up or converted into orders.',
  },

  // ── F: Product Enhancement (4) ──
  admin_size_charts: {
    kind: ADD_ON,
    category: 'F: Product Enhancement',
    scope:
      'Size charts on products: measurement tables shoppers consult before buying.',
    withoutAccess:
      'No size charts; products cannot show measurement tables.',
  },
  admin_combos: {
    kind: ADD_ON,
    category: 'F: Product Enhancement',
    scope:
      'Combo products: bundles of products sold together at one price.',
    withoutAccess:
      'No combo products; products can only be sold individually.',
  },
  admin_import_products: {
    kind: INITIAL,
    category: 'F: Product Enhancement',
    scope:
      'Bulk product import: create and update products from a spreadsheet file.',
    withoutAccess:
      'No product import; products can only be created one by one.',
  },
  admin_price_tags: {
    kind: ADD_ON,
    category: 'F: Product Enhancement',
    scope:
      'Price tags and barcodes: print shelf price tags and barcode labels for products.',
    withoutAccess: 'No price-tag or barcode printing.',
  },

  // ── G: Supply Chain (3) ──
  admin_suppliers: {
    kind: ADD_ON,
    category: 'G: Supply Chain',
    scope:
      'Supplier management: supplier records linked to purchases and products.',
    withoutAccess:
      'No supplier screens; purchases cannot be linked to a supplier.',
  },
  admin_purchases: {
    kind: ADD_ON,
    category: 'G: Supply Chain',
    scope:
      'Purchase orders: record stock bought from suppliers and receive it into inventory.',
    withoutAccess:
      'No purchase orders; incoming stock cannot be recorded against a supplier.',
  },
  admin_order_import: {
    kind: INITIAL,
    category: 'G: Supply Chain',
    scope: 'Bulk order import: create orders from a spreadsheet file.',
    withoutAccess:
      'No order import; orders can only be created one by one.',
  },

  // ── H: Financial (5) ──
  admin_expenses: {
    kind: INITIAL,
    category: 'H: Financial',
    scope:
      'Expense tracking: record business expenses against categories and accounts.',
    withoutAccess: 'No expense screens; expenses cannot be recorded.',
  },
  admin_payments: {
    kind: INITIAL,
    category: 'H: Financial',
    scope:
      'Payment management: record and reconcile customer payments, partial payments, and due amounts.',
    withoutAccess:
      'No payment screens; payments cannot be recorded or reconciled.',
  },
  admin_refunds: {
    kind: INITIAL,
    category: 'H: Financial',
    scope: 'Refund processing: refund orders and record refund payments.',
    withoutAccess: 'No refund actions; refunds cannot be processed.',
  },
  admin_accounting: {
    kind: ADD_ON,
    category: 'H: Financial',
    scope:
      'Double-entry accounting: chart of accounts, journal entries, and financial reports.',
    withoutAccess:
      'No accounting screens; journals and financial reports are hidden.',
  },
  admin_financial_periods: {
    kind: ADD_ON,
    category: 'H: Financial',
    scope:
      'Financial periods: open and close accounting periods for reporting.',
    withoutAccess:
      'No financial periods; accounting cannot be closed by period.',
  },

  // ── I: HR & Operations (5) ──
  admin_payroll: {
    kind: ADD_ON,
    category: 'I: HR & Operations',
    scope: 'Payroll: salary runs and payslips for employees.',
    withoutAccess: 'No payroll screens; salaries cannot be processed.',
  },
  admin_employees: {
    kind: ADD_ON,
    category: 'I: HR & Operations',
    scope:
      'Employee records: staff profiles, attendance inputs, and employment details.',
    withoutAccess:
      'No employee records; staff profiles cannot be managed.',
  },
  admin_tasks: {
    kind: ADD_ON,
    category: 'I: HR & Operations',
    scope: 'Task management: assign and track internal tasks for staff.',
    withoutAccess: 'No task screens; tasks cannot be created or assigned.',
  },
  admin_hr: {
    kind: ADD_ON,
    category: 'I: HR & Operations',
    scope: 'HR panel: leave, attendance, and HR records for the team.',
    withoutAccess:
      'No HR screens; leave and attendance cannot be managed.',
  },
  admin_hr_careers: {
    kind: ADD_ON,
    category: 'I: HR & Operations',
    scope:
      'Careers management in the HR panel: job postings and job applications. The public careers page itself stays visible.',
    withoutAccess:
      'No job-posting or application management in the HR panel; the public careers page stays up but shows no openings.',
  },

  // ── J: Marketing & Content (19) ──
  admin_email_campaigns: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      "Email campaigns: compose and send marketing emails to customers. Sending uses the SMTP add-on's email balance.",
    withoutAccess:
      'No email campaign screens; marketing emails cannot be composed or sent.',
  },
  // Landing Pages (Boss 2026-12-06; reclassified add-on 2026-12-10):
  // Storefront-family feature with a configurable maximum
  // landing-page limit; a tenant may buy landing-pages-only without
  // full Storefront, priced/resource-measured like Storefront. The
  // seed is create-only, so existing tenants keep their current
  // grants; only fresh feature rows take the add-on kind.
  admin_landing_pages: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'Landing page builder (template / ready-made mode): promotional pages built from pre-built sections with editable content and settings on the storefront.',
    withoutAccess:
      'No landing page builder; promotional pages cannot be created.',
  },
  // Custom Landing Page: separate micro add-on on top of Landing Pages.
  // Template mode stays in admin_landing_pages; only the full custom
  // HTML/CSS/JS mode is locked behind this flag (UI hidden + backend
  // block, including serving already-published custom pages).
  admin_landing_custom_code: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'Custom Landing Page: full custom HTML, CSS and JavaScript mode in the landing page builder (sandboxed renderer), on top of the template landing builder.',
    withoutAccess:
      'Template landing pages only; custom HTML/CSS/JS pages cannot be created, edited, published, or served.',
  },
  admin_cms: {
    kind: INITIAL,
    category: 'J: Marketing & Content',
    scope:
      'Content management: CMS pages (about, policies, custom content) and the store-location list shown on the storefront.',
    withoutAccess:
      'No CMS page or store-location screens; informational pages and store locations cannot be created or edited.',
  },
  admin_product_feeds: {
    kind: INITIAL,
    category: 'J: Marketing & Content',
    scope:
      'Product feeds: generate catalogue feeds for Meta, Google, and other shopping channels.',
    withoutAccess:
      'No product feeds; catalogues cannot be exported to shopping channels.',
  },
  feed_meta: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'Meta product feed: catalogue feed for Meta (Facebook/Instagram) shops and ads, on top of Product Feeds.',
    withoutAccess:
      'No Meta product feed; the catalogue cannot be exported to Meta.',
  },
  feed_google: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'Google product feed: catalogue feed for Google Merchant Center / Shopping, on top of Product Feeds.',
    withoutAccess:
      'No Google product feed; the catalogue cannot be exported to Google Merchant Center.',
  },
  feed_tiktok: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'TikTok product feed: catalogue feed for TikTok Shop / ads, on top of Product Feeds.',
    withoutAccess:
      'No TikTok product feed; the catalogue cannot be exported to TikTok.',
  },
  marketing_attribution: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'Marketing attribution: ad accounts, ad spend, funding, and revenue attribution across Meta, TikTok, and Google.',
    withoutAccess:
      'No attribution dashboard, ad accounts, or funding tracking; ad spend and return cannot be measured.',
  },
  attribution_meta: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'Meta marketing attribution: Meta ad accounts, spend, and revenue attribution, on top of Marketing Attribution.',
    withoutAccess:
      'No Meta attribution; Meta ad spend and return cannot be measured.',
  },
  attribution_google: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'Google marketing attribution: Google ad accounts, spend, and revenue attribution, on top of Marketing Attribution.',
    withoutAccess:
      'No Google attribution; Google ad spend and return cannot be measured.',
  },
  attribution_tiktok: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'TikTok marketing attribution: TikTok ad accounts, spend, and revenue attribution, on top of Marketing Attribution.',
    withoutAccess:
      'No TikTok attribution; TikTok ad spend and return cannot be measured.',
  },
  admin_unified_inbox: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'Unified Inbox: Messenger, Instagram, WhatsApp, TikTok, and website chat conversations in one admin workplace, with assignment, tags, internal notes, saved replies, tenant-configured auto-reply rules, customer order context, and staff performance. Website live chat additionally requires the Storefront feature; the other channels do not.',
    withoutAccess:
      'No Unified Inbox workplace; customer messages on each channel must be handled outside EcoMate, with no assignment, tags, or order context.',
  },
  inbox_facebook: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'Facebook (Messenger) channel in the Unified Inbox: connect a Facebook Page and handle Messenger conversations in the inbox, on top of Unified Inbox.',
    withoutAccess:
      'No Facebook channel in the Unified Inbox; Messenger conversations must be handled outside EcoMate.',
  },
  inbox_instagram: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'Instagram channel in the Unified Inbox: connect an Instagram account and handle Instagram DMs in the inbox, on top of Unified Inbox.',
    withoutAccess:
      'No Instagram channel in the Unified Inbox; Instagram DMs must be handled outside EcoMate.',
  },
  inbox_whatsapp: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'WhatsApp channel in the Unified Inbox: connect a WhatsApp number and handle WhatsApp conversations in the inbox, on top of Unified Inbox.',
    withoutAccess:
      'No WhatsApp channel in the Unified Inbox; WhatsApp conversations must be handled outside EcoMate.',
  },
  inbox_tiktok: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'TikTok channel in the Unified Inbox: connect a TikTok account and handle TikTok messages in the inbox, on top of Unified Inbox.',
    withoutAccess:
      'No TikTok channel in the Unified Inbox; TikTok messages must be handled outside EcoMate.',
  },
  inbox_website_chat: {
    kind: ADD_ON,
    category: 'J: Marketing & Content',
    scope:
      'Website chat channel in the Unified Inbox: storefront live-chat conversations handled in the inbox. Requires both Unified Inbox and Storefront.',
    withoutAccess:
      'No website chat channel in the Unified Inbox; storefront visitors cannot chat with staff through the inbox.',
  },
  // Boss 2026-12-06: website live chat is a Unified Inbox feature but
  // requires Storefront to activate — recorded as the
  // storefront_live_chat catalogue key with dependencies
  // ['storefront', 'admin_unified_inbox'] (shared-types). Inbox itself
  // stays purchasable without Storefront; acquiring Storefront later
  // auto-enables website chat when Inbox already exists. Not sold
  // separately, so initial (dependency-gated).
  storefront_live_chat: {
    kind: INITIAL,
    category: 'J: Marketing & Content',
    scope:
      'Website live chat: the storefront contact widget opens a live chat handled in the Unified Inbox. Requires both the Storefront and Unified Inbox features; default on when both exist.',
    withoutAccess:
      'No website live chat widget; storefront visitors cannot start a chat, and an Inbox tenant without Storefront cannot activate the website channel.',
  },

  // ── K: Inventory & Fulfillment (10) ──
  admin_inventory: {
    kind: INITIAL,
    category: 'K: Inventory & Fulfillment',
    scope:
      'Inventory management: stock levels, adjustments, and stock history per product and variant.',
    withoutAccess:
      'No inventory screens; stock levels cannot be viewed or adjusted.',
  },
  admin_advanced_inventory: {
    kind: ADD_ON,
    category: 'K: Inventory & Fulfillment',
    scope:
      'Advanced Inventory: advanced stock controls on top of managed stock (admin_inventory).',
    withoutAccess:
      'Managed stock only; advanced inventory controls are hidden.',
  },
  admin_warehouses: {
    kind: ADD_ON,
    category: 'K: Inventory & Fulfillment',
    scope:
      'Warehouses: multiple stock locations with per-warehouse stock levels and transfers.',
    withoutAccess:
      'No warehouses; all stock lives in one default location.',
  },
  admin_inventory_valuation: {
    kind: ADD_ON,
    category: 'K: Inventory & Fulfillment',
    scope:
      'Inventory valuation: stock value reports by cost and selling price.',
    withoutAccess:
      'No valuation reports; stock value cannot be measured.',
  },
  admin_dispatch: {
    kind: INITIAL,
    category: 'K: Inventory & Fulfillment',
    scope:
      'Dispatch: assign orders to couriers and print courier labels.',
    withoutAccess:
      'No dispatch screens; orders cannot be assigned to couriers from the panel.',
  },
  admin_packing: {
    kind: INITIAL,
    category: 'K: Inventory & Fulfillment',
    scope:
      'The packing workspace: pick, verify, and pack orders with photo checks.',
    withoutAccess:
      'No packing workspace; orders cannot move through the pack-and-verify flow.',
  },
  admin_barcode_search: {
    kind: INITIAL,
    category: 'K: Inventory & Fulfillment',
    scope:
      'Barcode search: find products by scanning a barcode in the admin panel and POS.',
    withoutAccess:
      'No barcode search; products can only be found by typing a name or SKU.',
  },
  admin_incomplete_orders: {
    kind: INITIAL,
    category: 'K: Inventory & Fulfillment',
    scope:
      'Incomplete order tracking: orders started but never finished, for follow-up.',
    withoutAccess:
      'No incomplete-order list; abandoned checkouts cannot be followed up.',
  },
  admin_global_search: {
    kind: INITIAL,
    category: 'K: Inventory & Fulfillment',
    scope:
      'Global search in the admin panel: search products, orders, and customers from one box.',
    withoutAccess:
      'No global search; each screen must be searched separately.',
  },
  admin_tracking: {
    kind: INITIAL,
    category: 'K: Inventory & Fulfillment',
    scope:
      'Tracking pipeline admin: order-source policies, event monitoring, and tracking-data cleanup.',
    withoutAccess:
      'No tracking admin; order-source policies and event monitoring are hidden.',
  },

  // ── L: Courier Services (7) ──
  courier_steadfast: {
    kind: ADD_ON,
    category: 'L: Courier Services',
    scope:
      'SteadFast courier: create consignments, print labels, and sync delivery status.',
    withoutAccess:
      'No SteadFast option at dispatch; SteadFast consignments cannot be created or tracked.',
  },
  courier_pathao: {
    kind: ADD_ON,
    category: 'L: Courier Services',
    scope:
      'Pathao courier: create consignments, print labels, and sync delivery status.',
    withoutAccess:
      'No Pathao option at dispatch; Pathao consignments cannot be created or tracked.',
  },
  courier_redx: {
    kind: ADD_ON,
    category: 'L: Courier Services',
    scope:
      'RedX courier: create consignments, print labels, and sync delivery status.',
    withoutAccess:
      'No RedX option at dispatch; RedX consignments cannot be created or tracked.',
  },
  courier_carrybee: {
    kind: ADD_ON,
    category: 'L: Courier Services',
    scope:
      'Carrybee courier: create consignments, print labels, and sync delivery status.',
    withoutAccess:
      'No Carrybee option at dispatch; Carrybee consignments cannot be created or tracked.',
  },
  admin_courier_settlement: {
    kind: ADD_ON,
    category: 'L: Courier Services',
    scope:
      'Courier settlement: import courier invoices, reconcile COD and delivery charges, and settle claims.',
    withoutAccess:
      'No settlement screens; courier invoices cannot be imported or reconciled.',
  },
  admin_courier: {
    kind: INITIAL,
    category: 'L: Courier Services',
    scope:
      'Courier management: courier accounts and credentials, consignment tracking, delivery webhooks, and the customer-history lookup.',
    withoutAccess:
      'No courier settings or tracking; courier accounts cannot be connected and delivery status cannot be checked.',
  },

  multiple_courier_accounts: {
    kind: ADD_ON,
    category: 'L: Courier Services',
    scope:
      'Multiple courier accounts: connect more than one named account per courier, choose the booking account at dispatch, and filter/group courier settlement by account. The number of accounts can be capped per plan (courier_accounts_per_courier limit; blank = unlimited).',
    withoutAccess:
      'Only the single default courier account per courier can be used; extra named accounts cannot be added and settlement cannot be split by account.',
  },

  // ── M: Payment Gateways (9) ──
  gateway_bkash: {
    kind: ADD_ON,
    category: 'M: Payment Gateways',
    scope: 'bKash payment gateway on the storefront checkout.',
    withoutAccess:
      'bKash is not offered at checkout; customers cannot pay with bKash.',
  },
  gateway_nagad: {
    kind: ADD_ON,
    category: 'M: Payment Gateways',
    scope: 'Nagad payment gateway on the storefront checkout.',
    withoutAccess:
      'Nagad is not offered at checkout; customers cannot pay with Nagad.',
  },
  gateway_rocket: {
    kind: ADD_ON,
    category: 'M: Payment Gateways',
    scope: 'Rocket payment gateway on the storefront checkout.',
    withoutAccess:
      'Rocket is not offered at checkout; customers cannot pay with Rocket.',
  },
  gateway_sslcommerz: {
    kind: ADD_ON,
    category: 'M: Payment Gateways',
    scope:
      'SSLCommerz payment gateway on the storefront checkout (cards and mobile banking).',
    withoutAccess:
      'SSLCommerz is not offered at checkout; customers cannot pay by card or mobile banking through it.',
  },
  gateway_surjopay: {
    kind: ADD_ON,
    category: 'M: Payment Gateways',
    scope: 'SurjoPay payment gateway on the storefront checkout.',
    withoutAccess:
      'SurjoPay is not offered at checkout; customers cannot pay through SurjoPay.',
  },
  gateway_aamarpay: {
    kind: ADD_ON,
    category: 'M: Payment Gateways',
    scope: 'AamarPay payment gateway on the storefront checkout.',
    withoutAccess:
      'AamarPay is not offered at checkout; customers cannot pay through AamarPay.',
  },

  gateway_manual: {
    kind: ADD_ON,
    category: 'M: Payment Gateways',
    scope:
      'Manual payment gateway: manually verified payments (e.g. bank/mobile transfer with staff verification) at checkout and on manual orders.',
    withoutAccess:
      'Manual payment is not offered; customers cannot pay by manually verified transfer.',
  },
  gateway_cod: {
    kind: ADD_ON,
    category: 'M: Payment Gateways',
    scope:
      'Cash on Delivery (COD): customers pay in cash when the order is delivered.',
    withoutAccess:
      'Cash on Delivery is not offered at checkout; customers must pay before delivery.',
  },
  gateway_piprapay: {
    kind: ADD_ON,
    category: 'M: Payment Gateways',
    scope:
      'PipraPay payment gateway on the storefront checkout.',
    withoutAccess:
      'PipraPay is not offered at checkout; customers cannot pay through PipraPay.',
  },

  // ── N: Admin Tools (4) ──
  admin_notifications: {
    kind: INITIAL,
    category: 'N: Admin Tools',
    scope:
      'Notification configuration: order and system alerts for staff and customers.',
    withoutAccess:
      'No notification settings; alerts cannot be configured.',
  },
  admin_blocking: {
    kind: INITIAL,
    category: 'N: Admin Tools',
    scope:
      'IP and phone blocking: block abusive phones and IPs from storefront ordering.',
    withoutAccess:
      'No blocking screens; abusive phones and IPs cannot be blocked.',
  },
  admin_analytics: {
    kind: INITIAL,
    category: 'N: Admin Tools',
    scope:
      'Advanced analytics: sales, product, and customer reports beyond the dashboard.',
    withoutAccess:
      'No analytics screens; only the basic dashboard is available.',
  },
  admin_activity_logs: {
    kind: ADD_ON,
    category: 'N: Admin Tools',
    scope:
      'Activity logs: who changed what in the admin panel, with a searchable history.',
    withoutAccess: 'No activity logs; staff actions cannot be audited.',
  },

  // ── O: Infrastructure (5) ──
  pos_system: {
    kind: ADD_ON,
    category: 'O: Infrastructure',
    scope:
      'The point-of-sale system: in-store checkout, cash drawers, and POS sessions.',
    withoutAccess:
      'No POS; in-store sales cannot be rung up and no POS sessions can be opened.',
  },
  smtp_server: {
    kind: ADD_ON,
    category: 'O: Infrastructure',
    scope:
      "Email sending: the tenant's own SMTP settings (BYO) or EcoMate's shared SMTP billed from a prepaid email balance. Gates all SMTP UI — balance, settings, and top-up.",
    withoutAccess:
      'No email balance, no SMTP settings, and no top-up anywhere in the admin panel; no order or customer emails can be sent.',
  },
  s3_storage: {
    kind: ADD_ON,
    category: 'O: Infrastructure',
    scope:
      "S3-compatible object storage for media and uploads, instead of the server's local disk.",
    withoutAccess:
      "Uploads stay on the server's local disk; no S3 bucket is provisioned.",
  },
  db_backup: {
    kind: ADD_ON,
    category: 'O: Infrastructure',
    scope: "Scheduled database backups for the tenant's store data.",
    withoutAccess:
      'No scheduled backups; the store cannot be restored from a backup.',
  },
  custom_domain: {
    kind: ADD_ON,
    category: 'O: Infrastructure',
    scope:
      "Custom domains: connect the storefront to the tenant's own domain name with automatic TLS.",
    withoutAccess:
      'No custom domain; the storefront only answers on its EcoMate subdomain.',
  },
  store_migration: {
    kind: ADD_ON,
    category: 'O: Infrastructure',
    scope:
      'Store migration between single-tenant and multi-tenant EcoMate (online live or encrypted .ecomate file). Default locked in every plan; console unlock per subscription only.',
    withoutAccess:
      'No Migration section beside Backup; the store cannot be migrated in or out.',
  },

  // ── P: External Stores (4) ──
  // Central commerce (Phase 9, multi-tenant first). The store keys are
  // PER PROVIDER (Boss D1/D10, 2026-11-30): WooCommerce, Shopify and
  // custom-bridge stores are separate features, each independently
  // grantable with its own store limit. Each provider has its own
  // add-on row below, bundling its store key + the four shared sync
  // keys (D9: no plan/add-on may grant a sync key without that
  // provider's store feature). The four sync keys stay shared and
  // provider-agnostic — per-provider gating of them happens at runtime
  // (connect + sync queues), not by splitting the keys.
  admin_stores: {
    kind: ADD_ON,
    category: 'P: External Stores',
    scope:
      'External stores: connect WooCommerce, Shopify, or custom-bridge stores to EcoMate and manage them from Sales Channels — connection, health, and per-store settings.',
    withoutAccess:
      'No Sales Channels section; no external store can be connected, so products, orders, and stock live only in EcoMate.',
  },
  admin_woocommerce_stores: {
    kind: ADD_ON,
    category: 'P: External Stores',
    scope:
      'WooCommerce stores: connect WooCommerce stores to EcoMate and manage them from Sales Channels — connection, health, and per-store settings.',
    withoutAccess:
      'No WooCommerce store can be connected; products, orders, and stock from WooCommerce live outside EcoMate.',
  },
  admin_shopify_stores: {
    kind: ADD_ON,
    category: 'P: External Stores',
    scope:
      'Shopify stores: connect Shopify stores to EcoMate and manage them from Sales Channels — connection, health, and per-store settings.',
    withoutAccess:
      'No Shopify store can be connected; products, orders, and stock from Shopify live outside EcoMate.',
  },
  admin_custom_stores: {
    kind: ADD_ON,
    category: 'P: External Stores',
    scope:
      'Custom stores: connect custom-bridge stores to EcoMate and manage them from Sales Channels — connection, health, and per-store settings.',
    withoutAccess:
      'No custom-bridge store can be connected; products, orders, and stock from custom stores live outside EcoMate.',
  },

  // ── Q: Account & Security (1) ──
  two_factor_auth: {
    kind: INITIAL,
    category: 'Q: Account & Security',
    scope:
      'Two-factor authentication (TOTP) for every tenant user and staff member: set up an authenticator app (QR code or secret), verify a code to enable, generate/regenerate recovery codes, and turn it off — from Account & Security (user scope only, never the employee profile).',
    withoutAccess:
      'No two-factor setup anywhere in the admin panel; accounts sign in with password only and no authenticator or recovery codes can be managed.',
  },
};

/** Feature keys classified as add-ons by default (Boss §0). */
export const ADD_ON_BATCH: string[] = Object.entries(FEATURE_CONTENT)
  .filter(([, content]) => content.kind === 'add-on')
  .map(([key]) => key);

/**
 * Placeholder add-on rows seeded for the add-on batch — one add-on per
 * feature (Boss: prices are Muse's choice for now, all configurable
 * from the console), EXCEPT the External Stores keys, which are sold
 * per provider (Boss D1, 2026-11-30): one row per provider, each
 * bundling its provider store key + the four shared sync keys
 * (D9 — a sync key is never granted without its provider's store
 * feature) + that provider's store limit. Slugs follow the
 * convert-flow derivation (featureKey with '_' → '-') for
 * single-feature rows; the per-provider rows are the documented
 * multi-feature exception (like the old bundled `external-stores`
 * row they replace).
 * All MONTHLY / BDT; public unless isPublic is false.
 *
 * isPublic: false marks the three infra add-ons whose features have NO
 * code gate yet (s3_storage, image_resize_proxy, offline_conversion —
 * a repo-wide grep finds zero RequiresFeature / hasFeature checks for
 * them). They stay private / console-only until enforcement is wired —
 * selling an add-on nothing enforces would charge tenants for nothing.
 * Flip to public when the gates land. (db_backup flipped public
 * 2026-12-10: tenant backup/restore enforcement is wired — see
 * docs/tenant-backup.md.)
 * The three per-provider store rows are likewise private until the
 * Phase 9 two-tenant isolation gate passes (D12, port plan §3.12.2).
 * Trial attach ignores isPublic, so trial tenants still get them —
 * except the store rows, which trial never attaches (D11).
 */
export interface AddOnSeedRow {
  slug: string;
  name: string;
  description: string;
  /** Placeholder monthly price in BDT. */
  price: number;
  features: string[];
  /** Plan-limit grants, merged max-wins with the plan (e.g. { woocommerce_stores: 3 }). */
  limits?: Record<string, number>;
  sortOrder: number;
  /** Default true. False = private, console-only (see the note above). */
  isPublic?: boolean;
}

export const ADD_ON_SEED_ROWS: AddOnSeedRow[] = [
  {
    slug: 'storefront',
    name: 'Storefront',
    description:
      "The public online store: product pages, cart, and checkout on the tenant's storefront URL.",
    price: 499,
    features: ['storefront'],
    sortOrder: 10,
  },
  {
    slug: 'pos-system',
    name: 'POS System',
    description:
      'In-store point of sale: checkout, cash drawers, and POS sessions.',
    price: 399,
    features: ['pos_system'],
    sortOrder: 20,
  },
  {
    slug: 'smtp-server',
    name: 'SMTP & Email Sending',
    description:
      'Email sending for the store: own SMTP settings or EcoMate shared SMTP billed from a prepaid email balance.',
    price: 199,
    features: ['smtp_server'],
    sortOrder: 30,
  },
  {
    slug: 'custom-domain',
    name: 'Custom Domain',
    description:
      "Connect the storefront to the store's own domain name, with automatic TLS.",
    price: 149,
    features: ['custom_domain'],
    sortOrder: 40,
  },
  {
    slug: 'integration-meta',
    name: 'Meta Pixel & CAPI',
    description: 'Meta Pixel and Conversions API tracking on the storefront.',
    price: 299,
    features: ['integration_meta'],
    sortOrder: 50,
  },
  {
    slug: 'integration-tiktok',
    name: 'TikTok Pixel',
    description: 'TikTok Pixel and event tracking on the storefront.',
    price: 299,
    features: ['integration_tiktok'],
    sortOrder: 51,
  },
  {
    slug: 'integration-google-ads',
    name: 'Google Ads Tracking',
    description: 'Google Ads conversion tracking on the storefront.',
    price: 299,
    features: ['integration_google_ads'],
    sortOrder: 52,
  },
  {
    slug: 'integration-ga4',
    name: 'Google Analytics 4',
    description: 'Google Analytics 4 tracking on the storefront.',
    price: 149,
    features: ['integration_ga4'],
    sortOrder: 53,
  },
  {
    slug: 'integration-clarity',
    name: 'Microsoft Clarity',
    description: 'Microsoft Clarity heatmaps and session recordings on the storefront.',
    price: 149,
    features: ['integration_clarity'],
    sortOrder: 54,
  },
  {
    slug: 'offline-conversion',
    name: 'Offline Conversion Tracking',
    description: 'Server-side conversion events sent to ad platforms.',
    price: 299,
    features: ['offline_conversion'],
    sortOrder: 55,
    // Not enforced in code yet — private until the gate is wired.
    isPublic: false,
  },
  {
    slug: 'marketing-attribution',
    name: 'Marketing Attribution',
    description:
      'Ad spend, funding, and revenue attribution across ad platforms.',
    price: 399,
    features: ['marketing_attribution'],
    sortOrder: 56,
  },
  {
    slug: 'storefront-order-tracking',
    name: 'Public Order Tracking',
    description: 'Let customers track their order status from the storefront.',
    price: 99,
    features: ['storefront_order_tracking'],
    sortOrder: 61,
  },
  {
    slug: 'storefront-flying-cart',
    name: 'Flying Cart',
    description: 'Slide-out mini cart on the storefront.',
    price: 99,
    features: ['storefront_flying_cart'],
    sortOrder: 62,
  },
  {
    slug: 'storefront-reviews',
    name: 'Product Reviews',
    description: 'Public product reviews with staff moderation.',
    price: 99,
    features: ['storefront_reviews'],
    sortOrder: 63,
  },
  {
    slug: 'storefront-wishlist',
    name: 'Wishlist',
    description: 'Customer wishlists on the storefront.',
    price: 99,
    features: ['storefront_wishlist'],
    sortOrder: 64,
  },
  {
    slug: 'storefront-referral',
    name: 'Referral Program',
    description: 'Customer referral links and rewards.',
    price: 149,
    features: ['storefront_referral'],
    sortOrder: 65,
  },
  {
    slug: 's3-storage',
    name: 'S3 Media Storage',
    description: 'Media and uploads on S3-compatible object storage.',
    price: 199,
    features: ['s3_storage'],
    sortOrder: 72,
    // Not enforced in code yet — private until the gate is wired.
    isPublic: false,
  },
  {
    slug: 'db-backup',
    name: 'Database Backups',
    description: "Scheduled backups of the store's database.",
    // Placeholder price (price HOLD) — console-editable, create-only seed.
    price: 199,
    features: ['db_backup'],
    sortOrder: 73,
    // Enforcement wired 2026-12-10 (tenant backup/restore gated on
    // db_backup) — public. Existing rows flipped by platform migration
    // 20261210120000_db_backup_addon_public (seed is create-only).
    isPublic: true,
  },
  // Per-provider store rows (Boss D1/D2/D16): each provider is its own
  // add-on, independently grantable with its own store limit. Prices
  // are PLACEHOLDERS (Muse's choice for now — price HOLD, G5: no real
  // price until the first measured card + the D12 isolation gate).
  // Private until the Phase 9 two-tenant isolation gate passes (D12,
  // port plan §3.12.2) — the keys must not be sold before then.
  // Trial never attaches these add-ons (D11).
  {
    slug: 'woocommerce-stores',
    name: 'WooCommerce Stores',
    description:
      'Connect WooCommerce stores and sync products, orders, and stock with EcoMate.',
    price: 499,
    features: [
      'admin_stores',
      'admin_woocommerce_stores',
    ],
    // D16: this provider's own store cap (per-provider, not a shared pool).
    limits: { woocommerce_stores: 3 },
    sortOrder: 91,
    isPublic: false,
  },
  {
    slug: 'shopify-stores',
    name: 'Shopify Stores',
    description:
      'Connect Shopify stores and sync products, orders, and stock with EcoMate.',
    price: 499,
    features: [
      'admin_stores',
      'admin_shopify_stores',
    ],
    limits: { shopify_stores: 3 },
    sortOrder: 92,
    isPublic: false,
  },
  {
    slug: 'custom-stores',
    name: 'Custom Stores',
    description:
      'Connect custom-bridge stores and sync products, orders, and stock with EcoMate.',
    price: 499,
    features: [
      'admin_stores',
      'admin_custom_stores',
    ],
    limits: { custom_stores: 3 },
    sortOrder: 93,
    isPublic: false,
  },
  // Unified Inbox V1 (roadmap §7): separate add-on, console-configurable.
  // Public (2026-12-13): it is sold in the pricing builder, so its
  // console price must be the single source builder + signup +
  // invoice all read — a private row made the builder invent a
  // fallback price while signup showed ৳0. Same for HR / Accounting /
  // Landing Pages below. Trial never attaches it (excluded from
  // trial v1 in the seed).
  {
    slug: 'admin-unified-inbox',
    name: 'Unified Inbox',
    description:
      'Messenger, Instagram, WhatsApp, TikTok, and website chat in one inbox, with assignment, tags, saved replies, and customer order context. Website live chat also requires the Storefront feature.',
    price: 399,
    features: ['admin_unified_inbox', 'inbox_facebook', 'inbox_instagram', 'inbox_whatsapp', 'inbox_tiktok', 'inbox_website_chat'],
    sortOrder: 94,
    isPublic: true,
  },
  // Multiple Courier Accounts: separate add-on, console-configurable.
  // Price is a PLACEHOLDER following the integration_clarity pattern
  // (149 BDT/month, price HOLD until Boss sets real prices). No `limits`
  // grant on the row: the courier_accounts_per_courier cap is per-plan console
  // config (blank = unlimited) — a row grant would turn an unlimited
  // plan into a capped one via the max-wins merge. Private until the
  // account-creation gate (feature + limit) is live in courier-manager.
  {
    slug: 'multiple-courier-accounts',
    name: 'Multiple Courier Accounts',
    description:
      'Connect more than one named account per courier, pick the booking account at dispatch, and split courier settlement by account.',
    price: 149,
    features: ['multiple_courier_accounts'],
    sortOrder: 95,
    isPublic: false,
  },
  // Total Activity Logs: micro add-on, console-configurable. Price is a
  // PLACEHOLDER (149 BDT/month, price HOLD until Boss sets real prices).
  // Private until the gate is live-verified on staging.
  {
    slug: 'admin-activity-logs',
    name: 'Activity Logs',
    description:
      'Searchable who-did-what history across the admin panel: order status, product price, stock, settings, and sign-ins.',
    price: 149,
    features: ['admin_activity_logs'],
    sortOrder: 96,
    isPublic: false,
  },
  // Custom Landing Page: micro add-on, console-configurable. Price is
  // a PLACEHOLDER (149 BDT/month, price HOLD until Boss sets real
  // prices). Private until the gate is live-verified on staging.
  // Requires the main Landing Pages feature (catalogue dependency
  // admin_landing_pages); this row grants only the custom-code flag.
  {
    slug: 'admin-landing-custom-code',
    name: 'Custom Landing Page',
    description:
      'Full custom HTML, CSS and JavaScript landing pages in the builder, on top of template landing pages.',
    price: 149,
    features: ['admin_landing_custom_code'],
    sortOrder: 97,
    isPublic: false,
  },
  // Discount Campaigns: paid micro add-on, console-configurable.
  // Price is a PLACEHOLDER (149 BDT/month, price HOLD until Boss sets
  // real prices). Private until the gate is live-verified on staging.
  // Requires base Coupons (catalogue dependency admin_coupons); this
  // row grants only the discount-campaigns flag.
  {
    slug: 'admin-discount-campaigns',
    name: 'Discount Campaigns',
    description:
      'Automatic discount campaigns that apply without a coupon code, on top of Coupons.',
    price: 149,
    features: ['admin_discount_campaigns'],
    sortOrder: 98,
    isPublic: false,
  },
  // Packaging alignment (Boss 2026-12-10): 28 features reclassified
  // initial -> add-on + 15 new add-on keys. One private row each;
  // price is a PLACEHOLDER (149 BDT/month, price HOLD until Boss sets
  // real prices in the console). Private until pricing + per-feature
  // gate verification: nothing here is sold yet. Seed is create-only,
  // so existing tenants/plans keep their current grants untouched.
  {
    slug: 'admin-access-presets',
    name: 'Access Presets',
    description: 'Access Presets add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_access_presets'],
    sortOrder: 99,
    isPublic: false,
  },
  {
    slug: 'admin-size-charts',
    name: 'Size Charts',
    description: 'Size Charts add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_size_charts'],
    sortOrder: 100,
    isPublic: false,
  },
  {
    slug: 'admin-combos',
    name: 'Combo Products',
    description: 'Combo Products add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_combos'],
    sortOrder: 101,
    isPublic: false,
  },
  {
    slug: 'admin-price-tags',
    name: 'Price Tags & Barcodes',
    description: 'Price Tags & Barcodes add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_price_tags'],
    sortOrder: 102,
    isPublic: false,
  },
  {
    slug: 'admin-suppliers',
    name: 'Supplier Management',
    description: 'Supplier Management add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_suppliers'],
    sortOrder: 103,
    isPublic: false,
  },
  {
    slug: 'admin-purchases',
    name: 'Purchases',
    description: 'Purchases add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_purchases'],
    sortOrder: 104,
    isPublic: false,
  },
  {
    slug: 'admin-accounting',
    name: 'Accounting',
    description: 'Accounting add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_accounting'],
    sortOrder: 105,
    isPublic: true,
  },
  {
    slug: 'admin-financial-periods',
    name: 'Financial Periods',
    description: 'Financial Periods add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_financial_periods'],
    sortOrder: 106,
    isPublic: false,
  },
  {
    slug: 'admin-payroll',
    name: 'Payroll',
    description: 'Payroll add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_payroll'],
    sortOrder: 107,
    isPublic: false,
  },
  {
    slug: 'admin-employees',
    name: 'Employees',
    description: 'Employees add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_employees'],
    sortOrder: 108,
    isPublic: false,
  },
  {
    slug: 'admin-tasks',
    name: 'Tasks',
    description: 'Tasks add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_tasks'],
    sortOrder: 109,
    isPublic: false,
  },
  {
    slug: 'admin-hr',
    name: 'HR Management',
    description: 'HR Management add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_hr'],
    sortOrder: 110,
    isPublic: true,
  },
  {
    slug: 'admin-hr-careers',
    name: 'HR Careers',
    description: 'HR Careers add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_hr_careers'],
    sortOrder: 111,
    isPublic: false,
  },
  {
    slug: 'admin-email-campaigns',
    name: 'Email Campaigns',
    description: 'Email Campaigns add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_email_campaigns'],
    sortOrder: 112,
    isPublic: false,
  },
  {
    slug: 'admin-landing-pages',
    name: 'Landing Pages',
    description: 'Landing Pages add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_landing_pages'],
    sortOrder: 113,
    isPublic: true,
  },
  {
    slug: 'admin-warehouses',
    name: 'Warehouses',
    description: 'Warehouses add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_warehouses'],
    sortOrder: 114,
    isPublic: false,
  },
  {
    slug: 'admin-inventory-valuation',
    name: 'Inventory Valuation',
    description: 'Inventory Valuation add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_inventory_valuation'],
    sortOrder: 115,
    isPublic: false,
  },
  {
    slug: 'courier-steadfast',
    name: 'SteadFast Courier',
    description: 'SteadFast Courier add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['courier_steadfast'],
    sortOrder: 116,
    isPublic: false,
  },
  {
    slug: 'courier-pathao',
    name: 'Pathao Courier',
    description: 'Pathao Courier add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['courier_pathao'],
    sortOrder: 117,
    isPublic: false,
  },
  {
    slug: 'courier-redx',
    name: 'RedX Courier',
    description: 'RedX Courier add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['courier_redx'],
    sortOrder: 118,
    isPublic: false,
  },
  {
    slug: 'courier-carrybee',
    name: 'Carrybee Courier',
    description: 'Carrybee Courier add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['courier_carrybee'],
    sortOrder: 119,
    isPublic: false,
  },
  {
    slug: 'admin-courier-settlement',
    name: 'Courier Settlement',
    description: 'Courier Settlement add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_courier_settlement'],
    sortOrder: 120,
    isPublic: false,
  },
  {
    slug: 'gateway-bkash',
    name: 'bKash Gateway',
    description: 'bKash Gateway add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['gateway_bkash'],
    sortOrder: 121,
    isPublic: false,
  },
  {
    slug: 'gateway-nagad',
    name: 'Nagad Gateway',
    description: 'Nagad Gateway add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['gateway_nagad'],
    sortOrder: 122,
    isPublic: false,
  },
  {
    slug: 'gateway-rocket',
    name: 'Rocket Gateway',
    description: 'Rocket Gateway add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['gateway_rocket'],
    sortOrder: 123,
    isPublic: false,
  },
  {
    slug: 'gateway-sslcommerz',
    name: 'SSLCommerz Gateway',
    description: 'SSLCommerz Gateway add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['gateway_sslcommerz'],
    sortOrder: 124,
    isPublic: false,
  },
  {
    slug: 'gateway-surjopay',
    name: 'SurjoPay Gateway',
    description: 'SurjoPay Gateway add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['gateway_surjopay'],
    sortOrder: 125,
    isPublic: false,
  },
  {
    slug: 'gateway-aamarpay',
    name: 'AamarPay Gateway',
    description: 'AamarPay Gateway add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['gateway_aamarpay'],
    sortOrder: 126,
    isPublic: false,
  },
  {
    slug: 'gateway-manual',
    name: 'Manual Gateway',
    description: 'Manual Gateway add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['gateway_manual'],
    sortOrder: 127,
    isPublic: false,
  },
  {
    slug: 'gateway-cod',
    name: 'Cash on Delivery (COD)',
    description: 'Cash on Delivery (COD) add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['gateway_cod'],
    sortOrder: 128,
    isPublic: false,
  },
  {
    slug: 'gateway-piprapay',
    name: 'PipraPay Gateway',
    description: 'PipraPay Gateway add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['gateway_piprapay'],
    sortOrder: 129,
    isPublic: false,
  },
  {
    slug: 'admin-advanced-inventory',
    name: 'Advanced Inventory',
    description: 'Advanced Inventory add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['admin_advanced_inventory'],
    sortOrder: 130,
    isPublic: false,
  },
  {
    slug: 'inbox-facebook',
    name: 'Inbox: Facebook',
    description: 'Inbox: Facebook add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['inbox_facebook'],
    sortOrder: 131,
    isPublic: false,
  },
  {
    slug: 'inbox-instagram',
    name: 'Inbox: Instagram',
    description: 'Inbox: Instagram add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['inbox_instagram'],
    sortOrder: 132,
    isPublic: false,
  },
  {
    slug: 'inbox-whatsapp',
    name: 'Inbox: WhatsApp',
    description: 'Inbox: WhatsApp add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['inbox_whatsapp'],
    sortOrder: 133,
    isPublic: false,
  },
  {
    slug: 'inbox-tiktok',
    name: 'Inbox: TikTok',
    description: 'Inbox: TikTok add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['inbox_tiktok'],
    sortOrder: 134,
    isPublic: false,
  },
  {
    slug: 'inbox-website-chat',
    name: 'Inbox: Website Chat',
    description: 'Inbox: Website Chat add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['inbox_website_chat'],
    sortOrder: 135,
    isPublic: false,
  },
  {
    slug: 'attribution-meta',
    name: 'Attribution: Meta',
    description: 'Attribution: Meta add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['attribution_meta'],
    sortOrder: 136,
    isPublic: false,
  },
  {
    slug: 'attribution-google',
    name: 'Attribution: Google',
    description: 'Attribution: Google add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['attribution_google'],
    sortOrder: 137,
    isPublic: false,
  },
  {
    slug: 'attribution-tiktok',
    name: 'Attribution: TikTok',
    description: 'Attribution: TikTok add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['attribution_tiktok'],
    sortOrder: 138,
    isPublic: false,
  },
  {
    slug: 'feed-meta',
    name: 'Product Feed: Meta',
    description: 'Product Feed: Meta add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['feed_meta'],
    sortOrder: 139,
    isPublic: false,
  },
  {
    slug: 'feed-google',
    name: 'Product Feed: Google',
    description: 'Product Feed: Google add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['feed_google'],
    sortOrder: 140,
    isPublic: false,
  },
  {
    slug: 'feed-tiktok',
    name: 'Product Feed: TikTok',
    description: 'Product Feed: TikTok add-on (packaging alignment 2026-12-10; placeholder price, console-configurable).',
    price: 149,
    features: ['feed_tiktok'],
    sortOrder: 141,
    isPublic: false,
  },
  {
    // Boss 2026-12-21: private, price 0 — attach is the console unlock
    // (no invoice); per-tenant price override can price it later.
    slug: 'store-migration',
    name: 'Store Migration',
    description:
      'Console-only unlock: store migration (single <-> multi). Not sold publicly.',
    price: 0,
    features: ['store_migration'],
    sortOrder: 142,
    isPublic: false,
  },
];
