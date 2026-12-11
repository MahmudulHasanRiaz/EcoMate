-- CreateEnum
CREATE TYPE "SmsLotSource" AS ENUM ('FREE_GRANT', 'TOPUP', 'ADJUSTMENT');

-- CreateEnum
CREATE TYPE "SmsLedgerKind" AS ENUM ('GRANT', 'SEND', 'EXPIRE', 'ADJUSTMENT');

-- CreateEnum
CREATE TYPE "SmsTopUpStatus" AS ENUM ('PENDING', 'PAID', 'VOID');

-- CreateTable
CREATE TABLE "SmsBalanceLot" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "source" "SmsLotSource" NOT NULL,
    "smsTotal" INTEGER NOT NULL,
    "smsRemaining" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "topUpId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SmsBalanceLot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SmsBalanceLedger" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "lotId" TEXT,
    "kind" "SmsLedgerKind" NOT NULL,
    "delta" INTEGER NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "reference" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SmsBalanceLedger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SmsTopUp" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "amountBDT" DECIMAL(12,2) NOT NULL,
    "smsGranted" INTEGER NOT NULL,
    "rateSnapshot" JSONB NOT NULL,
    "status" "SmsTopUpStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paidAt" TIMESTAMP(3),

    CONSTRAINT "SmsTopUp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TenantSmsAccount" (
    "tenantId" TEXT NOT NULL,
    "balanceCached" INTEGER NOT NULL DEFAULT 0,
    "freeGrantClaimed" BOOLEAN NOT NULL DEFAULT false,
    "lowBalanceNotifiedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantSmsAccount_pkey" PRIMARY KEY ("tenantId")
);

-- CreateIndex
CREATE INDEX "SmsBalanceLot_tenantId_expiresAt_idx" ON "SmsBalanceLot"("tenantId", "expiresAt");

-- CreateIndex
CREATE INDEX "SmsBalanceLot_expiresAt_idx" ON "SmsBalanceLot"("expiresAt");

-- CreateIndex
CREATE INDEX "SmsBalanceLot_tenantId_createdAt_idx" ON "SmsBalanceLot"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "SmsBalanceLedger_tenantId_createdAt_idx" ON "SmsBalanceLedger"("tenantId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SmsTopUp_invoiceId_key" ON "SmsTopUp"("invoiceId");

-- CreateIndex
CREATE INDEX "SmsTopUp_tenantId_status_idx" ON "SmsTopUp"("tenantId", "status");

-- AddForeignKey
ALTER TABLE "SmsBalanceLot" ADD CONSTRAINT "SmsBalanceLot_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmsBalanceLot" ADD CONSTRAINT "SmsBalanceLot_topUpId_fkey" FOREIGN KEY ("topUpId") REFERENCES "SmsTopUp"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmsBalanceLedger" ADD CONSTRAINT "SmsBalanceLedger_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmsBalanceLedger" ADD CONSTRAINT "SmsBalanceLedger_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "SmsBalanceLot"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmsTopUp" ADD CONSTRAINT "SmsTopUp_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmsTopUp" ADD CONSTRAINT "SmsTopUp_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TenantSmsAccount" ADD CONSTRAINT "TenantSmsAccount_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
