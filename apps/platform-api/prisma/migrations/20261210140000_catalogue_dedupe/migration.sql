-- Catalogue dedupe (Boss final): merge duplicate feature keys into one
-- canonical key and retire built-in/internal keys. Existing grants are
-- preserved by rewriting legacy -> canonical in every authoritative
-- source (PlanVersion.features, AddOn.features, TenantPurchase.effect)
-- before deactivating retired Feature/AddOn rows. Reviews: legacy
-- admin_reviews was INITIAL/free while storefront_reviews is the paid
-- add-on, so it is NOT auto-granted (no free add-on leak); trial rows
-- already hold storefront_reviews. Shipments/print/PWA/SEO/help/
-- image-resize are built-in; external sync is internal to provider
-- add-ons. History/invoices untouched (deactivate, never delete).

-- 1. Rewrite legacy -> canonical in array sources (dedupe, keep order).
DO $$
DECLARE
  pair RECORD;
BEGIN
  FOR pair IN
    SELECT * FROM (VALUES
      ('admin_campaigns', 'admin_email_campaigns'),
      ('admin_cms_pages', 'admin_cms'),
      ('admin_staff_users', 'admin_users'),
      ('admin_referrals', 'storefront_referral')
    ) AS t(old_key, new_key)
  LOOP
    UPDATE "PlanVersion" SET "features" = (
      SELECT COALESCE(array_agg(k ORDER BY first_ord), '{}')
      FROM (
        SELECT CASE WHEN x = pair.old_key THEN pair.new_key ELSE x END AS k,
               MIN(ord) AS first_ord
        FROM unnest("features") WITH ORDINALITY AS u(x, ord)
        GROUP BY 1
      ) s
    ) WHERE "features" @> ARRAY[pair.old_key];
    UPDATE "AddOn" SET "features" = (
      SELECT COALESCE(array_agg(k ORDER BY first_ord), '{}')
      FROM (
        SELECT CASE WHEN x = pair.old_key THEN pair.new_key ELSE x END AS k,
               MIN(ord) AS first_ord
        FROM unnest("features") WITH ORDINALITY AS u(x, ord)
        GROUP BY 1
      ) s
    ) WHERE "features" @> ARRAY[pair.old_key];
  END LOOP;
END $$;

-- Import split: legacy admin_import granted both product + order import.
UPDATE "PlanVersion" SET "features" = (
  SELECT COALESCE(array_agg(k ORDER BY first_ord), '{}')
  FROM (
    SELECT k, MIN(ord) AS first_ord FROM (
      SELECT CASE WHEN x = 'admin_import' THEN 'admin_import_products' ELSE x END AS k, ord
      FROM unnest("features") WITH ORDINALITY AS u(x, ord)
      UNION ALL
      SELECT 'admin_order_import', ord FROM unnest("features") WITH ORDINALITY AS u(x, ord)
      WHERE x = 'admin_import'
    ) expanded GROUP BY k
  ) s
) WHERE "features" @> ARRAY['admin_import'];
UPDATE "AddOn" SET "features" = (
  SELECT COALESCE(array_agg(k ORDER BY first_ord), '{}')
  FROM (
    SELECT k, MIN(ord) AS first_ord FROM (
      SELECT CASE WHEN x = 'admin_import' THEN 'admin_import_products' ELSE x END AS k, ord
      FROM unnest("features") WITH ORDINALITY AS u(x, ord)
      UNION ALL
      SELECT 'admin_order_import', ord FROM unnest("features") WITH ORDINALITY AS u(x, ord)
      WHERE x = 'admin_import'
    ) expanded GROUP BY k
  ) s
) WHERE "features" @> ARRAY['admin_import'];

-- 2. Strip retired keys from array sources.
UPDATE "PlanVersion" SET "features" = (
  SELECT COALESCE(array_agg(x ORDER BY ord), '{}')
  FROM unnest("features") WITH ORDINALITY AS u(x, ord)
  WHERE x NOT IN ('admin_reviews','admin_shipments','admin_print','pwa_setup','seo_suite','admin_help_center','image_resize_proxy','store_product_sync','store_order_sync','store_stock_sync','admin_sync_center')
) WHERE "features" && ARRAY['admin_reviews','admin_shipments','admin_print','pwa_setup','seo_suite','admin_help_center','image_resize_proxy','store_product_sync','store_order_sync','store_stock_sync','admin_sync_center'];
UPDATE "AddOn" SET "features" = (
  SELECT COALESCE(array_agg(x ORDER BY ord), '{}')
  FROM unnest("features") WITH ORDINALITY AS u(x, ord)
  WHERE x NOT IN ('admin_reviews','admin_shipments','admin_print','pwa_setup','seo_suite','admin_help_center','image_resize_proxy','store_product_sync','store_order_sync','store_stock_sync','admin_sync_center')
) WHERE "features" && ARRAY['admin_reviews','admin_shipments','admin_print','pwa_setup','seo_suite','admin_help_center','image_resize_proxy','store_product_sync','store_order_sync','store_stock_sync','admin_sync_center'];

-- 3. TenantPurchase.effect.features JSON rewrite (pending + applied).
UPDATE "TenantPurchase"
SET "effect" = jsonb_set(
  "effect"::jsonb, '{features}',
  (
    SELECT COALESCE(jsonb_agg(k ORDER BY first_ord), '[]'::jsonb)
    FROM (
      SELECT k, MIN(ord) AS first_ord FROM (
        SELECT CASE x
          WHEN 'admin_campaigns' THEN 'admin_email_campaigns'
          WHEN 'admin_cms_pages' THEN 'admin_cms'
          WHEN 'admin_staff_users' THEN 'admin_users'
          WHEN 'admin_referrals' THEN 'storefront_referral'
          WHEN 'admin_import' THEN 'admin_import_products'
          ELSE x END AS k, ord
        FROM jsonb_array_elements_text("effect"::jsonb -> 'features') WITH ORDINALITY AS u(x, ord)
        WHERE x NOT IN ('admin_reviews','admin_shipments','admin_print','pwa_setup','seo_suite','admin_help_center','image_resize_proxy','store_product_sync','store_order_sync','store_stock_sync','admin_sync_center')
        UNION ALL
        SELECT 'admin_order_import', ord
        FROM jsonb_array_elements_text("effect"::jsonb -> 'features') WITH ORDINALITY AS u(x, ord)
        WHERE x = 'admin_import'
      ) expanded GROUP BY k
    ) s
  )
)::json
WHERE jsonb_typeof("effect"::jsonb -> 'features') = 'array';

-- 4. Retire image-resize add-on (built-in now): end grants, deactivate.
UPDATE "SubscriptionAddOn" SET "endedAt" = NOW()
WHERE "endedAt" IS NULL
  AND "addOnId" IN (SELECT "id" FROM "AddOn" WHERE "slug" = 'image-resize-proxy');
UPDATE "AddOn" SET "isActive" = false, "updatedAt" = NOW()
WHERE "slug" = 'image-resize-proxy';

-- 5. Deactivate retired Feature rows (console picker filters isActive).
UPDATE "Feature" SET "isActive" = false, "updatedAt" = NOW()
WHERE "key" IN ('admin_campaigns','admin_cms_pages','admin_import','admin_reviews','admin_staff_users','admin_referrals','admin_shipments','admin_print','pwa_setup','seo_suite','admin_help_center','image_resize_proxy','store_product_sync','store_order_sync','store_stock_sync','admin_sync_center');
