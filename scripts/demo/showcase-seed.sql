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




-- Food Lover Space content (Boss 2026-12-31/2027-01-01): all
-- 8 categories + 28 Space products (exact name/slug/price/
-- compare-at; card price = default variant price) so every
-- Food preset rail (best/new/category) shows real demo data.
-- Images are the Space product photos shipped as demo seed
-- assets, stored in Product.images (product data only;
-- template never falls back to them). Re-run safe.
INSERT INTO "Category" (id, tenant_id, name, slug, "createdAt", "updatedAt") VALUES
 ('00000000-0000-4000-8000-00000000d102', :'tenant_id'::uuid, 'Fresh Mango-ফ্রেশ আম', 'fresh-mango', now(), now()),
 ('00000000-0000-4000-8000-00000000d103', :'tenant_id'::uuid, 'Homemade-হোমমেড', 'homemade', now(), now()),
 ('00000000-0000-4000-8000-00000000d104', :'tenant_id'::uuid, 'Functional Food-ফাংশনাল ফুড', 'functional-food', now(), now()),
 ('00000000-0000-4000-8000-00000000d105', :'tenant_id'::uuid, 'Honey-মধু', 'honey', now(), now()),
 ('00000000-0000-4000-8000-00000000d106', :'tenant_id'::uuid, 'Oil & Ghee-তেল ও ঘি', 'oil-and-ghee', now(), now()),
 ('00000000-0000-4000-8000-00000000d101', :'tenant_id'::uuid, 'Jaggery-গুড়', 'jaggery', now(), now()),
 ('00000000-0000-4000-8000-00000000d108', :'tenant_id'::uuid, 'Semai-সেমাই', 'semai', now(), now()),
 ('00000000-0000-4000-8000-00000000d109', :'tenant_id'::uuid, 'Nuts & Seeds-বাদাম ও বীজ', 'nuts-and-seeds', now(), now())
ON CONFLICT (id) DO NOTHING;

INSERT INTO "Product" (id, tenant_id, name, slug, type, "basePrice",
    "salePrice", "effectivePrice", sku, stock, "categoryId", images,
    "isFeatured", "isActive", status, "createdAt", "updatedAt") VALUES
 ('00000000-0000-4000-8000-00000000d301', :'tenant_id'::uuid, 'খেজুরের বীজ গুড় ৫০০ গ্রাম', 'product', 'simple', 250, 250, 250, 'FOOD-301', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/product.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d302', :'tenant_id'::uuid, 'ফ্যামিলি কম্বো-০২ ইট পাটালি স্পেশাল | Family Combo 02 Brick Patali Special', 'family-combo-02', 'simple', 1780, 1780, 1780, 'FOOD-302', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/family-combo-02.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d303', :'tenant_id'::uuid, 'ফ্যামিলি কম্বো-০১ পাটালি জুটি | Family Combo 01 Patali Duo', 'family-combo-01', 'simple', 1780, 1780, 1780, 'FOOD-303', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/family-combo-01.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d304', :'tenant_id'::uuid, 'গুড়ের ২.৫ কেজি কম্বো | 2.5 KG Jaggery Combo', '2-5-kg-jaggery-combo', 'simple', 990, 990, 990, 'FOOD-304', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/2-5-kg-jaggery-combo.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d305', :'tenant_id'::uuid, 'দানাদার খেজুরের গুড় | Granulated Date Palm Jaggery', 'granulated-date-palm-jaggery', 'simple', 400, 400, 400, 'FOOD-305', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/granulated-date-palm-jaggery.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d306', :'tenant_id'::uuid, 'খেজুরের ফয়েল পাটালি গুড় | Date Palm Foil-Wrapped Patali Gur', 'date-palm-foil-wrapped-patali-gur', 'simple', 410, 410, 410, 'FOOD-306', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/date-palm-foil-wrapped-patali-gur.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d307', :'tenant_id'::uuid, 'খেজুরের গোল পাটালি গুড় | Date Palm Round Patali Gur', 'date-palm-round-patali-gur', 'simple', 400, 400, 400, 'FOOD-307', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/date-palm-round-patali-gur.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d308', :'tenant_id'::uuid, 'খেজুরের ইট পাটালি গুড় | Date Palm Patali Jaggery', 'date-palm-patali-gur', 'simple', 520, 400, 400, 'FOOD-308', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/date-palm-patali-gur.webp"]'::jsonb, true, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d309', :'tenant_id'::uuid, 'খেজুরের ঝোলা গুড় | Date Palm Jhola Gur', 'date-palm-jhola-gur', 'simple', 520, 400, 400, 'FOOD-309', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/date-palm-jhola-gur.webp"]'::jsonb, true, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d310', :'tenant_id'::uuid, 'খেজুরের বীজ গুড় | Date Palm Bij Gur', 'date-palm-bij-gur', 'simple', 620, 500, 500, 'FOOD-310', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/date-palm-bij-gur.webp"]'::jsonb, true, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d311', :'tenant_id'::uuid, 'ঝালমুড়ি মসলা | Jhalmuri Moshla', 'jhalmuri-moshla', 'simple', 750, 600, 600, 'FOOD-311', 100, '00000000-0000-4000-8000-00000000d103', '["/templates/food/demo/jhalmuri-moshla.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d312', :'tenant_id'::uuid, 'হোমমেড কুমড়ো বড়ি | Homemade Pumpkin Bori', 'homemade-pumpkin-bori', 'simple', 650, 650, 650, 'FOOD-312', 100, '00000000-0000-4000-8000-00000000d103', '["/templates/food/demo/homemade-pumpkin-bori.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d313', :'tenant_id'::uuid, 'কাটিমন আম | Katimon Mango', 'katimon-mango', 'simple', 1280, 1080, 1080, 'FOOD-313', 100, '00000000-0000-4000-8000-00000000d102', '["/templates/food/demo/katimon-mango.webp"]'::jsonb, true, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d314', :'tenant_id'::uuid, 'আখের দানাদার গুড় | Granulated Sugarcane Jaggery', 'granulated-sugarcane-jaggery', 'simple', 550, 350, 350, 'FOOD-314', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/granulated-sugarcane-jaggery.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d315', :'tenant_id'::uuid, 'আখের জুস পাউডার | Sugarcane Juice Powder', 'sugarcane-juice-powder', 'simple', 350, 350, 350, 'FOOD-315', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/sugarcane-juice-powder.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d316', :'tenant_id'::uuid, 'আমসত্ত্বের আচার | Amsotto Pickle', 'amsotto-pickle', 'simple', 800, 800, 800, 'FOOD-316', 100, '00000000-0000-4000-8000-00000000d103', '["/templates/food/demo/amsotto-pickle.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d317', :'tenant_id'::uuid, 'লাচ্ছা সেমাই | Lachcha Semai', 'lachcha-semai', 'simple', 1000, 1000, 1000, 'FOOD-317', 100, '00000000-0000-4000-8000-00000000d108', '["/templates/food/demo/lachcha-semai.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d318', :'tenant_id'::uuid, 'লিচু ফুলের মধু | Litchi Flower Honey', 'litchi-flower-honey', 'simple', 1100, 1100, 1100, 'FOOD-318', 100, '00000000-0000-4000-8000-00000000d105', '["/templates/food/demo/litchi-flower-honey.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d319', :'tenant_id'::uuid, 'সরিষার তেল | Mustard Oil', 'mustard-oil', 'simple', 700, 700, 700, 'FOOD-319', 100, '00000000-0000-4000-8000-00000000d106', '["/templates/food/demo/mustard-oil.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d320', :'tenant_id'::uuid, 'সীড এন্ড নাট মিক্স | Seed & Nut Mix', 'seed-nut-mix', 'simple', 1550, 1300, 1300, 'FOOD-320', 100, '00000000-0000-4000-8000-00000000d109', '["/templates/food/demo/seed-nut-mix.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d321', :'tenant_id'::uuid, 'সিড মিক্সড | Seed Mixed', 'seed-mixed', 'simple', 800, 800, 800, 'FOOD-321', 100, '00000000-0000-4000-8000-00000000d109', '["/templates/food/demo/seed-mixed.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d322', :'tenant_id'::uuid, 'বিটরুট পাউডার | Beetroot Powder', 'beetroot-powder', 'simple', 1186, 800, 800, 'FOOD-322', 100, '00000000-0000-4000-8000-00000000d104', '["/templates/food/demo/beetroot-powder.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d323', :'tenant_id'::uuid, 'কালোজিরা মিক্সড | Kalojira Mixed', 'kalojira-mixed', 'simple', 1300, 1300, 1300, 'FOOD-323', 100, '00000000-0000-4000-8000-00000000d104', '["/templates/food/demo/kalojira-mixed.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d324', :'tenant_id'::uuid, 'হানি নাট | Honey Nut', 'honey-nut', 'simple', 1100, 1100, 1100, 'FOOD-324', 100, '00000000-0000-4000-8000-00000000d109', '["/templates/food/demo/honey-nut.webp"]'::jsonb, true, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d325', :'tenant_id'::uuid, 'চিয়া সিড | Chia Seed', 'chia-seed', 'simple', 650, 460, 460, 'FOOD-325', 100, '00000000-0000-4000-8000-00000000d109', '["/templates/food/demo/chia-seed.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d326', :'tenant_id'::uuid, 'খাঁটি ঘি | Pure Ghee', 'pure-ghee', 'simple', 1000, 700, 700, 'FOOD-326', 100, '00000000-0000-4000-8000-00000000d106', '["/templates/food/demo/pure-ghee.webp"]'::jsonb, false, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d327', :'tenant_id'::uuid, 'সুন্দরবনের চাকের মধু | Sundarbans Natural Honey', 'sundarbans-natural-honey', 'simple', 950, 800, 800, 'FOOD-327', 100, '00000000-0000-4000-8000-00000000d105', '["/templates/food/demo/sundarbans-natural-honey.webp"]'::jsonb, true, true, 'active', now(), now()),
 ('00000000-0000-4000-8000-00000000d328', :'tenant_id'::uuid, 'কালোজিরা ফুলের মধু | Black Seed Flower Honey', 'black-seed-flower-honey', 'simple', 950, 700, 700, 'FOOD-328', 100, '00000000-0000-4000-8000-00000000d105', '["/templates/food/demo/black-seed-flower-honey.webp"]'::jsonb, false, true, 'active', now(), now())
ON CONFLICT (id) DO NOTHING;

-- Delivery (demo checkout must not block on "shipping not set"):
-- explicit demo rates, same confirmed shape as onboarding
-- (inside Dhaka 60 / outside Dhaka 120, free above 2600 for
-- the Food announce bar). Create-only: merchant edits in Admin
-- win on re-run (settings ON CONFLICT DO NOTHING, zones guarded
-- by label). Never a silent tenant default — this is demo data.
INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt") VALUES
 (:'tenant_id'::uuid, 'shipping_mode', 'auto_district', now()),
 (:'tenant_id'::uuid, 'delivery_charge', '60', now()),
 (:'tenant_id'::uuid, 'free_delivery_min', '2600', now())
ON CONFLICT (tenant_id, key) DO NOTHING;

INSERT INTO "ShippingZoneGroup"
  (tenant_id, id, label, type, amount, districts, "isActive", "createdAt", "updatedAt")
SELECT :'tenant_id'::uuid, '00000000-0000-4000-8000-00000000d401',
  'Inside Dhaka', 'custom_amount', 60, '["Dhaka"]'::jsonb, true, now(), now()
WHERE NOT EXISTS (
  SELECT 1 FROM "ShippingZoneGroup"
  WHERE tenant_id = :'tenant_id'::uuid AND label = 'Inside Dhaka'
);

INSERT INTO "ShippingZoneGroup"
  (tenant_id, id, label, type, amount, districts, "isActive", "createdAt", "updatedAt")
SELECT :'tenant_id'::uuid, '00000000-0000-4000-8000-00000000d402',
  'Outside Dhaka', 'custom_amount', 120,
  '["Faridpur", "Gazipur", "Gopalganj", "Kishoreganj", "Madaripur", "Manikganj", "Munshiganj", "Narayanganj", "Narsingdi", "Rajbari", "Shariatpur", "Tangail", "Brahmanbaria", "Chandpur", "Chittagong", "Comilla", "Cox's Bazar", "Feni", "Khagrachari", "Lakshmipur", "Noakhali", "Rangamati", "Bandarban", "Bogura", "Chapainawabganj", "Joypurhat", "Naogaon", "Natore", "Pabna", "Rajshahi", "Sirajganj", "Bagerhat", "Chuadanga", "Jashore", "Jhenaidah", "Khulna", "Kushtia", "Magura", "Meherpur", "Narail", "Satkhira", "Barguna", "Barisal", "Bhola", "Jhalokati", "Patuakhali", "Pirojpur", "Habiganj", "Moulvibazar", "Sunamganj", "Sylhet", "Dinajpur", "Gaibandha", "Kurigram", "Lalmonirhat", "Nilphamari", "Panchagarh", "Rangpur", "Thakurgaon", "Jamalpur", "Mymensingh", "Netrokona", "Sherpur"]'::jsonb, true, now(), now()
WHERE NOT EXISTS (
  SELECT 1 FROM "ShippingZoneGroup"
  WHERE tenant_id = :'tenant_id'::uuid AND label = 'Outside Dhaka'
);

COMMIT;
