-- Chunk 1, Piece E (2026-12-08): analytics daily rollups.
--
-- New table AnalyticsDailyRollup only — purely additive, no existing table
-- or column is altered, no data rewrite. The table is EMPTY after this
-- migration; rows are produced by AnalyticsDailyRollupRefreshService
-- (backfill + 6h incremental refresh). Readers must treat a missing
-- (tenant, day) as "not yet rolled up", never as zero — the refresh
-- service's backfill is what closes the gap, and the README
-- (src/business-analytics/rollups/README.md) states the coverage contract.
--
-- Grain: one row per (tenant_id, date, status, channel), where date is the
-- Dhaka calendar day of the event that produced the measures (recognition
-- day for gross/COGS, return-event day for returns, refund-event day for
-- refunds, createdAt day for cash/booked). Money is Decimal(12,2):
-- Decimal(10,2) would overflow on a busy tenant-day of summed order
-- totals, and every column must hold a DAY sum, not one order.
--
-- LOCKING / DEPLOY NOTES:
-- - CREATE TABLE + plain CREATE INDEX take short locks, same convention as
--   Slice C (20261207120000) and Piece A (20261208003000). The table is
--   empty at creation, so index build cost is nil.
-- - lock_timeout is set so the migration fails fast instead of queueing
--   behind a long-running query.
-- - NO BACKFILL IN THIS FILE. Backfill is the batched, idempotent,
--   resumable `backfillTenant` path in the refresh service (one day per
--   transaction, delete-day + re-insert) — never a single full-history
--   operation inside a transactional migration.
--
-- RLS: the table is tenant-scoped (tenant_id defaulted from
-- app.tenant_id). The explicit ENABLE/FORCE + tenant_isolation policy +
-- tenant_id_guard trigger + grant below are REQUIRED — the boot gate
-- (tenancy/rls-coverage.service.ts, dynamic rls_coverage view) and the
-- static guard (tenancy/rls-migration-coverage.spec.ts, which parses this
-- file for the literal ALTER TABLE ... ENABLE ROW LEVEL SECURITY) both
-- fail closed on any tenant table without them. The rls_coverage view is
-- dynamic over pg_class, so the new table is covered by the gate as soon
-- as it exists; the statements below are what make it PASS.

SET lock_timeout = '3s';

CREATE TABLE "AnalyticsDailyRollup" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "status" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'UNKNOWN',
    "recognisedOrders" INTEGER NOT NULL DEFAULT 0,
    "grossSales" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "discounts" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "cogs" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "fulfillmentCost" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "paymentFees" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "deliveryChargeRetained" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "partialOrders" INTEGER NOT NULL DEFAULT 0,
    "partialGrossSales" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "partialNetSales" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "partialReturnedAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "costNotSetUnits" INTEGER NOT NULL DEFAULT 0,
    "costNotSetAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "costNotSetLines" INTEGER NOT NULL DEFAULT 0,
    "cogsActualUnits" INTEGER NOT NULL DEFAULT 0,
    "cogsEstimatedUnits" INTEGER NOT NULL DEFAULT 0,
    "cogsUnavailableUnits" INTEGER NOT NULL DEFAULT 0,
    "cogsUnavailableItems" INTEGER NOT NULL DEFAULT 0,
    "shipActualOrders" INTEGER NOT NULL DEFAULT 0,
    "shipEstimatedOrders" INTEGER NOT NULL DEFAULT 0,
    "shipUnavailableOrders" INTEGER NOT NULL DEFAULT 0,
    "paidPayments" INTEGER NOT NULL DEFAULT 0,
    "paymentsWithFee" INTEGER NOT NULL DEFAULT 0,
    "paymentsWithoutFee" INTEGER NOT NULL DEFAULT 0,
    "onlineRecognisedOrders" INTEGER NOT NULL DEFAULT 0,
    "codRecognisedOrders" INTEGER NOT NULL DEFAULT 0,
    "codSettledOrders" INTEGER NOT NULL DEFAULT 0,
    "codUnsettledOrders" INTEGER NOT NULL DEFAULT 0,
    "deliveryChargeInferences" INTEGER NOT NULL DEFAULT 0,
    "excludedCodShippingCharge" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "returnsAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "returnedCogs" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "damagedCogs" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "returnEvents" INTEGER NOT NULL DEFAULT 0,
    "receivedReturnEvents" INTEGER NOT NULL DEFAULT 0,
    "refundsReversal" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "informationalRefunds" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "cashCollected" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "cashPayments" INTEGER NOT NULL DEFAULT 0,
    "bookedAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "bookedOrders" INTEGER NOT NULL DEFAULT 0,
    "netSales" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "cogsNet" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AnalyticsDailyRollup_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AnalyticsDailyRollup_tenant_id_date_status_channel_key" ON "AnalyticsDailyRollup"("tenant_id", "date", "status", "channel");
CREATE INDEX "AnalyticsDailyRollup_tenant_id_date_idx" ON "AnalyticsDailyRollup"("tenant_id", "date");
CREATE INDEX "AnalyticsDailyRollup_tenant_id_date_channel_idx" ON "AnalyticsDailyRollup"("tenant_id", "date", "channel");
CREATE INDEX "AnalyticsDailyRollup_tenant_id_date_status_idx" ON "AnalyticsDailyRollup"("tenant_id", "date", "status");

-- RLS (explicit statements, not a dynamic loop, so the static coverage spec
-- can parse this file: it matches ALTER TABLE "X" ENABLE ROW LEVEL SECURITY).
ALTER TABLE "AnalyticsDailyRollup" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AnalyticsDailyRollup" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "AnalyticsDailyRollup";
CREATE POLICY tenant_isolation ON "AnalyticsDailyRollup" USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "AnalyticsDailyRollup";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "AnalyticsDailyRollup" FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ecomate_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON "AnalyticsDailyRollup" TO ecomate_app';
  END IF;
END $$;
