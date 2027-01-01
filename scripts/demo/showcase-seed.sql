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
    "isFeatured", "isActive", status, "createdAt", "updatedAt", description) VALUES
 ('00000000-0000-4000-8000-00000000d301', :'tenant_id'::uuid, 'খেজুরের বীজ গুড় ৫০০ গ্রাম', 'product', 'simple', 250, 250, 250, 'FOOD-301', 100, NULL, '["/templates/food/demo/product.webp"]'::jsonb, false, true, 'active', now(), now(), ''),
 ('00000000-0000-4000-8000-00000000d302', :'tenant_id'::uuid, 'ফ্যামিলি কম্বো-০২ ইট পাটালি স্পেশাল | Family Combo 02 Brick Patali Special', 'family-combo-02', 'simple', 1780, 1780, 1780, 'FOOD-302', 100, NULL, '["/templates/food/demo/family-combo-02.webp"]'::jsonb, false, true, 'active', now(), now(), 'বীজ গুড় ১ কেজি
ঝোলা গুড় ১ কেজি
ইট পাটালি ২ কেজি
সাথে ৫০০ গ্রাম ঝোলা গুড় ফ্রি'),
 ('00000000-0000-4000-8000-00000000d303', :'tenant_id'::uuid, 'ফ্যামিলি কম্বো-০১ পাটালি জুটি | Family Combo 01 Patali Duo', 'family-combo-01', 'simple', 1780, 1780, 1780, 'FOOD-303', 100, NULL, '["/templates/food/demo/family-combo-01.webp"]'::jsonb, false, true, 'active', now(), now(), 'বীজ গুড় ১ কেজি
ঝোলা গুড় ১ কেজি
গোল পাটালি ১ কেজি
ফয়েল পাটালি ১ কেজি
সাথে ৫০০ গ্রাম ঝোলা গুড় ফ্রি'),
 ('00000000-0000-4000-8000-00000000d304', :'tenant_id'::uuid, 'গুড়ের ২.৫ কেজি কম্বো | 2.5 KG Jaggery Combo', '2-5-kg-jaggery-combo', 'simple', 990, 990, 990, 'FOOD-304', 100, NULL, '["/templates/food/demo/2-5-kg-jaggery-combo.webp"]'::jsonb, false, true, 'active', now(), now(), 'ফয়েল পাটালি ৫০০ গ্রাম
গোল পাটালি ৫০০ গ্রাম
ঝোলা/লিকুইড ৫০০ গ্রাম
দানাদার ৫০০ গ্রাম
বীজ গুড় ৫০০ গ্রাম'),
 ('00000000-0000-4000-8000-00000000d305', :'tenant_id'::uuid, 'দানাদার খেজুরের গুড় | Granulated Date Palm Jaggery', 'granulated-date-palm-jaggery', 'simple', 400, 400, 400, 'FOOD-305', 100, NULL, '["/templates/food/demo/granulated-date-palm-jaggery.webp"]'::jsonb, false, true, 'active', now(), now(), 'খাঁটি খেজুরের রস থেকে তৈরি প্রাকৃতিক দানাদার গুড়। মিষ্টি স্বাদ ও মনমাতানো ঘ্রাণে পিঠা, পায়েস, দুধসহ বিভিন্ন খাবারে ব্যবহারের জন্য উপযোগী।'),
 ('00000000-0000-4000-8000-00000000d306', :'tenant_id'::uuid, 'খেজুরের ফয়েল পাটালি গুড় | Date Palm Foil-Wrapped Patali Gur', 'date-palm-foil-wrapped-patali-gur', 'simple', 410, 410, 410, 'FOOD-306', 100, NULL, '["/templates/food/demo/date-palm-foil-wrapped-patali-gur.webp", "/templates/food/demo/date-palm-foil-wrapped-patali-gur-2.webp", "/templates/food/demo/date-palm-foil-wrapped-patali-gur-3.webp"]'::jsonb, false, true, 'active', now(), now(), ''),
 ('00000000-0000-4000-8000-00000000d307', :'tenant_id'::uuid, 'খেজুরের গোল পাটালি গুড় | Date Palm Round Patali Gur', 'date-palm-round-patali-gur', 'simple', 400, 400, 400, 'FOOD-307', 100, NULL, '["/templates/food/demo/date-palm-round-patali-gur.webp"]'::jsonb, false, true, 'active', now(), now(), ''),
 ('00000000-0000-4000-8000-00000000d308', :'tenant_id'::uuid, 'খেজুরের ইট পাটালি গুড় | Date Palm Patali Jaggery', 'date-palm-patali-gur', 'simple', 520, 400, 400, 'FOOD-308', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/date-palm-patali-gur.webp"]'::jsonb, true, true, 'active', now(), now(), 'শীতের খাঁটি খেজুরের রস থেকে তৈরি ঐতিহ্যবাহী পাটালী গুড়। প্রাকৃতিক মিষ্টতা, মনোমুগ্ধকর ঘ্রাণ ও সমৃদ্ধ স্বাদে পিঠা, পায়েসসহ নানা বাঙালি খাবারে আনে শীতের আসল আমেজ।'),
 ('00000000-0000-4000-8000-00000000d309', :'tenant_id'::uuid, 'খেজুরের ঝোলা গুড় | Date Palm Jhola Gur', 'date-palm-jhola-gur', 'simple', 520, 400, 400, 'FOOD-309', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/date-palm-jhola-gur.webp"]'::jsonb, true, true, 'active', now(), now(), 'শীতের তাজা খেজুরের রস জ্বাল দিয়ে তৈরি সুস্বাদু ঝোলা গুড়। ঘন সোনালি রং, মিষ্টি সুবাস ও মোলায়েম স্বাদে পিঠা, পুলি ও পায়েসের স্বাদ করে অনন্য।'),
 ('00000000-0000-4000-8000-00000000d310', :'tenant_id'::uuid, 'খেজুরের বীজ গুড় | Date Palm Bij Gur', 'date-palm-bij-gur', 'simple', 620, 500, 500, 'FOOD-310', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/date-palm-bij-gur.webp"]'::jsonb, true, true, 'active', now(), now(), 'খেজুরের রস থেকে তৈরি বিশেষ বীজ গুড়। দানাদার গঠন, সমৃদ্ধ ঘ্রাণ ও মিষ্টি স্বাদে অনন্য। সরাসরি খাওয়া কিংবা পিঠা-পায়েস তৈরিতে বাঙালির শীতকালীন ঐতিহ্যের এক সুস্বাদু উপহার।'),
 ('00000000-0000-4000-8000-00000000d311', :'tenant_id'::uuid, 'ঝালমুড়ি মসলা | Jhalmuri Moshla', 'jhalmuri-moshla', 'simple', 750, 600, 600, 'FOOD-311', 100, '00000000-0000-4000-8000-00000000d103', '["/templates/food/demo/jhalmuri-moshla.webp", "/templates/food/demo/jhalmuri-moshla-2.webp", "/templates/food/demo/jhalmuri-moshla-3.webp"]'::jsonb, false, true, 'active', now(), now(), 'ঝাল, মসলাদার আর মুখরোচক স্বাদের পারফেক্ট মিশ্রণ— ফুড লাভার ঝালমুড়ি মসলা । মরিচ, ভাজা জিরা, ধনিয়া, বিট লবণসহ নির্বাচিত মসলার সমন্বয়ে তৈরি। মুড়ি, চানাচুর, বাদাম, পেঁয়াজ ও কাঁচামরিচের সঙ্গে মিশিয়ে মুহূর্তেই তৈরি করুন জমজমাট স্ট্রিট-ফুড স্টাইল ঝালমুড়ি।'),
 ('00000000-0000-4000-8000-00000000d312', :'tenant_id'::uuid, 'হোমমেড কুমড়ো বড়ি | Homemade Pumpkin Bori', 'homemade-pumpkin-bori', 'simple', 650, 650, 650, 'FOOD-312', 100, NULL, '["/templates/food/demo/homemade-pumpkin-bori.webp", "/templates/food/demo/homemade-pumpkin-bori-2.webp", "/templates/food/demo/homemade-pumpkin-bori-3.webp", "/templates/food/demo/homemade-pumpkin-bori-4.webp", "/templates/food/demo/homemade-pumpkin-bori-5.webp"]'::jsonb, false, true, 'active', now(), now(), 'ঘরোয়া পদ্ধতিতে তৈরি হোমমেড কুমড়ো বড়ি—কুমড়ো ও ডালের স্বাদে ভরপুর। তরকারি, মাছ কিংবা শাকের সঙ্গে রান্নায় যোগ করে দারুণ স্বাদ, ঘ্রাণ ও ঐতিহ্যবাহী বাঙালি খাবারের পরিচিত অনুভূতি।'),
 ('00000000-0000-4000-8000-00000000d313', :'tenant_id'::uuid, 'কাটিমন আম | Katimon Mango', 'katimon-mango', 'simple', 1280, 1080, 1080, 'FOOD-313', 100, '00000000-0000-4000-8000-00000000d102', '["/templates/food/demo/katimon-mango.webp", "/templates/food/demo/katimon-mango-2.webp", "/templates/food/demo/katimon-mango-3.webp", "/templates/food/demo/katimon-mango-4.webp", "/templates/food/demo/katimon-mango-5.webp", "/templates/food/demo/katimon-mango-6.webp"]'::jsonb, true, true, 'active', now(), now(), 'বাগান থেকে সরাসরি সংগ্রহ করা অথেনটিক অফসিজনের সুমিষ্ট কাটিমন আম—গড়ে প্রতি কেজিতে ৪± পিস। পরিপক্ক কাঁচা অবস্থায় সংগ্রহ করা হয় এবং ধীরে ধীরে পেকে নরম, সুগন্ধি ও আরও মিষ্টি হয়ে ওঠে। ক্ষতিকর কেমিক্যালমুক্ত, প্রাকৃতিক স্বাদে ভরপুর।'),
 ('00000000-0000-4000-8000-00000000d314', :'tenant_id'::uuid, 'আখের দানাদার গুড় | Granulated Sugarcane Jaggery', 'granulated-sugarcane-jaggery', 'simple', 550, 350, 350, 'FOOD-314', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/granulated-sugarcane-jaggery.webp", "/templates/food/demo/granulated-sugarcane-jaggery-2.webp", "/templates/food/demo/granulated-sugarcane-jaggery-3.webp"]'::jsonb, false, true, 'active', now(), now(), 'ঝরঝরে দানাদার গঠন ও আখের পরিচিত মিষ্টি স্বাদ—১০০% আখের রস থেকে তৈরি এই গুড় সহজেই মিশে যায়। চা, দুধ, পায়েস, পিঠা ও মিষ্টান্নে প্রাকৃতিক মিষ্টতা যোগ করার দারুণ উপায়।'),
 ('00000000-0000-4000-8000-00000000d315', :'tenant_id'::uuid, 'আখের জুস পাউডার | Sugarcane Juice Powder', 'sugarcane-juice-powder', 'simple', 350, 350, 350, 'FOOD-315', 100, '00000000-0000-4000-8000-00000000d101', '["/templates/food/demo/sugarcane-juice-powder.webp", "/templates/food/demo/sugarcane-juice-powder-2.webp", "/templates/food/demo/sugarcane-juice-powder-3.webp"]'::jsonb, false, true, 'active', now(), now(), '১০০% আখের রস থেকে তৈরি—আখের প্রাকৃতিক মিষ্টি স্বাদ ও পরিচিত সুবাসে ভরপুর। শুধু পানিতে মিশিয়েই দ্রুত তৈরি করা যায় সতেজ আখের পানীয়, রস বের করা বা বাড়তি প্রস্তুতির কোনো ঝামেলা ছাড়াই।'),
 ('00000000-0000-4000-8000-00000000d316', :'tenant_id'::uuid, 'আমসত্ত্বের আচার | Amsotto Pickle', 'amsotto-pickle', 'simple', 800, 800, 800, 'FOOD-316', 100, '00000000-0000-4000-8000-00000000d103', '["/templates/food/demo/amsotto-pickle.webp", "/templates/food/demo/amsotto-pickle-2.webp", "/templates/food/demo/amsotto-pickle-3.webp"]'::jsonb, false, true, 'active', now(), now(), 'বাছাই করা পাকা আম, আখের গুড়, সরিষার তেল ও মসলায় তৈরি আমসত্ত্বের আচার। আমের মিষ্টি-টক স্বাদ ও মসলার ঝাঁঝের দারুণ ভারসাম্য—ভাত, খিচুড়ি, রুটি বা পরোটার সঙ্গে এনে দেয় বাড়তি স্বাদ।'),
 ('00000000-0000-4000-8000-00000000d317', :'tenant_id'::uuid, 'লাচ্ছা সেমাই | Lachcha Semai', 'lachcha-semai', 'simple', 1000, 1000, 1000, 'FOOD-317', 100, '00000000-0000-4000-8000-00000000d108', '["/templates/food/demo/lachcha-semai.webp", "/templates/food/demo/lachcha-semai-2.webp", "/templates/food/demo/lachcha-semai-3.webp", "/templates/food/demo/lachcha-semai-4.webp"]'::jsonb, false, true, 'active', now(), now(), 'ঘি ও ভেজিটেবল অয়েলে ভাজা মিহি লাচ্ছা সেমাই—সমৃদ্ধ ঘ্রাণ, হালকা ক্রিস্পি টেক্সচার ও দারুণ স্বাদের সমন্বয়। দুধ, বাদাম ও কিশমিশের সঙ্গে সহজেই তৈরি করা যায় ঝরঝরে, সুস্বাদু মিষ্টান্ন।'),
 ('00000000-0000-4000-8000-00000000d318', :'tenant_id'::uuid, 'লিচু ফুলের মধু | Litchi Flower Honey', 'litchi-flower-honey', 'simple', 1100, 1100, 1100, 'FOOD-318', 100, '00000000-0000-4000-8000-00000000d105', '["/templates/food/demo/litchi-flower-honey.webp", "/templates/food/demo/litchi-flower-honey-2.webp", "/templates/food/demo/litchi-flower-honey-3.webp"]'::jsonb, false, true, 'active', now(), now(), 'লিচু ফুলের মধুরস থেকে মৌমাছির সংগ্রহ করা ১০০% প্রাকৃতিক মধু। লিচু ফুলের কোমল সুবাস, নিজস্ব স্বাদ ও প্রাকৃতিক মিষ্টতায় সমৃদ্ধ—সরাসরি কিংবা চা, দুধ, দই, ওটস ও বিভিন্ন খাবারের সঙ্গে উপভোগ করা যায়।'),
 ('00000000-0000-4000-8000-00000000d319', :'tenant_id'::uuid, 'সরিষার তেল | Mustard Oil', 'mustard-oil', 'simple', 700, 700, 700, 'FOOD-319', 100, '00000000-0000-4000-8000-00000000d106', '["/templates/food/demo/mustard-oil.webp", "/templates/food/demo/mustard-oil-2.webp", "/templates/food/demo/mustard-oil-3.webp", "/templates/food/demo/mustard-oil-4.webp"]'::jsonb, false, true, 'active', now(), now(), '১০০% বাছাই করা সরিষার বীজ থেকে ঐতিহ্যবাহী কাঠের ঘানিতে ধীরে ধীরে নিষ্কাশিত তেল। সরিষার স্বাভাবিক ঝাঁঝ, ঘ্রাণ ও স্বাদ ধরে রেখে তৈরি—প্রতিদিনের রান্নায় এনে দেয় পরিচিত দেশি স্বাদের অনুভূতি।'),
 ('00000000-0000-4000-8000-00000000d320', :'tenant_id'::uuid, 'সীড এন্ড নাট মিক্স | Seed & Nut Mix', 'seed-nut-mix', 'simple', 1550, 1300, 1300, 'FOOD-320', 100, '00000000-0000-4000-8000-00000000d109', '["/templates/food/demo/seed-nut-mix.webp", "/templates/food/demo/seed-nut-mix-2.webp", "/templates/food/demo/seed-nut-mix-3.webp"]'::jsonb, false, true, 'active', now(), now(), 'রোস্টেড বীজ, থাই পিনাট ও কালো কিসমিসের ক্রাঞ্চি ও সুস্বাদু মিশ্রণ। প্রোটিন, ফাইবার ও স্বাস্থ্যকর ফ্যাটের বৈচিত্র্যে সমৃদ্ধ এই মিক্স সরাসরি স্ন্যাকস হিসেবে কিংবা দই, ওটস ও সালাদের সঙ্গে সহজেই উপভোগ করা যায়।'),
 ('00000000-0000-4000-8000-00000000d321', :'tenant_id'::uuid, 'সিড মিক্সড | Seed Mixed', 'seed-mixed', 'simple', 800, 800, 800, 'FOOD-321', 100, '00000000-0000-4000-8000-00000000d109', '["/templates/food/demo/seed-mixed.webp", "/templates/food/demo/seed-mixed-2.webp", "/templates/food/demo/seed-mixed-3.webp"]'::jsonb, false, true, 'active', now(), now(), 'তুলসী বীজ, হালিম দানা, তোকমা, ইসবগুলের বীজ ও ভূষি এবং চিয়া সিডের পুষ্টিকর মিশ্রণ। ফাইবারসমৃদ্ধ এই সিড মিক্স পানিতে ভিজিয়ে, দই, ওটস, শরবত বা স্মুদির সঙ্গে সহজেই প্রতিদিনের খাদ্যতালিকায় যোগ করা যায়।'),
 ('00000000-0000-4000-8000-00000000d322', :'tenant_id'::uuid, 'বিটরুট পাউডার | Beetroot Powder', 'beetroot-powder', 'simple', 1186, 800, 800, 'FOOD-322', 100, '00000000-0000-4000-8000-00000000d104', '["/templates/food/demo/beetroot-powder.webp", "/templates/food/demo/beetroot-powder-2.webp", "/templates/food/demo/beetroot-powder-3.webp", "/templates/food/demo/beetroot-powder-4.webp"]'::jsonb, false, true, 'active', now(), now(), 'প্রাকৃতিক ডায়েটারি নাইট্রেট, অ্যান্টিঅক্সিডেন্ট ও প্রয়োজনীয় পুষ্টি উপাদানে সমৃদ্ধ—প্রতিদিনের খাবারে সহজেই যোগ করা যায় বীটরুট পাউডার।'),
 ('00000000-0000-4000-8000-00000000d323', :'tenant_id'::uuid, 'কালোজিরা মিক্সড | Kalojira Mixed', 'kalojira-mixed', 'simple', 1300, 1300, 1300, 'FOOD-323', 100, '00000000-0000-4000-8000-00000000d104', '["/templates/food/demo/kalojira-mixed.webp", "/templates/food/demo/kalojira-mixed-2.webp", "/templates/food/demo/kalojira-mixed-3.webp"]'::jsonb, false, true, 'active', now(), now(), '৮টি নির্বাচিত উপাদান এক বয়ামে—প্রাকৃতিক মিষ্টতা, ফলের ফাইবার, উদ্ভিজ্জ উপাদান ও পুষ্টির বৈচিত্র্যে সমৃদ্ধ কালোজিরা মিক্সড।'),
 ('00000000-0000-4000-8000-00000000d324', :'tenant_id'::uuid, 'হানি নাট | Honey Nut', 'honey-nut', 'simple', 1100, 1100, 1100, 'FOOD-324', 100, '00000000-0000-4000-8000-00000000d109', '["/templates/food/demo/honey-nut.webp", "/templates/food/demo/honey-nut-2.webp", "/templates/food/demo/honey-nut-3.webp"]'::jsonb, true, true, 'active', now(), now(), 'প্রিমিয়াম বাদাম ও খাঁটি মধুর নিখুঁত মিশ্রণ—প্রতিটি চামচে সমৃদ্ধ স্বাদ, প্রাকৃতিক পুষ্টি আর তৃপ্তির অনন্য অভিজ্ঞতা।'),
 ('00000000-0000-4000-8000-00000000d325', :'tenant_id'::uuid, 'চিয়া সিড | Chia Seed', 'chia-seed', 'simple', 650, 460, 460, 'FOOD-325', 100, '00000000-0000-4000-8000-00000000d109', '["/templates/food/demo/chia-seed.webp", "/templates/food/demo/chia-seed-2.webp", "/templates/food/demo/chia-seed-3.webp", "/templates/food/demo/chia-seed-4.webp"]'::jsonb, false, true, 'active', now(), now(), 'পুষ্টিগুণে ভরপুর ১০০% চিয়া সিড, যা ফাইবার, প্রোটিন, ওমেগা-৩ ও প্রয়োজনীয় মিনারেলের উৎস। দই, ওটস, স্মুদি বা পানীয়ের সঙ্গে সহজেই উপভোগ করা যায়।'),
 ('00000000-0000-4000-8000-00000000d326', :'tenant_id'::uuid, 'খাঁটি ঘি | Pure Ghee', 'pure-ghee', 'simple', 1000, 700, 700, 'FOOD-326', 100, '00000000-0000-4000-8000-00000000d106', '["/templates/food/demo/pure-ghee.webp", "/templates/food/demo/pure-ghee-2.webp", "/templates/food/demo/pure-ghee-3.webp", "/templates/food/demo/pure-ghee-4.webp"]'::jsonb, false, true, 'active', now(), now(), 'উন্নত মানের দুধ থেকে তৈরি খাঁটি ঘি, যার স্বতন্ত্র সুগন্ধ, সমৃদ্ধ স্বাদ ও মসৃণ টেক্সচার ভাত, খিচুড়ি, পোলাও, রুটি ও মিষ্টান্নে যোগ করে দারুণ স্বাদ।'),
 ('00000000-0000-4000-8000-00000000d327', :'tenant_id'::uuid, 'সুন্দরবনের চাকের মধু | Sundarbans Natural Honey', 'sundarbans-natural-honey', 'simple', 950, 800, 800, 'FOOD-327', 100, '00000000-0000-4000-8000-00000000d105', '["/templates/food/demo/sundarbans-natural-honey.webp", "/templates/food/demo/sundarbans-natural-honey-2.webp", "/templates/food/demo/sundarbans-natural-honey-3.webp"]'::jsonb, true, true, 'active', now(), now(), 'আমাদের নিজস্ব মৌয়ালরা সুন্দরবনের গহীন থেকে তাদের প্রানের ঝুঁকি নিয়ে সুন্দরবনের প্রাকৃতিক চাকের মধু সংগ্রহ করছে। আর সেই “র” মধুটাই আমরা পৌঁছে দিচ্ছি আপনাদের হাতে। সুন্দরবনের প্রাকৃতিক চাকের মধুতে খলিশা, গেওয়া, গরান, কেওড়া, বাইন, শেয়াল, হরকোচা, উড়া আর ও অনেক রকমের ফুল থাকার কারনে এই সুন্দরবনের প্রাকৃতিক চাকের মধু দেখতে যেমন সুন্দর তার সাথে এইটা খেতেও টক মিষ্টি দুর্দান্ত স্বাদের।'),
 ('00000000-0000-4000-8000-00000000d328', :'tenant_id'::uuid, 'কালোজিরা ফুলের মধু | Black Seed Flower Honey', 'black-seed-flower-honey', 'simple', 950, 700, 700, 'FOOD-328', 100, '00000000-0000-4000-8000-00000000d105', '["/templates/food/demo/black-seed-flower-honey.webp", "/templates/food/demo/black-seed-flower-honey-2.webp", "/templates/food/demo/black-seed-flower-honey-3.webp"]'::jsonb, false, true, 'active', now(), now(), 'পবিত্র কোরআন ও হাদিসের ভাষ্যমতে যেহেতু কালোজিরা কে সাম অর্থাৎ মৃত্যু বাদে সকল রোগের মহৌষধ বলা হয়েছে সেহেতু নিঃসন্দেহে এই মধু সর্বোত্তম। আপনি যদি কালোজিরা মধুর সর্বোত্তম উপকারিতা পেতে চান অবশ্যই আপনাকে রিফাইনকৃত কালোজিরা ফুলের মধু ব্যবহার করতে হবে।')
ON CONFLICT (id) DO NOTHING;

-- Heal already-seeded demo rows (create-only insert above
-- cannot fix category/images/description on re-run): Space
-- category membership (uncategorised products stay NULL so
-- category rails show exact Space sets), full gallery images
-- in Product.images, exact Space description.
UPDATE "Product" SET "categoryId" = NULL, images = '["/templates/food/demo/product.webp"]'::jsonb, description = '' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d301';
UPDATE "Product" SET "categoryId" = NULL, images = '["/templates/food/demo/family-combo-02.webp"]'::jsonb, description = 'বীজ গুড় ১ কেজি
ঝোলা গুড় ১ কেজি
ইট পাটালি ২ কেজি
সাথে ৫০০ গ্রাম ঝোলা গুড় ফ্রি' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d302';
UPDATE "Product" SET "categoryId" = NULL, images = '["/templates/food/demo/family-combo-01.webp"]'::jsonb, description = 'বীজ গুড় ১ কেজি
ঝোলা গুড় ১ কেজি
গোল পাটালি ১ কেজি
ফয়েল পাটালি ১ কেজি
সাথে ৫০০ গ্রাম ঝোলা গুড় ফ্রি' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d303';
UPDATE "Product" SET "categoryId" = NULL, images = '["/templates/food/demo/2-5-kg-jaggery-combo.webp"]'::jsonb, description = 'ফয়েল পাটালি ৫০০ গ্রাম
গোল পাটালি ৫০০ গ্রাম
ঝোলা/লিকুইড ৫০০ গ্রাম
দানাদার ৫০০ গ্রাম
বীজ গুড় ৫০০ গ্রাম' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d304';
UPDATE "Product" SET "categoryId" = NULL, images = '["/templates/food/demo/granulated-date-palm-jaggery.webp"]'::jsonb, description = 'খাঁটি খেজুরের রস থেকে তৈরি প্রাকৃতিক দানাদার গুড়। মিষ্টি স্বাদ ও মনমাতানো ঘ্রাণে পিঠা, পায়েস, দুধসহ বিভিন্ন খাবারে ব্যবহারের জন্য উপযোগী।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d305';
UPDATE "Product" SET "categoryId" = NULL, images = '["/templates/food/demo/date-palm-foil-wrapped-patali-gur.webp", "/templates/food/demo/date-palm-foil-wrapped-patali-gur-2.webp", "/templates/food/demo/date-palm-foil-wrapped-patali-gur-3.webp"]'::jsonb, description = '' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d306';
UPDATE "Product" SET "categoryId" = NULL, images = '["/templates/food/demo/date-palm-round-patali-gur.webp"]'::jsonb, description = '' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d307';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d101', images = '["/templates/food/demo/date-palm-patali-gur.webp"]'::jsonb, description = 'শীতের খাঁটি খেজুরের রস থেকে তৈরি ঐতিহ্যবাহী পাটালী গুড়। প্রাকৃতিক মিষ্টতা, মনোমুগ্ধকর ঘ্রাণ ও সমৃদ্ধ স্বাদে পিঠা, পায়েসসহ নানা বাঙালি খাবারে আনে শীতের আসল আমেজ।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d308';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d101', images = '["/templates/food/demo/date-palm-jhola-gur.webp"]'::jsonb, description = 'শীতের তাজা খেজুরের রস জ্বাল দিয়ে তৈরি সুস্বাদু ঝোলা গুড়। ঘন সোনালি রং, মিষ্টি সুবাস ও মোলায়েম স্বাদে পিঠা, পুলি ও পায়েসের স্বাদ করে অনন্য।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d309';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d101', images = '["/templates/food/demo/date-palm-bij-gur.webp"]'::jsonb, description = 'খেজুরের রস থেকে তৈরি বিশেষ বীজ গুড়। দানাদার গঠন, সমৃদ্ধ ঘ্রাণ ও মিষ্টি স্বাদে অনন্য। সরাসরি খাওয়া কিংবা পিঠা-পায়েস তৈরিতে বাঙালির শীতকালীন ঐতিহ্যের এক সুস্বাদু উপহার।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d310';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d103', images = '["/templates/food/demo/jhalmuri-moshla.webp", "/templates/food/demo/jhalmuri-moshla-2.webp", "/templates/food/demo/jhalmuri-moshla-3.webp"]'::jsonb, description = 'ঝাল, মসলাদার আর মুখরোচক স্বাদের পারফেক্ট মিশ্রণ— ফুড লাভার ঝালমুড়ি মসলা । মরিচ, ভাজা জিরা, ধনিয়া, বিট লবণসহ নির্বাচিত মসলার সমন্বয়ে তৈরি। মুড়ি, চানাচুর, বাদাম, পেঁয়াজ ও কাঁচামরিচের সঙ্গে মিশিয়ে মুহূর্তেই তৈরি করুন জমজমাট স্ট্রিট-ফুড স্টাইল ঝালমুড়ি।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d311';
UPDATE "Product" SET "categoryId" = NULL, images = '["/templates/food/demo/homemade-pumpkin-bori.webp", "/templates/food/demo/homemade-pumpkin-bori-2.webp", "/templates/food/demo/homemade-pumpkin-bori-3.webp", "/templates/food/demo/homemade-pumpkin-bori-4.webp", "/templates/food/demo/homemade-pumpkin-bori-5.webp"]'::jsonb, description = 'ঘরোয়া পদ্ধতিতে তৈরি হোমমেড কুমড়ো বড়ি—কুমড়ো ও ডালের স্বাদে ভরপুর। তরকারি, মাছ কিংবা শাকের সঙ্গে রান্নায় যোগ করে দারুণ স্বাদ, ঘ্রাণ ও ঐতিহ্যবাহী বাঙালি খাবারের পরিচিত অনুভূতি।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d312';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d102', images = '["/templates/food/demo/katimon-mango.webp", "/templates/food/demo/katimon-mango-2.webp", "/templates/food/demo/katimon-mango-3.webp", "/templates/food/demo/katimon-mango-4.webp", "/templates/food/demo/katimon-mango-5.webp", "/templates/food/demo/katimon-mango-6.webp"]'::jsonb, description = 'বাগান থেকে সরাসরি সংগ্রহ করা অথেনটিক অফসিজনের সুমিষ্ট কাটিমন আম—গড়ে প্রতি কেজিতে ৪± পিস। পরিপক্ক কাঁচা অবস্থায় সংগ্রহ করা হয় এবং ধীরে ধীরে পেকে নরম, সুগন্ধি ও আরও মিষ্টি হয়ে ওঠে। ক্ষতিকর কেমিক্যালমুক্ত, প্রাকৃতিক স্বাদে ভরপুর।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d313';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d101', images = '["/templates/food/demo/granulated-sugarcane-jaggery.webp", "/templates/food/demo/granulated-sugarcane-jaggery-2.webp", "/templates/food/demo/granulated-sugarcane-jaggery-3.webp"]'::jsonb, description = 'ঝরঝরে দানাদার গঠন ও আখের পরিচিত মিষ্টি স্বাদ—১০০% আখের রস থেকে তৈরি এই গুড় সহজেই মিশে যায়। চা, দুধ, পায়েস, পিঠা ও মিষ্টান্নে প্রাকৃতিক মিষ্টতা যোগ করার দারুণ উপায়।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d314';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d101', images = '["/templates/food/demo/sugarcane-juice-powder.webp", "/templates/food/demo/sugarcane-juice-powder-2.webp", "/templates/food/demo/sugarcane-juice-powder-3.webp"]'::jsonb, description = '১০০% আখের রস থেকে তৈরি—আখের প্রাকৃতিক মিষ্টি স্বাদ ও পরিচিত সুবাসে ভরপুর। শুধু পানিতে মিশিয়েই দ্রুত তৈরি করা যায় সতেজ আখের পানীয়, রস বের করা বা বাড়তি প্রস্তুতির কোনো ঝামেলা ছাড়াই।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d315';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d103', images = '["/templates/food/demo/amsotto-pickle.webp", "/templates/food/demo/amsotto-pickle-2.webp", "/templates/food/demo/amsotto-pickle-3.webp"]'::jsonb, description = 'বাছাই করা পাকা আম, আখের গুড়, সরিষার তেল ও মসলায় তৈরি আমসত্ত্বের আচার। আমের মিষ্টি-টক স্বাদ ও মসলার ঝাঁঝের দারুণ ভারসাম্য—ভাত, খিচুড়ি, রুটি বা পরোটার সঙ্গে এনে দেয় বাড়তি স্বাদ।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d316';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d108', images = '["/templates/food/demo/lachcha-semai.webp", "/templates/food/demo/lachcha-semai-2.webp", "/templates/food/demo/lachcha-semai-3.webp", "/templates/food/demo/lachcha-semai-4.webp"]'::jsonb, description = 'ঘি ও ভেজিটেবল অয়েলে ভাজা মিহি লাচ্ছা সেমাই—সমৃদ্ধ ঘ্রাণ, হালকা ক্রিস্পি টেক্সচার ও দারুণ স্বাদের সমন্বয়। দুধ, বাদাম ও কিশমিশের সঙ্গে সহজেই তৈরি করা যায় ঝরঝরে, সুস্বাদু মিষ্টান্ন।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d317';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d105', images = '["/templates/food/demo/litchi-flower-honey.webp", "/templates/food/demo/litchi-flower-honey-2.webp", "/templates/food/demo/litchi-flower-honey-3.webp"]'::jsonb, description = 'লিচু ফুলের মধুরস থেকে মৌমাছির সংগ্রহ করা ১০০% প্রাকৃতিক মধু। লিচু ফুলের কোমল সুবাস, নিজস্ব স্বাদ ও প্রাকৃতিক মিষ্টতায় সমৃদ্ধ—সরাসরি কিংবা চা, দুধ, দই, ওটস ও বিভিন্ন খাবারের সঙ্গে উপভোগ করা যায়।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d318';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d106', images = '["/templates/food/demo/mustard-oil.webp", "/templates/food/demo/mustard-oil-2.webp", "/templates/food/demo/mustard-oil-3.webp", "/templates/food/demo/mustard-oil-4.webp"]'::jsonb, description = '১০০% বাছাই করা সরিষার বীজ থেকে ঐতিহ্যবাহী কাঠের ঘানিতে ধীরে ধীরে নিষ্কাশিত তেল। সরিষার স্বাভাবিক ঝাঁঝ, ঘ্রাণ ও স্বাদ ধরে রেখে তৈরি—প্রতিদিনের রান্নায় এনে দেয় পরিচিত দেশি স্বাদের অনুভূতি।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d319';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d109', images = '["/templates/food/demo/seed-nut-mix.webp", "/templates/food/demo/seed-nut-mix-2.webp", "/templates/food/demo/seed-nut-mix-3.webp"]'::jsonb, description = 'রোস্টেড বীজ, থাই পিনাট ও কালো কিসমিসের ক্রাঞ্চি ও সুস্বাদু মিশ্রণ। প্রোটিন, ফাইবার ও স্বাস্থ্যকর ফ্যাটের বৈচিত্র্যে সমৃদ্ধ এই মিক্স সরাসরি স্ন্যাকস হিসেবে কিংবা দই, ওটস ও সালাদের সঙ্গে সহজেই উপভোগ করা যায়।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d320';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d109', images = '["/templates/food/demo/seed-mixed.webp", "/templates/food/demo/seed-mixed-2.webp", "/templates/food/demo/seed-mixed-3.webp"]'::jsonb, description = 'তুলসী বীজ, হালিম দানা, তোকমা, ইসবগুলের বীজ ও ভূষি এবং চিয়া সিডের পুষ্টিকর মিশ্রণ। ফাইবারসমৃদ্ধ এই সিড মিক্স পানিতে ভিজিয়ে, দই, ওটস, শরবত বা স্মুদির সঙ্গে সহজেই প্রতিদিনের খাদ্যতালিকায় যোগ করা যায়।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d321';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d104', images = '["/templates/food/demo/beetroot-powder.webp", "/templates/food/demo/beetroot-powder-2.webp", "/templates/food/demo/beetroot-powder-3.webp", "/templates/food/demo/beetroot-powder-4.webp"]'::jsonb, description = 'প্রাকৃতিক ডায়েটারি নাইট্রেট, অ্যান্টিঅক্সিডেন্ট ও প্রয়োজনীয় পুষ্টি উপাদানে সমৃদ্ধ—প্রতিদিনের খাবারে সহজেই যোগ করা যায় বীটরুট পাউডার।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d322';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d104', images = '["/templates/food/demo/kalojira-mixed.webp", "/templates/food/demo/kalojira-mixed-2.webp", "/templates/food/demo/kalojira-mixed-3.webp"]'::jsonb, description = '৮টি নির্বাচিত উপাদান এক বয়ামে—প্রাকৃতিক মিষ্টতা, ফলের ফাইবার, উদ্ভিজ্জ উপাদান ও পুষ্টির বৈচিত্র্যে সমৃদ্ধ কালোজিরা মিক্সড।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d323';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d109', images = '["/templates/food/demo/honey-nut.webp", "/templates/food/demo/honey-nut-2.webp", "/templates/food/demo/honey-nut-3.webp"]'::jsonb, description = 'প্রিমিয়াম বাদাম ও খাঁটি মধুর নিখুঁত মিশ্রণ—প্রতিটি চামচে সমৃদ্ধ স্বাদ, প্রাকৃতিক পুষ্টি আর তৃপ্তির অনন্য অভিজ্ঞতা।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d324';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d109', images = '["/templates/food/demo/chia-seed.webp", "/templates/food/demo/chia-seed-2.webp", "/templates/food/demo/chia-seed-3.webp", "/templates/food/demo/chia-seed-4.webp"]'::jsonb, description = 'পুষ্টিগুণে ভরপুর ১০০% চিয়া সিড, যা ফাইবার, প্রোটিন, ওমেগা-৩ ও প্রয়োজনীয় মিনারেলের উৎস। দই, ওটস, স্মুদি বা পানীয়ের সঙ্গে সহজেই উপভোগ করা যায়।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d325';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d106', images = '["/templates/food/demo/pure-ghee.webp", "/templates/food/demo/pure-ghee-2.webp", "/templates/food/demo/pure-ghee-3.webp", "/templates/food/demo/pure-ghee-4.webp"]'::jsonb, description = 'উন্নত মানের দুধ থেকে তৈরি খাঁটি ঘি, যার স্বতন্ত্র সুগন্ধ, সমৃদ্ধ স্বাদ ও মসৃণ টেক্সচার ভাত, খিচুড়ি, পোলাও, রুটি ও মিষ্টান্নে যোগ করে দারুণ স্বাদ।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d326';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d105', images = '["/templates/food/demo/sundarbans-natural-honey.webp", "/templates/food/demo/sundarbans-natural-honey-2.webp", "/templates/food/demo/sundarbans-natural-honey-3.webp"]'::jsonb, description = 'আমাদের নিজস্ব মৌয়ালরা সুন্দরবনের গহীন থেকে তাদের প্রানের ঝুঁকি নিয়ে সুন্দরবনের প্রাকৃতিক চাকের মধু সংগ্রহ করছে। আর সেই “র” মধুটাই আমরা পৌঁছে দিচ্ছি আপনাদের হাতে। সুন্দরবনের প্রাকৃতিক চাকের মধুতে খলিশা, গেওয়া, গরান, কেওড়া, বাইন, শেয়াল, হরকোচা, উড়া আর ও অনেক রকমের ফুল থাকার কারনে এই সুন্দরবনের প্রাকৃতিক চাকের মধু দেখতে যেমন সুন্দর তার সাথে এইটা খেতেও টক মিষ্টি দুর্দান্ত স্বাদের।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d327';
UPDATE "Product" SET "categoryId" = '00000000-0000-4000-8000-00000000d105', images = '["/templates/food/demo/black-seed-flower-honey.webp", "/templates/food/demo/black-seed-flower-honey-2.webp", "/templates/food/demo/black-seed-flower-honey-3.webp"]'::jsonb, description = 'পবিত্র কোরআন ও হাদিসের ভাষ্যমতে যেহেতু কালোজিরা কে সাম অর্থাৎ মৃত্যু বাদে সকল রোগের মহৌষধ বলা হয়েছে সেহেতু নিঃসন্দেহে এই মধু সর্বোত্তম। আপনি যদি কালোজিরা মধুর সর্বোত্তম উপকারিতা পেতে চান অবশ্যই আপনাকে রিফাইনকৃত কালোজিরা ফুলের মধু ব্যবহার করতে হবে।' WHERE tenant_id = :'tenant_id'::uuid AND id = '00000000-0000-4000-8000-00000000d328';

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
