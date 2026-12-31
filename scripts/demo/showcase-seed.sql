-- Demo showcase seed (Boss, 2026-12-31): demo.faah.net tenant.
-- Run against the tenant DB with the demo tenant id:
--   psql "$TENANT_DATABASE_URL" -v tenant_id=<demo-tenant-uuid> \
--     -f scripts/demo/showcase-seed.sql
-- Idempotent: deterministic ids + ON CONFLICT DO NOTHING, landing
-- guarded by slug. Demo content lives in product/landing DATA
-- (images in Product.images), never template fallback.
\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('app.tenant_id', :'tenant_id', true);

INSERT INTO "Category" (id, tenant_id, name, slug, "createdAt", "updatedAt")
VALUES ('00000000-0000-4000-8000-00000000d101', :'tenant_id'::uuid,
        'Jaggery-গুড়', 'jaggery', now(), now())
ON CONFLICT (id) DO NOTHING;

INSERT INTO "Product" (id, tenant_id, name, slug, type, "basePrice",
    "salePrice", "effectivePrice", sku, stock, "categoryId", images,
    "isFeatured", "isActive", status, "createdAt", "updatedAt")
VALUES
 ('00000000-0000-4000-8000-00000000d001', :'tenant_id'::uuid, 'গুড়ের ২.৫ কেজি কম্বো', 'gur-combo-25kg', 'simple', 990, 990, 990, 'GUR-001', 100, '00000000-0000-4000-8000-00000000d101', '["https://www.mangolover.com.bd/new-khejurer-gur/card-combo.webp"]'::jsonb, true, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d002', :'tenant_id'::uuid, 'ফ্যামিলি কম্বো-০২ ইট পাটালি স্পেশাল', 'gur-family-combo-02', 'simple', 1780, 1780, 1780, 'GUR-002', 100, '00000000-0000-4000-8000-00000000d101', '["https://www.mangolover.com.bd/new-khejurer-gur/card-family.webp"]'::jsonb, true, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d003', :'tenant_id'::uuid, 'ইট পাটালি গুড়', 'it-patali-gur', 'simple', 520, 400, 400, 'GUR-003', 100, '00000000-0000-4000-8000-00000000d101', '["https://www.mangolover.com.bd/new-khejurer-gur/card-brick.webp"]'::jsonb, true, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d004', :'tenant_id'::uuid, 'ঝোলা গুড়', 'jhola-gur', 'simple', 520, 400, 400, 'GUR-004', 100, '00000000-0000-4000-8000-00000000d101', '["https://www.mangolover.com.bd/new-khejurer-gur/card-jhola.webp"]'::jsonb, true, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d005', :'tenant_id'::uuid, 'বীজ গুড়', 'bij-gur', 'simple', 620, 500, 500, 'GUR-005', 100, '00000000-0000-4000-8000-00000000d101', '["https://www.mangolover.com.bd/new-khejurer-gur/card-bij.webp"]'::jsonb, true, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d006', :'tenant_id'::uuid, 'ফয়েল পাটালি গুড়', 'foil-patali-gur', 'simple', 410, 410, 410, 'GUR-006', 100, '00000000-0000-4000-8000-00000000d101', '["https://www.mangolover.com.bd/new-khejurer-gur/card-foil.webp"]'::jsonb, true, true, 'active', now(), now())
ON CONFLICT (id) DO NOTHING;

-- Published Gur landing assigned the six demo products. Sections
-- mirror the Gur Lover preset order; merchant edits in Admin.
INSERT INTO "LandingPage" (tenant_id, id, title, slug, "pageType",
    "templateId", sections, "productIds", "comboIds", "trackingJson",
    "isActive", "isDraft", "publishedAt", "createdAt", "updatedAt")
SELECT :'tenant_id'::uuid, '00000000-0000-4000-8000-00000000d201',
  'Gur Lover', 'gur-lover', 'template', 'gur',
  '[
    {"type":"hero","variant":"gur","layout":"fan","title":"খেজুরের গুড়","subtitle":"যে কোনো ৪ কেজি গুড়ের সাথে ৫০০ গ্রাম ঝোলা গুড় ফ্রি","image":"https://www.mangolover.com.bd/khejurer-gur/uthon/village.webp","images":["https://www.mangolover.com.bd/new-khejurer-gur/village.webp","https://www.mangolover.com.bd/khejurer-gur/uthon/village.webp","https://www.mangolover.com.bd/new-khejurer-gur/uses-jhola.webp"],"items":[],"ctaText":"এখনই অর্ডার করুন","badgeText":"গুড় লাভার · রাজশাহী"},
    {"type":"featured-grid","variant":"gur","layout":"picker","title":"গুড় বেছে নিন","subtitle":"একাধিক নিতে পারেন","badgeText":"গুড় লাভার · রাজশাহী","productIds":["00000000-0000-4000-8000-00000000d001","00000000-0000-4000-8000-00000000d002","00000000-0000-4000-8000-00000000d003","00000000-0000-4000-8000-00000000d004","00000000-0000-4000-8000-00000000d005","00000000-0000-4000-8000-00000000d006"],"images":[]},
    {"type":"checkout-form","variant":"gur","title":"","subtitle":"","submitText":"অর্ডার নিশ্চিত করুন","productId":"","freeDelivery":true}
  ]'::jsonb,
  '["00000000-0000-4000-8000-00000000d001","00000000-0000-4000-8000-00000000d002","00000000-0000-4000-8000-00000000d003","00000000-0000-4000-8000-00000000d004","00000000-0000-4000-8000-00000000d005","00000000-0000-4000-8000-00000000d006"]'::jsonb,
  '[]'::jsonb, '{}'::jsonb, true, false, now(), now(), now()
WHERE NOT EXISTS (
  SELECT 1 FROM "LandingPage"
  WHERE tenant_id = :'tenant_id'::uuid AND slug = 'gur-lover'
);

COMMIT;
