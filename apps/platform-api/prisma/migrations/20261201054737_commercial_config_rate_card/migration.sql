-- CreateEnum
CREATE TYPE "CommercialConfigStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'ACTIVE', 'SUPERSEDED', 'CANCELLED', 'REJECTED');

-- CreateEnum
CREATE TYPE "OverageMode" AS ENUM ('OVERAGE', 'BLOCK');

-- CreateEnum
CREATE TYPE "VatMode" AS ENUM ('INCLUSIVE', 'EXCLUSIVE');

-- CreateEnum
CREATE TYPE "RateCardStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'ACTIVE', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "RateConfidence" AS ENUM ('PROVISIONAL', 'STABILIZING', 'STABLE');

-- CreateEnum
CREATE TYPE "ProviderPriceSource" AS ENUM ('API', 'MANUAL', 'QUOTE');

-- CreateEnum
CREATE TYPE "VendorInvoiceStatus" AS ENUM ('DRAFT', 'FINAL', 'ESTIMATED', 'TRUED_UP');

-- CreateEnum
CREATE TYPE "CascadeRunStatus" AS ENUM ('COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "CascadeRunType" AS ENUM ('PREVIEW', 'ACTIVATION');

-- CreateTable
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

-- CreateTable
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

-- CreateTable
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

-- CreateTable
CREATE TABLE "ProviderPrice" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "specKey" TEXT NOT NULL,
    "amountBdt" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "source" "ProviderPriceSource" NOT NULL,
    "fetchedAt" TIMESTAMP(3),
    "isRenewalPrice" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderPrice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorInvoice" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "amountBdt" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "status" "VendorInvoiceStatus" NOT NULL DEFAULT 'DRAFT',
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommercialConfigCascadeRun" (
    "id" TEXT NOT NULL,
    "commercialConfigId" TEXT NOT NULL,
    "commercialConfigVersion" INTEGER NOT NULL,
    "runType" "CascadeRunType" NOT NULL DEFAULT 'PREVIEW',
    "status" "CascadeRunStatus" NOT NULL DEFAULT 'COMPLETED',
    "report" JSONB NOT NULL,
    "frozenPlanVersionIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "error" TEXT,
    "triggeredById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommercialConfigCascadeRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CommercialConfig_version_key" ON "CommercialConfig"("version");

-- CreateIndex
CREATE INDEX "CommercialConfig_status_effectiveFrom_idx" ON "CommercialConfig"("status", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "RateCard_version_key" ON "RateCard"("version");

-- CreateIndex
CREATE INDEX "RateCard_status_effectiveFrom_idx" ON "RateCard"("status", "effectiveFrom");

-- CreateIndex
CREATE INDEX "RateCardEntry_meterKey_idx" ON "RateCardEntry"("meterKey");

-- CreateIndex
CREATE UNIQUE INDEX "RateCardEntry_rateCardId_meterKey_key" ON "RateCardEntry"("rateCardId", "meterKey");

-- CreateIndex
CREATE INDEX "ProviderPrice_provider_specKey_fetchedAt_idx" ON "ProviderPrice"("provider", "specKey", "fetchedAt");

-- CreateIndex
CREATE INDEX "ProviderPrice_specKey_fetchedAt_idx" ON "ProviderPrice"("specKey", "fetchedAt");

-- CreateIndex
CREATE INDEX "VendorInvoice_provider_periodStart_idx" ON "VendorInvoice"("provider", "periodStart");

-- CreateIndex
CREATE INDEX "CommercialConfigCascadeRun_commercialConfigId_createdAt_idx" ON "CommercialConfigCascadeRun"("commercialConfigId", "createdAt");

-- AddForeignKey
ALTER TABLE "CommercialConfig" ADD CONSTRAINT "CommercialConfig_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "PlatformUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommercialConfig" ADD CONSTRAINT "CommercialConfig_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "PlatformUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RateCard" ADD CONSTRAINT "RateCard_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "PlatformUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RateCardEntry" ADD CONSTRAINT "RateCardEntry_rateCardId_fkey" FOREIGN KEY ("rateCardId") REFERENCES "RateCard"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderPrice" ADD CONSTRAINT "ProviderPrice_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "PlatformUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommercialConfigCascadeRun" ADD CONSTRAINT "CommercialConfigCascadeRun_commercialConfigId_fkey" FOREIGN KEY ("commercialConfigId") REFERENCES "CommercialConfig"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommercialConfigCascadeRun" ADD CONSTRAINT "CommercialConfigCascadeRun_triggeredById_fkey" FOREIGN KEY ("triggeredById") REFERENCES "PlatformUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

