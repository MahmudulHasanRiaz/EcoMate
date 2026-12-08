-- Chunk 1, Piece A (2026-12-08): verification for the recognition-date
-- backfill. Run after prisma/backfill-recognition-dates.sql reports 0
-- remaining, on the same database, as the migrator/bypass-RLS role:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/verify-recognition-dates.sql
--
-- Expected result: query 2 returns 0 rows, query 3a returns 0,
-- query 3b returns 0. Query 1 lists skipped (unparseable) Delivered
-- timestamps for human inspection — normally 0 rows; any row there is a
-- hand-edited/garbage timestamp the contract treats as undated.
--
-- Day bucketing uses Asia/Dhaka, matching analytics-range.util: the P&L
-- ranges are Dhaka days, so the parity check must bucket the same way.
-- SUM(total) compares as exact numeric (Decimal) — no rounding tolerance.

-- 1) Delivered timeline entries whose timestamp is NOT parseable.
--    These are skipped by design (contract: unparseable -> undated, never
--    an invented date). Inspect any row: if it is a real date in a
--    non-ISO format, it is a JS-vs-SQL divergence (JS Date.parse accepts
--    more formats than timestamptz); all writers emit toISOString, so a
--    row here means a hand-edited timeline.
SELECT
  o."id" AS order_id,
  o."displayId" AS display_id,
  e ->> 'timestamp' AS raw_timestamp
FROM "Order" o,
  jsonb_array_elements(
    CASE
      WHEN jsonb_typeof(COALESCE(o."timeline", '[]'::jsonb)) = 'array'
        THEN COALESCE(o."timeline", '[]'::jsonb)
      ELSE '[]'::jsonb
    END
  ) AS e
WHERE (e ->> 'status') = 'Delivered'
  AND NOT COALESCE(pg_input_is_valid(e ->> 'timestamp', 'timestamptz'), false)
LIMIT 100;

-- 2) PARITY (the required check): COUNT(*) + SUM(total) per
--    (revenueDate day, status) — timeline-derived dates vs backfilled
--    columns. Derived side recomputes from timeline + Dispatch with the
--    same expressions as the backfill; stored side reads the columns.
--    Expect 0 rows: every (day, status) must foot exactly on both sides,
--    including days present on one side only (FULL OUTER JOIN).
WITH derived AS (
  SELECT
    o."id",
    o."statusId",
    o."total",
    COALESCE(tl.latest_delivered, dm.dispatch_max) AS revenue_date
  FROM "Order" o
  LEFT JOIN LATERAL (
    SELECT MAX((e ->> 'timestamp')::timestamptz) AS latest_delivered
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
  LEFT JOIN LATERAL (
    SELECT MAX(d."deliveredAt") AS dispatch_max
    FROM "Dispatch" d
    WHERE d."orderId" = o."id"
  ) dm ON true
),
d_agg AS (
  SELECT
    ((revenue_date AT TIME ZONE 'Asia/Dhaka')::date) AS day,
    s."name" AS status,
    COUNT(*) AS n,
    SUM(total) AS total
  FROM derived
  JOIN "OrderStatus" s ON s."id" = derived."statusId"
  WHERE revenue_date IS NOT NULL
  GROUP BY 1, 2
),
s_agg AS (
  SELECT
    ((o."revenueDate" AT TIME ZONE 'Asia/Dhaka')::date) AS day,
    s."name" AS status,
    COUNT(*) AS n,
    SUM(o."total") AS total
  FROM "Order" o
  JOIN "OrderStatus" s ON s."id" = o."statusId"
  WHERE o."revenueDate" IS NOT NULL
  GROUP BY 1, 2
)
SELECT
  COALESCE(d.day, s.day) AS day,
  COALESCE(d.status, s.status) AS status,
  d.n AS derived_count,
  s.n AS stored_count,
  d.total AS derived_total,
  s.total AS stored_total
FROM d_agg d
FULL OUTER JOIN s_agg s
  ON s.day = d.day AND s.status = d.status
WHERE d.n IS DISTINCT FROM s.n
   OR d.total IS DISTINCT FROM s.total
ORDER BY 1, 2;

-- 3a) Orders with a derivable date that is still NULL (backfill incomplete).
--     Expect 0.
SELECT COUNT(*) AS still_unbackfilled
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

-- 3b) Orders with a stored date but NO derivable date (writer/backfill
--     divergence, or a dispatch retraction since the backfill ran).
--     Expect 0 rows; investigate any row before trusting the columns.
SELECT
  o."id" AS order_id,
  o."displayId" AS display_id,
  o."revenueDate" AS stored_revenue_date,
  o."revenueDateSource" AS stored_source
FROM "Order" o
WHERE o."revenueDate" IS NOT NULL
  AND NOT EXISTS (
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
  AND NOT EXISTS (
    SELECT 1
    FROM "Dispatch" d
    WHERE d."orderId" = o."id"
      AND d."deliveredAt" IS NOT NULL
  )
LIMIT 100;
