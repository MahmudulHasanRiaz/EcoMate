-- Packet12-B golden schema: channel-entities.reads + referrals.reads
-- + combos.reads. Tables truncated to the columns the three
-- repositories read (packet9/11 precedent); types faithful
-- (DECIMAL(10,2) pricing/reward money, TIMESTAMP(3) wall-time,
-- enums as TEXT — repositories cast ::text either way, JSONB for
-- combo images/tags/seoMeta, TEXT[] for staff roles). FK
-- constraints omitted so corrupt cross-tenant references can
-- exist. "User" is UserProfile's @@map; Product/ProductVariant
-- stock is the @map("stock") column.
CREATE TABLE "SalesChannelEntity" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "channel" TEXT, "platform" TEXT, "name" TEXT,
  "username" TEXT, "link" TEXT, "phone" TEXT, "address" TEXT,
  "note" TEXT, "logoUrl" TEXT, "icon" TEXT, "isActive" BOOLEAN,
  "sortOrder" INTEGER, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "SalesChannelEntity_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Warehouse" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "slug" TEXT, "type" TEXT,
  "address" TEXT, "city" TEXT, "country" TEXT, "phone" TEXT,
  "email" TEXT, "logoUrl" TEXT, "hours" TEXT, "isActive" BOOLEAN,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Warehouse_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "User" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "firstName" TEXT, "lastName" TEXT,
  "email" TEXT, "phoneNumber" TEXT, "betterAuthUserId" TEXT,
  "status" TEXT,
  CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PosShowroomStaff" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "showroomId" TEXT, "userId" TEXT,
  "roles" TEXT[], "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "PosShowroomStaff_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PosTerminal" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "showroomId" TEXT, "name" TEXT, "device" TEXT,
  "printer" TEXT, "cashDrawer" TEXT, "barcodeScanner" TEXT,
  "cardMachine" TEXT, "offlineSelling" BOOLEAN, "shift" TEXT,
  "isActive" BOOLEAN, "lastSeenAt" TIMESTAMP(3),
  "offlineQueueCount" INTEGER,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "PosTerminal_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PosSession" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "showroomId" TEXT, "cashierId" TEXT,
  "openingBalance" DECIMAL(10,2), "closingBalance" DECIMAL(10,2),
  "expectedBalance" DECIMAL(10,2), "status" TEXT, "terminalId" TEXT,
  "openedAt" TIMESTAMP(3), "closedAt" TIMESTAMP(3),
  CONSTRAINT "PosSession_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Order" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "displayId" TEXT, "statusId" TEXT,
  "total" DECIMAL(10,2), "channel" TEXT, "posSessionId" TEXT,
  "showroomId" TEXT, "createdAt" TIMESTAMP(3),
  CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Payment" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "orderId" TEXT, "gatewayCode" TEXT,
  "amount" DECIMAL(10,2), "status" TEXT, "createdAt" TIMESTAMP(3),
  CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Refund" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "orderId" TEXT, "amount" DECIMAL(10,2),
  "status" TEXT, "createdAt" TIMESTAMP(3),
  CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Store" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "kind" TEXT, "name" TEXT, "status" TEXT,
  "healthState" TEXT, "autoSyncEnabled" BOOLEAN, "lastError" TEXT,
  "lastSyncAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3),
  CONSTRAINT "Store_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "StoreSyncIssue" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "storeId" TEXT, "code" TEXT, "message" TEXT,
  "productId" TEXT, "field" TEXT, "status" TEXT,
  "lastSeenAt" TIMESTAMP(3),
  CONSTRAINT "StoreSyncIssue_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "SyncRun" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "storeId" TEXT,
  "startedAt" TIMESTAMP(3), "finishedAt" TIMESTAMP(3),
  CONSTRAINT "SyncRun_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "SystemSetting" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "key" TEXT NOT NULL, "value" TEXT,
  CONSTRAINT "SystemSetting_pkey" PRIMARY KEY ("tenant_id", "key")
);
CREATE TABLE "Referral" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "code" TEXT, "referrerId" TEXT,
  "totalReferrals" INTEGER, "totalReward" DECIMAL(10,2),
  "isActive" BOOLEAN, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Referral_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ReferralReward" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "referralId" TEXT, "type" TEXT,
  "amount" DECIMAL(10,2), "description" TEXT, "givenAt" TIMESTAMP(3),
  CONSTRAINT "ReferralReward_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ReferralLead" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "referralId" TEXT, "phone" TEXT, "name" TEXT,
  "status" TEXT, "orderId" TEXT, "rewardAmount" DECIMAL(10,2),
  "rewardGiven" BOOLEAN, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "ReferralLead_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Category" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "slug" TEXT, "parentId" TEXT,
  "image" TEXT, "sortOrder" INTEGER, "showInMenu" BOOLEAN,
  "menuSortOrder" INTEGER, "isActive" BOOLEAN,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3), "sizeChartId" TEXT,
  CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Combo" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "slug" TEXT, "description" TEXT,
  "shortDesc" TEXT, "basePrice" DECIMAL(10,2), "salePrice" DECIMAL(10,2),
  "image" TEXT, "images" JSONB, "categoryId" TEXT, "tags" JSONB,
  "seoMeta" JSONB, "isFeatured" BOOLEAN, "isActive" BOOLEAN,
  "manageStock" BOOLEAN, "stock" INTEGER,
  "startDate" TIMESTAMP(3), "endDate" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  "reservedStock" INTEGER, "warehouseId" TEXT,
  CONSTRAINT "Combo_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ComboItem" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "comboId" TEXT, "productId" TEXT,
  "variantId" TEXT, "quantity" INTEGER, "price" DECIMAL(10,2),
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "ComboItem_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Product" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "slug" TEXT, "type" TEXT,
  "sku" TEXT, "basePrice" DECIMAL(10,2), "salePrice" DECIMAL(10,2),
  "stock" INTEGER, "images" JSONB,
  CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ProductVariant" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "productId" TEXT, "sku" TEXT,
  "sortOrder" INTEGER, "price" DECIMAL(10,2), "stock" INTEGER,
  "image" TEXT, "isActive" BOOLEAN,
  CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Attribute" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT,
  CONSTRAINT "Attribute_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AttributeValue" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "value" TEXT, "attributeId" TEXT,
  CONSTRAINT "AttributeValue_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ProductVariantAttributeValue" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "variantId" TEXT, "attributeValueId" TEXT,
  CONSTRAINT "ProductVariantAttributeValue_pkey" PRIMARY KEY ("id")
);
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$ DECLARE ctx text; BEGIN ctx := NULLIF(current_setting('app.tenant_id', true), ''); IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF; NEW.tenant_id := ctx::uuid; RETURN NEW; END; $$ LANGUAGE plpgsql;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['SalesChannelEntity','Warehouse','User','PosShowroomStaff','PosTerminal','PosSession','Order','Payment','Refund','Store','StoreSyncIssue','SyncRun','SystemSetting','Referral','ReferralReward','ReferralLead','Category','Combo','ComboItem','Product','ProductVariant','Attribute','AttributeValue','ProductVariantAttributeValue'] LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t); EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t); EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t); EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t); END LOOP; END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
