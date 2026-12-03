-- Capacitor mobile distribution removed 2026-12-04 (Boss): Flutter apps
-- replace it. Remove the feature rows, their add-on bundles, and any
-- subscription grants of those bundles (invoices are untouched).
DELETE FROM "SubscriptionAddOn"
WHERE "addOnId" IN (
  SELECT "id" FROM "AddOn"
  WHERE "slug" IN ('mobile-distribution', 'mobile-distribution-admin', 'mobile-distribution-pos')
);
DELETE FROM "Feature"
WHERE "key" IN ('mobile_distribution', 'mobile_distribution_admin', 'mobile_distribution_pos');
DELETE FROM "AddOn"
WHERE "slug" IN ('mobile-distribution', 'mobile-distribution-admin', 'mobile-distribution-pos');
