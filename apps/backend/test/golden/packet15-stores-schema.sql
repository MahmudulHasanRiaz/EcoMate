-- packet15 stores golden schema (subset of packet14-13ef + StoreProductImportSkip).
-- FORCE RLS + tenant_isolation + guard trigger; secret columns exist only to prove exclusion.
DO $$ BEGIN CREATE TYPE "StoreKind" AS ENUM ('NATIVE','WOOCOMMERCE','SHOPIFY','CUSTOM'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "StoreStatus" AS ENUM ('PENDING','CONNECTED','DISCONNECTED','AUTH_FAILED','ATTENTION_REQUIRED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "StoreHealthState" AS ENUM ('HEALTHY','ATTENTION_REQUIRED','ERROR','DISCONNECTED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncObjectType" AS ENUM ('PRODUCT','VARIANT','CATEGORY','MEDIA','ORDER','PUBLICATION','DELETION'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncItemStatus" AS ENUM ('PENDING','SUCCESS','SKIPPED','FAILED','DEAD'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncRunScope" AS ENUM ('PRODUCT','STOCK','ORDER_INGEST','ORDER_PUSH','RECONCILE','MAINTENANCE','PUBLISH','PRODUCT_IMPORT'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncRunStatus" AS ENUM ('RUNNING','SUCCESS','PARTIAL','FAILED','CANCELLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncTriggerType" AS ENUM ('MANUAL','SCHEDULED','WEBHOOK','RETRY','SYSTEM'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncIssueStatus" AS ENUM ('OPEN','RESOLVED','IGNORED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE "Store" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "kind" "StoreKind",
  "name" TEXT,
  "identityFingerprint" TEXT,
  "status" "StoreStatus",
  "healthState" "StoreHealthState",
  "settings" JSONB,
  "capabilities" JSONB,
  "lastHealthCheckAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Store_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Product" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "name" TEXT,
  "slug" TEXT,
  "basePrice" DECIMAL(10,2),
  "salePrice" DECIMAL(10,2),
  "sku" TEXT,
  "categoryId" TEXT,
  "isActive" BOOLEAN,
  "status" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Product_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Category" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "name" TEXT,
  "slug" TEXT,
  "parentId" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Category_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "ProductCategory" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "productId" TEXT NOT NULL,
  "categoryId" TEXT NOT NULL,
  CONSTRAINT "ProductCategory_pkey" PRIMARY KEY ("tenant_id", "productId", "categoryId")
);
CREATE TABLE "ProductStoreAssignment" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "productId" TEXT,
  "available" BOOLEAN,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "ProductStoreAssignment_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "StoreProductMapping" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "productId" TEXT,
  "externalId" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "StoreProductMapping_pkey" PRIMARY KEY ("tenant_id", "id")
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
CREATE TABLE "Order" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "externalOrderId" TEXT,
  "trashedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Order_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "StoreAvailabilityRule" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "categoryId" TEXT,
  "available" BOOLEAN,
  "inheritFromParent" BOOLEAN,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "StoreAvailabilityRule_pkey" PRIMARY KEY ("tenant_id", "id")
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
CREATE TABLE "StoreProductImportSkip" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "externalId" TEXT,
  "note" TEXT,
  "skippedBy" TEXT,
  "skippedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "StoreProductImportSkip_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$ DECLARE ctx text; BEGIN ctx := NULLIF(current_setting('app.tenant_id', true), ''); IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF; NEW.tenant_id := ctx::uuid; RETURN NEW; END; $$ LANGUAGE plpgsql;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['Store','Product','Category','ProductCategory','ProductStoreAssignment','StoreProductMapping','SyncRunItem','Order','StoreAvailabilityRule','SyncRun','StoreSyncIssue','StoreProductImportSkip'] LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t); EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t); EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t); EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t); END LOOP; END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
