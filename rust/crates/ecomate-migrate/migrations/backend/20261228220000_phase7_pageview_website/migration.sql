-- Multiple EcoMate Website — Phase 7 gap (TENANT DB): PageView
-- source-website tag for marketing analytics per EcoMate Website.
-- Additive + idempotent; safe to re-run. Requires Phase 1
-- (20261227193000) first for the website id space, but the column
-- itself is a plain nullable uuid (no FK: platform Website rows
-- live in the platform DB, matching Order.website_id).
--
-- Dark until WEBSITE_COMMERCE_ENABLED: no code references this
-- column while the flag is off, so this can apply before the flag
-- is ever enabled. Historical rows stay NULL = unattributed
-- (never guessed from the URL host: a page-view URL is
-- client-reported and old rows cannot be attributed honestly;
-- marketing-kpi/traffic-sources without ?websiteId= still count
-- every row, with ?websiteId= only rows stamped after enablement).

ALTER TABLE "PageView"
  ADD COLUMN IF NOT EXISTS website_id uuid;

-- Marketing aggregates filter tenant + website + time range.
CREATE INDEX IF NOT EXISTS "PageView_tenant_website_timestamp_idx"
  ON "PageView" (tenant_id, website_id, "timestamp");
