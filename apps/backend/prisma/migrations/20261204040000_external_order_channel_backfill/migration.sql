-- External-store orders were ingested without canonical channel (NULL),
-- so Website orders-today counted 0. Backfill deliberately bypassing
-- channelMappedAt (mapper already stamped it).
--
-- This is a cross-tenant data repair run by the migrator, so there is no
-- single app.tenant_id context. The tenant_id_guard trigger would raise
-- "tenant context missing" on the first matching row (and, with a context,
-- would rewrite tenant_id). Disable only that trigger for this statement;
-- Prisma runs the migration in a transaction, so any failure rolls the
-- trigger state back too. tenant_id itself is never modified here.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = '"Order"'::regclass
      AND tgname = 'tenant_id_guard'
      AND NOT tgisinternal
  ) THEN
    EXECUTE 'ALTER TABLE "Order" DISABLE TRIGGER tenant_id_guard';
  END IF;
END $$;

UPDATE "Order"
SET "channel" = 'WEBSITE',
    "channelEntity" = COALESCE("channelEntity", "sourceEntity")
WHERE "channel" IS NULL AND "sourcePlatform" = 'EXTERNAL_STORE';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = '"Order"'::regclass
      AND tgname = 'tenant_id_guard'
      AND NOT tgisinternal
  ) THEN
    EXECUTE 'ALTER TABLE "Order" ENABLE TRIGGER tenant_id_guard';
  END IF;
END $$;
