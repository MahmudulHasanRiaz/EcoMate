-- packet14 owed-golden schema (13e delivery + 13f stores/marketing expansions).
-- Generated from prisma/schema.prisma scalar columns for the columns these read
-- closures touch (types/enums/@map faithful; FKs omitted per packet6-13 precedent
-- so corrupt cross-tenant references can exist; non-id columns nullable, defaults
-- dropped — read closures). Secret columns (Store.identityFingerprint/settings/
-- capabilities, MarketingConnection.accessTokenEnc/refreshTokenEnc) exist ONLY so
-- golden can prove they are never returned. FORCE RLS + tenant_isolation policy +
-- tenant_id guard trigger on every tenant table; MarketingPlatform is the global
-- registry (no tenant_id, no RLS) exactly as in production schema.
DO $$ BEGIN CREATE TYPE "StoreKind" AS ENUM ('NATIVE','WOOCOMMERCE','SHOPIFY','CUSTOM'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "StoreStatus" AS ENUM ('PENDING','CONNECTED','DISCONNECTED','AUTH_FAILED','ATTENTION_REQUIRED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "StoreHealthState" AS ENUM ('HEALTHY','ATTENTION_REQUIRED','ERROR','DISCONNECTED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncObjectType" AS ENUM ('PRODUCT','VARIANT','CATEGORY','MEDIA','ORDER','PUBLICATION','DELETION'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncItemStatus" AS ENUM ('PENDING','SUCCESS','SKIPPED','FAILED','DEAD'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "WebhookFailureStatus" AS ENUM ('OPEN','RESOLVED','IGNORED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncRunScope" AS ENUM ('PRODUCT','STOCK','ORDER_INGEST','ORDER_PUSH','RECONCILE','MAINTENANCE','PUBLISH','PRODUCT_IMPORT'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncRunStatus" AS ENUM ('RUNNING','SUCCESS','PARTIAL','FAILED','CANCELLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncTriggerType" AS ENUM ('MANUAL','SCHEDULED','WEBHOOK','RETRY','SYSTEM'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "SyncIssueStatus" AS ENUM ('OPEN','RESOLVED','IGNORED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "MarketingConnectionStatus" AS ENUM ('connected','disconnected','expired','error'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "MarketingPlatformSlug" AS ENUM ('facebook','google_ads','tiktok','linkedin'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "MarketingFundingType" AS ENUM ('paid','promotional'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "MarketingFundingStatus" AS ENUM ('draft','confirmed','posted','partially_consumed','fully_consumed','archived'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "MarketingPaymentStatus" AS ENUM ('pending','reconciled','needs_review','failed'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "AccountType" AS ENUM ('asset','liability','equity','income','expense'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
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
CREATE TABLE "StoreWebhookFailure" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "deliveryKey" TEXT,
  "topic" TEXT,
  "reason" TEXT,
  "status" "WebhookFailureStatus",
  "payload" JSONB,
  "occurrences" INTEGER,
  "firstSeenAt" TIMESTAMP(3),
  "lastSeenAt" TIMESTAMP(3),
  "resolvedAt" TIMESTAMP(3),
  CONSTRAINT "StoreWebhookFailure_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "StoreOrderMapping" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "externalOrderId" TEXT,
  "orderId" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "StoreOrderMapping_pkey" PRIMARY KEY ("tenant_id", "id")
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
CREATE TABLE "StoreWebhookDelivery" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "storeId" TEXT,
  "deliveryKey" TEXT,
  "topic" TEXT,
  "occurrences" INTEGER,
  "firstSeenAt" TIMESTAMP(3),
  "lastSeenAt" TIMESTAMP(3),
  CONSTRAINT "StoreWebhookDelivery_pkey" PRIMARY KEY ("tenant_id", "id")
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
CREATE TABLE "MarketingConnection" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "platformId" TEXT,
  "providerUserId" TEXT,
  "providerBusinessId" TEXT,
  "accessTokenEnc" TEXT,
  "refreshTokenEnc" TEXT,
  "tokenType" TEXT,
  "tokenExpiry" TIMESTAMP(3),
  "status" "MarketingConnectionStatus",
  "lastSyncAt" TIMESTAMP(3),
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "MarketingConnection_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "AdAccount" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "connectionId" TEXT,
  "businessId" TEXT,
  "providerAccountId" TEXT,
  "name" TEXT,
  "currency" TEXT,
  "timezone" TEXT,
  "status" TEXT,
  "isActive" BOOLEAN,
  "defaultPaymentAccountId" TEXT,
  "lastSyncAt" TIMESTAMP(3),
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "AdAccount_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "MarketingCampaign" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "adAccountId" TEXT,
  "providerCampaignId" TEXT,
  "name" TEXT,
  "objective" TEXT,
  "buyingType" TEXT,
  "status" TEXT,
  "effectiveStatus" TEXT,
  "dailyBudget" DECIMAL(14,2),
  "lifetimeBudget" DECIMAL(14,2),
  "createdTime" TIMESTAMP(3),
  "updatedTime" TIMESTAMP(3),
  "startTime" TIMESTAMP(3),
  "stopTime" TIMESTAMP(3),
  "isArchived" BOOLEAN,
  "deletedFromProvider" BOOLEAN,
  "lastSyncedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "MarketingCampaign_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "MarketingAdSet" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "campaignId" TEXT,
  "providerAdSetId" TEXT,
  "name" TEXT,
  "status" TEXT,
  "optimizationGoal" TEXT,
  "billingEvent" TEXT,
  "bidStrategy" TEXT,
  "budget" DECIMAL(14,2),
  "startTime" TIMESTAMP(3),
  "endTime" TIMESTAMP(3),
  "isArchived" BOOLEAN,
  "deletedFromProvider" BOOLEAN,
  "lastSyncedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "MarketingAdSet_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "MarketingAd" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "adSetId" TEXT,
  "providerAdId" TEXT,
  "name" TEXT,
  "creativeId" TEXT,
  "creativeName" TEXT,
  "status" TEXT,
  "landingUrl" TEXT,
  "previewUrl" TEXT,
  "isArchived" BOOLEAN,
  "deletedFromProvider" BOOLEAN,
  "lastSyncedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "MarketingAd_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "MarketingSyncStatus" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "adAccountId" TEXT,
  "provider" TEXT,
  "status" TEXT,
  "stage" TEXT,
  "progressPct" INTEGER,
  "lastRunAt" TIMESTAMP(3),
  "lastSuccessAt" TIMESTAMP(3),
  "lastError" TEXT,
  "recordsImported" INTEGER,
  "recordsUpdated" INTEGER,
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "MarketingSyncStatus_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "MarketingAuditLog" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "action" TEXT,
  "entityType" TEXT,
  "entityId" TEXT,
  "actorId" TEXT,
  "actorEmail" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "MarketingAuditLog_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "MarketingProductAssignment" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "level" TEXT,
  "campaignId" TEXT,
  "adSetId" TEXT,
  "adId" TEXT,
  "productId" TEXT,
  "source" TEXT,
  "confidence" DECIMAL(4,3),
  "createdBy" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "MarketingProductAssignment_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "MarketingFundingEntry" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "platform" TEXT,
  "adAccountId" TEXT,
  "paymentId" TEXT,
  "fundingType" "MarketingFundingType",
  "fundingSource" TEXT,
  "fundingDate" TIMESTAMP(3),
  "currency" TEXT,
  "currencyAmount" DECIMAL(14,4),
  "baseCurrency" TEXT,
  "baseAmount" DECIMAL(14,2),
  "effectiveRate" DECIMAL(14,4),
  "feeAmount" DECIMAL(14,4),
  "taxAmount" DECIMAL(14,4),
  "reference" TEXT,
  "remarks" TEXT,
  "journalEntryId" TEXT,
  "status" "MarketingFundingStatus",
  "createdBy" TEXT,
  "postedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "MarketingFundingEntry_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "MarketingFundingLedger" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "fundingEntryId" TEXT,
  "adAccountId" TEXT,
  "fundingType" "MarketingFundingType",
  "receivedAmount" DECIMAL(14,4),
  "remainingAmount" DECIMAL(14,4),
  "effectiveRate" DECIMAL(14,4),
  "consumedAmount" DECIMAL(14,4),
  "status" "MarketingFundingStatus",
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "MarketingFundingLedger_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "MarketingPayment" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "adAccountId" TEXT,
  "providerPaymentId" TEXT,
  "platformAmount" DECIMAL(14,4),
  "platformCurrency" TEXT,
  "actualCost" DECIMAL(14,2),
  "baseCurrency" TEXT,
  "effectiveRate" DECIMAL(14,4),
  "feeAmount" DECIMAL(14,4),
  "taxAmount" DECIMAL(14,4),
  "processingFee" DECIMAL(14,4),
  "sourceAccountId" TEXT,
  "paymentDate" TIMESTAMP(3),
  "status" "MarketingPaymentStatus",
  "notes" TEXT,
  "journalEntryId" TEXT,
  "reconciledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "MarketingPayment_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Account" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "code" TEXT,
  "name" TEXT,
  "type" "AccountType",
  "parentId" TEXT,
  "description" TEXT,
  "isActive" BOOLEAN,
  "isGroup" BOOLEAN,
  "isSystem" BOOLEAN,
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Account_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "JournalEntry" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "entryNo" TEXT,
  "periodId" TEXT,
  "entryDate" TIMESTAMP(3),
  "description" TEXT,
  "totalDebit" DECIMAL(14,2),
  "totalCredit" DECIMAL(14,2),
  "isOpening" BOOLEAN,
  "referenceNo" TEXT,
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "JournalEntry_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "JournalEntryLine" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "entryId" TEXT,
  "accountId" TEXT,
  "debit" DECIMAL(14,2),
  "credit" DECIMAL(14,2),
  "description" TEXT,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "JournalEntryLine_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "OrderAttribution" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "sessionId" TEXT,
  "campaignId" TEXT,
  "adSetId" TEXT,
  "adId" TEXT,
  "confidence" INTEGER,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "OrderAttribution_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "OrderItem" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "productId" TEXT,
  "quantity" INTEGER,
  "price" DECIMAL(10,2),
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "MarketingCampaignInsight" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "campaignId" TEXT,
  "date" DATE,
  "impressions" INTEGER,
  "reach" INTEGER,
  "clicks" INTEGER,
  "cpc" DECIMAL(14,4),
  "cpm" DECIMAL(14,4),
  "ctr" DECIMAL(14,4),
  "spend" DECIMAL(14,4),
  "purchases" INTEGER,
  "purchaseValue" DECIMAL(14,4),
  "roas" DECIMAL(14,4),
  "frequency" DECIMAL(14,4),
  "syncedAt" TIMESTAMP(3),
  CONSTRAINT "MarketingCampaignInsight_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "MarketingAdSetInsight" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "adSetId" TEXT,
  "date" DATE,
  "impressions" INTEGER,
  "reach" INTEGER,
  "clicks" INTEGER,
  "cpc" DECIMAL(14,4),
  "cpm" DECIMAL(14,4),
  "ctr" DECIMAL(14,4),
  "spend" DECIMAL(14,4),
  "purchases" INTEGER,
  "purchaseValue" DECIMAL(14,4),
  "roas" DECIMAL(14,4),
  "frequency" DECIMAL(14,4),
  "syncedAt" TIMESTAMP(3),
  CONSTRAINT "MarketingAdSetInsight_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "MarketingAdInsight" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "adId" TEXT,
  "date" DATE,
  "impressions" INTEGER,
  "reach" INTEGER,
  "clicks" INTEGER,
  "cpc" DECIMAL(14,4),
  "cpm" DECIMAL(14,4),
  "ctr" DECIMAL(14,4),
  "spend" DECIMAL(14,4),
  "purchases" INTEGER,
  "purchaseValue" DECIMAL(14,4),
  "roas" DECIMAL(14,4),
  "frequency" DECIMAL(14,4),
  "syncedAt" TIMESTAMP(3),
  CONSTRAINT "MarketingAdInsight_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "SystemSetting" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "key" TEXT NOT NULL,
  "value" TEXT,
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "SystemSetting_pkey" PRIMARY KEY ("tenant_id", "key")
);
CREATE TABLE "MarketingPlatform" (
  "id" TEXT NOT NULL,
  "name" TEXT,
  "slug" "MarketingPlatformSlug",
  "status" TEXT,
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "MarketingPlatform_pkey" PRIMARY KEY ("id")
);
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$ DECLARE ctx text; BEGIN ctx := NULLIF(current_setting('app.tenant_id', true), ''); IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF; NEW.tenant_id := ctx::uuid; RETURN NEW; END; $$ LANGUAGE plpgsql;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['Store','Product','Category','ProductCategory','ProductStoreAssignment','StoreProductMapping','SyncRunItem','SyncAttempt','StoreWebhookFailure','StoreOrderMapping','Order','StoreHealthCheck','StoreAvailabilityRule','StoreWebhookDelivery','SyncRun','StoreSyncIssue','MarketingConnection','AdAccount','MarketingCampaign','MarketingAdSet','MarketingAd','MarketingSyncStatus','MarketingAuditLog','MarketingProductAssignment','MarketingFundingEntry','MarketingFundingLedger','MarketingPayment','Account','JournalEntry','JournalEntryLine','OrderAttribution','OrderItem','MarketingCampaignInsight','MarketingAdSetInsight','MarketingAdInsight','SystemSetting'] LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t); EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t); EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t); EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t); END LOOP; END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON "MarketingPlatform" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
