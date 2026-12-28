-- Rollback for 20261228110000_tracking_groups.
-- Legacy flat keys / tracking_meta_destinations were never removed,
-- so dropping the assignment table + backfilled document returns
-- to pre-groups behaviour. Dispatch group columns are kept (audit
-- history); drop manually only if metering history is unwanted.
DROP TABLE IF EXISTS "TrackingGroupAssignment";
DELETE FROM "SystemSetting" WHERE key = 'tracking_groups';
