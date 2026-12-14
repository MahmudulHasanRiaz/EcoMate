-- Backfill canonical module features on AddOn rows whose features list
-- is empty (console-created rows): attached+invoiced modules must grant
-- their features (ZAMMAM inbox/POS live bug 2026-12-14).
UPDATE "AddOn" SET "features" = ARRAY['storefront'], "updatedAt" = NOW()
WHERE "slug" = 'storefront' AND cardinality("features") = 0;
UPDATE "AddOn" SET "features" = ARRAY['admin_unified_inbox','inbox_facebook','inbox_instagram','inbox_whatsapp','inbox_tiktok','inbox_website_chat'], "updatedAt" = NOW()
WHERE "slug" = 'admin-unified-inbox';
UPDATE "AddOn" SET "features" = ARRAY['pos_system'], "updatedAt" = NOW()
WHERE "slug" = 'pos-system' AND cardinality("features") = 0;
UPDATE "AddOn" SET "features" = ARRAY['admin_hr'], "updatedAt" = NOW()
WHERE "slug" = 'admin-hr' AND cardinality("features") = 0;
UPDATE "AddOn" SET "features" = ARRAY['admin_accounting'], "updatedAt" = NOW()
WHERE "slug" = 'admin-accounting' AND cardinality("features") = 0;
UPDATE "AddOn" SET "features" = ARRAY['admin_landing_pages'], "updatedAt" = NOW()
WHERE "slug" = 'admin-landing-pages' AND cardinality("features") = 0;
