-- Media retention (Slice 3, 2026-12-07): per-tenant override for how long
-- inbox media/file content is kept. Null = inherit (plan limits, else the
-- 30-day platform default). Existing tenants keep null = default behaviour.
ALTER TABLE "Tenant" ADD COLUMN "mediaRetentionDays" INTEGER;
