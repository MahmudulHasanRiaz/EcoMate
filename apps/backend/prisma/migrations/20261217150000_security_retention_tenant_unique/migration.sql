-- Security retention tenant unique (legacy-tenant audit 2026-12-17, MED).
-- Unique key was (tenant, category, severity) on the legacy string
-- column (default 'default') and excluded tenant_id: a fallback
-- write (tenant='default') or legacy row occupied the key for every
-- tenant, so another tenant's retention save hit P2002 on an
-- RLS-invisible row. New key leads with tenant_id, mirroring
-- 20261217130000_security_aggregate_tenant_unique.
-- Existing rows cannot violate the new key: rows sharing
-- (tenant_id, category, severity) would already share the old key
-- whenever their legacy tenant values matched, and the only writer
-- set tenant = real tenant UUID. Legacy tenant='default' rows are
-- NOT deleted here; staging GROUP BY check decides cleanup.
-- Rollback: drop new index, recreate old one (only safe while no
-- two tenants share a "tenant" value for same category/severity).
DROP INDEX IF EXISTS "SecurityRetentionPolicy_tenant_category_severity_key";
CREATE UNIQUE INDEX IF NOT EXISTS "SecurityRetentionPolicy_tenant_id_category_severity_key"
    ON "SecurityRetentionPolicy"("tenant_id", "category", "severity");
