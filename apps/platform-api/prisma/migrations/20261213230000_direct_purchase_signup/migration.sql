-- Direct-purchase signup: SignupRequest carries the chosen basket
-- (intent trial|purchase, plan slug, billing months, module
-- selections with quantities, coupon code) and SubscriptionAddOn
-- carries the bought quantity (Inbox/POS units; 1 for everything
-- else). Existing rows are trial signups with quantity 1.
ALTER TABLE "SignupRequest" ADD COLUMN "intent" TEXT NOT NULL DEFAULT 'trial';
ALTER TABLE "SignupRequest" ADD COLUMN "planSlug" TEXT;
ALTER TABLE "SignupRequest" ADD COLUMN "billingMonths" INTEGER;
ALTER TABLE "SignupRequest" ADD COLUMN "modules" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "SignupRequest" ADD COLUMN "couponCode" TEXT;
ALTER TABLE "SignupRequest" ADD CONSTRAINT "SignupRequest_intent_check"
  CHECK ("intent" IN ('trial', 'purchase'));
ALTER TABLE "SignupRequest" ADD CONSTRAINT "SignupRequest_billingMonths_check"
  CHECK ("billingMonths" IS NULL OR "billingMonths" IN (1, 12, 24));

ALTER TABLE "SubscriptionAddOn" ADD COLUMN "quantity" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "SubscriptionAddOn" ADD CONSTRAINT "SubscriptionAddOn_quantity_check"
  CHECK ("quantity" >= 1);
