-- packet10 owed-golden schema, generated from prisma/schema.prisma scalar columns (types/enums/@map faithful; FKs omitted, non-id columns nullable, defaults dropped — read closures). FORCE RLS + tenant_isolation + guard trigger on every table.
DO $$ BEGIN CREATE TYPE "AcquisitionType" AS ENUM ('PAID','ORGANIC','UNKNOWN'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "AttendanceMethod" AS ENUM ('APP','MACHINE','NONE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "AvailabilityMode" AS ENUM ('ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK','MANAGED_STOCK','INVENTORY_CONTROLLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "CourierCancelMode" AS ENUM ('API','MANUAL'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "CourierService" AS ENUM ('steadfast','pathao','redx','carrybee'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "DispatchStatus" AS ENUM ('DISPATCHED','HANDED_OVER','PICKED_UP','IN_TRANSIT','ASSIGNED_TO_RIDER','PICKUP_FAILED','ASSIGNED_TO_HUB','HOLD','DELIVERED','PARTIAL','RETURN_PENDING','RETURNED','CANCELLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "EmployeeGender" AS ENUM ('MALE','FEMALE','OTHER'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "EmployeeStatus" AS ENUM ('active','inactive','terminated','resigned','on_leave','suspended'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "EmploymentType" AS ENUM ('full_time','part_time','contract','internship'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "MarketingChannel" AS ENUM ('FACEBOOK','MESSENGER','INSTAGRAM','INSTAGRAM_INBOX','TIKTOK','TIKTOK_INBOX','WHATSAPP','THREADS','OTHER'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "OrderKind" AS ENUM ('SALE','RETURN','EXCHANGE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "OrderSource" AS ENUM ('POS','ECOMMERCE','MANUAL'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED','REFUNDED','PAYMENT_VERIFYING','VOID'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnSource" AS ENUM ('STAFF','COURIER','EXCHANGE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnType" AS ENUM ('FULL','PARTIAL','EXCHANGE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SalesChannel" AS ENUM ('CALL','FACEBOOK','INSTAGRAM','TIKTOK','MESSENGER','WHATSAPP','THREADS','WALK_IN','WEBSITE','OFFLINE','POS','OTHER'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SalesChannelType" AS ENUM ('ONLINE','OFFLINE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SalesChannelV2" AS ENUM ('WEBSITE','MESSAGING','PHONE_CALL','POS'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "UserStatus" AS ENUM ('active','inactive','invited','suspended'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "WarehouseType" AS ENUM ('main','showroom','storage'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE "Attribute" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "name" TEXT,
  "swatchFit" TEXT,
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "Attribute_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "AttributeValue" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "value" TEXT,
  "hexCode" TEXT,
  "image" TEXT,
  "attributeId" TEXT,
  "sortOrder" INTEGER,
  CONSTRAINT "AttributeValue_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Category" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "name" TEXT,
  "slug" TEXT,
  "parentId" TEXT,
  "image" TEXT,
  "sortOrder" INTEGER,
  "showInMenu" BOOLEAN,
  "menuSortOrder" INTEGER,
  "isActive" BOOLEAN,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  "sizeChartId" TEXT,
  CONSTRAINT "Category_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Combo" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "name" TEXT,
  "slug" TEXT,
  "description" TEXT,
  "shortDesc" TEXT,
  "basePrice" DECIMAL(10,2),
  "salePrice" DECIMAL(10,2),
  "image" TEXT,
  "images" JSONB,
  "categoryId" TEXT,
  "tags" JSONB,
  "seoMeta" JSONB,
  "isFeatured" BOOLEAN,
  "isActive" BOOLEAN,
  "manageStock" BOOLEAN,
  "stock" INTEGER,
  "startDate" TIMESTAMP(3),
  "endDate" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  "reservedStock" INTEGER,
  "warehouseId" TEXT,
  CONSTRAINT "Combo_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "CourierDispatchLog" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "courier" TEXT,
  "status" TEXT,
  "message" TEXT,
  "requestPayload" JSONB,
  "responsePayload" JSONB,
  "consignmentId" TEXT,
  "trackingCode" TEXT,
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "CourierDispatchLog_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "CustomerProfile" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "betterAuthUserId" TEXT,
  "externalId" TEXT,
  "phone" TEXT,
  "email" TEXT,
  "name" TEXT,
  "dateOfBirth" TIMESTAMP(3),
  "company" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  "lastOrderIp" TEXT,
  "lastOrderAt" TIMESTAMP(3),
  CONSTRAINT "CustomerProfile_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Department" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "name" TEXT,
  "slug" TEXT,
  "description" TEXT,
  "isActive" BOOLEAN,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Department_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Designation" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "name" TEXT,
  "slug" TEXT,
  "level" INTEGER,
  "isActive" BOOLEAN,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Designation_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Dispatch" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "courier" "CourierService",
  "courierInvoiceRef" TEXT,
  "consignmentId" TEXT,
  "trackingCode" TEXT,
  "trackingUrl" TEXT,
  "status" "DispatchStatus",
  "courierStatus" TEXT,
  "courierStatusAt" TIMESTAMP(3),
  "courierAmount" DECIMAL(10,2),
  "courierCancelRef" TEXT,
  "courierCancelAt" TIMESTAMP(3),
  "courierCancelResponse" JSONB,
  "courierCancelMode" "CourierCancelMode",
  "panelCancelConfirmedAt" TIMESTAMP(3),
  "panelCancelConfirmedBy" TEXT,
  "credentialSetId" TEXT,
  "courierStoreShopId" TEXT,
  "lastSyncedAt" TIMESTAMP(3),
  "handedOverAt" TIMESTAMP(3),
  "pickedUpAt" TIMESTAMP(3),
  "deliveredAt" TIMESTAMP(3),
  "productMapping" JSONB,
  "notes" TEXT,
  "flaggedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Dispatch_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Employee" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "betterAuthUserId" TEXT,
  "employeeId" TEXT,
  "departmentId" TEXT,
  "designationId" TEXT,
  "accessPresetId" TEXT,
  "reportingToId" TEXT,
  "employmentType" "EmploymentType",
  "status" "EmployeeStatus",
  "joiningDate" TIMESTAMP(3),
  "exitDate" TIMESTAMP(3),
  "salary" DECIMAL(10,2),
  "bankAccountNo" TEXT,
  "bankName" TEXT,
  "profilePictureUrl" TEXT,
  "notes" TEXT,
  "dateOfBirth" TIMESTAMP(3),
  "gender" "EmployeeGender",
  "nationality" TEXT,
  "nidNumber" TEXT,
  "presentAddress" TEXT,
  "permanentAddress" TEXT,
  "emergencyContactName" TEXT,
  "emergencyContactPhone" TEXT,
  "emergencyContactRelation" TEXT,
  "confirmationDate" TIMESTAMP(3),
  "exitReason" TEXT,
  "attendanceMethod" "AttendanceMethod",
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Employee_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Order" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "displayId" TEXT,
  "kind" "OrderKind",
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
  "courierService" "CourierService",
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
  "paymentOptionType" "PaymentOptionType",
  "source" "OrderSource",
  "salesChannel" "SalesChannel",
  "sourcePlatform" TEXT,
  "sourceType" TEXT,
  "sourceEntity" TEXT,
  "channel" "SalesChannelV2",
  "channelEntity" TEXT,
  "sourceSlug" TEXT,
  "acquisitionType" "AcquisitionType",
  "channelMappedAt" TIMESTAMP(3),
  "posSessionId" TEXT,
  "idempotencyKey" TEXT,
  "paymentStatus" "PaymentStatus",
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
  "salesChannelType" "SalesChannelType",
  "showroomId" TEXT,
  "marketingChannel" "MarketingChannel",
  "storeId" TEXT,
  "externalOrderId" TEXT,
  "ingestFlags" TEXT[],
  "storeMetadata" JSONB,
  CONSTRAINT "Order_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "OrderEditLock" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "userId" TEXT,
  "acquiredAt" TIMESTAMP(3),
  "heartbeatAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  CONSTRAINT "OrderEditLock_pkey" PRIMARY KEY ("tenant_id", "id")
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
  CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "OrderStaffEvent" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "employeeId" TEXT,
  "userId" TEXT,
  "action" TEXT,
  "fromStatus" TEXT,
  "toStatus" TEXT,
  "note" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "OrderStaffEvent_pkey" PRIMARY KEY ("tenant_id", "id")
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
  CONSTRAINT "OrderStatus_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Payment" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "gatewayCode" TEXT,
  "accountId" TEXT,
  "amount" DECIMAL(10,2),
  "transactionId" TEXT,
  "providerPaymentId" TEXT,
  "screenshot" TEXT,
  "account" TEXT,
  "recordedBy" TEXT,
  "submittedBy" TEXT,
  "recordedAt" TIMESTAMP(3),
  "status" "PaymentStatus",
  "verifiedBy" TEXT,
  "verifiedAt" TIMESTAMP(3),
  "verificationSource" TEXT,
  "notes" TEXT,
  "feeAmount" DECIMAL(10,2),
  "sourceOrderId" TEXT,
  "appliedCreditAmount" DECIMAL(10,2),
  "sourcePaymentId" TEXT,
  "journalEntryId" TEXT,
  "reversalJournalEntryId" TEXT,
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "Payment_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Product" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "name" TEXT,
  "slug" TEXT,
  "type" TEXT,
  "description" TEXT,
  "shortDesc" TEXT,
  "basePrice" DECIMAL(10,2),
  "salePrice" DECIMAL(10,2),
  "effectivePrice" DECIMAL(10,2),
  "sku" TEXT,
  "stock" INTEGER,
  "lowStockQty" INTEGER,
  "weightGram" INTEGER,
  "customizations" JSONB,
  "availabilityMode" "AvailabilityMode",
  "standardCost" DECIMAL(10,2),
  "categoryId" TEXT,
  "tags" JSONB,
  "images" JSONB,
  "seoMeta" JSONB,
  "isFeatured" BOOLEAN,
  "isActive" BOOLEAN,
  "status" TEXT,
  "manageStock" BOOLEAN,
  "syncManagedStock" BOOLEAN,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  "brandId" TEXT,
  "reservedStock" INTEGER,
  "warehouseId" TEXT,
  "defaultBinLocationId" TEXT,
  "sizeChartId" TEXT,
  "videoUrl" TEXT,
  "detailRows" JSONB,
  "descriptionSections" JSONB,
  CONSTRAINT "Product_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "ProductVariant" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "productId" TEXT,
  "sku" TEXT,
  "sortOrder" INTEGER,
  "price" DECIMAL(10,2),
  "salePrice" DECIMAL(10,2),
  "stock" INTEGER,
  "standardCost" DECIMAL(10,2),
  "image" TEXT,
  "images" JSONB,
  "isActive" BOOLEAN,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  "reservedStock" INTEGER,
  "warehouseId" TEXT,
  "binLocationId" TEXT,
  CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "ProductVariantAttributeValue" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "variantId" TEXT,
  "attributeValueId" TEXT,
  CONSTRAINT "ProductVariantAttributeValue_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Return" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "displayId" TEXT,
  "type" "ReturnType",
  "status" "ReturnStatus",
  "items" JSONB,
  "reason" TEXT,
  "source" "ReturnSource",
  "courier" TEXT,
  "createdBy" TEXT,
  "courierReturnId" TEXT,
  "courierStatus" TEXT,
  "stockReconciled" BOOLEAN,
  "stockReconciledAt" TIMESTAMP(3),
  "receivedAt" TIMESTAMP(3),
  "receivedById" TEXT,
  "refundId" TEXT,
  "exchangeOrderId" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Return_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Shipment" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "trackingNo" TEXT,
  "courier" TEXT,
  "status" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Shipment_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "User" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "firstName" TEXT,
  "lastName" TEXT,
  "username" TEXT,
  "email" TEXT,
  "phoneNumber" TEXT,
  "emailVerified" BOOLEAN,
  "betterAuthUserId" TEXT,
  "status" "UserStatus",
  "moduleAccess" TEXT[],
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "User_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Warehouse" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "name" TEXT,
  "slug" TEXT,
  "type" "WarehouseType",
  "address" TEXT,
  "city" TEXT,
  "country" TEXT,
  "phone" TEXT,
  "email" TEXT,
  "logoUrl" TEXT,
  "hours" TEXT,
  "isActive" BOOLEAN,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Warehouse_pkey" PRIMARY KEY ("tenant_id", "id")
);

CREATE TABLE "Tag" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "slug" TEXT, "productCount" INTEGER,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Tag_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "ProductTag" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "productId" TEXT NOT NULL, "tagId" TEXT NOT NULL,
  CONSTRAINT "ProductTag_pkey" PRIMARY KEY ("productId", "tagId")
);
CREATE TABLE "ComboItem" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "comboId" TEXT, "productId" TEXT, "variantId" TEXT,
  "quantity" INTEGER, "price" DECIMAL(10,2), "createdAt" TIMESTAMP(3),
  CONSTRAINT "ComboItem_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "StoreProductMapping" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "storeId" TEXT, "productId" TEXT, "externalId" TEXT,
  "externalUrl" TEXT, "origin" TEXT, "lastEvaluatedVersion" TEXT,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "StoreProductMapping_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE UNIQUE INDEX "Order_viewToken_key" ON "Order"("viewToken");
CREATE UNIQUE INDEX "OrderEditLock_orderId_key" ON "OrderEditLock"("orderId");
CREATE UNIQUE INDEX "OrderStatus_tenant_id_name_key" ON "OrderStatus"("tenant_id", "name");
CREATE UNIQUE INDEX "Tag_tenant_id_name_key" ON "Tag"("tenant_id", "name");
CREATE UNIQUE INDEX "Tag_tenant_id_slug_key" ON "Tag"("tenant_id", "slug");
CREATE UNIQUE INDEX "ProductVariant_tenant_id_sku_key" ON "ProductVariant"("tenant_id", "sku");
CREATE UNIQUE INDEX "ComboItem_comboId_productId_variantId_key" ON "ComboItem"("comboId", "productId", "variantId");
CREATE UNIQUE INDEX "StoreProductMapping_storeId_productId_key" ON "StoreProductMapping"("storeId", "productId");

CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$ DECLARE ctx text; BEGIN ctx := NULLIF(current_setting('app.tenant_id', true), ''); IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF; NEW.tenant_id := ctx::uuid; RETURN NEW; END; $$ LANGUAGE plpgsql;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['Attribute','AttributeValue','Category','Combo','CourierDispatchLog','CustomerProfile','Department','Designation','Dispatch','Employee','Order','OrderEditLock','OrderItem','OrderStaffEvent','OrderStatus','Payment','Product','ProductVariant','ProductVariantAttributeValue','Return','Shipment','User','Warehouse','Tag','ProductTag','ComboItem','StoreProductMapping'] LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t); EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t); EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t); EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t); END LOOP; END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
