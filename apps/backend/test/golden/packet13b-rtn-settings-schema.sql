-- Packet13-B golden schema: rtn.reads + system-settings.reads
-- (SAFE reads only). Order/OrderItem/OrderStatus carry every
-- scalar column the RTN detail read returns (generated from
-- prisma/schema.prisma model order; types faithful:
-- DECIMAL(10,2) money, TIMESTAMP(3) wall-time, enums as TEXT
-- -- repositories cast ::text either way, JSONB, TEXT[]
-- ingestFlags). Other tables truncated to the columns the
-- repositories read (packet12 precedent). FK constraints
-- omitted so corrupt cross-tenant references can exist.
-- SystemSetting PK is (tenant_id, key) as in production; a
-- secret row is seeded to prove it is never read back.
CREATE TABLE "Order" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "displayId" TEXT,
  "kind" TEXT,
  "returnOfOrderId" TEXT,
  "exchangeOfOrderId" TEXT,
  "exchangeScope" TEXT,
  "returnedAt" TIMESTAMP(3),
  "firstDeliveredAt" TIMESTAMP(3),
  "revenueDate" TIMESTAMP(3),
  "revenueDateSource" TEXT,
  "stockRestored" BOOLEAN,
  "customerId" TEXT,
  "statusId" TEXT,
  "subtotal" DECIMAL(10,2),
  "shippingCharge" DECIMAL(10,2),
  "discount" DECIMAL(10,2),
  "discountType" TEXT,
  "autoDiscount" DECIMAL(10,2),
  "autoDiscountBreakdown" JSONB,
  "total" DECIMAL(10,2),
  "shippingAddress" JSONB,
  "billingAddress" JSONB,
  "customerNotes" TEXT,
  "officeNotes" TEXT,
  "courierService" TEXT,
  "courierConsignmentId" TEXT,
  "courierTrackingCode" TEXT,
  "courierStatus" TEXT,
  "assignedToId" TEXT,
  "assignedAt" TIMESTAMP(3),
  "timeline" JSONB,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  "guestName" TEXT,
  "guestPhone" TEXT,
  "secondaryPhone" TEXT,
  "customerEmail" TEXT,
  "customerPhone" TEXT,
  "customerFirstName" TEXT,
  "customerLastName" TEXT,
  "customerCity" TEXT,
  "customerState" TEXT,
  "customerZip" TEXT,
  "customerCountry" TEXT,
  "paymentOptionType" TEXT,
  "source" TEXT,
  "salesChannel" TEXT,
  "sourcePlatform" TEXT,
  "sourceType" TEXT,
  "sourceEntity" TEXT,
  "channel" TEXT,
  "channelEntity" TEXT,
  "sourceSlug" TEXT,
  "acquisitionType" TEXT,
  "channelMappedAt" TIMESTAMP(3),
  "posSessionId" TEXT,
  "idempotencyKey" TEXT,
  "paymentStatus" TEXT,
  "paymentProof" JSONB,
  "partialAmount" DECIMAL(10,2),
  "viewToken" TEXT,
  "trackingSessionId" TEXT,
  "selectedShippingOptionId" TEXT,
  "shippingChargeOverridden" BOOLEAN,
  "shippingCost" DECIMAL(10,2),
  "shippingCostSource" TEXT,
  "trashedAt" TIMESTAMP(3),
  "exchangedCreditAmount" DECIMAL(10,2),
  "settlementStatus" TEXT,
  "settlementDelta" DECIMAL(10,2),
  "settlementSettledAt" TIMESTAMP(3),
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "attribution" JSONB,
  "salesChannelType" TEXT,
  "showroomId" TEXT,
  "marketingChannel" TEXT,
  "storeId" TEXT,
  "externalOrderId" TEXT,
  "ingestFlags" TEXT[],
  "storeMetadata" JSONB,
  CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "OrderItem" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "productId" TEXT,
  "variantId" TEXT,
  "comboId" TEXT,
  "comboSelection" JSONB,
  "customization" JSONB,
  "addonAmount" DECIMAL(10,2),
  "addonCostAmount" DECIMAL(10,2),
  "quantity" INTEGER,
  "price" DECIMAL(10,2),
  "costSnapshot" DECIMAL(10,2),
  "costType" TEXT,
  "isManual" BOOLEAN,
  "manualName" TEXT,
  "skuSnapshot" TEXT,
  "managedStockReserved" BOOLEAN,
  "managedStockDeducted" BOOLEAN,
  "sourceWarehouseId" TEXT,
  "sourceOrderItemId" TEXT,
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "OrderStatus" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "name" TEXT,
  "color" TEXT,
  "nextStatuses" JSONB,
  "isInitial" BOOLEAN,
  "isFinal" BOOLEAN,
  "sortOrder" INTEGER,
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "OrderStatus_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Product" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "sku" TEXT, "images" JSONB,
  CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ProductVariant" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "productId" TEXT, "sku" TEXT,
  CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Combo" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT,
  CONSTRAINT "Combo_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "SystemSetting" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "key" TEXT NOT NULL, "value" TEXT, "updatedAt" TIMESTAMP(3),
  CONSTRAINT "SystemSetting_pkey" PRIMARY KEY ("tenant_id", "key")
);
CREATE TABLE "CmsPage" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "slug" TEXT, "title" TEXT, "content" TEXT,
  "isActive" BOOLEAN, "showInFooter" BOOLEAN, "sortOrder" INTEGER,
  "type" TEXT, "config" JSONB,
  CONSTRAINT "CmsPage_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Category" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "slug" TEXT, "isActive" BOOLEAN,
  CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Brand" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "slug" TEXT, "isActive" BOOLEAN,
  CONSTRAINT "Brand_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ShippingOption" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "amount" DECIMAL(10,2),
  "isActive" BOOLEAN, "sortOrder" INTEGER,
  CONSTRAINT "ShippingOption_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ShippingZoneGroup" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "label" TEXT, "type" TEXT,
  "amount" DECIMAL(10,2), "districts" JSONB, "isActive" BOOLEAN,
  CONSTRAINT "ShippingZoneGroup_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PaymentOption" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "type" TEXT, "enabled" BOOLEAN,
  CONSTRAINT "PaymentOption_pkey" PRIMARY KEY ("id")
);
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$ DECLARE ctx text; BEGIN ctx := NULLIF(current_setting('app.tenant_id', true), ''); IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF; NEW.tenant_id := ctx::uuid; RETURN NEW; END; $$ LANGUAGE plpgsql;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['Order','OrderItem','OrderStatus','Product','ProductVariant','Combo','SystemSetting','CmsPage','Category','Brand','ShippingOption','ShippingZoneGroup','PaymentOption'] LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t); EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t); EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t); EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t); END LOOP; END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
