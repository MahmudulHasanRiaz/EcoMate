-- Platform P2 golden schema (representative reads, all 10 P2 closures).
-- Subset of `prisma migrate diff --from-empty --to-schema
-- prisma/schema.prisma --script` (Prisma 7.10.1, 2026-12-17) for the
-- tables the P2 representative reads touch, verbatim DDL (enums, table
-- columns/types/defaults, indexes, FKs among included tables). Tables
-- outside the representative set are omitted; FKs to omitted tables are
-- omitted with them. Regenerate the subset when schema.prisma changes
-- any included model. Grants: SELECT-only for platform_app (reads run
-- in READ ONLY txs; the §7 end-state grant shape is proven by P1).

CREATE TYPE "PlatformUserRole" AS ENUM ('SUPERADMIN', 'BILLING', 'SUPPORT', 'READONLY');

CREATE TYPE "PlatformUserStatus" AS ENUM ('ACTIVE', 'DISABLED');

CREATE TYPE "TenantStatus" AS ENUM ('PENDING_VERIFICATION', 'PROVISIONING', 'TRIAL', 'ACTIVE', 'PAST_DUE', 'PAYMENT_PENDING', 'SUSPENDED', 'CANCELLED', 'DELETED');

CREATE TYPE "TenantDomainType" AS ENUM ('SUBDOMAIN', 'CUSTOM');

CREATE TYPE "TenantDomainStatus" AS ENUM ('PENDING', 'VERIFIED', 'ACTIVE', 'FAILED', 'DISABLED');

CREATE TYPE "TenantDomainRole" AS ENUM ('STANDARD', 'REDIRECT');

CREATE TYPE "StoreProvider" AS ENUM ('WOOCOMMERCE', 'SHOPIFY', 'CUSTOM');

CREATE TYPE "BindingStatus" AS ENUM ('PENDING', 'ACTIVE', 'DISCONNECTED', 'BLOCKED');

CREATE TYPE "SignupStatus" AS ENUM ('PENDING_EMAIL', 'VERIFIED', 'EXPIRED', 'CANCELLED');

CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY', 'YEARLY', 'CUSTOM', 'ONE_TIME');

CREATE TYPE "FeatureKind" AS ENUM ('INITIAL', 'ADD_ON');

CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL', 'ACTIVE', 'PAST_DUE', 'PAYMENT_PENDING', 'SUSPENDED', 'CANCELLED', 'EXPIRED');

CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT', 'OPEN', 'PAID', 'VOID', 'UNCOLLECTIBLE');

CREATE TYPE "PaymentMethodType" AS ENUM ('BKASH', 'NAGAD', 'ROCKET', 'BANK', 'MANUAL');

CREATE TYPE "PaymentMethodVisibility" AS ENUM ('PUBLIC', 'ADMIN_ONLY');

CREATE TYPE "PaymentProofStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TYPE "CouponType" AS ENUM ('PERCENT', 'FIXED');

CREATE TYPE "CouponDuration" AS ENUM ('ONCE', 'FOREVER', 'MONTHS');

CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');

CREATE TYPE "ProvisioningStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED');

CREATE TYPE "LeadContactType" AS ENUM ('email', 'phone');

CREATE TYPE "LeadStatus" AS ENUM ('NEW', 'CONTACTED', 'QUALIFIED', 'DEMO_SCHEDULED', 'WON', 'LOST', 'CLOSED');

CREATE TYPE "PlanChangeRequestStatus" AS ENUM ('PENDING', 'APPLIED', 'REJECTED');

CREATE TYPE "EmailLotSource" AS ENUM ('FREE_GRANT', 'TOPUP', 'ADJUSTMENT');

CREATE TYPE "EmailLedgerKind" AS ENUM ('GRANT', 'SEND', 'EXPIRE', 'ADJUSTMENT');

CREATE TYPE "EmailTopUpStatus" AS ENUM ('PENDING', 'PAID', 'VOID');

CREATE TYPE "CommercialConfigStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'ACTIVE', 'SUPERSEDED', 'CANCELLED', 'REJECTED');

CREATE TYPE "OverageMode" AS ENUM ('OVERAGE', 'BLOCK');

CREATE TYPE "VatMode" AS ENUM ('INCLUSIVE', 'EXCLUSIVE');

CREATE TYPE "RateCardStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'ACTIVE', 'SUPERSEDED');

CREATE TYPE "RateConfidence" AS ENUM ('PROVISIONAL', 'STABILIZING', 'STABLE');

CREATE TYPE "ProviderPriceSource" AS ENUM ('API', 'MANUAL', 'QUOTE');

CREATE TYPE "VendorInvoiceStatus" AS ENUM ('DRAFT', 'FINAL', 'ESTIMATED', 'TRUED_UP');

CREATE TYPE "CascadeRunStatus" AS ENUM ('COMPLETED', 'FAILED');

CREATE TYPE "CascadeRunType" AS ENUM ('PREVIEW', 'ACTIVATION');

CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION', 'ONE_TIME', 'METERED', 'MANUAL', 'TOPUP');

CREATE TYPE "PurchaseType" AS ENUM ('SETUP_FEE', 'LIMIT_INCREASE', 'RATE_TIER', 'FEATURE_UNLOCK');

CREATE TYPE "PurchaseStatus" AS ENUM ('PENDING', 'PAID', 'APPLIED', 'CANCELLED');

CREATE TYPE "SmsLotSource" AS ENUM ('FREE_GRANT', 'TOPUP', 'ADJUSTMENT');

CREATE TYPE "SmsLedgerKind" AS ENUM ('GRANT', 'SEND', 'EXPIRE', 'ADJUSTMENT');

CREATE TYPE "SmsTopUpStatus" AS ENUM ('PENDING', 'PAID', 'VOID');

CREATE TABLE "PlatformUser" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" "PlatformUserRole" NOT NULL DEFAULT 'READONLY',
    "status" "PlatformUserStatus" NOT NULL DEFAULT 'ACTIVE',
    "avatarKey" TEXT,
    "mfaSecret" TEXT,
    "mfaPendingSecret" TEXT,
    "mfaEnabledAt" TIMESTAMP(3),
    "mfaRecoveryCodes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "failedLoginCount" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformUser_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Tenant" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "TenantStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "ownerEmail" TEXT NOT NULL,
    "ownerPhone" TEXT,
    "mediaRetentionDays" INTEGER,
    "planVersionId" TEXT,
    "trialEndsAt" TIMESTAMP(3),
    "currentPeriodStart" TIMESTAMP(3),
    "currentPeriodEnd" TIMESTAMP(3),
    "graceEndsAt" TIMESTAMP(3),
    "suspendedAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Tenant_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "TenantDomain" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "type" "TenantDomainType" NOT NULL DEFAULT 'SUBDOMAIN',
    "baseDomain" TEXT,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "role" "TenantDomainRole" NOT NULL DEFAULT 'STANDARD',
    "isApex" BOOLEAN NOT NULL DEFAULT false,
    "makePrimaryOnVerify" BOOLEAN NOT NULL DEFAULT false,
    "verificationToken" TEXT,
    "status" "TenantDomainStatus" NOT NULL DEFAULT 'PENDING',
    "tlsStatus" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantDomain_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "TenantExternalStoreBinding" (
    "storeId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "provider" "StoreProvider" NOT NULL,
    "providerStoreId" TEXT,
    "domainNormalised" TEXT,
    "identityFingerprint" TEXT NOT NULL,
    "status" "BindingStatus" NOT NULL DEFAULT 'PENDING',
    "lastSyncAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantExternalStoreBinding_pkey" PRIMARY KEY ("storeId")
);

CREATE TABLE "Feature" (
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "category" TEXT NOT NULL,
    "dependencies" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "unit" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "kind" "FeatureKind" NOT NULL DEFAULT 'INITIAL',
    "scope" TEXT,
    "withoutAccess" TEXT,
    "addOnId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Feature_pkey" PRIMARY KEY ("key")
);

CREATE TABLE "Plan" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isPublic" BOOLEAN NOT NULL DEFAULT true,
    "isFree" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "badge" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Plan_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PlanVersion" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "price" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "interval" "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
    "intervalDays" INTEGER,
    "trialDays" INTEGER NOT NULL DEFAULT 14,
    "features" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "limits" JSONB NOT NULL DEFAULT '{}',
    "pricing" JSONB NOT NULL DEFAULT '{}',
    "graceDays" INTEGER NOT NULL DEFAULT 7,
    "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archivedAt" TIMESTAMP(3),
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlanVersion_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CommercialConfig" (
    "id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "CommercialConfigStatus" NOT NULL DEFAULT 'DRAFT',
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "effectiveTo" TIMESTAMP(3),
    "changeReason" TEXT,
    "immediate" BOOLEAN NOT NULL DEFAULT false,
    "emergencyReason" TEXT,
    "selfApproved" BOOLEAN NOT NULL DEFAULT false,
    "supersedesVersion" INTEGER,
    "createdById" TEXT,
    "approvedById" TEXT,
    "minimumMarginPct" DECIMAL(5,2) NOT NULL,
    "safetyBufferPct" DECIMAL(5,2) NOT NULL,
    "tierMarginPct" DECIMAL(5,2) NOT NULL,
    "absoluteMarginFloorPct" DECIMAL(5,2) NOT NULL,
    "defaultOverageMode" "OverageMode" NOT NULL DEFAULT 'OVERAGE',
    "defaultSoftCeilingMultiple" DECIMAL(8,2) NOT NULL,
    "defaultHardCeilingMultiple" DECIMAL(8,2) NOT NULL,
    "consistencyDivergencePct" DECIMAL(5,2) NOT NULL,
    "overrideDefaultExpiryDays" INTEGER NOT NULL,
    "paygIdleRatioAssumptionPct" DECIMAL(5,2) NOT NULL,
    "paygDormancyDays" INTEGER NOT NULL,
    "configChangeGraceDays" INTEGER NOT NULL,
    "vatMode" "VatMode" NOT NULL DEFAULT 'EXCLUSIVE',
    "vatRatePct" DECIMAL(5,2),
    "overheadBudgetBdt" DECIMAL(12,2),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CommercialConfig_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RateCard" (
    "id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "RateCardStatus" NOT NULL DEFAULT 'DRAFT',
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "effectiveTo" TIMESTAMP(3),
    "source" TEXT NOT NULL DEFAULT 'ASSUMPTION',
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RateCard_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RateCardEntry" (
    "id" TEXT NOT NULL,
    "rateCardId" TEXT NOT NULL,
    "meterKey" TEXT NOT NULL,
    "unitCost" DECIMAL(18,6) NOT NULL,
    "mcIdle" DECIMAL(18,6),
    "mcSat" DECIMAL(18,6),
    "variableSharePct" DECIMAL(5,2),
    "bindingPool" TEXT,
    "utilisationBand" TEXT,
    "stepCostBdt" DECIMAL(12,2),
    "stepCapacity" INTEGER,
    "derivationMethod" TEXT NOT NULL DEFAULT 'ASSUMPTION',
    "poolRef" TEXT,
    "retryFactorApplied" BOOLEAN NOT NULL DEFAULT false,
    "confidence" "RateConfidence" NOT NULL DEFAULT 'PROVISIONAL',
    "window" TEXT,
    "derivedValue" DECIMAL(18,6),
    "drift" DECIMAL(8,4),
    "phasingSchedule" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RateCardEntry_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Subscription" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "planVersionId" TEXT NOT NULL,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'TRIAL',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "currentPeriodStart" TIMESTAMP(3) NOT NULL,
    "currentPeriodEnd" TIMESTAMP(3) NOT NULL,
    "trialEndsAt" TIMESTAMP(3),
    "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
    "canceledAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "pendingPlanVersionId" TEXT,
    "pendingPlanEffectiveAt" TIMESTAMP(3),
    "entitlementsSnapshot" JSONB NOT NULL DEFAULT '{}',
    "freePeriodsRemaining" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Subscription_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AddOn" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "price" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "interval" "BillingInterval" NOT NULL DEFAULT 'MONTHLY',
    "intervalDays" INTEGER,
    "features" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "limits" JSONB NOT NULL DEFAULT '{}',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isPublic" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "metering" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AddOn_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SubscriptionAddOn" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "addOnId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "trialGranted" BOOLEAN NOT NULL DEFAULT false,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "confirmedAt" TIMESTAMP(3),

    CONSTRAINT "SubscriptionAddOn_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Invoice" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "subscriptionId" TEXT,
    "number" TEXT NOT NULL,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'OPEN',
    "subtotal" DECIMAL(12,2) NOT NULL,
    "discount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "tax" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "dueAt" TIMESTAMP(3) NOT NULL,
    "paidAt" TIMESTAMP(3),
    "periodStart" TIMESTAMP(3),
    "periodEnd" TIMESTAMP(3),
    "notes" TEXT,
    "kind" "InvoiceKind" NOT NULL DEFAULT 'MANUAL',
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Invoice_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "InvoiceLine" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "unitPrice" DECIMAL(12,2) NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "InvoiceLine_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PaymentMethod" (
    "id" TEXT NOT NULL,
    "type" "PaymentMethodType" NOT NULL,
    "name" TEXT NOT NULL,
    "accountName" TEXT,
    "accountNumber" TEXT,
    "instructions" TEXT,
    "qrMediaUrl" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "visibility" "PaymentMethodVisibility" NOT NULL DEFAULT 'PUBLIC',
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentMethod_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PaymentProof" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "methodId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "transactionId" TEXT NOT NULL,
    "senderNumber" TEXT,
    "screenshotUrl" TEXT,
    "note" TEXT,
    "status" "PaymentProofStatus" NOT NULL DEFAULT 'PENDING',
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentProof_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Payment" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "methodId" TEXT NOT NULL,
    "proofId" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "reference" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "recordedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CreditNote" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "reason" TEXT NOT NULL,
    "appliedInvoiceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CreditNote_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Coupon" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "type" "CouponType" NOT NULL,
    "value" DECIMAL(12,2) NOT NULL,
    "duration" "CouponDuration" NOT NULL,
    "durationMonths" INTEGER,
    "planIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "maxRedemptions" INTEGER,
    "redeemedCount" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Coupon_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CouponRedemption" (
    "id" TEXT NOT NULL,
    "couponId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "invoiceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CouponRedemption_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "actorType" "AuditActorType" NOT NULL,
    "actorId" TEXT,
    "tenantId" TEXT,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" TEXT,
    "before" JSONB,
    "after" JSONB,
    "ip" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ProvisioningJob" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "signupId" TEXT,
    "status" "ProvisioningStatus" NOT NULL DEFAULT 'PENDING',
    "step" TEXT NOT NULL DEFAULT 'queued',
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProvisioningJob_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LandingContent" (
    "id" TEXT NOT NULL,
    "section" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LandingContent_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LandingContentRevision" (
    "id" TEXT NOT NULL,
    "landingContentId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "value" JSONB NOT NULL,
    "actorId" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LandingContentRevision_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CaseStudy" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "client" TEXT NOT NULL,
    "businessType" TEXT NOT NULL,
    "problem" TEXT NOT NULL,
    "solution" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "metrics" JSONB NOT NULL DEFAULT '[]',
    "featuredImageUrl" TEXT,
    "videoUrl" TEXT,
    "websiteUrl" TEXT,
    "seoTitle" TEXT,
    "seoDescription" TEXT,
    "isPublished" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "thumbnailType" TEXT NOT NULL DEFAULT 'image',
    "thumbnailUrl" TEXT,
    "thumbnailVideoUrl" TEXT,
    "thumbnailAutoplay" BOOLEAN NOT NULL DEFAULT false,
    "videos" JSONB NOT NULL DEFAULT '[]',
    "galleryImages" JSONB NOT NULL DEFAULT '[]',

    CONSTRAINT "CaseStudy_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ClientReview" (
    "id" TEXT NOT NULL,
    "reviewerName" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT '',
    "companyName" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT '',
    "location" TEXT NOT NULL DEFAULT '',
    "quoteEn" TEXT NOT NULL,
    "quoteBn" TEXT NOT NULL DEFAULT '',
    "websiteUrl" TEXT,
    "logoUrl" TEXT,
    "rating" INTEGER,
    "metrics" JSONB NOT NULL DEFAULT '[]',
    "format" TEXT NOT NULL DEFAULT 'text',
    "videoProvider" TEXT NOT NULL DEFAULT 'youtube',
    "videoDuration" TEXT NOT NULL DEFAULT '',
    "caseStudyId" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isFeatured" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "sourceKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "thumbnailType" TEXT NOT NULL DEFAULT 'image',
    "thumbnailUrl" TEXT,
    "thumbnailVideoUrl" TEXT,
    "thumbnailAutoplay" BOOLEAN NOT NULL DEFAULT false,
    "videos" JSONB NOT NULL DEFAULT '[]',
    "galleryImages" JSONB NOT NULL DEFAULT '[]',

    CONSTRAINT "ClientReview_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BlogPost" (
    "id" TEXT NOT NULL,
    "titleEn" TEXT NOT NULL,
    "titleBn" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "excerptEn" TEXT,
    "excerptBn" TEXT,
    "contentEn" TEXT NOT NULL,
    "contentBn" TEXT NOT NULL DEFAULT '',
    "author" TEXT NOT NULL DEFAULT '',
    "categoryId" TEXT,
    "featuredImageUrl" TEXT,
    "videoUrl" TEXT,
    "galleryUrls" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "thumbnailType" TEXT NOT NULL DEFAULT 'image',
    "thumbnailUrl" TEXT,
    "thumbnailVideoUrl" TEXT,
    "thumbnailAutoplay" BOOLEAN NOT NULL DEFAULT false,
    "videos" JSONB NOT NULL DEFAULT '[]',
    "galleryImages" JSONB NOT NULL DEFAULT '[]',
    "readTime" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "publishedAt" TIMESTAMP(3),
    "seoTitleEn" TEXT,
    "seoTitleBn" TEXT,
    "seoDescEn" TEXT,
    "seoDescBn" TEXT,
    "canonicalUrl" TEXT,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BlogPost_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BlogCategory" (
    "id" TEXT NOT NULL,
    "nameEn" TEXT NOT NULL,
    "nameBn" TEXT NOT NULL,
    "descEn" TEXT,
    "descBn" TEXT,
    "slug" TEXT NOT NULL,
    "parentId" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BlogCategory_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BlogTag" (
    "id" TEXT NOT NULL,
    "nameEn" TEXT NOT NULL,
    "nameBn" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BlogTag_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BlogPostTag" (
    "id" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "tagId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BlogPostTag_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PlatformUser_email_key" ON "PlatformUser"("email");

CREATE INDEX "PlatformUser_role_status_idx" ON "PlatformUser"("role", "status");

CREATE INDEX "PlatformUser_avatarKey_idx" ON "PlatformUser"("avatarKey");

CREATE UNIQUE INDEX "Tenant_slug_key" ON "Tenant"("slug");

CREATE INDEX "Tenant_status_createdAt_idx" ON "Tenant"("status", "createdAt");

CREATE INDEX "Tenant_status_graceEndsAt_idx" ON "Tenant"("status", "graceEndsAt");

CREATE INDEX "Tenant_ownerEmail_idx" ON "Tenant"("ownerEmail");

CREATE INDEX "Tenant_planVersionId_idx" ON "Tenant"("planVersionId");

CREATE UNIQUE INDEX "TenantDomain_host_key" ON "TenantDomain"("host");

CREATE INDEX "TenantDomain_tenantId_isPrimary_idx" ON "TenantDomain"("tenantId", "isPrimary");

CREATE INDEX "TenantDomain_tenantId_role_status_idx" ON "TenantDomain"("tenantId", "role", "status");

CREATE INDEX "TenantDomain_status_idx" ON "TenantDomain"("status");

CREATE UNIQUE INDEX "TenantExternalStoreBinding_identityFingerprint_key" ON "TenantExternalStoreBinding"("identityFingerprint");

CREATE INDEX "TenantExternalStoreBinding_tenantId_idx" ON "TenantExternalStoreBinding"("tenantId");

CREATE UNIQUE INDEX "TenantExternalStoreBinding_provider_domainNormalised_key" ON "TenantExternalStoreBinding"("provider", "domainNormalised");

CREATE INDEX "Feature_category_sortOrder_idx" ON "Feature"("category", "sortOrder");

CREATE INDEX "Feature_kind_idx" ON "Feature"("kind");

CREATE UNIQUE INDEX "Plan_slug_key" ON "Plan"("slug");

CREATE INDEX "Plan_isActive_isPublic_sortOrder_idx" ON "Plan"("isActive", "isPublic", "sortOrder");

CREATE INDEX "PlanVersion_planId_effectiveFrom_idx" ON "PlanVersion"("planId", "effectiveFrom");

CREATE INDEX "PlanVersion_features_idx" ON "PlanVersion" USING GIN ("features");

CREATE UNIQUE INDEX "PlanVersion_planId_version_key" ON "PlanVersion"("planId", "version");

CREATE UNIQUE INDEX "CommercialConfig_version_key" ON "CommercialConfig"("version");

CREATE INDEX "CommercialConfig_status_effectiveFrom_idx" ON "CommercialConfig"("status", "effectiveFrom");

CREATE UNIQUE INDEX "RateCard_version_key" ON "RateCard"("version");

CREATE INDEX "RateCard_status_effectiveFrom_idx" ON "RateCard"("status", "effectiveFrom");

CREATE INDEX "RateCardEntry_meterKey_idx" ON "RateCardEntry"("meterKey");

CREATE UNIQUE INDEX "RateCardEntry_rateCardId_meterKey_key" ON "RateCardEntry"("rateCardId", "meterKey");

CREATE UNIQUE INDEX "Subscription_tenantId_key" ON "Subscription"("tenantId");

CREATE INDEX "Subscription_status_currentPeriodEnd_idx" ON "Subscription"("status", "currentPeriodEnd");

CREATE INDEX "Subscription_status_trialEndsAt_idx" ON "Subscription"("status", "trialEndsAt");

CREATE INDEX "Subscription_cancelAtPeriodEnd_currentPeriodEnd_idx" ON "Subscription"("cancelAtPeriodEnd", "currentPeriodEnd");

CREATE INDEX "Subscription_planVersionId_status_idx" ON "Subscription"("planVersionId", "status");

CREATE UNIQUE INDEX "AddOn_slug_key" ON "AddOn"("slug");

CREATE INDEX "SubscriptionAddOn_addOnId_idx" ON "SubscriptionAddOn"("addOnId");

CREATE UNIQUE INDEX "SubscriptionAddOn_subscriptionId_addOnId_key" ON "SubscriptionAddOn"("subscriptionId", "addOnId");

CREATE UNIQUE INDEX "Invoice_number_key" ON "Invoice"("number");

CREATE INDEX "Invoice_tenantId_status_idx" ON "Invoice"("tenantId", "status");

CREATE INDEX "Invoice_status_dueAt_idx" ON "Invoice"("status", "dueAt");

CREATE INDEX "Invoice_subscriptionId_status_periodStart_idx" ON "Invoice"("subscriptionId", "status", "periodStart");

CREATE INDEX "Invoice_createdAt_idx" ON "Invoice"("createdAt");

CREATE INDEX "Invoice_kind_status_createdAt_idx" ON "Invoice"("kind", "status", "createdAt");

CREATE INDEX "InvoiceLine_invoiceId_idx" ON "InvoiceLine"("invoiceId");

CREATE INDEX "PaymentMethod_type_isActive_idx" ON "PaymentMethod"("type", "isActive");

CREATE INDEX "PaymentMethod_isActive_visibility_sortOrder_idx" ON "PaymentMethod"("isActive", "visibility", "sortOrder");

CREATE INDEX "PaymentProof_tenantId_status_idx" ON "PaymentProof"("tenantId", "status");

CREATE INDEX "PaymentProof_status_createdAt_idx" ON "PaymentProof"("status", "createdAt");

CREATE INDEX "Payment_tenantId_receivedAt_idx" ON "Payment"("tenantId", "receivedAt");

CREATE INDEX "Payment_invoiceId_idx" ON "Payment"("invoiceId");

CREATE INDEX "CreditNote_tenantId_appliedInvoiceId_createdAt_idx" ON "CreditNote"("tenantId", "appliedInvoiceId", "createdAt");

CREATE UNIQUE INDEX "Coupon_code_key" ON "Coupon"("code");

CREATE INDEX "CouponRedemption_tenantId_idx" ON "CouponRedemption"("tenantId");

CREATE UNIQUE INDEX "CouponRedemption_couponId_tenantId_key" ON "CouponRedemption"("couponId", "tenantId");

CREATE INDEX "AuditLog_tenantId_createdAt_idx" ON "AuditLog"("tenantId", "createdAt");

CREATE INDEX "AuditLog_actorId_createdAt_idx" ON "AuditLog"("actorId", "createdAt");

CREATE INDEX "AuditLog_action_createdAt_idx" ON "AuditLog"("action", "createdAt");

CREATE UNIQUE INDEX "ProvisioningJob_signupId_key" ON "ProvisioningJob"("signupId");

CREATE INDEX "ProvisioningJob_tenantId_status_idx" ON "ProvisioningJob"("tenantId", "status");

CREATE INDEX "LandingContent_section_locale_sortOrder_idx" ON "LandingContent"("section", "locale", "sortOrder");

CREATE INDEX "LandingContent_status_isActive_idx" ON "LandingContent"("status", "isActive");

CREATE UNIQUE INDEX "LandingContent_section_key_locale_key" ON "LandingContent"("section", "key", "locale");

CREATE INDEX "LandingContentRevision_landingContentId_version_idx" ON "LandingContentRevision"("landingContentId", "version");

CREATE INDEX "LandingContentRevision_landingContentId_createdAt_idx" ON "LandingContentRevision"("landingContentId", "createdAt");

CREATE UNIQUE INDEX "CaseStudy_slug_key" ON "CaseStudy"("slug");

CREATE INDEX "CaseStudy_isPublished_createdAt_idx" ON "CaseStudy"("isPublished", "createdAt");

CREATE UNIQUE INDEX "ClientReview_sourceKey_key" ON "ClientReview"("sourceKey");

CREATE INDEX "ClientReview_status_sortOrder_idx" ON "ClientReview"("status", "sortOrder");

CREATE INDEX "ClientReview_status_isFeatured_sortOrder_idx" ON "ClientReview"("status", "isFeatured", "sortOrder");

CREATE INDEX "ClientReview_caseStudyId_idx" ON "ClientReview"("caseStudyId");

CREATE INDEX "ClientReview_createdAt_idx" ON "ClientReview"("createdAt" DESC);

CREATE INDEX "BlogPost_status_publishedAt_idx" ON "BlogPost"("status", "publishedAt");

CREATE INDEX "BlogPost_categoryId_idx" ON "BlogPost"("categoryId");

CREATE INDEX "BlogPost_slug_idx" ON "BlogPost"("slug");

CREATE INDEX "BlogPost_deletedAt_status_publishedAt_idx" ON "BlogPost"("deletedAt", "status", "publishedAt");

CREATE UNIQUE INDEX "BlogCategory_slug_key" ON "BlogCategory"("slug");

CREATE INDEX "BlogCategory_parentId_idx" ON "BlogCategory"("parentId");

CREATE UNIQUE INDEX "BlogTag_slug_key" ON "BlogTag"("slug");

CREATE INDEX "BlogPostTag_tagId_idx" ON "BlogPostTag"("tagId");

CREATE UNIQUE INDEX "BlogPostTag_postId_tagId_key" ON "BlogPostTag"("postId", "tagId");

ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_planVersionId_fkey" FOREIGN KEY ("planVersionId") REFERENCES "PlanVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "TenantDomain" ADD CONSTRAINT "TenantDomain_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TenantExternalStoreBinding" ADD CONSTRAINT "TenantExternalStoreBinding_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Feature" ADD CONSTRAINT "Feature_addOnId_fkey" FOREIGN KEY ("addOnId") REFERENCES "AddOn"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PlanVersion" ADD CONSTRAINT "PlanVersion_planId_fkey" FOREIGN KEY ("planId") REFERENCES "Plan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CommercialConfig" ADD CONSTRAINT "CommercialConfig_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "PlatformUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CommercialConfig" ADD CONSTRAINT "CommercialConfig_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "PlatformUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "RateCard" ADD CONSTRAINT "RateCard_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "PlatformUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "RateCardEntry" ADD CONSTRAINT "RateCardEntry_rateCardId_fkey" FOREIGN KEY ("rateCardId") REFERENCES "RateCard"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_planVersionId_fkey" FOREIGN KEY ("planVersionId") REFERENCES "PlanVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_pendingPlanVersionId_fkey" FOREIGN KEY ("pendingPlanVersionId") REFERENCES "PlanVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "SubscriptionAddOn" ADD CONSTRAINT "SubscriptionAddOn_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SubscriptionAddOn" ADD CONSTRAINT "SubscriptionAddOn_addOnId_fkey" FOREIGN KEY ("addOnId") REFERENCES "AddOn"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PaymentProof" ADD CONSTRAINT "PaymentProof_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PaymentProof" ADD CONSTRAINT "PaymentProof_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PaymentProof" ADD CONSTRAINT "PaymentProof_methodId_fkey" FOREIGN KEY ("methodId") REFERENCES "PaymentMethod"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Payment" ADD CONSTRAINT "Payment_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Payment" ADD CONSTRAINT "Payment_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Payment" ADD CONSTRAINT "Payment_methodId_fkey" FOREIGN KEY ("methodId") REFERENCES "PaymentMethod"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Payment" ADD CONSTRAINT "Payment_proofId_fkey" FOREIGN KEY ("proofId") REFERENCES "PaymentProof"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_appliedInvoiceId_fkey" FOREIGN KEY ("appliedInvoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CouponRedemption" ADD CONSTRAINT "CouponRedemption_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "Coupon"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CouponRedemption" ADD CONSTRAINT "CouponRedemption_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CouponRedemption" ADD CONSTRAINT "CouponRedemption_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "PlatformUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ProvisioningJob" ADD CONSTRAINT "ProvisioningJob_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LandingContentRevision" ADD CONSTRAINT "LandingContentRevision_landingContentId_fkey" FOREIGN KEY ("landingContentId") REFERENCES "LandingContent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ClientReview" ADD CONSTRAINT "ClientReview_caseStudyId_fkey" FOREIGN KEY ("caseStudyId") REFERENCES "CaseStudy"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "BlogPost" ADD CONSTRAINT "BlogPost_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "BlogCategory"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "BlogCategory" ADD CONSTRAINT "BlogCategory_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "BlogCategory"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "BlogPostTag" ADD CONSTRAINT "BlogPostTag_postId_fkey" FOREIGN KEY ("postId") REFERENCES "BlogPost"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "BlogPostTag" ADD CONSTRAINT "BlogPostTag_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "BlogTag"("id") ON DELETE CASCADE ON UPDATE CASCADE;

REVOKE ALL ON "PlatformUser", "Tenant", "TenantDomain", "TenantExternalStoreBinding", "Feature", "Plan", "PlanVersion", "CommercialConfig", "RateCard", "RateCardEntry", "Subscription", "AddOn", "SubscriptionAddOn", "Invoice", "InvoiceLine", "PaymentMethod", "PaymentProof", "Payment", "CreditNote", "Coupon", "CouponRedemption", "AuditLog", "ProvisioningJob", "LandingContent", "LandingContentRevision", "CaseStudy", "ClientReview", "BlogPost", "BlogCategory", "BlogTag", "BlogPostTag" FROM PUBLIC;

REVOKE ALL ON "PlatformUser", "Tenant", "TenantDomain", "TenantExternalStoreBinding", "Feature", "Plan", "PlanVersion", "CommercialConfig", "RateCard", "RateCardEntry", "Subscription", "AddOn", "SubscriptionAddOn", "Invoice", "InvoiceLine", "PaymentMethod", "PaymentProof", "Payment", "CreditNote", "Coupon", "CouponRedemption", "AuditLog", "ProvisioningJob", "LandingContent", "LandingContentRevision", "CaseStudy", "ClientReview", "BlogPost", "BlogCategory", "BlogTag", "BlogPostTag" FROM platform_app;

GRANT USAGE ON SCHEMA public TO platform_app;

GRANT SELECT ON "PlatformUser", "Tenant", "TenantDomain", "TenantExternalStoreBinding", "Feature", "Plan", "PlanVersion", "CommercialConfig", "RateCard", "RateCardEntry", "Subscription", "AddOn", "SubscriptionAddOn", "Invoice", "InvoiceLine", "PaymentMethod", "PaymentProof", "Payment", "CreditNote", "Coupon", "CouponRedemption", "AuditLog", "ProvisioningJob", "LandingContent", "LandingContentRevision", "CaseStudy", "ClientReview", "BlogPost", "BlogCategory", "BlogTag", "BlogPostTag" TO platform_app;

GRANT INSERT ON "AuditLog" TO platform_app;
