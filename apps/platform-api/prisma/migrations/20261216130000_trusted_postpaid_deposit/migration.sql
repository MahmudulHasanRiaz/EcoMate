-- Trusted-tenant postpaid security deposit (Boss 2026-12-16):
-- console-enabled '*' postpaid tenants pay month-end usage, with a
-- security deposit held at their highest monthly bill so far.
-- Additive only: existing grants start with nothing held and no
-- peak, exactly today's behaviour.
ALTER TABLE "PostpaidGrant"
  ADD COLUMN IF NOT EXISTS "depositHeldAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "peakMonthlyAmount" DECIMAL(12,2) NOT NULL DEFAULT 0;
