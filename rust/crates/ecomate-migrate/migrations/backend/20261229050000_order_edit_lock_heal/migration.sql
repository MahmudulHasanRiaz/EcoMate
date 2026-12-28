-- Order edit lock heal (TENANT DB, Boss 2026-12-29).
-- Staging proof 2026-12-28: acquire 500s with
--   column "createdAt" of relation "OrderEditLock" does not exist
-- The Rust lock code (orders_extra/repo.rs) reads/writes
-- tenant_id, id, "orderId", "userId", "acquiredAt",
-- "heartbeatAt", "expiresAt", "createdAt", "updatedAt", but the
-- table on old DBs predates the createdAt/updatedAt pair
-- (rust/DDL-VERIFICATION.md lists them as code-only extras).
-- Additive + idempotent, any old DB: create the table when
-- absent, add every column the code names when missing,
-- backfill the timestamp pair, drop duplicate lock rows
-- (ephemeral; keep the latest expiry), then guarantee the
-- unique the acquire path relies on. No hand-edit of any DB.

-- 1. Table absent entirely (fresh/partial DB): full shape.
CREATE TABLE IF NOT EXISTS "OrderEditLock" (
  tenant_id uuid NOT NULL
    DEFAULT (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
  id text NOT NULL,
  "orderId" text NOT NULL,
  "userId" text NOT NULL,
  "acquiredAt" timestamp NOT NULL
    DEFAULT (now() AT TIME ZONE 'UTC'),
  "heartbeatAt" timestamp NOT NULL
    DEFAULT (now() AT TIME ZONE 'UTC'),
  "expiresAt" timestamp NOT NULL
    DEFAULT ((now() AT TIME ZONE 'UTC') + interval '60 seconds'),
  "createdAt" timestamp NOT NULL
    DEFAULT (now() AT TIME ZONE 'UTC'),
  "updatedAt" timestamp NOT NULL
    DEFAULT (now() AT TIME ZONE 'UTC')
);

-- Backfill/dedupe below must see every tenant's rows: lift
-- FORCE for this migration only (Phase 7 pattern), re-force in
-- step 6. The runner connection is the table owner.
ALTER TABLE "OrderEditLock" NO FORCE ROW LEVEL SECURITY;

-- 2. Existing drifted table: add each missing column. Defaults
--    keep pre-existing rows valid; code always writes explicit
--    values on insert/update.
ALTER TABLE "OrderEditLock"
  ADD COLUMN IF NOT EXISTS tenant_id uuid
    DEFAULT (NULLIF(current_setting('app.tenant_id', true), ''))::uuid,
  ADD COLUMN IF NOT EXISTS id text,
  ADD COLUMN IF NOT EXISTS "orderId" text,
  ADD COLUMN IF NOT EXISTS "userId" text,
  ADD COLUMN IF NOT EXISTS "acquiredAt" timestamp
    DEFAULT (now() AT TIME ZONE 'UTC'),
  ADD COLUMN IF NOT EXISTS "heartbeatAt" timestamp
    DEFAULT (now() AT TIME ZONE 'UTC'),
  ADD COLUMN IF NOT EXISTS "expiresAt" timestamp
    DEFAULT ((now() AT TIME ZONE 'UTC') + interval '60 seconds'),
  ADD COLUMN IF NOT EXISTS "createdAt" timestamp
    DEFAULT (now() AT TIME ZONE 'UTC'),
  ADD COLUMN IF NOT EXISTS "updatedAt" timestamp
    DEFAULT (now() AT TIME ZONE 'UTC');

-- 3. Backfill nulls in the healed pair from the lock's own
--    timestamps (never invent a different moment).
UPDATE "OrderEditLock"
SET "createdAt" = COALESCE("createdAt", "acquiredAt",
                           (now() AT TIME ZONE 'UTC')),
    "updatedAt" = COALESCE("updatedAt", "heartbeatAt",
                           "acquiredAt",
                           (now() AT TIME ZONE 'UTC'))
WHERE "createdAt" IS NULL OR "updatedAt" IS NULL;

-- 4. Duplicate rows per order (possible only where no unique
--    ever existed): locks are 60s-ephemeral, keep the row with
--    the latest expiry per (tenant_id, "orderId").
DELETE FROM "OrderEditLock" l
USING "OrderEditLock" keep
WHERE l.tenant_id IS NOT DISTINCT FROM keep.tenant_id
  AND l."orderId" = keep."orderId"
  AND (COALESCE(keep."expiresAt", '-infinity'::timestamp),
       keep.ctid)
      > (COALESCE(l."expiresAt", '-infinity'::timestamp),
         l.ctid);

-- 5. Unique the atomic acquire relies on (ON CONFLICT DO
--    NOTHING). Composite tenant scope; an older unique on
--    "orderId" alone, when present, stays and also satisfies
--    the conflict path. Index creation after dedupe cannot
--    fail on duplicates.
CREATE UNIQUE INDEX IF NOT EXISTS "OrderEditLock_tenant_order_key"
  ON "OrderEditLock" (tenant_id, "orderId");
CREATE INDEX IF NOT EXISTS "OrderEditLock_tenant_expires_idx"
  ON "OrderEditLock" (tenant_id, "expiresAt");

-- 6. RLS tenant isolation, same policy shape as the other
--    tenant tables (20261227193000 pattern). Existing correct
--    policy is recreated identically.
ALTER TABLE "OrderEditLock" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OrderEditLock" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "OrderEditLock";
CREATE POLICY tenant_isolation ON "OrderEditLock"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);

-- 7. App role grant when the role exists (fresh-DB path).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ecomate_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE
      ON "OrderEditLock" TO ecomate_app;
  END IF;
END $$;
