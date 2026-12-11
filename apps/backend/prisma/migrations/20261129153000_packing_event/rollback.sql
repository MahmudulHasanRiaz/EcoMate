-- Rollback for 20261129153000_packing_event.
--
-- Drops the PackingEvent table (and with it the tenant_isolation policy,
-- the tenant_id_guard trigger, and both FK constraints) and the
-- PackingEventType enum. Safe at any time: PackingEvent is append-only
-- audit data with no dependents — no other table references it.
DROP TABLE IF EXISTS "PackingEvent";
DROP TYPE IF EXISTS "PackingEventType";
