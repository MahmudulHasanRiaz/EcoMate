-- Rollback: re-privatise the four module add-ons. Note this makes
-- them unsellable in the builder/signup again (shown unavailable).
UPDATE "AddOn"
SET "isPublic" = false, "updatedAt" = NOW()
WHERE "slug" IN (
    'admin-unified-inbox',
    'admin-hr',
    'admin-accounting',
    'admin-landing-pages'
  )
  AND "isPublic" = true;
