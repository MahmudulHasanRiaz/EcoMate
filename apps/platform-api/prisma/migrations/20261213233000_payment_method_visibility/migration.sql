-- Manual payment method visibility: PUBLIC methods are listed on
-- tenant-facing payment surfaces (tenant billing checkout / signup
-- invoice payment); ADMIN_ONLY methods stay console-only and
-- tenant-initiated proof/deposit submissions naming them are
-- rejected server-side. Existing rows keep today's behaviour
-- (visible to tenants), hence the PUBLIC default.
CREATE TYPE "PaymentMethodVisibility" AS ENUM ('PUBLIC', 'ADMIN_ONLY');

ALTER TABLE "PaymentMethod"
  ADD COLUMN "visibility" "PaymentMethodVisibility" NOT NULL DEFAULT 'PUBLIC';

CREATE INDEX "PaymentMethod_isActive_visibility_sortOrder_idx"
  ON "PaymentMethod" ("isActive", "visibility", "sortOrder");
