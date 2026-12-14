-- Payment-pending policy (Boss 2026-12-14): initial manual/cash
-- purchase before approval is its own state, distinct from renewal
-- PAST_DUE/grace. Account/address reserved, login + basic setup +
-- billing open, storefront not public, no full features until the
-- payment proof is approved (then ACTIVE instantly). 100% coupon /
-- zero-total still auto-activates and never lands here. Trial is a
-- separate free package and is untouched.
ALTER TYPE "TenantStatus" ADD VALUE IF NOT EXISTS 'PAYMENT_PENDING';
ALTER TYPE "SubscriptionStatus" ADD VALUE IF NOT EXISTS 'PAYMENT_PENDING';

-- Existing unpaid direct-purchase tenants created as PAST_DUE with
-- no grace window and no paid subscription invoice are initial
-- buyers, not renewals: move them to the new state. Renewal
-- PAST_DUE (grace window set, or a paid invoice in history) is
-- deliberately untouched.
UPDATE "Subscription" s
SET "status" = 'PAYMENT_PENDING'
FROM "Tenant" t
WHERE s."tenantId" = t."id"
  AND s."status" = 'PAST_DUE'
  AND t."status" = 'PAST_DUE'
  AND t."graceEndsAt" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "Invoice" i
    WHERE i."tenantId" = t."id" AND i."status" = 'PAID'
      AND i."kind" NOT IN ('ONE_TIME', 'TOPUP')
  );
UPDATE "Tenant" t
SET "status" = 'PAYMENT_PENDING'
WHERE t."status" = 'PAST_DUE'
  AND t."graceEndsAt" IS NULL
  AND EXISTS (
    SELECT 1 FROM "Subscription" s
    WHERE s."tenantId" = t."id" AND s."status" = 'PAYMENT_PENDING'
  );
