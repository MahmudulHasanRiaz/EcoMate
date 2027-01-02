-- Comp / non-expiring activation (PLATFORM DB): NULL
-- "currentPeriodEnd" is the non-expiring truth comp_activate
-- writes on both "Tenant" and "Subscription" (expiry readers
-- compare currentPeriodEnd < now, which NULL never matches).
-- Real DBs carried NOT NULL on the column (legacy Prisma
-- required DateTime), so comp activation 500'd with a
-- not-null violation while the simplified test schema
-- (nullable) passed. Drop NOT NULL, idempotent on any old
-- DB: missing table/column = no-op, already nullable = no-op.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Tenant', 'Subscription']
  LOOP
    IF to_regclass(format('%I', t)) IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM pg_attribute a
         WHERE a.attrelid = to_regclass(format('%I', t))
           AND a.attname = 'currentPeriodEnd'
           AND NOT a.attisdropped
           AND a.attnotnull
       ) THEN
      EXECUTE format(
        'ALTER TABLE %I ALTER COLUMN "currentPeriodEnd" DROP NOT NULL', t);
    END IF;
  END LOOP;
END $$;
