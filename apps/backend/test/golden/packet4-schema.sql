-- Golden harness schema, packet-4 batches: SizeChart, StoreLocation,
-- ExpenseCategory/Expense/Account, Coupon/CouponUsage/Order.
-- Sources (checked 2026-12-17):
--   prisma/schema.prisma models SizeChart, StoreLocation,
--   ExpenseCategory (@@map("expense_categories")), Expense (minimal:
--   categoryId only — the col the expense-categories _count touches),
--   Account (minimal: code/name — the cols the account include
--   selects), Coupon, CouponUsage, Order (minimal: displayId/total —
--   the cols the getUsage order include selects)
--   prisma/migrations/0002_rls_and_tenant_guards/migration.sql
--     (enforce_tenant_id(), ENABLE+FORCE RLS, tenant_isolation policy,
--      tenant_id_guard trigger, ecomate_app role posture)
-- Column types/defaults/uniques mirror the Prisma models; FKs mirror
-- the relations the repositories count/include over (expense_categories
-- accountId ON DELETE SET NULL, per the optional Account relation).
-- Run as the table owner (ecomate_owner, NOSUPERUSER NOBYPASSRLS).
-- ecomate_app must already exist (created by embedded-pg.ts).
-- Separate file from schema.sql / packet2-schema.sql /
-- packet3-schema.sql so no spec can break another; each boots its own
-- disposable database.

CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE
  ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN
    RAISE EXCEPTION 'tenant context missing';
  END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- tenant_id on every table: UUID NOT NULL with the GUC default, as in
-- the baseline migration (guard trigger below also stamps it).
CREATE TABLE "SizeChart" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "image" TEXT,
    "tableData" JSONB DEFAULT '[]'::jsonb,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SizeChart_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SizeChart_tenant_id_idx" ON "SizeChart"("tenant_id");

CREATE TABLE "StoreLocation" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'SHOWROOM',
    "address" TEXT NOT NULL,
    "city" TEXT,
    "district" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "hours" TEXT,
    "mapUrl" TEXT,
    "socials" JSONB,
    "photo" TEXT,
    "comingSoon" BOOLEAN NOT NULL DEFAULT false,
    "openingDate" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "StoreLocation_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "StoreLocation_tenant_id_isActive_sortOrder_idx" ON "StoreLocation"("tenant_id", "isActive", "sortOrder");

-- Minimal Account: only the cols the expense-categories account
-- { id, code, name } include selects (+ tenant unique on code).
CREATE TABLE "Account" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Account_tenant_id_code_key" ON "Account"("tenant_id", "code");

CREATE TABLE "expense_categories" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "icon" TEXT,
    "color" TEXT,
    "expenseKind" TEXT NOT NULL DEFAULT 'unclassified',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "accountId" TEXT,
    CONSTRAINT "expense_categories_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "expense_categories_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE SET NULL
);
CREATE UNIQUE INDEX "expense_categories_tenant_id_slug_key" ON "expense_categories"("tenant_id", "slug");
CREATE INDEX "expense_categories_tenant_id_accountId_idx" ON "expense_categories"("tenant_id", "accountId");

-- Minimal Expense: only the col the _count.expenses subquery touches.
CREATE TABLE "Expense" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    CONSTRAINT "Expense_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Expense_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "expense_categories"("id")
);
CREATE INDEX "Expense_tenant_id_categoryId_idx" ON "Expense"("tenant_id", "categoryId");

CREATE TABLE "Coupon" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'flat',
    "value" DECIMAL(10,2) NOT NULL,
    "minOrderValue" DECIMAL(10,2),
    "maxUses" INTEGER,
    "usedCount" INTEGER NOT NULL DEFAULT 0,
    "maxUsesPerCustomer" INTEGER,
    "percentageCap" DECIMAL(5,2),
    "startsAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Coupon_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Coupon_tenant_id_code_key" ON "Coupon"("tenant_id", "code");
CREATE INDEX "Coupon_tenant_id_idx" ON "Coupon"("tenant_id");

-- Minimal Order: only the cols the getUsage order { id, displayId,
-- total } include selects (+ tenant unique on displayId).
CREATE TABLE "Order" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "displayId" TEXT NOT NULL,
    "total" DECIMAL(10,2) NOT NULL,
    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Order_tenant_id_displayId_key" ON "Order"("tenant_id", "displayId");

CREATE TABLE "CouponUsage" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "couponId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "userId" TEXT,
    "discount" DECIMAL(10,2) NOT NULL,
    "usedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CouponUsage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CouponUsage_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "Coupon"("id"),
    CONSTRAINT "CouponUsage_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id")
);
CREATE INDEX "CouponUsage_tenant_id_couponId_idx" ON "CouponUsage"("tenant_id", "couponId");
CREATE INDEX "CouponUsage_tenant_id_orderId_idx" ON "CouponUsage"("tenant_id", "orderId");
CREATE INDEX "CouponUsage_tenant_id_userId_idx" ON "CouponUsage"("tenant_id", "userId");

-- ENABLE+FORCE RLS + tenant_isolation policy + guard trigger + runtime
-- grants on every packet-4 table, identical posture to packet3-schema.sql.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'SizeChart', 'StoreLocation', 'Account', 'expense_categories',
    'Expense', 'Coupon', 'Order', 'CouponUsage'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('DROP TRIGGER IF EXISTS tenant_id_guard ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA public TO ecomate_app;
