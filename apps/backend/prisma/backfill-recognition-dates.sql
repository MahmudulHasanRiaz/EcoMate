-- Chunk 1, Piece A (2026-12-08): backfill Order.firstDeliveredAt /
-- revenueDate / revenueDateSource from timeline JSONB + Dispatch.deliveredAt.
--
-- RUN THIS, NOT the migration, to populate the columns:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/backfill-recognition-dates.sql
-- Repeat until the trailing count reaches 0 (see the loop below).
-- Run on staging first; verify with prisma/verify-recognition-dates.sql
-- before any analytics reader switches to revenueDate.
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
-- RLS: run as a role that bypasses RLS (migrator/superuser, same as the
-- other cross-tenant backfills) or SET app.tenant_id per tenant.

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
SET "firstDeliveredAt" = d.first_delivered,
    "revenueDate" = COALESCE(d.latest_delivered, d.dispatch_max),
    "revenueDateSource" = CASE
      WHEN d.latest_delivered IS NOT NULL THEN 'timeline'
      WHEN d.dispatch_max IS NOT NULL THEN 'dispatch'
      ELSE NULL
    END
FROM derived d
WHERE o."id" = d."id";

-- Remaining rows that still have a derivable date (0 = backfill complete).
-- Loop until this is 0:
--   for i in $(seq 1 500); do
--     remaining=$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qAt \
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
