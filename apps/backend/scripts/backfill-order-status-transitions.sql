-- Backfill OrderStatusTransition from Order.timeline JSONB (DRY-RUN ONLY).
--
-- Why: the trigger writer (migration
-- 20261209230000_order_status_transition_writer) records every transition
-- from deploy time onward, but historical transitions live only in the
-- timeline JSONB. The dashboard timeline-JSONB rewrite needs history in
-- the table, so this script reconstructs it from timeline entries shaped
-- {status, oldStatus?, timestamp, note?, performedBy?}.
--
-- DRY-RUN BY DEFAULT: the script runs inside a transaction and ROLLBACKs,
-- printing how many rows WOULD be inserted. To apply for real (Boss
-- approval required), change the final ROLLBACK to COMMIT — nothing else.
--
-- Run per tenant, with the tenant GUC set (RLS + tenant_id_guard require
-- it, and it scopes the backfill to exactly one tenant):
--   psql "$DATABASE_URL" -v tenant_id=<uuid> -f backfill-order-status-transitions.sql
--
-- Idempotent: rows already present (same order + toStatus + occurredAt)
-- are skipped, so re-running after a partial apply inserts only the rest.
-- isFirstForStatus is set only where no first row exists yet for that
-- (order, toStatus) and this entry is the earliest for it. Courier
-- literal statuses in timeline entries ('DELIVERED'/'PICKED_UP') are
-- normalized to the canonical names the dashboard uses.

\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('app.tenant_id', :'tenant_id', true);

WITH entries AS (
  SELECT
    o.id AS order_id,
    o.tenant_id,
    CASE WHEN e->>'status' = 'DELIVERED' THEN 'Delivered'
         WHEN e->>'status' = 'PICKED_UP' THEN 'Shipping'
         ELSE e->>'status' END AS to_status,
    e->>'oldStatus' AS from_status,
    (e->>'timestamp')::timestamptz AS occurred_at,
    e->>'note' AS note,
    e->>'performedBy' AS performed_by
  FROM "Order" o
  CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.timeline::jsonb, '[]'::jsonb)) e
  WHERE e ? 'status' AND e ? 'timestamp'
    AND e->>'timestamp' ~ '^\d{4}-\d{2}-\d{2}'
    AND COALESCE(e->>'type', '') <> 'courier-note'
),
deduped AS (
  SELECT DISTINCT ON (order_id, to_status, occurred_at) *
  FROM entries
  ORDER BY order_id, to_status, occurred_at
),
ranked AS (
  SELECT d.*,
    ROW_NUMBER() OVER (PARTITION BY order_id, to_status ORDER BY occurred_at) = 1
      AND NOT EXISTS (
        SELECT 1 FROM "OrderStatusTransition" t
        WHERE t.tenant_id = d.tenant_id AND t."orderId" = d.order_id
          AND t."toStatus" = d.to_status AND t."isFirstForStatus" = true
      ) AS is_first
  FROM deduped d
  WHERE NOT EXISTS (
    SELECT 1 FROM "OrderStatusTransition" t
    WHERE t.tenant_id = d.tenant_id AND t."orderId" = d.order_id
      AND t."toStatus" = d.to_status
      AND t."occurredAt" = d.occurred_at AT TIME ZONE 'UTC'
  )
),
inserted AS (
  INSERT INTO "OrderStatusTransition" (
    tenant_id, id, "orderId", "fromStatus", "toStatus",
    "actorUserId", "actorType", "isFirstForStatus",
    note, metadata, "occurredAt", "createdAt"
  )
  SELECT
    tenant_id, gen_random_uuid()::text, order_id, from_status, to_status,
    NULL,
    CASE WHEN performed_by IS NULL
           OR lower(performed_by) IN ('system', 'customer', 'auto', 'unknown')
         THEN 'system' ELSE 'staff' END,
    is_first,
    note,
    jsonb_build_object('source', 'timeline_backfill', 'performedBy', performed_by),
    occurred_at AT TIME ZONE 'UTC', NOW()
  FROM ranked
  RETURNING id
)
SELECT count(*) AS would_insert FROM inserted;

-- DRY-RUN: discard. Change to COMMIT only with explicit approval.
ROLLBACK;
