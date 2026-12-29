-- Order-create unique heal (TENANT DB, Boss 2026-12-29).
-- Staging COD checkout failed twice with P2002
-- ("A record with this value already exists.Orders.create"),
-- no order created. Deterministic uniques on the create path
-- can still be LEGACY GLOBAL (single-column) on old DBs while
-- every mint/lookup is tenant-scoped: another tenant's
-- ORD-YYMMDD-0001, or the same phone/email in another tenant,
-- then collides, the tx rolls back (counter un-burns) and
-- every retry fails identically. Production has the same
-- shape risk. Heal in code, any old DB, no hand-edit:
--   1. Drop single-column uniques on the create-path fields.
--   2. Add tenant-composite uniques (only when no composite
--      duplicates exist; code is conflict-safe either way).
--   3. Guarantee OrderCounter shape + backfill seq from
--      existing displayIds so minting never lands behind.

-- 1+2. Per table/column, guarded on table+column existence.
DO $$
DECLARE
  spec record;
  con record;
  idx record;
  has_dup boolean;
  was_forced boolean;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('Order', 'displayId'),
      ('CustomerProfile', 'phone'),
      ('CustomerPhone', 'phone'),
      ('User', 'email'),
      ('User', 'username'),
      ('User', 'phoneNumber')
    ) AS t(tbl, col)
  LOOP
    IF to_regclass(format('public.%I', spec.tbl)) IS NULL THEN
      CONTINUE;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = spec.tbl
        AND column_name = spec.col
    ) OR NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = spec.tbl
        AND column_name = 'tenant_id'
    ) THEN
      CONTINUE;
    END IF;

    SELECT relforcerowsecurity INTO was_forced
    FROM pg_class WHERE oid = to_regclass(format('public.%I', spec.tbl));
    IF was_forced THEN
      EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', spec.tbl);
    END IF;

    -- Drop single-column unique CONSTRAINTS on (col).
    FOR con IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname = spec.tbl
        AND c.contype = 'u'
        AND c.conkey = ARRAY[(
          SELECT attnum FROM pg_attribute
          WHERE attrelid = t.oid AND attname = spec.col
        )]::smallint[]
    LOOP
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', spec.tbl, con.conname);
    END LOOP;

    -- Drop single-column unique INDEXES on (col) that are not
    -- backing a constraint (constraint-backed handled above).
    FOR idx IN
      SELECT i.relname AS indexname
      FROM pg_index x
      JOIN pg_class t ON t.oid = x.indrelid
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname = spec.tbl
        AND x.indisunique AND NOT x.indisprimary
        AND x.indnatts = 1
        AND x.indkey[0] = (
          SELECT attnum FROM pg_attribute
          WHERE attrelid = t.oid AND attname = spec.col
        )
        AND NOT EXISTS (
          SELECT 1 FROM pg_constraint c WHERE c.conindid = i.oid
        )
    LOOP
      EXECUTE format('DROP INDEX IF EXISTS %I', idx.indexname);
    END LOOP;

    -- Tenant-composite unique, only when existing data allows
    -- it (nulls never collide in a plain unique index).
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM %I WHERE %I IS NOT NULL '
      'GROUP BY tenant_id, %I HAVING count(*) > 1)',
      spec.tbl, spec.col, spec.col
    ) INTO has_dup;
    IF NOT has_dup THEN
      EXECUTE format(
        'CREATE UNIQUE INDEX IF NOT EXISTS %I ON %I (tenant_id, %I)',
        spec.tbl || '_tenant_' || spec.col || '_key', spec.tbl, spec.col
      );
    ELSE
      RAISE NOTICE 'order-create heal: composite dupes on %.%, index skipped',
        spec.tbl, spec.col;
    END IF;

    IF was_forced THEN
      EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', spec.tbl);
    END IF;
  END LOOP;
END $$;

-- 3. OrderCounter shape + backfill.
CREATE TABLE IF NOT EXISTS "OrderCounter" (
  tenant_id uuid NOT NULL
    DEFAULT (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
  date text NOT NULL,
  family text NOT NULL,
  seq bigint NOT NULL DEFAULT 0
);
ALTER TABLE "OrderCounter"
  ADD COLUMN IF NOT EXISTS tenant_id uuid
    DEFAULT (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
  ADD COLUMN IF NOT EXISTS date text,
  ADD COLUMN IF NOT EXISTS family text,
  ADD COLUMN IF NOT EXISTS seq bigint NOT NULL DEFAULT 0;

DO $$
DECLARE
  was_forced boolean;
  order_was_forced boolean;
  t uuid;
BEGIN
  SELECT relforcerowsecurity INTO was_forced
  FROM pg_class WHERE oid = to_regclass('public."OrderCounter"');
  IF was_forced THEN
    ALTER TABLE "OrderCounter" NO FORCE ROW LEVEL SECURITY;
  END IF;
  -- The backfill reads "Order" across tenants; under FORCE RLS
  -- with no tenant context the owner sees zero rows, so lift it
  -- for this window too and restore below.
  order_was_forced := false;
  IF to_regclass('public."Order"') IS NOT NULL THEN
    SELECT relforcerowsecurity INTO order_was_forced
    FROM pg_class WHERE oid = to_regclass('public."Order"');
    IF order_was_forced THEN
      ALTER TABLE "Order" NO FORCE ROW LEVEL SECURITY;
    END IF;
  END IF;

  -- Collapse duplicate counter rows (keep max seq) so the
  -- composite unique the mint ON CONFLICT relies on can exist.
  DELETE FROM "OrderCounter" c
  USING "OrderCounter" keep
  WHERE c.tenant_id IS NOT DISTINCT FROM keep.tenant_id
    AND c.date = keep.date AND c.family = keep.family
    AND (keep.seq, keep.ctid) > (c.seq, c.ctid);

  CREATE UNIQUE INDEX IF NOT EXISTS "OrderCounter_tenant_date_family_key"
    ON "OrderCounter" (tenant_id, date, family);

  -- Backfill seq from existing ORD displayIds per tenant/date.
  -- Per-tenant loop with tx-local context (20261227193000
  -- pattern): the tenant_id_guard trigger on "OrderCounter"
  -- raises 'tenant context missing' on INSERT/UPDATE without
  -- app.tenant_id and stamps NEW.tenant_id from it, so a
  -- cross-tenant INSERT...SELECT can never apply (staging
  -- 2026-12-29: this migration rolled back on exactly that).
  IF to_regclass('public."Order"') IS NOT NULL THEN
    FOR t IN
      SELECT DISTINCT o.tenant_id
      FROM "Order" o
      WHERE o."displayId" ~ '^ORD-[0-9]{6}-[0-9]+$'
        AND o.tenant_id IS NOT NULL
    LOOP
      PERFORM set_config('app.tenant_id', t::text, true);
      INSERT INTO "OrderCounter" (tenant_id, date, family, seq)
      SELECT o.tenant_id,
             substring(o."displayId" from '^ORD-([0-9]{6})-[0-9]+$'),
             'ORD',
             MAX(substring(o."displayId" from '([0-9]+)$')::bigint)
      FROM "Order" o
      WHERE o."displayId" ~ '^ORD-[0-9]{6}-[0-9]+$'
        AND o.tenant_id = t
      GROUP BY o.tenant_id,
               substring(o."displayId" from '^ORD-([0-9]{6})-[0-9]+$')
      ON CONFLICT (tenant_id, date, family)
      DO UPDATE SET seq = GREATEST("OrderCounter".seq, EXCLUDED.seq);
    END LOOP;
    PERFORM set_config('app.tenant_id', '', true);
  END IF;

  IF order_was_forced THEN
    ALTER TABLE "Order" FORCE ROW LEVEL SECURITY;
  END IF;
  IF was_forced THEN
    ALTER TABLE "OrderCounter" FORCE ROW LEVEL SECURITY;
  END IF;
END $$;
