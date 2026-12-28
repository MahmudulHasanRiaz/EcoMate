-- Multiple EcoMate Website — Phase 1 foundation (TENANT DB).
-- Target: apps/backend/prisma/migrations/20261227193000_multiple_website_foundation/migration.sql
-- (db-migrate, transactional; no explicit BEGIN/COMMIT, no CONCURRENTLY).
-- Additive + idempotent: safe to re-run manually (staging rehearsal x2);
-- db-migrate itself runs it once and checksum-guards it afterwards.
--
-- CROSS-DB DETERMINISTIC DEFAULT WEBSITE ID:
--   md5(tenant_id::text || ':default-website')::uuid
-- Identical to platform "Website".id (text) for the same tenant, so
-- backfilled website_id values join the platform row with no
-- cross-DB lookup. Orphan tenant_ids present in this DB but absent
-- from platform "Tenant" (census: they exist) still receive the
-- deterministic default id: consistent if the tenant is restored,
-- harmless if it never is. Nothing here FKs to platform tables.
--
-- RLS: new tables follow migration 0002 exactly (ENABLE+FORCE,
-- tenant_isolation policy on app.tenant_id GUC, tenant_id_guard
-- trigger). Backfill loops per tenant with set_config(... , true)
-- because the guard overwrites NEW.tenant_id from the GUC and
-- RAISES when it is missing. Tables are briefly NO FORCE (owner
-- exempt only; ENABLE stays on so the app role is still policed)
-- so the tenant census query works even when the migration role is
-- a non-BYPASSRLS owner; FORCE is restored in the same transaction,
-- so a failure rolls the whole thing back.
--
-- SETTINGS CLASSIFICATION (Phase 0, Boss-approved): B = per-website
-- (copied to "WebsiteSetting"), A = General, C = General default +
-- per-website override. Only B is copied now; A/C stay in
-- "SystemSetting" untouched (C override rows come in a later phase).
-- Orphan tracking_* keys found in production are B; webhook_*,
-- cache_version, inventory_enabled are A and are NOT copied.
-- "SystemSetting" rows are never deleted by this migration.
--
-- DARK PHASE: nothing reads website_id yet; behaviour unchanged.

-- 0. Guard function: create only if absent. Never CREATE OR REPLACE:
-- replacing it would silently change semantics for every guarded
-- table in the DB. Body identical to migration 0002 / pg-proof3.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'enforce_tenant_id'
  ) THEN
    CREATE FUNCTION enforce_tenant_id() RETURNS trigger AS $fn$
    DECLARE ctx text;
    BEGIN
      ctx := NULLIF(current_setting('app.tenant_id', true), '');
      IF ctx IS NULL OR ctx = '' THEN
        RAISE EXCEPTION 'tenant context missing';
      END IF;
      NEW.tenant_id := ctx::uuid;
      RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql;
  END IF;
END $$;

-- 1. WebsiteSetting ----------------------------------------------------
CREATE TABLE IF NOT EXISTS "WebsiteSetting" (
  tenant_id uuid NOT NULL
    DEFAULT (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
  website_id uuid NOT NULL,
  key text NOT NULL,
  value text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, website_id, key)
);
CREATE INDEX IF NOT EXISTS "WebsiteSetting_tenant_key_idx"
  ON "WebsiteSetting" (tenant_id, key);

-- 2. ProductWebsiteOverride --------------------------------------------
-- product_id is TEXT: "Product".id is text (pg-proof3 schema + Rust
-- binds), not uuid. No FK to "Product" (its PK is (tenant_id, id)
-- and overrides must survive product delete/recreate cycles being
-- reconciled by the app, matching other tenant-DB soft references).
CREATE TABLE IF NOT EXISTS "ProductWebsiteOverride" (
  tenant_id uuid NOT NULL
    DEFAULT (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
  website_id uuid NOT NULL,
  product_id text NOT NULL,
  hidden boolean NOT NULL DEFAULT false,
  price_override numeric,
  sale_price_override numeric,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, website_id, product_id)
);
CREATE INDEX IF NOT EXISTS "ProductWebsiteOverride_website_idx"
  ON "ProductWebsiteOverride" (tenant_id, website_id);

-- 3. RLS + guard trigger + grants for the new tables -------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['WebsiteSetting', 'ProductWebsiteOverride'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('DROP TRIGGER IF EXISTS tenant_id_guard ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ecomate_app') THEN
      EXECUTE format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
    END IF;
  END LOOP;
END $$;

-- 4. website_id on existing tables (all nullable = dark) ---------------
-- Coupon.website_id NULL means "all websites" (approved default);
-- existing coupons are deliberately NOT backfilled.
ALTER TABLE "Coupon"      ADD COLUMN IF NOT EXISTS website_id uuid;
ALTER TABLE "LandingPage" ADD COLUMN IF NOT EXISTS website_id uuid;
ALTER TABLE "CmsPage"     ADD COLUMN IF NOT EXISTS website_id uuid;
ALTER TABLE "Order"
  ADD COLUMN IF NOT EXISTS website_id uuid,
  ADD COLUMN IF NOT EXISTS website_name_snapshot text;

CREATE INDEX IF NOT EXISTS "Coupon_tenant_website_idx"
  ON "Coupon" (tenant_id, website_id);
CREATE INDEX IF NOT EXISTS "LandingPage_tenant_website_slug_idx"
  ON "LandingPage" (tenant_id, website_id, slug);
-- Slug unique per tenant+website once assigned. Partial (website_id
-- NOT NULL) so unassigned/legacy rows never block the migration.
-- NOTE: if duplicate (tenant_id, slug) rows already exist, index
-- creation after backfill fails loudly instead of silently picking
-- a winner; resolve duplicates, then re-run (idempotent).
CREATE UNIQUE INDEX IF NOT EXISTS "CmsPage_tenant_website_slug_uidx"
  ON "CmsPage" (tenant_id, website_id, slug)
  WHERE website_id IS NOT NULL;

-- Order list/report index. The created column is "createdAt" in the
-- Rust/pg-proof3 shape and created_at in census notes; detect it.
DO $$
DECLARE created_col text;
BEGIN
  SELECT CASE
           WHEN EXISTS (SELECT 1 FROM pg_attribute
                        WHERE attrelid = '"Order"'::regclass
                          AND attname = 'created_at' AND NOT attisdropped)
             THEN 'created_at'
           WHEN EXISTS (SELECT 1 FROM pg_attribute
                        WHERE attrelid = '"Order"'::regclass
                          AND attname = 'createdAt' AND NOT attisdropped)
             THEN '"createdAt"'
         END INTO created_col;
  IF created_col IS NOT NULL THEN
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS "Order_tenant_website_created_idx" '
      'ON "Order" (tenant_id, website_id, %s)', created_col);
  ELSE
    CREATE INDEX IF NOT EXISTS "Order_tenant_website_idx"
      ON "Order" (tenant_id, website_id);
  END IF;
END $$;

-- 5. Backfill, per tenant ----------------------------------------------
DO $$
DECLARE
  t uuid;
  default_website uuid;
  store_name text;
  b_keys text[] := ARRAY[
        'about_us_text', 'app_store_url', 'brand_accent', 'brand_bg',
        'brand_border', 'brand_danger', 'brand_primary', 'brand_primary_dark',
        'brand_shadow_soft', 'brand_shadow_strong', 'brand_success', 'brand_text',
        'canonical_domain', 'company_ceo_name', 'company_certifications', 'company_name',
        'company_registration', 'company_team_size', 'default_variant_selected', 'faq_items',
        'footer_copyright', 'footer_description', 'hero_secondary_banner', 'hero_secondary_banner_alt',
        'hero_slides', 'hide_oos_products', 'homepage_sections', 'hours_details',
        'hours_label', 'menu_config', 'meta_pixel_enabled', 'navigation_categories',
        'navigation_items', 'payment_info', 'play_store_url', 'search_engine_indexing',
        'seo_description', 'seo_keywords', 'seo_title', 'shipping_info',
        'show_reviews', 'size_chart_enabled', 'store_logo', 'store_name',
        'store_systems', 'store_tagline', 'storefront_app_store_url', 'storefront_favicon',
        'storefront_og_image', 'storefront_play_store_url', 'storefront_url', 'thanks_page_description',
        'thanks_page_subtitle', 'thanks_page_title', 'tiktok_pixel_enabled', 'tracking_clarity_enabled',
        'tracking_clarity_project_id', 'tracking_consent_required', 'tracking_ga4_api_secret', 'tracking_ga4_enabled',
        'tracking_ga4_measurement_id', 'tracking_ga4_server_events_enabled', 'tracking_google_ads_conversion_id', 'tracking_google_ads_conversion_label',
        'tracking_google_ads_label_add_payment_info', 'tracking_google_ads_label_add_to_cart', 'tracking_google_ads_label_initiate_checkout', 'tracking_google_ads_label_page_view',
        'tracking_google_ads_label_search', 'tracking_google_ads_label_view_content', 'tracking_google_analytics_measurement_id', 'tracking_google_tag_manager_id',
        'tracking_meta_capi_token', 'tracking_meta_destinations', 'tracking_meta_enabled', 'tracking_meta_pixel_id',
        'tracking_meta_purchase_mode', 'tracking_meta_test_event_code', 'tracking_meta_validated_status', 'tracking_snapchat_pixel_id',
        'tracking_tiktok_access_token', 'tracking_tiktok_enabled', 'tracking_tiktok_pixel_code', 'tracking_tiktok_pixel_id',
        'tracking_tiktok_purchase_mode', 'tracking_tiktok_test_code', 'tracking_tiktok_test_mode', 'tracking_tiktok_validated_status',
        'tracking_updated_at'
      ];
BEGIN
  -- Owner-exempt window for the census + loop (see header). ENABLE
  -- stays on; only the table owner bypasses FORCE.
  ALTER TABLE "SystemSetting"  NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE "WebsiteSetting" NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE "Order"          NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE "CmsPage"        NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE "LandingPage"    NO FORCE ROW LEVEL SECURITY;

  FOR t IN
    SELECT DISTINCT tenant_id FROM (
      SELECT tenant_id FROM "SystemSetting"
      UNION SELECT tenant_id FROM "Order"
      UNION SELECT tenant_id FROM "CmsPage"
      UNION SELECT tenant_id FROM "LandingPage"
    ) s
  LOOP
    -- Guard trigger + RLS policy both key off this GUC.
    PERFORM set_config('app.tenant_id', t::text, true);
    default_website := md5(t::text || ':default-website')::uuid;

    -- B-class settings -> default website. ON CONFLICT DO NOTHING:
    -- re-runs never overwrite a value edited after first apply.
    INSERT INTO "WebsiteSetting" (tenant_id, website_id, key, value)
    SELECT tenant_id, default_website, key, value
    FROM "SystemSetting"
    WHERE tenant_id = t AND key = ANY (b_keys)
    ON CONFLICT (tenant_id, website_id, key) DO NOTHING;

    SELECT value INTO store_name
    FROM "SystemSetting"
    WHERE tenant_id = t AND key = 'store_name';

    -- Historical orders belong to the (only) default website;
    -- snapshot the current store name so invoices keep showing the
    -- name the order was placed under. Only untouched rows.
    UPDATE "Order"
    SET website_id = default_website,
        website_name_snapshot = COALESCE(website_name_snapshot, store_name)
    WHERE tenant_id = t AND website_id IS NULL;

    UPDATE "CmsPage"
    SET website_id = default_website
    WHERE tenant_id = t AND website_id IS NULL;

    UPDATE "LandingPage"
    SET website_id = default_website
    WHERE tenant_id = t AND website_id IS NULL;
  END LOOP;

  ALTER TABLE "SystemSetting"  FORCE ROW LEVEL SECURITY;
  ALTER TABLE "WebsiteSetting" FORCE ROW LEVEL SECURITY;
  ALTER TABLE "Order"          FORCE ROW LEVEL SECURITY;
  ALTER TABLE "CmsPage"        FORCE ROW LEVEL SECURITY;
  ALTER TABLE "LandingPage"    FORCE ROW LEVEL SECURITY;
END $$;
