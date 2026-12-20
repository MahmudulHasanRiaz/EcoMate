-- packet10 owed-golden schema, generated from prisma/schema.prisma scalar columns (types/enums/@map faithful; FKs omitted, non-id columns nullable, defaults dropped — read closures). FORCE RLS + tenant_isolation + guard trigger on every table.
DO $$ BEGIN CREATE TYPE "AvailabilityMode" AS ENUM ('ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK','MANAGED_STOCK','INVENTORY_CONTROLLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "FieldOwnership" AS ENUM ('ECOMATE','EXTERNAL','CONFLICT'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "MappingOrigin" AS ENUM ('PUSH','IMPORT_CREATE','IMPORT_LINK'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "OwnershipEvidence" AS ENUM ('PLUGIN','INFERRED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "StoreHealthState" AS ENUM ('HEALTHY','ATTENTION_REQUIRED','ERROR','DISCONNECTED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "StoreKind" AS ENUM ('NATIVE','WOOCOMMERCE','SHOPIFY','CUSTOM'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "StoreStatus" AS ENUM ('PENDING','CONNECTED','DISCONNECTED','AUTH_FAILED','ATTENTION_REQUIRED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncIssueStatus" AS ENUM ('OPEN','RESOLVED','IGNORED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncItemStatus" AS ENUM ('PENDING','SUCCESS','SKIPPED','FAILED','DEAD'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncObjectType" AS ENUM ('PRODUCT','VARIANT','CATEGORY','MEDIA','ORDER','PUBLICATION','DELETION'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncRunScope" AS ENUM ('PRODUCT','STOCK','ORDER_INGEST','ORDER_PUSH','RECONCILE','MAINTENANCE','PUBLISH','PRODUCT_IMPORT'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncRunStatus" AS ENUM ('RUNNING','SUCCESS','PARTIAL','FAILED','CANCELLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncTriggerType" AS ENUM ('MANUAL','SCHEDULED','WEBHOOK','RETRY','SYSTEM'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "UserStatus" AS ENUM ('active','inactive','invited','suspended'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE "Brand" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "name" TEXT,
  "slug" TEXT,
  "logo" TEXT,
  "isActive" BOOLEAN,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Brand_pkey" PRIMARY KEY ("tenant_id", "id")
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
CREATE TABLE "ProductStoreFieldState" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "productId" TEXT,
  "field" TEXT,
  "ownership" "FieldOwnership",
  "baselineHash" TEXT,
  "externalHash" TEXT,
  "externalValue" JSONB,
  "ecoMateHashAtRebase" TEXT,
  "evidence" "OwnershipEvidence",
  "lastPushedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "ProductStoreFieldState_pkey" PRIMARY KEY ("tenant_id", "id")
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
CREATE TABLE "Store" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "kind" "StoreKind",
  "name" TEXT,
  "logoUrl" TEXT,
  "domainNormalised" TEXT,
  "identityFingerprint" TEXT,
  "providerStoreId" TEXT,
  "status" "StoreStatus",
  "healthState" "StoreHealthState",
  "autoSyncEnabled" BOOLEAN,
  "settings" JSONB,
  "pluginVersion" TEXT,
  "capabilities" JSONB,
  "lastSyncAt" TIMESTAMP(3),
  "lastHealthCheckAt" TIMESTAMP(3),
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Store_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "StoreCategoryMapping" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "categoryId" TEXT,
  "externalTermId" TEXT,
  "externalPath" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "StoreCategoryMapping_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "StoreHealthCheck" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "state" "StoreHealthState",
  "reason" TEXT,
  "reachable" BOOLEAN,
  "authenticated" BOOLEAN,
  "permissionsOk" BOOLEAN,
  "mediaReachable" BOOLEAN,
  "detail" JSONB,
  "checkedAt" TIMESTAMP(3),
  CONSTRAINT "StoreHealthCheck_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "StoreProductMapping" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "productId" TEXT,
  "externalId" TEXT,
  "externalUrl" TEXT,
  "origin" "MappingOrigin",
  "lastEvaluatedVersion" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "StoreProductMapping_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "StoreSyncIssue" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "code" TEXT,
  "objectType" "SyncObjectType",
  "objectKey" TEXT,
  "productId" TEXT,
  "field" TEXT,
  "message" TEXT,
  "status" "SyncIssueStatus",
  "occurrences" INTEGER,
  "firstSeenAt" TIMESTAMP(3),
  "lastSeenAt" TIMESTAMP(3),
  "resolvedAt" TIMESTAMP(3),
  "resolveNote" TEXT,
  CONSTRAINT "StoreSyncIssue_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "SyncAttempt" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "runId" TEXT,
  "storeId" TEXT,
  "objectType" "SyncObjectType",
  "objectKey" TEXT,
  "productId" TEXT,
  "field" TEXT,
  "attemptNo" INTEGER,
  "status" "SyncItemStatus",
  "errorCategory" TEXT,
  "errorMessage" TEXT,
  "nextRetryAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "SyncAttempt_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "SyncRun" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "scope" "SyncRunScope",
  "status" "SyncRunStatus",
  "triggerType" "SyncTriggerType",
  "storeId" TEXT,
  "initiatedById" TEXT,
  "windowDays" INTEGER,
  "wideningReason" TEXT,
  "createdCount" INTEGER,
  "updatedCount" INTEGER,
  "skippedCount" INTEGER,
  "failedCount" INTEGER,
  "totalCount" INTEGER,
  "correlationId" TEXT,
  "errorCategory" TEXT,
  "parentRunId" TEXT,
  "metadata" JSONB,
  "startedAt" TIMESTAMP(3),
  "finishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "SyncRun_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "SyncRunItem" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "runId" TEXT,
  "storeId" TEXT,
  "productId" TEXT,
  "objectType" "SyncObjectType",
  "externalObjectId" TEXT,
  "status" "SyncItemStatus",
  "reason" TEXT,
  "field" TEXT,
  "auditLevel" TEXT,
  "durationMs" INTEGER,
  "errorCategory" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "SyncRunItem_pkey" PRIMARY KEY ("tenant_id", "id")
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
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$ DECLARE ctx text; BEGIN ctx := NULLIF(current_setting('app.tenant_id', true), ''); IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF; NEW.tenant_id := ctx::uuid; RETURN NEW; END; $$ LANGUAGE plpgsql;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['Brand','Category','Product','ProductStoreFieldState','ProductVariant','Store','StoreCategoryMapping','StoreHealthCheck','StoreProductMapping','StoreSyncIssue','SyncAttempt','SyncRun','SyncRunItem','User'] LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t); EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t); EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t); EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t); END LOOP; END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
