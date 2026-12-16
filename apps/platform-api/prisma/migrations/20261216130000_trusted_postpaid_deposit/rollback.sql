-- Rollback for 20261216130000_trusted_postpaid_deposit.
-- WARNING: dropping these columns destroys the record of deposits
-- actually held for trusted postpaid tenants. Only roll back after
-- every held deposit has been refunded or settled against dues.
ALTER TABLE "PostpaidGrant"
  DROP COLUMN IF EXISTS "depositHeldAmount",
  DROP COLUMN IF EXISTS "peakMonthlyAmount";
