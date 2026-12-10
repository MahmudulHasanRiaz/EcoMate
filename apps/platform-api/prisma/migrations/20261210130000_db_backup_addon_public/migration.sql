-- Tenant backup enforcement wired (2026-12-10): the db-backup add-on
-- goes public. The seed is create-only (upsert update: {}), so the
-- existing private row must be flipped here; fresh installs get
-- isPublic: true from ADD_ON_SEED_ROWS. Slug-scoped and guarded on
-- isPublic = false, so re-running is a no-op and an operator who
-- deliberately re-privatised the row after this migration is not
-- overridden by anything (this runs once, in migration order).
UPDATE "AddOn"
SET "isPublic" = true, "updatedAt" = NOW()
WHERE "slug" = 'db-backup'
  AND "isPublic" = false;
