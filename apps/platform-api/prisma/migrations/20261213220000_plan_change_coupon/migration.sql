-- Plan-checkout coupon: the tenant enters a coupon code when filing
-- a plan-change request; it is validated then and redeemed when the
-- plan invoice is created. Nullable, no backfill.
ALTER TABLE "PlanChangeRequest" ADD COLUMN "couponCode" TEXT;
