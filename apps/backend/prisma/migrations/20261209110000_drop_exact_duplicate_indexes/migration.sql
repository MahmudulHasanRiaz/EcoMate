-- Round 7 (2026-12-09): drop 11 non-unique indexes that exactly duplicate
-- a unique index on the same columns in the same order (verified against
-- schema.prisma at staging 1e89571; full-schema scan found exactly these 11).
-- The unique index serves every lookup the dropped index served, so no
-- query loses an access path; writes stop maintaining a redundant B-tree.
-- Prefix-redundant (non-exact) indexes are deliberately KEPT pending
-- pg_stat_user_indexes evidence.
--
-- Locking: DROP INDEX takes a short ACCESS EXCLUSIVE lock per index;
-- lock_timeout fails fast instead of queueing behind a long transaction.
-- IF EXISTS keeps the migration safe on databases where an index was
-- never created (db-push-era drift).

SET lock_timeout = '3s';

DROP INDEX IF EXISTS "BlockedPhone_tenant_id_phone_idx";
DROP INDEX IF EXISTS "Referral_tenant_id_code_idx";
DROP INDEX IF EXISTS "MarketingPlatform_slug_idx";
DROP INDEX IF EXISTS "MarketingCampaign_tenant_id_providerCampaignId_idx";
DROP INDEX IF EXISTS "MarketingAdSet_tenant_id_providerAdSetId_idx";
DROP INDEX IF EXISTS "MarketingAd_tenant_id_providerAdId_idx";
DROP INDEX IF EXISTS "MarketingPayment_tenant_id_providerPaymentId_idx";
DROP INDEX IF EXISTS "CourierSettlementInvoice_tenant_id_displayId_idx";
DROP INDEX IF EXISTS "UsageCounter_tenant_id_metric_periodStart_idx";
DROP INDEX IF EXISTS "StorageDailyGauge_tenant_id_date_idx";
DROP INDEX IF EXISTS "SwuDailyCounter_tenant_id_date_idx";
