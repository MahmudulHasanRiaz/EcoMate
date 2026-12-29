-- CustomerProfile NOT NULL heal (TENANT DB, Boss 2026-12-29).
-- Second-website checkout order-create failed 23502 on
-- "CustomerProfile": legacy drift columns are NOT NULL with no
-- default and no code path sets them (same class as the
-- storefront_id heal, different column/table shape per old DB).
-- Order-create inserts only tenant_id/id/phone/name/email/
-- createdAt/updatedAt; import legs omit phone or email. Any
-- other NOT NULL column therefore blocks a legitimate insert.
-- Heal: drop NOT NULL on every CustomerProfile column that has
-- no default, except the identity columns every writer sets
-- (tenant_id, id, createdAt, updatedAt). Columns WITH defaults
-- keep NOT NULL (insert fills them). Additive, idempotent,
-- any old DB, no hand-edit, no data touched.
DO $$
DECLARE
  col record;
BEGIN
  IF to_regclass('public."CustomerProfile"') IS NULL THEN
    RETURN;
  END IF;
  FOR col IN
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'CustomerProfile'
      AND is_nullable = 'NO'
      AND column_default IS NULL
      AND column_name NOT IN
        ('tenant_id', 'id', 'createdAt', 'updatedAt')
  LOOP
    EXECUTE format(
      'ALTER TABLE "CustomerProfile" ALTER COLUMN %I DROP NOT NULL',
      col.column_name
    );
  END LOOP;
END $$;
