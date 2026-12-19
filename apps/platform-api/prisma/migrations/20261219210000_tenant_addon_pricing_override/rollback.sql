-- Rollback: drops the per-tenant override columns. Any negotiated
-- tenant pricing stored in them is lost and those tenants revert
-- to catalog add-on pricing at their next renewal.
ALTER TABLE "SubscriptionAddOn" DROP CONSTRAINT IF EXISTS "SubscriptionAddOn_intervalOverride_check";
ALTER TABLE "SubscriptionAddOn" DROP CONSTRAINT IF EXISTS "SubscriptionAddOn_priceOverride_check";
ALTER TABLE "SubscriptionAddOn" DROP COLUMN IF EXISTS "meteringOverride";
ALTER TABLE "SubscriptionAddOn" DROP COLUMN IF EXISTS "intervalDaysOverride";
ALTER TABLE "SubscriptionAddOn" DROP COLUMN IF EXISTS "intervalOverride";
ALTER TABLE "SubscriptionAddOn" DROP COLUMN IF EXISTS "priceOverride";
