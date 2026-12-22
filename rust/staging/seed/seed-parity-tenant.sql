-- Parity seed: synthetic tenant `parity-seed` (parity/SEED.md, PLAN §11).
--
-- WHERE: staging ONLY. Run the platform section against ecomate_platform
-- and the tenant section against ecomate (tenant DB). Identical script
-- both sides of the shadow diff — Node staging and Rust shadow read the
-- SAME staging DBs, so one run seeds both. Never production.
--
-- Schema truth: column names below are taken from the Rust repo SQL
-- ported 1:1 from Node drizzle repos on main 69d487c (catalog/orders/
-- inbox/platform internal). Columns not evidenced there are NOT guessed:
-- section 0 prints the live column list for every touched table; if a
-- NOT NULL column without default is missing from an INSERT, psql
-- errors loudly and the operator adds it from that printout — fix the
-- script, re-run (idempotent), never hand-patch the DB.
--
-- RLS: tenant tables are FORCE RLS. Run as the staging migration/owner
-- role, or set the tenant GUC exactly as with_tenant does:
--   SELECT set_config('app.tenant_id', '<tenant uuid>', false);
-- (verify the GUC name against ecomate-db before first run).
-- Fixed UUIDs (…-0001 tenant, …-01xx catalog, …-02xx orders) so
-- seed.json is stable across re-seeds. ON CONFLICT DO NOTHING = re-run
-- safe; use seed-reset.sql (TODO, staging-only) to start clean.

\set ON_ERROR_STOP on
BEGIN;

-- ── 0. Verify-first printout (read before trusting any INSERT) ──────
SELECT table_name, string_agg(column_name, ', ' ORDER BY ordinal_position)
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('Tenant','TenantDomain','Subscription','Product',
    'ProductVariant','Category','Brand','Tag','Attribute','AttributeValue',
    'SizeChart','Combo','Coupon','CustomerProfile','Order','OrderItem',
    'InboxConversation','InboxMessage')
GROUP BY table_name ORDER BY table_name;

-- ══ PLATFORM DB (ecomate_platform) ══════════════════════════════════
-- Tenant row: id/slug/status evidenced (platform internal repo).
-- status literal: verify against Tenant status enum printout above;
-- registry excludes system tenant + DELETED/reserved hosts.
INSERT INTO "Tenant" (id, slug, status)
VALUES ('00000000-0000-4000-8000-000000000001', 'parity-seed', 'ACTIVE')
ON CONFLICT (id) DO NOTHING;
-- Subscription/plan/add-on rows: attach the staging trial plan so the
-- registry publishes features + limits (payment-pending tenants publish
-- features=[] — parity tenant must NOT be payment-pending).
-- TODO(operator, from printout): INSERT Subscription + plan link with
-- status ACTIVE/trial, currentPeriodEnd = now() + interval '30 days'.
-- Host: parity-seed.<staging base domain> resolves by slug; add a
-- TenantDomain row only if testing custom-domain resolution
-- (verificationStatus VERIFIED + status ACTIVE or registry ignores it).

-- ══ TENANT DB (ecomate) ═════════════════════════════════════════════
-- Catalog edge cases: sale price, out-of-stock, draft (public strip),
-- variant product, combo. Money exact: coupon boundary product 4.27.
INSERT INTO "Category" (id, tenant_id, name, slug, "createdAt", "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000101',
        '00000000-0000-4000-8000-000000000001',
        'Parity Category', 'parity-category', now(), now())
ON CONFLICT (id) DO NOTHING;

INSERT INTO "Brand" (id, tenant_id, name, slug, "createdAt", "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000102',
        '00000000-0000-4000-8000-000000000001',
        'Parity Brand', 'parity-brand', now(), now())
ON CONFLICT (id) DO NOTHING;

INSERT INTO "Tag" (id, tenant_id, name, slug, "createdAt", "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000103',
        '00000000-0000-4000-8000-000000000001',
        'Parity Tag', 'parity-tag', now(), now())
ON CONFLICT (id) DO NOTHING;

-- Main product: base 500.00 sale 427.00 effective 427.00, managed stock.
INSERT INTO "Product" (id, tenant_id, name, slug, type, description,
    "shortDesc", "basePrice", "salePrice", "effectivePrice", sku, stock,
    "availabilityMode", "standardCost", "categoryId", "brandId", tags,
    images, "isFeatured", "isActive", status, "createdAt", "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000111',
    '00000000-0000-4000-8000-000000000001', 'Parity Product',
    'parity-product', 'simple', 'Parity seed product', 'Seed',
    500.00, 427.00, 427.00, 'PARITY-001', 25,
    'MANAGED_STOCK'::"AvailabilityMode", 300.00,
    '00000000-0000-4000-8000-000000000101',
    '00000000-0000-4000-8000-000000000102', '[]'::jsonb, '[]'::jsonb,
    false, true, 'active', now(), now())
ON CONFLICT (id) DO NOTHING;

-- Boundary product: 4.27 — 50% coupon must give 2.14 (HALF_UP exact),
-- float would give 2.13; pinned divergence, golden corpus case.
INSERT INTO "Product" (id, tenant_id, name, slug, type, "basePrice",
    "salePrice", "effectivePrice", sku, stock, "availabilityMode",
    tags, images, "isFeatured", "isActive", status, "createdAt", "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000112',
    '00000000-0000-4000-8000-000000000001', 'Parity Boundary 4.27',
    'parity-boundary', 'simple', 4.27, NULL, 4.27, 'PARITY-427', 10,
    'MANAGED_STOCK'::"AvailabilityMode", '[]'::jsonb, '[]'::jsonb,
    false, true, 'active', now(), now())
ON CONFLICT (id) DO NOTHING;

-- Out-of-stock + draft (draft must never appear in public list/strip).
INSERT INTO "Product" (id, tenant_id, name, slug, type, "basePrice",
    "effectivePrice", sku, stock, "availabilityMode", tags, images,
    "isFeatured", "isActive", status, "createdAt", "updatedAt")
VALUES
 ('00000000-0000-4000-8000-000000000113',
  '00000000-0000-4000-8000-000000000001', 'Parity Out Of Stock',
  'parity-oos', 'simple', 100.00, 100.00, 'PARITY-OOS', 0,
  'MANAGED_STOCK'::"AvailabilityMode", '[]'::jsonb, '[]'::jsonb,
  false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-000000000114',
  '00000000-0000-4000-8000-000000000001', 'Parity Draft',
  'parity-draft', 'simple', 100.00, 100.00, 'PARITY-DRAFT', 5,
  'MANAGED_STOCK'::"AvailabilityMode", '[]'::jsonb, '[]'::jsonb,
  false, false, 'draft', now(), now())
ON CONFLICT (id) DO NOTHING;

-- Coupon: 50% with cap (cap formula + base-0 pin in orders domain).
-- Column set from orders repo evidence; verify vs printout, extend
-- NOT NULL columns there if psql complains. Code = seed.json couponCode.
-- INSERT INTO "Coupon" (...) VALUES (..., 'PARITY50', 'PERCENTAGE', 50, ...)
--   -- intentionally left as operator-completed: coupon column shape
--   -- was not fully evidenced in the ported repo slice. Do not guess.

-- Customer with BD phone (variants: +88017…, 017…, 88017…).
INSERT INTO "CustomerProfile" (tenant_id, id, phone, name, email,
    "createdAt", "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000201', '+8801700000000',
    'Parity Seed', 'parity-seed@example.invalid', now(), now())
ON CONFLICT (id) DO NOTHING;

-- Orders across statuses, inbox conversations/messages, journal,
-- payroll, commission, settlement rows: seed via the Node/Rust APIs
-- against the synthetic tenant (write corpus), NOT raw SQL — status
-- machines + side-effects (stock reserve, history, audit) must be
-- produced by the real code path or the diff proves nothing.
-- Staff user + session cookie: create via staging console/auth flow,
-- record cookie in seed.json (staging-only, rotate per run).

COMMIT;
