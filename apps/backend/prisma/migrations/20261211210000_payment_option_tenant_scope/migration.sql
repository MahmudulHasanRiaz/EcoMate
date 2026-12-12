-- PaymentOption tenant scope (security fix 2026-12-11).
--
-- PaymentOption was a single GLOBAL row per type (FULL_PAYMENT /
-- PARTIAL_PAYMENT / CASH_ON_DELIVERY) with a tenant-editable
-- `enabled` flag: any tenant admin toggling it changed checkout for
-- EVERY tenant, and findAllOptions nested every tenant's gateways
-- under the shared rows. PaymentGateway was already tenant-scoped;
-- the option row it referenced was not.
--
-- This migration makes PaymentOption tenant-scoped like every other
-- tenant table: tenant_id column (app.tenant_id default), per-tenant
-- backfill copies of the global rows, UNIQUE(tenant_id, type),
-- composite FKs from Order/PaymentGateway/ProductPaymentOption so a
-- row can only reference its OWN tenant's option, and FORCE RLS +
-- tenant_isolation policy + tenant_id_guard trigger (0002 template).
--
-- Backfill tenant set: every tenant_id that already touches payment
-- config or core tenant data. A tenant with none of these rows gets
-- its options from tenant bootstrap / gateway ensure on first use.
-- Idempotent guards throughout so a rolled-back partial apply can
-- re-run safely (resolve-failed-migrations probe v19).

-- 1. Drop the global FKs (replaced by composite tenant FKs below).
ALTER TABLE "Order" DROP CONSTRAINT IF EXISTS "Order_paymentOptionType_fkey";
ALTER TABLE "PaymentGateway" DROP CONSTRAINT IF EXISTS "PaymentGateway_paymentOptionType_fkey";
ALTER TABLE "ProductPaymentOption" DROP CONSTRAINT IF EXISTS "ProductPaymentOption_paymentOptionType_fkey";

-- 2. Tenant column (nullable until backfilled).
ALTER TABLE "PaymentOption" ADD COLUMN IF NOT EXISTS "tenant_id" UUID;

-- 2b. Drop the global UNIQUE(type) BEFORE backfill copies: inserting a
--     second tenant's copy of the same type while PaymentOption_type_key
--     exists fails with duplicate-key (P3018 on staging 2026-12-12).
DROP INDEX IF EXISTS "PaymentOption_type_key";

-- 3. One copy of each global row per known tenant. Global rows are
--    the tenant_id IS NULL rows; copies preserve name/description/
--    enabled/sortOrder so current checkout behaviour is unchanged
--    for every tenant on day one.
INSERT INTO "PaymentOption" (
    "tenant_id", "id", "type", "name", "description", "enabled",
    "sortOrder", "createdAt", "updatedAt"
)
SELECT
    t.tenant_id,
    gen_random_uuid()::text,
    g."type",
    g."name",
    g."description",
    g."enabled",
    g."sortOrder",
    g."createdAt",
    g."updatedAt"
FROM "PaymentOption" g
CROSS JOIN (
    SELECT tenant_id FROM "PaymentGateway"
    UNION SELECT tenant_id FROM "ProductPaymentOption"
    UNION SELECT tenant_id FROM "Order"
    UNION SELECT tenant_id FROM "SystemSetting"
    UNION SELECT tenant_id FROM "Warehouse"
    UNION SELECT tenant_id FROM "User"
) t
WHERE g."tenant_id" IS NULL
  AND NOT EXISTS (
      SELECT 1 FROM "PaymentOption" existing
      WHERE existing."tenant_id" = t.tenant_id
        AND existing."type" = g."type"
  );

-- 4. Remove the global rows; every remaining row is tenant-owned.
DELETE FROM "PaymentOption" WHERE "tenant_id" IS NULL;

-- 5. Column contract: NOT NULL + tenant-context default (schema parity).
ALTER TABLE "PaymentOption"
    ALTER COLUMN "tenant_id" SET DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid;
ALTER TABLE "PaymentOption" ALTER COLUMN "tenant_id" SET NOT NULL;

-- 6. Unique per tenant (was global UNIQUE(type)).
DROP INDEX IF EXISTS "PaymentOption_type_key";
CREATE UNIQUE INDEX IF NOT EXISTS "PaymentOption_tenant_id_type_key"
    ON "PaymentOption"("tenant_id", "type");
CREATE INDEX IF NOT EXISTS "PaymentOption_tenant_id_sortOrder_idx"
    ON "PaymentOption"("tenant_id", "sortOrder");

-- 7. Composite FKs: a gateway/order/override may only reference its
--    own tenant's option row. Order is RESTRICT (not SET NULL: a
--    composite SET NULL would also null tenant_id).
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'Order_tenantId_paymentOptionType_fkey'
    ) THEN
        ALTER TABLE "Order"
            ADD CONSTRAINT "Order_tenantId_paymentOptionType_fkey"
            FOREIGN KEY ("tenant_id", "paymentOptionType")
            REFERENCES "PaymentOption"("tenant_id", "type")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'PaymentGateway_tenantId_paymentOptionType_fkey'
    ) THEN
        ALTER TABLE "PaymentGateway"
            ADD CONSTRAINT "PaymentGateway_tenantId_paymentOptionType_fkey"
            FOREIGN KEY ("tenant_id", "paymentOptionType")
            REFERENCES "PaymentOption"("tenant_id", "type")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'ProductPaymentOption_tenantId_paymentOptionType_fkey'
    ) THEN
        ALTER TABLE "ProductPaymentOption"
            ADD CONSTRAINT "ProductPaymentOption_tenantId_paymentOptionType_fkey"
            FOREIGN KEY ("tenant_id", "paymentOptionType")
            REFERENCES "PaymentOption"("tenant_id", "type")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;

-- 8. Tenant isolation (0002_rls_and_tenant_guards template).
ALTER TABLE "PaymentOption" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PaymentOption" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "PaymentOption";
CREATE POLICY tenant_isolation ON "PaymentOption"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "PaymentOption";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "PaymentOption"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
