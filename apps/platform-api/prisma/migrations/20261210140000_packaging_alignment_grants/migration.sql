-- Packaging alignment (Boss 2026-12-10): reclassified features become
-- ADD_ON in existing DBs; grants are never revoked. Existing holders of
-- a parent feature receive its new micro keys so fail-closed gates do
-- not break live tenants. Idempotent: safe to re-run.
UPDATE "Feature" SET "kind" = 'ADD_ON', "updatedAt" = NOW()
WHERE "key" IN (
  'admin_access_presets','admin_size_charts','admin_combos','admin_price_tags',
  'admin_suppliers','admin_purchases','admin_accounting','admin_financial_periods',
  'admin_payroll','admin_employees','admin_tasks','admin_hr','admin_hr_careers',
  'admin_email_campaigns','admin_landing_pages','admin_warehouses',
  'admin_inventory_valuation','courier_steadfast','courier_pathao','courier_redx',
  'courier_carrybee','admin_courier_settlement','gateway_bkash','gateway_nagad',
  'gateway_rocket','gateway_sslcommerz','gateway_surjopay','gateway_aamarpay'
);

-- Helper pattern inline per parent: append missing micros to feature arrays.
UPDATE "PlanVersion" SET "features" = (
  SELECT ARRAY(SELECT DISTINCT unnest("features" || ARRAY['inbox_facebook','inbox_instagram','inbox_whatsapp','inbox_tiktok','inbox_website_chat']))
) WHERE 'admin_unified_inbox' = ANY("features");
UPDATE "AddOn" SET "features" = (
  SELECT ARRAY(SELECT DISTINCT unnest("features" || ARRAY['inbox_facebook','inbox_instagram','inbox_whatsapp','inbox_tiktok','inbox_website_chat']))
) WHERE 'admin_unified_inbox' = ANY("features");

UPDATE "PlanVersion" SET "features" = (
  SELECT ARRAY(SELECT DISTINCT unnest("features" || ARRAY['attribution_meta','attribution_google','attribution_tiktok']))
) WHERE 'marketing_attribution' = ANY("features");
UPDATE "AddOn" SET "features" = (
  SELECT ARRAY(SELECT DISTINCT unnest("features" || ARRAY['attribution_meta','attribution_google','attribution_tiktok']))
) WHERE 'marketing_attribution' = ANY("features");

UPDATE "PlanVersion" SET "features" = (
  SELECT ARRAY(SELECT DISTINCT unnest("features" || ARRAY['feed_meta','feed_google','feed_tiktok']))
) WHERE 'admin_product_feeds' = ANY("features");
UPDATE "AddOn" SET "features" = (
  SELECT ARRAY(SELECT DISTINCT unnest("features" || ARRAY['feed_meta','feed_google','feed_tiktok']))
) WHERE 'admin_product_feeds' = ANY("features");

UPDATE "PlanVersion" SET "features" = (
  SELECT ARRAY(SELECT DISTINCT unnest("features" || ARRAY['admin_advanced_inventory']))
) WHERE 'admin_inventory' = ANY("features");
UPDATE "AddOn" SET "features" = (
  SELECT ARRAY(SELECT DISTINCT unnest("features" || ARRAY['admin_advanced_inventory']))
) WHERE 'admin_inventory' = ANY("features");

-- Manual gateway + COD were previously ungated for every tenant:
-- grant to all existing plan versions so checkout never breaks.
UPDATE "PlanVersion" SET "features" = (
  SELECT ARRAY(SELECT DISTINCT unnest("features" || ARRAY['gateway_manual','gateway_cod']))
);
