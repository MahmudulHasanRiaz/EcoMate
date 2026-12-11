-- Pricing flexibility (2026-12-11): per-feature price period.
-- AddOn.interval gains ONE_TIME (charged once at attach, never recurring)
-- and intervalDays for CUSTOM periods. Existing rows keep MONTHLY/null.
ALTER TYPE "BillingInterval" ADD VALUE IF NOT EXISTS 'ONE_TIME';
ALTER TABLE "AddOn" ADD COLUMN IF NOT EXISTS "intervalDays" INTEGER;
