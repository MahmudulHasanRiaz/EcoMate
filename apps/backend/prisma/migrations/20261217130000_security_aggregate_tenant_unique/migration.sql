-- Security aggregate tenant unique (HIGH fix 2026-12-17, raw-unsafe audit Flag 1).
-- Unique keys excluded tenant_id and relied on legacy "tenant" string
-- (default 'default'): two tenants sharing tenant='default' collided on
-- ON CONFLICT, failing/interfering with each other's aggregation.
-- New keys lead with tenant_id. Existing rows cannot violate the new
-- keys (old keys were strictly narrower), so creation is safe.
-- Rollback: drop new indexes, recreate old ones (only safe while no
-- two tenants share a "tenant" value for the same bucket/dimensions).
DROP INDEX IF EXISTS "SecurityEventHourly_tenant_bucket_eventType_severity_cate_key";
CREATE UNIQUE INDEX IF NOT EXISTS "SecurityEventHourly_tenant_id_tenant_bucket_eventType_sev_key"
    ON "SecurityEventHourly"("tenant_id", "tenant", "bucket", "eventType", "severity", "category");
DROP INDEX IF EXISTS "SecurityEventDaily_tenant_date_eventType_severity_categor_key";
CREATE UNIQUE INDEX IF NOT EXISTS "SecurityEventDaily_tenant_id_tenant_date_eventType_severit_key"
    ON "SecurityEventDaily"("tenant_id", "tenant", "date", "eventType", "severity", "category");
DROP INDEX IF EXISTS "SecurityBlockDaily_tenant_date_blockSource_targetType_key";
CREATE UNIQUE INDEX IF NOT EXISTS "SecurityBlockDaily_tenant_id_tenant_date_blockSource_targ_key"
    ON "SecurityBlockDaily"("tenant_id", "tenant", "date", "blockSource", "targetType");
