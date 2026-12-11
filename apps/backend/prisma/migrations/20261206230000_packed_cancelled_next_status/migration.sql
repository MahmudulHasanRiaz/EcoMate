-- Backfill: append Cancelled to Packed.nextStatuses (the Packed →
-- Cancelled edge is now legal in ORDER_TRANSITIONS — staff may cancel
-- a packed-but-not-dispatched order directly).
--
-- nextStatuses is a jsonb array of OrderStatus ids, written by seed /
-- tenant-bootstrap ONLY for statuses created by that run — existing
-- tenants' Packed rows keep their old list until this migration runs.
-- The runtime gate reads the code constant, not this column; the column
-- feeds display uses only (scanner/admin allowed-statuses), so a stale
-- row hides the new edge from those UIs without blocking the transition.
--
-- Per-tenant: the Cancelled id is resolved inside the tenant (status
-- rows are per-tenant). Idempotent: the NOT (... @> ...) guard skips
-- rows that already list Cancelled, and the join skips tenants with no
-- Cancelled row at all. No schema change — DML only.
--
-- The tenant_id_guard trigger requires app.tenant_id context, which a
-- multi-tenant backfill cannot provide per row (and it would OVERWRITE
-- tenant_id with the context value) — it is disabled for this statement
-- only and re-enabled immediately after, the same pattern as
-- 20261123190001_confirmed_delivered_next_status. The whole file runs
-- in one transaction, so a failure restores the trigger.
ALTER TABLE "OrderStatus" DISABLE TRIGGER tenant_id_guard;

UPDATE "OrderStatus" p
SET "nextStatuses" = COALESCE(p."nextStatuses", '[]'::jsonb) || to_jsonb(c.id)
FROM "OrderStatus" c
WHERE p.name = 'Packed'
  AND c."tenant_id" = p."tenant_id"
  AND c.name = 'Cancelled'
  AND NOT (COALESCE(p."nextStatuses", '[]'::jsonb) @> to_jsonb(c.id));

ALTER TABLE "OrderStatus" ENABLE TRIGGER tenant_id_guard;
