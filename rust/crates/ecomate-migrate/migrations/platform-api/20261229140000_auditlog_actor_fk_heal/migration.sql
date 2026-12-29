-- AuditLog actor is polymorphic: platform operators, tenant
-- owners/admins (website lifecycle) and SYSTEM all write rows,
-- but legacy "actorId" carried an FK to "PlatformUser" only.
-- A tenant actor (or a central operator without a mirrored
-- PlatformUser row) FK-failed the whole mutation transaction
-- (website create 500, staging 2026-12-29). Drop every FK on
-- "AuditLog"."actorId" whatever its name/shape; the writer
-- stamps the true actor id/name/email into `after` and the
-- audit read path already joins PlatformUser optionally.
-- Idempotent on any old DB: no table / no FK = no-op.
DO $$
DECLARE
  c record;
BEGIN
  IF to_regclass('"AuditLog"') IS NULL THEN
    RETURN;
  END IF;
  FOR c IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_attribute a
      ON a.attrelid = con.conrelid
     AND a.attnum = ANY (con.conkey)
    WHERE con.conrelid = to_regclass('"AuditLog"')
      AND con.contype = 'f'
      AND a.attname = 'actorId'
  LOOP
    EXECUTE format('ALTER TABLE "AuditLog" DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
