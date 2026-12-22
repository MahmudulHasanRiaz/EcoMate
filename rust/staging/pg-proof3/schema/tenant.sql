-- Wave 9 disposable tenant DB schema. Minimal column set = exactly
-- what Rust order-create + RLS proof touches. Shapes from Node
-- evidence: tenant_id UUID NOT NULL DEFAULT GUC cast, FORCE RLS
-- policy tenant_isolation, enforce_tenant_id trigger, app role
-- ecomate_app NOSUPERUSER NOBYPASSRLS (scripts/saas/generate_rls.py,
-- apps/backend/src/database/schema/*.ts on main 69d487c).
-- NOT a migration; disposable proof only.

CREATE ROLE ecomate_app LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD 'proof';

CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN
    RAISE EXCEPTION 'tenant context missing';
  END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TYPE "OrderSource" AS ENUM ('MANUAL','ECOMMERCE');
CREATE TYPE "SalesChannel" AS ENUM ('WEBSITE','MANUAL','POS');
CREATE TYPE "SalesChannelV2" AS ENUM ('WEBSITE','MANUAL','POS');
CREATE TYPE "AcquisitionType" AS ENUM ('ORGANIC','PAID','REFERRAL');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "PaymentStatus" AS ENUM ('PAID','UNPAID','PARTIAL_PAID','PAYMENT_PENDING');
CREATE TYPE "MovementDirection" AS ENUM ('IN','OUT');
CREATE TYPE "ManagedStockMovementType" AS ENUM ('RESERVE','RELEASE','DEDUCT');
CREATE TYPE "ReferenceEntity" AS ENUM ('ORDER','MANUAL');

-- Helper pattern applied per table below (explicit for auditability):
-- tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid

CREATE TABLE "OrderStatus" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, name text NOT NULL, "isInitial" boolean NOT NULL DEFAULT false,
  "sortOrder" int NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, id));
CREATE TABLE "SystemSetting" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  key text NOT NULL, value text NOT NULL, PRIMARY KEY (tenant_id, key));
CREATE TABLE "PaymentOption" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, type "PaymentOptionType" NOT NULL, enabled boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "PaymentGateway" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, code text NOT NULL, enabled boolean NOT NULL DEFAULT true,
  "paymentOptionType" "PaymentOptionType", "accountId" text,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "BlockedIp" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, ip text NOT NULL, "isActive" boolean NOT NULL DEFAULT true,
  whitelisted boolean NOT NULL DEFAULT false, "blockType" text NOT NULL DEFAULT 'order',
  "expiresAt" timestamptz, PRIMARY KEY (tenant_id, id));
CREATE TABLE "BlockedPhone" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, phone text NOT NULL, "isActive" boolean NOT NULL DEFAULT true,
  whitelisted boolean NOT NULL DEFAULT false, "expiresAt" timestamptz,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "User" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "firstName" text, "lastName" text, username text, email text,
  "phoneNumber" text, status text NOT NULL DEFAULT 'active',
  "createdAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  "updatedAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "UserSettings" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "userId" text NOT NULL,
  "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "CustomerProfile" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL UNIQUE, phone text, name text, email text,
  "lastOrderAt" timestamp, "lastOrderIp" text,
  "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL);
CREATE TABLE "CustomerPhone" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "customerProfileId" text NOT NULL, phone text NOT NULL,
  source text NOT NULL DEFAULT 'primary', "createdAt" timestamp NOT NULL,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "Product" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, name text NOT NULL, type text NOT NULL DEFAULT 'simple',
  "basePrice" numeric NOT NULL, "salePrice" numeric,
  "isActive" boolean NOT NULL DEFAULT true,
  "availabilityMode" text NOT NULL DEFAULT 'MANAGED_STOCK',
  stock bigint NOT NULL DEFAULT 0, "reservedStock" bigint NOT NULL DEFAULT 0,
  "manageStock" boolean NOT NULL DEFAULT true, customizations jsonb, sku text,
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "ProductVariant" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "productId" text NOT NULL, price numeric, "salePrice" numeric,
  "isActive" boolean NOT NULL DEFAULT true,
  stock bigint NOT NULL DEFAULT 0, "reservedStock" bigint NOT NULL DEFAULT 0,
  sku text, "updatedAt" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "Combo" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, name text NOT NULL, "basePrice" numeric NOT NULL,
  "salePrice" numeric, "isActive" boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "ComboItem" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "comboId" text NOT NULL, "productId" text NOT NULL,
  "variantId" text, quantity bigint NOT NULL DEFAULT 1,
  "createdAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "Discount" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "isActive" boolean NOT NULL DEFAULT true,
  "startsAt" timestamptz, "endsAt" timestamptz,
  "createdAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  scope text NOT NULL DEFAULT 'ALL', type text NOT NULL DEFAULT 'PERCENTAGE',
  value numeric NOT NULL DEFAULT 0, "minOrderAmount" numeric NOT NULL DEFAULT 0,
  "minQuantity" bigint NOT NULL DEFAULT 0, "maxDiscountAmount" numeric,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "Coupon" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, code text NOT NULL, "isActive" boolean NOT NULL DEFAULT true,
  type text NOT NULL DEFAULT 'percentage', value numeric NOT NULL,
  "minOrderValue" numeric, "percentageCap" numeric,
  "maxUses" bigint, "usedCount" bigint NOT NULL DEFAULT 0,
  "maxUsesPerCustomer" bigint, "expiresAt" timestamptz, "startsAt" timestamptz,
  "updatedAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "CouponUsage" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "couponId" text NOT NULL, "orderId" text NOT NULL,
  "userId" text, discount numeric NOT NULL, "usedAt" timestamp NOT NULL,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "Warehouse" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, type text NOT NULL DEFAULT 'warehouse',
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "OrderCounter" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  date text NOT NULL, family text NOT NULL, seq bigint NOT NULL,
  PRIMARY KEY (tenant_id, date, family));
CREATE TABLE "Order" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "displayId" text NOT NULL, "customerId" text, "statusId" text,
  subtotal numeric NOT NULL, "shippingCharge" numeric NOT NULL,
  "shippingChargeOverridden" boolean NOT NULL DEFAULT false,
  "selectedShippingOptionId" text, discount numeric NOT NULL DEFAULT 0,
  "discountType" text, "autoDiscount" numeric NOT NULL DEFAULT 0,
  total numeric NOT NULL, "viewToken" text, "shippingAddress" jsonb,
  "customerNotes" text, "officeNotes" text, "billingAddress" jsonb,
  source "OrderSource", "salesChannel" "SalesChannel",
  "sourcePlatform" text, "sourceType" text, "sourceEntity" text,
  channel "SalesChannelV2", "channelEntity" text, "sourceSlug" text,
  "acquisitionType" "AcquisitionType", "channelMappedAt" timestamp,
  "showroomId" text, "trackingSessionId" text, "ipAddress" text,
  "userAgent" text, "guestName" text, "guestPhone" text,
  "secondaryPhone" text, "customerEmail" text, "customerPhone" text,
  "customerFirstName" text, "customerLastName" text, "customerCity" text,
  "customerState" text, "customerZip" text, "customerCountry" text,
  "paymentOptionType" "PaymentOptionType", "paymentStatus" "PaymentStatus",
  "shippingCost" numeric, "shippingCostSource" text, "partialAmount" numeric,
  timeline jsonb, "paymentProof" jsonb, "ingestFlags" text[],
  attribution jsonb,
  "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "OrderItem" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "orderId" text NOT NULL, "productId" text, "variantId" text,
  "comboId" text, "comboSelection" jsonb, quantity bigint NOT NULL,
  price numeric NOT NULL, "costSnapshot" numeric, "costType" text,
  "isManual" boolean NOT NULL DEFAULT false, "manualName" text,
  customization jsonb, "addonAmount" numeric NOT NULL DEFAULT 0,
  "addonCostAmount" numeric NOT NULL DEFAULT 0,
  "managedStockReserved" boolean NOT NULL DEFAULT false, "skuSnapshot" text,
  "createdAt" timestamp NOT NULL, PRIMARY KEY (tenant_id, id));
CREATE TABLE "OrderItemComboComponent" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "orderItemId" text NOT NULL, "comboItemId" text NOT NULL,
  "productId" text NOT NULL, "variantId" text,
  "unitQuantity" bigint NOT NULL, "totalQuantity" bigint NOT NULL,
  "managedStockReserved" boolean NOT NULL DEFAULT false,
  "managedStockDeducted" boolean NOT NULL DEFAULT false,
  "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "DiscountApplication" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "discountId" text NOT NULL, "orderId" text NOT NULL,
  amount numeric NOT NULL, "createdAt" timestamp NOT NULL,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "CheckoutLead" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, status text NOT NULL DEFAULT 'PENDING', "ctxId" text,
  phone text, "lastSeenAt" timestamptz NOT NULL DEFAULT now(),
  "convertedOrderId" text, "convertedAt" timestamp,
  "updatedAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "Payment" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "orderId" text NOT NULL, "gatewayCode" text,
  amount numeric NOT NULL, "accountId" text, status "PaymentStatus",
  "verifiedAt" timestamp, "verifiedBy" text, notes text,
  "recordedAt" timestamp, "createdAt" timestamp NOT NULL,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "ShippingOption" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, amount numeric NOT NULL,
  "isActive" boolean NOT NULL DEFAULT true, PRIMARY KEY (tenant_id, id));
CREATE TABLE "ShippingZoneGroup" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, type text NOT NULL, amount numeric,
  districts text[] NOT NULL DEFAULT '{}',
  "isActive" boolean NOT NULL DEFAULT true, PRIMARY KEY (tenant_id, id));
CREATE TABLE "InventoryLog" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "productId" text NOT NULL, "variantId" text,
  quantity bigint NOT NULL, type text NOT NULL, reason text, "performedBy" text,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "ManagedStockLedger" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "productId" text NOT NULL, "variantId" text, "comboId" text,
  quantity bigint NOT NULL, direction "MovementDirection" NOT NULL,
  type "ManagedStockMovementType" NOT NULL,
  "stockBefore" bigint NOT NULL, "stockAfter" bigint NOT NULL,
  "reservedBefore" bigint NOT NULL, "reservedAfter" bigint NOT NULL,
  "referenceType" "ReferenceEntity", "referenceId" text,
  "performedById" text, note text, PRIMARY KEY (tenant_id, id));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'OrderStatus','SystemSetting','PaymentOption','PaymentGateway','BlockedIp',
    'BlockedPhone','User','UserSettings','CustomerProfile','CustomerPhone',
    'Product','ProductVariant','Combo','ComboItem','Discount','Coupon',
    'CouponUsage','Warehouse','OrderCounter','Order','OrderItem',
    'OrderItemComboComponent','DiscountApplication','CheckoutLead','Payment',
    'ShippingOption','ShippingZoneGroup','InventoryLog','ManagedStockLedger']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
