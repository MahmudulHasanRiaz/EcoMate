-- Chunk 1, Piece A (2026-12-08): backfill Order.firstDeliveredAt /
-- revenueDate / revenueDateSource from timeline JSONB + Dispatch.deliveredAt.
--
-- RUN THIS, NOT the migration, to populate the columns — PER TENANT,
-- via the tenant connection (TENANT_DATABASE_URL, role ecomate_app,
-- NOBYPASSRLS) with the tenant context set:
--   PGOPTIONS="-c app.tenant_id=<tenant-uuid>" \
--     psql "$TENANT_DATABASE_URL" -v ON_ERROR_STOP=1 \
--     -f prisma/backfill-recognition-dates.sql
-- Repeat until the trailing count reaches 0 (see the loop below), then
-- repeat the whole procedure for every tenant. Run on staging first;
-- verify with prisma/verify-recognition-dates.sql (same per-tenant
-- connection) before any analytics reader switches to revenueDate.
--
-- ⚠️ NEVER run this as the migrator/bypass-RLS role (DATABASE_URL).
-- That role bypasses RLS and sees ALL tenants' orders in one batch,
-- while the tenant_id_guard trigger overwrites NEW.tenant_id from
-- app.tenant_id on every UPDATE — a cross-tenant run would rewrite
-- tenant_id across tenants, corrupting ownership. The per-tenant
-- ecomate_app connection is the only safe route (proven on staging
-- 2026-12-08). Before the first batch for a tenant, prove RLS scoping
-- on that connection (exactly one visible tenant):
--   SELECT COUNT(DISTINCT tenant_id) AS visible_tenants FROM "Order";
-- (expect 1; if the tenant has no orders yet, check another tenant
-- table). If it is not 1, STOP — the connection/context is wrong.
--
-- WHY A SCRIPT, NOT MIGRATION SQL (latest-practice, 2026-12-08 research):
-- a single full-table UPDATE inside Prisma Migrate's transaction holds row
-- locks for its whole duration, rewrites every row (WAL burst, bloat),
-- blocks autovacuum, and rolls back everything on timeout. The current
-- pattern is batched + idempotent + resumable + throttled: 5,000 rows per
-- run (tune 1,000–10,000 to row width), each run its own transaction, the
-- `revenueDate IS NULL` guard as the progress marker (no separate watermark
-- table: a row is "done" exactly when it carries a date), safe to re-run
-- and to stop/resume at any point. Rows that can never have a date
-- (no Delivered transition, no delivering dispatch) are never selected,
-- so the loop terminates.
--
-- DERIVATION (reproduces metric-contract resolveRevenueEvent exactly):
--   firstDeliveredAt = MIN parseable 'Delivered' timeline timestamp
--   revenueDate      = MAX parseable 'Delivered' timeline timestamp,
--                      else MAX(Dispatch.deliveredAt) for the order
--   revenueDateSource = 'timeline' | 'dispatch' | NULL
-- "Parseable" is pg_input_is_valid(..., 'timestamptz') (PG 16+) — the SQL
-- equivalent of the contract's "unparseable strings coerce to null, never
-- Invalid Date". NOTE the deliberate scoping: Partial recognition
-- (resolvePartialRecognition) and return reversals (resolveReturn) are NOT
-- folded into these columns — see recognition-dates.ts. NOTE the inherited
-- contract quirk, reproduced faithfully: entries that merely CARRY
-- status='Delivered' (e.g. the trash() audit entry on a Delivered order)
-- count as Delivered transitions, because the JS contract does not filter
-- by entry type. If that quirk is ever fixed in the contract, re-run this
-- backfill after fixing the writers.
--
-- CONCURRENCY: the writers stamp these columns for new transitions from
-- the deploy onward; this script only touches revenueDate IS NULL rows,
-- so a row stamped by a writer mid-backfill is skipped, never clobbered.
-- RLS: per-tenant ecomate_app connection ONLY (see the warning at the
-- top) — never a bypass-RLS/migrator role.
--
-- TIMESTAMP CONVENTION (proven on staging 2026-12-08): the target
-- columns are `timestamp without time zone` storing UTC wall time
-- (Prisma convention). Timeline timestamps parse to timestamptz, so the
-- UPDATE converts them with AT TIME ZONE 'UTC' (timestamptz -> naive
-- UTC wall time) explicitly — assigning a timestamptz to a naive column
-- directly would convert via the SESSION TimeZone and shift the stored
-- value on any non-UTC session. Dispatch.deliveredAt is already naive
-- UTC wall time and is stored as-is.

-- One batch (5,000 rows). Re-run until the trailing count is 0.
WITH batch AS (
  SELECT o."id"
  FROM "Order" o
  WHERE o."revenueDate" IS NULL
    AND (
      EXISTS (
        SELECT 1
        FROM jsonb_array_elements(
          CASE
            WHEN jsonb_typeof(COALESCE(o."timeline", '[]'::jsonb)) = 'array'
              THEN COALESCE(o."timeline", '[]'::jsonb)
            ELSE '[]'::jsonb
          END
        ) AS e
        WHERE (e ->> 'status') = 'Delivered'
          AND pg_input_is_valid(e ->> 'timestamp', 'timestamptz')
      )
      OR EXISTS (
        SELECT 1
        FROM "Dispatch" d
        WHERE d."orderId" = o."id"
          AND d."deliveredAt" IS NOT NULL
      )
    )
  ORDER BY o."id"
  LIMIT 5000
),
derived AS (
  SELECT
    o."id",
    tl.first_delivered,
    tl.latest_delivered,
    (
      SELECT MAX(d."deliveredAt")
      FROM "Dispatch" d
      WHERE d."orderId" = o."id"
    ) AS dispatch_max
  FROM "Order" o
  JOIN batch b ON b."id" = o."id"
  LEFT JOIN LATERAL (
    SELECT
      MIN((e ->> 'timestamp')::timestamptz) AS first_delivered,
      MAX((e ->> 'timestamp')::timestamptz) AS latest_delivered
    FROM jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(COALESCE(o."timeline", '[]'::jsonb)) = 'array'
          THEN COALESCE(o."timeline", '[]'::jsonb)
        ELSE '[]'::jsonb
      END
    ) AS e
    WHERE (e ->> 'status') = 'Delivered'
      AND pg_input_is_valid(e ->> 'timestamp', 'timestamptz')
  ) tl ON true
)
UPDATE "Order" o
SET "firstDeliveredAt" = d.first_delivered AT TIME ZONE 'UTC',
    "revenueDate" = COALESCE(
      d.latest_delivered AT TIME ZONE 'UTC',
      d.dispatch_max
    ),
    "revenueDateSource" = CASE
      WHEN d.latest_delivered IS NOT NULL THEN 'timeline'
      WHEN d.dispatch_max IS NOT NULL THEN 'dispatch'
      ELSE NULL
    END
FROM derived d
WHERE o."id" = d."id";

-- Remaining rows that still have a derivable date (0 = backfill complete
-- FOR THIS TENANT). Loop until this is 0, per tenant:
--   for i in $(seq 1 500); do
--     remaining=$(PGOPTIONS="-c app.tenant_id=<tenant-uuid>" \
--       psql "$TENANT_DATABASE_URL" -v ON_ERROR_STOP=1 -qAt \
--       -f prisma/backfill-recognition-dates.sql | tail -n 1)
--     echo "batch $i: $remaining pending"
--     [ "$remaining" = "0" ] && break
--     sleep 0.2
--   done
SELECT COUNT(*) AS recognition_backfill_remaining
FROM "Order" o
WHERE o."revenueDate" IS NULL
  AND (
    EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(COALESCE(o."timeline", '[]'::jsonb)) = 'array'
            THEN COALESCE(o."timeline", '[]'::jsonb)
          ELSE '[]'::jsonb
        END
      ) AS e
      WHERE (e ->> 'status') = 'Delivered'
        AND pg_input_is_valid(e ->> 'timestamp', 'timestamptz')
    )
    OR EXISTS (
      SELECT 1
      FROM "Dispatch" d
      WHERE d."orderId" = o."id"
        AND d."deliveredAt" IS NOT NULL
    )
  );
