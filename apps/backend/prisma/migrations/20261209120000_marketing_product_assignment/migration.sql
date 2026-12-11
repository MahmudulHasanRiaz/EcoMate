-- Marketing product assignment at campaign / ad-set / ad level
-- (Boss 2026-12-09). Exactly one entity FK is set, matching `level`.
CREATE TABLE "MarketingProductAssignment" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "campaignId" TEXT,
    "adSetId" TEXT,
    "adId" TEXT,
    "productId" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "confidence" DECIMAL(4,3),
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MarketingProductAssignment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MarketingProductAssignment_level_check" CHECK (
        ("level" = 'campaign' AND "campaignId" IS NOT NULL AND "adSetId" IS NULL AND "adId" IS NULL)
        OR ("level" = 'adset' AND "adSetId" IS NOT NULL AND "campaignId" IS NULL AND "adId" IS NULL)
        OR ("level" = 'ad' AND "adId" IS NOT NULL AND "campaignId" IS NULL AND "adSetId" IS NULL)
    )
);

CREATE UNIQUE INDEX "MarketingProductAssignment_tenant_id_campaignId_productId_key"
    ON "MarketingProductAssignment"("tenant_id", "campaignId", "productId");
CREATE UNIQUE INDEX "MarketingProductAssignment_tenant_id_adSetId_productId_key"
    ON "MarketingProductAssignment"("tenant_id", "adSetId", "productId");
CREATE UNIQUE INDEX "MarketingProductAssignment_tenant_id_adId_productId_key"
    ON "MarketingProductAssignment"("tenant_id", "adId", "productId");
CREATE INDEX "MarketingProductAssignment_tenant_id_productId_idx"
    ON "MarketingProductAssignment"("tenant_id", "productId");
CREATE INDEX "MarketingProductAssignment_tenant_id_level_idx"
    ON "MarketingProductAssignment"("tenant_id", "level");

ALTER TABLE "MarketingProductAssignment"
    ADD CONSTRAINT "MarketingProductAssignment_campaignId_fkey"
    FOREIGN KEY ("campaignId") REFERENCES "MarketingCampaign"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MarketingProductAssignment"
    ADD CONSTRAINT "MarketingProductAssignment_adSetId_fkey"
    FOREIGN KEY ("adSetId") REFERENCES "MarketingAdSet"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MarketingProductAssignment"
    ADD CONSTRAINT "MarketingProductAssignment_adId_fkey"
    FOREIGN KEY ("adId") REFERENCES "MarketingAd"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- Tenant isolation (0002_rls_and_tenant_guards template).
ALTER TABLE "MarketingProductAssignment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MarketingProductAssignment" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "MarketingProductAssignment";
CREATE POLICY tenant_isolation ON "MarketingProductAssignment"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "MarketingProductAssignment";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "MarketingProductAssignment"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
