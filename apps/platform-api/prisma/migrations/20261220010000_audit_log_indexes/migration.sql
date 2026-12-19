-- Deep audit round2 slice B (2026-12-20): AuditLog list indexes.
--
-- The console audit list (audit-query.service list/exportRows)
-- always ORDER BY "createdAt" DESC with optional actor/tenant/
-- entity/entityId/action/date filters. Existing indexes are
-- [tenantId, createdAt], [actorId, createdAt], [action, createdAt]
-- — none serves the default unfiltered list (full sort of an
-- ever-growing audit table) or an entityId-only lookup ("show me
-- everything that happened to X"). Additive only, idempotent.
-- [entityId, createdAt] also serves entityId + date range;
-- entity-only filtering rides the createdAt index + filter
-- (entity is low-cardinality).

CREATE INDEX IF NOT EXISTS "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");
CREATE INDEX IF NOT EXISTS "AuditLog_entityId_createdAt_idx" ON "AuditLog"("entityId", "createdAt");
