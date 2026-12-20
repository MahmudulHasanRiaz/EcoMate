-- Per-tenant add-on pricing override (2026-12-19): operator-set
-- price / interval / metering on SubscriptionAddOn for one tenant
-- only. Every column nullable; NULL = catalog AddOn value, resolved
-- field-by-field in resolveForSubscription (Prisma + pricing.money
-- SQL legs share add-on-pricing-override.ts). Existing rows get
-- all-NULL = exactly today's catalog billing. DDL only, no backfill.
--
-- Daily/weekly need no new BillingInterval values: the API stores
-- them as CUSTOM + 1/7 days and the pricing engine already converts
-- CUSTOM_DAYS into the plan period. ONE_TIME is rejected as an
-- override in the service (it would zero renewal silently), so the
-- check below only guards shape, not that policy.
-- Idempotent guards throughout (redeploy-safe / self-healing).

ALTER TABLE "SubscriptionAddOn"
  ADD COLUMN IF NOT EXISTS "priceOverride" DECIMAL(12,2),
  ADD COLUMN IF NOT EXISTS "intervalOverride" "BillingInterval",
  ADD COLUMN IF NOT EXISTS "intervalDaysOverride" INTEGER,
  ADD COLUMN IF NOT EXISTS "meteringOverride" JSONB;

DO $$
BEGIN
  ALTER TABLE "SubscriptionAddOn"
    ADD CONSTRAINT "SubscriptionAddOn_priceOverride_check"
    CHECK ("priceOverride" IS NULL OR "priceOverride" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "SubscriptionAddOn"
    ADD CONSTRAINT "SubscriptionAddOn_intervalOverride_check"
    CHECK (
      ("intervalOverride" = 'CUSTOM'
        AND "intervalDaysOverride" IS NOT NULL
        AND "intervalDaysOverride" >= 1)
      OR ("intervalOverride" IS DISTINCT FROM 'CUSTOM'
        AND "intervalDaysOverride" IS NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
