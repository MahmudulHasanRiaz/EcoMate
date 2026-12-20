-- Rollback: remove the store-migration feature/add-on only when no
-- subscription has it attached (never yank a live unlock silently).
DELETE FROM "Feature" WHERE key = 'store_migration';
DELETE FROM "AddOn"
WHERE slug = 'store-migration'
  AND NOT EXISTS (
    SELECT 1 FROM "SubscriptionAddOn" sa WHERE sa."addOnId" = "AddOn".id
  );
