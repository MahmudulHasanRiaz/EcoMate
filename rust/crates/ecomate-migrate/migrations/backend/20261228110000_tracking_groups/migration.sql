-- Centralized tracking groups (TENANT DB, Boss 2026-12-28).
-- Multiple groups per platform (Meta/TikTok/GA4/Clarity) stored as
-- one JSON document in SystemSetting key 'tracking_groups'
-- ({meta:[],tiktok:[],ga4:[],clarity:[]}); default groups apply to
-- every connected store/website, "TrackingGroupAssignment" rows
-- override per target (website/landing/store/woocommerce/shopify/
-- custom). Additive + idempotent; legacy flat keys and
-- tracking_meta_destinations are kept untouched (runtime fallback
-- + rollback path). Backfill derives default groups from the
-- legacy config exactly as it behaved tenant-globally, so dispatch
-- is unchanged until a tenant edits groups.
-- RLS pattern identical to 20261227193000 (WebsiteSetting).

-- 0. Guard function: create only if absent (see foundation header).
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

-- 1. Assignment table -------------------------------------------------
-- One row per (target, platform) override; group_ids is the full
-- assigned set (empty array = explicitly no groups for this
-- target/platform). No row = default groups apply.
CREATE TABLE IF NOT EXISTS "TrackingGroupAssignment" (
  tenant_id uuid NOT NULL
    DEFAULT (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
  target_kind text NOT NULL,
  target_id text NOT NULL,
  platform text NOT NULL,
  group_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, target_kind, target_id, platform)
);
CREATE INDEX IF NOT EXISTS "TrackingGroupAssignment_tenant_target_idx"
  ON "TrackingGroupAssignment" (tenant_id, target_kind, target_id);

DO $$
BEGIN
  EXECUTE 'ALTER TABLE "TrackingGroupAssignment" ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE "TrackingGroupAssignment" FORCE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS tenant_isolation ON "TrackingGroupAssignment"';
  EXECUTE
    'CREATE POLICY tenant_isolation ON "TrackingGroupAssignment" '
    'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
    'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)';
  EXECUTE 'DROP TRIGGER IF EXISTS tenant_id_guard ON "TrackingGroupAssignment"';
  EXECUTE
    'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "TrackingGroupAssignment" '
    'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ecomate_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON "TrackingGroupAssignment" TO ecomate_app';
  END IF;
END $$;

-- 2. Per-group dispatch audit / metering columns ----------------------
-- provider already exists; groupId makes every event x group row
-- separately countable (tracked_events meter source). targetKind/
-- targetId record which website/store the event came from.
DO $$
BEGIN
  IF to_regclass('"TrackingDispatchEvent"') IS NOT NULL THEN
    ALTER TABLE "TrackingDispatchEvent"
      ADD COLUMN IF NOT EXISTS "groupId" text,
      ADD COLUMN IF NOT EXISTS "targetKind" text,
      ADD COLUMN IF NOT EXISTS "targetId" text;
    CREATE INDEX IF NOT EXISTS "TrackingDispatchEvent_tenant_group_idx"
      ON "TrackingDispatchEvent" (tenant_id, provider, "groupId", "createdAt");
  END IF;
END $$;

-- 3. Backfill tracking_groups from legacy config, per tenant ---------
DO $$
DECLARE
  t uuid;
  v text;
  meta_groups jsonb;
  tiktok_groups jsonb;
  ga4_groups jsonb;
  clarity_groups jsonb;
  doc jsonb;
BEGIN
  ALTER TABLE "SystemSetting" NO FORCE ROW LEVEL SECURITY;

  FOR t IN SELECT DISTINCT tenant_id FROM "SystemSetting" LOOP
    PERFORM set_config('app.tenant_id', t::text, true);

    -- Already migrated / tenant edited groups: never overwrite.
    IF EXISTS (SELECT 1 FROM "SystemSetting"
               WHERE tenant_id = t AND key = 'tracking_groups') THEN
      CONTINUE;
    END IF;

    -- Meta: destinations array wins, else legacy single pixel.
    SELECT value INTO v FROM "SystemSetting"
     WHERE tenant_id = t AND key = 'tracking_meta_destinations';
    meta_groups := '[]'::jsonb;
    IF v IS NOT NULL AND pg_input_is_valid(v, 'jsonb')
       AND jsonb_typeof(v::jsonb) = 'array' THEN
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'id', e->>'id',
               'name', COALESCE(NULLIF(e->>'label', ''), e->>'id'),
               'enabled', COALESCE((e->>'enabled')::boolean, true),
               'isDefault', true,
               'browserEnabled', COALESCE((e->>'browserPixelEnabled')::boolean, true),
               'pixelId', COALESCE(e->>'pixelId', ''),
               'accessToken', COALESCE(e->>'accessToken', ''),
               'hasAccessToken', COALESCE(e->>'accessToken', '') <> '',
               'testEventCode', COALESCE(e->>'testEventCode', ''),
               'testMode', COALESCE((e->>'testMode')::boolean, false),
               'removedAt', e->'removedAt'
             ) ORDER BY ord), '[]'::jsonb)
        INTO meta_groups
        FROM jsonb_array_elements(v::jsonb) WITH ORDINALITY AS x(e, ord)
       WHERE e->>'id' ~ '^[a-z0-9][a-z0-9_-]{0,63}$';
    END IF;
    IF meta_groups = '[]'::jsonb THEN
      SELECT value INTO v FROM "SystemSetting"
       WHERE tenant_id = t AND key = 'tracking_meta_pixel_id';
      IF COALESCE(trim(v), '') <> '' THEN
        meta_groups := jsonb_build_array(jsonb_build_object(
          'id', 'default', 'name', 'Meta', 'enabled', true,
          'isDefault', true, 'browserEnabled', true,
          'pixelId', trim(v),
          'accessToken', COALESCE(
            NULLIF((SELECT value FROM "SystemSetting" WHERE tenant_id = t
                     AND key = 'tracking_meta_access_token'), ''),
            (SELECT value FROM "SystemSetting" WHERE tenant_id = t
              AND key = 'tracking_meta_capi_token'), ''),
          'hasAccessToken', COALESCE(
            NULLIF((SELECT value FROM "SystemSetting" WHERE tenant_id = t
                     AND key = 'tracking_meta_access_token'), ''),
            (SELECT value FROM "SystemSetting" WHERE tenant_id = t
              AND key = 'tracking_meta_capi_token'), '') <> '',
          'testEventCode', COALESCE((SELECT value FROM "SystemSetting"
            WHERE tenant_id = t AND key = 'tracking_meta_test_event_code'), ''),
          'testMode', COALESCE((SELECT value FROM "SystemSetting"
            WHERE tenant_id = t AND key = 'tracking_meta_test_event_code'), '') <> '',
          'removedAt', NULL));
      END IF;
    END IF;

    -- TikTok flat keys.
    tiktok_groups := '[]'::jsonb;
    SELECT COALESCE(
             NULLIF((SELECT value FROM "SystemSetting" WHERE tenant_id = t
                      AND key = 'tracking_tiktok_pixel_code'), ''),
             (SELECT value FROM "SystemSetting" WHERE tenant_id = t
               AND key = 'tracking_tiktok_pixel_id'))
      INTO v;
    IF COALESCE(trim(v), '') <> '' THEN
      tiktok_groups := jsonb_build_array(jsonb_build_object(
        'id', 'default', 'name', 'TikTok', 'enabled', true,
        'isDefault', true, 'browserEnabled', true,
        'pixelCode', trim(v),
        'accessToken', COALESCE((SELECT value FROM "SystemSetting"
          WHERE tenant_id = t AND key = 'tracking_tiktok_access_token'), ''),
        'hasAccessToken', COALESCE((SELECT value FROM "SystemSetting"
          WHERE tenant_id = t AND key = 'tracking_tiktok_access_token'), '') <> '',
        'testCode', COALESCE((SELECT value FROM "SystemSetting"
          WHERE tenant_id = t AND key = 'tracking_tiktok_test_code'), ''),
        'testMode', COALESCE((SELECT value FROM "SystemSetting"
          WHERE tenant_id = t AND key = 'tracking_tiktok_test_mode'), '') = 'true',
        'removedAt', NULL));
    END IF;

    -- GA4 flat keys.
    ga4_groups := '[]'::jsonb;
    SELECT value INTO v FROM "SystemSetting"
     WHERE tenant_id = t AND key = 'tracking_ga4_measurement_id';
    IF COALESCE(trim(v), '') <> '' THEN
      ga4_groups := jsonb_build_array(jsonb_build_object(
        'id', 'default', 'name', 'GA4', 'enabled', true,
        'isDefault', true, 'browserEnabled', true,
        'measurementId', trim(v),
        'apiSecret', COALESCE((SELECT value FROM "SystemSetting"
          WHERE tenant_id = t AND key = 'tracking_ga4_api_secret'), ''),
        'hasApiSecret', COALESCE((SELECT value FROM "SystemSetting"
          WHERE tenant_id = t AND key = 'tracking_ga4_api_secret'), '') <> '',
        'serverEventsEnabled', COALESCE((SELECT value FROM "SystemSetting"
          WHERE tenant_id = t AND key = 'tracking_ga4_server_events_enabled'), '') = 'true',
        'removedAt', NULL));
    END IF;

    -- Clarity flat keys.
    clarity_groups := '[]'::jsonb;
    SELECT value INTO v FROM "SystemSetting"
     WHERE tenant_id = t AND key = 'tracking_clarity_project_id';
    IF COALESCE(trim(v), '') <> '' THEN
      clarity_groups := jsonb_build_array(jsonb_build_object(
        'id', 'default', 'name', 'Clarity', 'enabled', true,
        'isDefault', true, 'browserEnabled', true,
        'projectId', trim(v), 'removedAt', NULL));
    END IF;

    doc := jsonb_build_object(
      'meta', meta_groups, 'tiktok', tiktok_groups,
      'ga4', ga4_groups, 'clarity', clarity_groups);
    INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt")
    VALUES (t, 'tracking_groups', doc::text, (now() AT TIME ZONE 'UTC'))
    ON CONFLICT (tenant_id, key) DO NOTHING;
  END LOOP;

  ALTER TABLE "SystemSetting" FORCE ROW LEVEL SECURITY;
END $$;
