-- Slice A — tenant hardening (2026-12-07). Schema drift: the
-- StorageDailyGauge / SwuDailyCounter models declare `createdAt`
-- (DateTime @default(now())), but their migrations
-- (20261201052931_swu_daily_counter, 20261201054015_storage_daily_gauge)
-- created the tables without the column, so any Prisma read selecting
-- "createdAt" fails on a fresh `migrate deploy` database (the
-- storage-gauge / storefront-meter services both read it back).
-- Purely additive: two ADD COLUMNs with a DB default, so existing rows
-- get CURRENT_TIMESTAMP. No RLS / policy / trigger change — both tables
-- already have ENABLE + FORCE + tenant_isolation + tenant_id_guard
-- from their own migrations.

ALTER TABLE "StorageDailyGauge" ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "SwuDailyCounter" ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
