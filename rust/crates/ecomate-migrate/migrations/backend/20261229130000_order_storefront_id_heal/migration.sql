-- Order storefront_id heal (TENANT DB, Boss 2026-12-29).
-- Staging COD checkout (Deploy #370, f7ecb6e) failed with
-- 23502: null value in column "storefront_id" of relation
-- "orders" violates not-null constraint. No repo schema has
-- storefront_id: it is legacy drift on the live DB, NOT NULL,
-- and no code path sets it (order tagging writes website_id,
-- and only when a website context resolved -- commerce flag
-- off meant the insert omitted every website column).
-- Code now always tags checkout orders (resolved identity or
-- deterministic default website). This heal makes any old DB
-- accept those inserts and keeps legacy readers whole:
--   1. "Order" website tag columns guaranteed + backfilled.
--   2. Every legacy storefront_id column on the order/customer
--      relations: backfilled from website_id / default
--      website, NOT NULL dropped, and a BEFORE INSERT trigger
--      fills it when an insert leaves it null (POS/manual/
--      import paths included), so it can never 23502 again.
-- Additive, idempotent, any old DB, no hand-edit. RLS FORCE
-- windows lifted/restored; backfills run per tenant with
-- tx-local app.tenant_id (tenant_id_guard pattern).

-- 1. Tag columns on "Order" (foundation DDL, re-guaranteed).
ALTER TABLE "Order"
  ADD COLUMN IF NOT EXISTS website_id uuid,
  ADD COLUMN IF NOT EXISTS website_name_snapshot text,
  ADD COLUMN IF NOT EXISTS website_logo_snapshot text;

-- Fill function for relations WITH website_id: prefer the
-- order's own website tag, else the deterministic default.
CREATE OR REPLACE FUNCTION ecomate_fill_storefront_id()
RETURNS trigger AS $fn$
BEGIN
  IF NEW.storefront_id IS NULL THEN
    NEW.storefront_id := COALESCE(
      NEW.website_id::text,
      (md5(NEW.tenant_id::text || ':default-website')::uuid)::text
    );
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

-- Fill function for relations WITHOUT website_id.
CREATE OR REPLACE FUNCTION ecomate_fill_storefront_id_default()
RETURNS trigger AS $fn$
BEGIN
  IF NEW.storefront_id IS NULL THEN
    NEW.storefront_id :=
      (md5(NEW.tenant_id::text || ':default-website')::uuid)::text;
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DO $$
DECLARE
  spec record;
  t uuid;
  was_forced boolean;
  col_type text;
  has_website boolean;
  has_tenant boolean;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('Order'), ('orders'),
      ('Customer'), ('customer'), ('customers'), ('CustomerProfile')
    ) AS v(tbl)
  LOOP
    IF to_regclass(format('public.%I', spec.tbl)) IS NULL THEN
      CONTINUE;
    END IF;
    SELECT data_type INTO col_type
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = spec.tbl
      AND column_name = 'storefront_id';
    has_website := EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = spec.tbl
        AND column_name = 'website_id'
    );
    has_tenant := EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = spec.tbl
        AND column_name = 'tenant_id'
    );
    -- "Order" website backfill runs even without the legacy
    -- column; other relations only matter when it exists.
    IF col_type IS NULL AND spec.tbl <> 'Order' THEN
      CONTINUE;
    END IF;
    IF NOT has_tenant THEN
      CONTINUE;
    END IF;

    SELECT relforcerowsecurity INTO was_forced
    FROM pg_class WHERE oid = to_regclass(format('public.%I', spec.tbl));
    IF was_forced THEN
      EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', spec.tbl);
    END IF;

    -- Per-tenant backfill with tx-local context: the
    -- tenant_id_guard trigger raises without app.tenant_id.
    FOR t IN EXECUTE format(
      'SELECT DISTINCT tenant_id FROM %I WHERE tenant_id IS NOT NULL',
      spec.tbl
    )
    LOOP
      PERFORM set_config('app.tenant_id', t::text, true);
      IF spec.tbl = 'Order' THEN
        UPDATE "Order"
        SET website_id = md5(t::text || ':default-website')::uuid
        WHERE tenant_id = t AND website_id IS NULL;
      END IF;
      IF col_type IS NOT NULL THEN
        IF has_website THEN
          EXECUTE format(
            'UPDATE %I SET storefront_id = COALESCE(website_id::text, '
            '(md5(tenant_id::text || '':default-website'')::uuid)::text)::%s '
            'WHERE tenant_id = $1 AND storefront_id IS NULL',
            spec.tbl, col_type
          ) USING t;
        ELSE
          EXECUTE format(
            'UPDATE %I SET storefront_id = '
            '(md5(tenant_id::text || '':default-website'')::uuid)::text::%s '
            'WHERE tenant_id = $1 AND storefront_id IS NULL',
            spec.tbl, col_type
          ) USING t;
        END IF;
      END IF;
    END LOOP;
    PERFORM set_config('app.tenant_id', '', true);

    IF col_type IS NOT NULL THEN
      EXECUTE format(
        'ALTER TABLE %I ALTER COLUMN storefront_id DROP NOT NULL',
        spec.tbl
      );
      -- Fill trigger only where the assignment cast is safe.
      IF col_type IN ('uuid', 'text', 'character varying') THEN
        EXECUTE format(
          'DROP TRIGGER IF EXISTS ecomate_storefront_id_fill ON %I',
          spec.tbl
        );
        IF has_website THEN
          EXECUTE format(
            'CREATE TRIGGER ecomate_storefront_id_fill '
            'BEFORE INSERT ON %I FOR EACH ROW '
            'EXECUTE FUNCTION ecomate_fill_storefront_id()',
            spec.tbl
          );
        ELSE
          EXECUTE format(
            'CREATE TRIGGER ecomate_storefront_id_fill '
            'BEFORE INSERT ON %I FOR EACH ROW '
            'EXECUTE FUNCTION ecomate_fill_storefront_id_default()',
            spec.tbl
          );
        END IF;
      END IF;
    END IF;

    IF was_forced THEN
      EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', spec.tbl);
    END IF;
  END LOOP;
END $$;
