-- Capacitor mobile distribution removed 2026-12-04 (Boss): Flutter apps
-- replace it. Retire the feature rows, their add-on bundles, and any
-- subscription grants of those bundles (invoices are untouched).
-- Additive only, per the platform migration-safety gate: rows are
-- deactivated/ended, not removed, so history stays intact.
UPDATE "SubscriptionAddOn"
SET "endedAt" = NOW()
WHERE "endedAt" IS NULL
  AND "addOnId" IN (
    SELECT "id" FROM "AddOn"
    WHERE "slug" IN ('mobile-distribution', 'mobile-distribution-admin', 'mobile-distribution-pos')
  );
UPDATE "Feature"
SET "isActive" = false, "updatedAt" = NOW()
WHERE "key" IN ('mobile_distribution', 'mobile_distribution_admin', 'mobile_distribution_pos');
UPDATE "AddOn"
SET "isActive" = false, "updatedAt" = NOW()
WHERE "slug" IN ('mobile-distribution', 'mobile-distribution-admin', 'mobile-distribution-pos');
