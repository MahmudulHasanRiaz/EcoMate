-- Order idempotency unique backstop (TENANT DB, Boss
-- 2026-12-30 double-order fix).
--
-- POST /api/orders now honours a client idempotency key
-- (advisory lock + replay in code, same mechanism POS already
-- used on this column). The column exists on every current DB
-- (POS writes it); this migration only guarantees the shape
-- and adds the database-level backstop so no writer — present
-- or future, lock or no lock — can insert two live orders for
-- one (tenant, key):
--   1. Add "idempotencyKey" / "trashedAt" if a very old DB
--      somehow lacks them (forward-only, no data change).
--   2. Drop any legacy single-column unique on
--      "idempotencyKey" (keys are tenant-scoped; the same key
--      under two tenants is two orders).
--   3. Add the tenant-composite PARTIAL unique index
--      (key present + not trashed), only when existing data
--      allows it. If duplicate live keys already exist the
--      index is skipped with a NOTICE — the code lock+replay
--      still dedupes new submits, and the migration never
--      fails a deploy over historical rows. NULL keys (every
--      legacy/POS-less order) never collide.
--
-- Production apply is gated separately (db-migrate boot gate,
-- ECOMATE_MIGRATE_PROD_APPROVED) — this file landing in code
-- changes no production data by itself.

DO $$
DECLARE
  con record;
  idx record;
  has_dup boolean;
  was_forced boolean;
BEGIN
  IF to_regclass('public."Order"') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE "Order"
    ADD COLUMN IF NOT EXISTS "idempotencyKey" text,
    ADD COLUMN IF NOT EXISTS "trashedAt" timestamp;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'Order'
      AND column_name = 'tenant_id'
  ) THEN
    RETURN;
  END IF;

  SELECT relforcerowsecurity INTO was_forced
  FROM pg_class WHERE oid = to_regclass('public."Order"');
  IF was_forced THEN
    ALTER TABLE "Order" NO FORCE ROW LEVEL SECURITY;
  END IF;

  -- Drop single-column unique CONSTRAINTS on ("idempotencyKey").
  FOR con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public' AND t.relname = 'Order'
      AND c.contype = 'u'
      AND c.conkey = ARRAY[(
        SELECT attnum FROM pg_attribute
        WHERE attrelid = t.oid AND attname = 'idempotencyKey'
      )]::smallint[]
  LOOP
    EXECUTE format('ALTER TABLE "Order" DROP CONSTRAINT %I', con.conname);
  END LOOP;

  -- Drop single-column unique INDEXES not backing a constraint.
  FOR idx IN
    SELECT i.relname AS indexname
    FROM pg_index x
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public' AND t.relname = 'Order'
      AND x.indisunique AND NOT x.indisprimary
      AND x.indnatts = 1
      AND x.indkey[0] = (
        SELECT attnum FROM pg_attribute
        WHERE attrelid = t.oid AND attname = 'idempotencyKey'
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_constraint c WHERE c.conindid = i.oid
      )
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I', idx.indexname);
  END LOOP;

  -- Tenant-composite partial unique, only when data allows.
  SELECT EXISTS (
    SELECT 1 FROM "Order"
    WHERE "idempotencyKey" IS NOT NULL AND "trashedAt" IS NULL
    GROUP BY tenant_id, "idempotencyKey"
    HAVING count(*) > 1
  ) INTO has_dup;
  IF NOT has_dup THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "Order_tenant_idempotencyKey_key"
      ON "Order" (tenant_id, "idempotencyKey")
      WHERE "idempotencyKey" IS NOT NULL AND "trashedAt" IS NULL;
  ELSE
    RAISE NOTICE 'order idempotency: live duplicate keys exist, unique index skipped';
  END IF;

  IF was_forced THEN
    ALTER TABLE "Order" FORCE ROW LEVEL SECURITY;
  END IF;
END $$;
