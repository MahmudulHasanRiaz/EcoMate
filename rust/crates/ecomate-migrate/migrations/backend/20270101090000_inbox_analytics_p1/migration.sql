-- EcoMate Inbox P1 (audit 2026-12-31): business-hours-aware
-- analytics + provider timestamps.
--
-- Timestamp rule (same as P0): existing inbox columns are
-- naive TIMESTAMP(3) wall-UTC. `providerAt` is exact
-- type-match TIMESTAMP(3) wall-UTC; no TIMESTAMPTZ column is
-- added, so no silent UTC cast shift can occur. The business
-- function converts wall-UTC -> tenant-local explicitly via
-- AT TIME ZONE 'UTC' then AT TIME ZONE <tenant zone>, which
-- is the only correct reading of a naive wall-UTC value.
--
-- Config document (SystemSetting key inbox_analytics_config,
-- tenant scope): {timezone, weeklyHours{mon..sun:[open,close]
-- |null}, holidays[YYYY-MM-DD], idleTimeoutHours,
-- slaFirstReplyMinutes, slaResolutionMinutes}. The Rust
-- domain normalizes/defaults it before binding; this function
-- still fails safe (unknown zone -> Asia/Dhaka, missing day
-- -> closed) so a hand-edited row cannot break the report.

ALTER TABLE "InboxMessage"
  ADD COLUMN IF NOT EXISTS "providerAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "InboxMessage_tenant_conv_provider_idx"
  ON "InboxMessage" (tenant_id, "conversationId", "providerAt");

-- Business seconds between two wall-UTC naive timestamps
-- under the tenant schedule: overnight/weekend/holiday time
-- never counts. Both endpoints outside hours contribute 0
-- until the next opening. Pure/immutable per config.
CREATE OR REPLACE FUNCTION inbox_business_seconds(
  start_at timestamp, end_at timestamp, cfg jsonb
) RETURNS double precision
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  tz text := COALESCE(cfg->>'timezone', 'Asia/Dhaka');
  local_start timestamp;
  local_end timestamp;
  total double precision := 0;
  d date;
  day_key text;
  pair jsonb;
  open_t timestamp;
  close_t timestamp;
BEGIN
  IF start_at IS NULL OR end_at IS NULL OR end_at <= start_at THEN
    RETURN 0;
  END IF;
  BEGIN
    local_start := (start_at AT TIME ZONE 'UTC') AT TIME ZONE tz;
    local_end := (end_at AT TIME ZONE 'UTC') AT TIME ZONE tz;
  EXCEPTION WHEN OTHERS THEN
    local_start := (start_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka';
    local_end := (end_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka';
  END;
  -- Cap the day walk (report range is capped at 366 days;
  -- a pathological pair must not scan forever).
  IF local_end - local_start > interval '400 days' THEN
    local_end := local_start + interval '400 days';
  END IF;
  FOR d IN
    SELECT generate_series(local_start::date, local_end::date,
                           interval '1 day')::date
  LOOP
    IF COALESCE(cfg->'holidays', '[]'::jsonb) ? d::text THEN
      CONTINUE;
    END IF;
    day_key := (ARRAY['mon','tue','wed','thu','fri','sat','sun'])
      [EXTRACT(ISODOW FROM d)::int];
    pair := cfg->'weeklyHours'->day_key;
    IF pair IS NULL OR jsonb_typeof(pair) <> 'array' THEN
      CONTINUE;
    END IF;
    open_t := d + (pair->>0)::time;
    close_t := d + (pair->>1)::time;
    total := total + GREATEST(0, EXTRACT(EPOCH FROM (
      LEAST(local_end, close_t) - GREATEST(local_start, open_t))));
  END LOOP;
  RETURN total;
END $$;
