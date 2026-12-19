-- Rollback: drop the audit-list indexes. Queries keep working,
-- the unfiltered list and entityId lookups return to full scans.
DROP INDEX IF EXISTS "AuditLog_entityId_createdAt_idx";
DROP INDEX IF EXISTS "AuditLog_createdAt_idx";
