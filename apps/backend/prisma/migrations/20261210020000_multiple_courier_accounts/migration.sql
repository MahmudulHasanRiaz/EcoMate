-- Multiple Courier Accounts (Boss, 2026-12-09): generalise the Steadfast-only
-- CourierCredentialSet to every courier (account name = label, enabled, mode,
-- credentialsEnc = encrypted JSON of all credential fields), add per-channel
-- account assignments, tag Dispatch with the Store/Shop ID actually used
-- (credentialSetId already tags the booking account — settlement is per
-- account), and key OAuth tokens per account.
--
-- No backfill: legacy CourierCredentials rows hold PLAINTEXT secrets and must
-- never be copied into an *Enc column. The resolver falls back to the legacy
-- single row while a courier has no accounts, so existing tenants keep
-- dispatching unchanged; creating the first account makes it the default.

ALTER TABLE "CourierCredentialSet" ADD COLUMN "enabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "CourierCredentialSet" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'production';
ALTER TABLE "CourierCredentialSet" ADD COLUMN "credentialsEnc" TEXT;
CREATE INDEX "CourierCredentialSet_tenant_id_courier_isDefault_idx"
    ON "CourierCredentialSet"("tenant_id", "courier", "isDefault");

CREATE TABLE "CourierChannelAssignment" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "courier" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "channelKind" TEXT NOT NULL,
    "channelRefId" TEXT NOT NULL,
    "channelName" TEXT,
    "separateStoreShopId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CourierChannelAssignment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CourierChannelAssignment_channelKind_check" CHECK (
        "channelKind" IN ('website', 'showroom', 'call_center', 'messaging')
    )
);

-- One channel -> one account per courier (re-assigning replaces the row).
CREATE UNIQUE INDEX "CourierChannelAssignment_tenant_id_courier_channelKind_channelRefId_key"
    ON "CourierChannelAssignment"("tenant_id", "courier", "channelKind", "channelRefId");
CREATE INDEX "CourierChannelAssignment_tenant_id_courier_idx"
    ON "CourierChannelAssignment"("tenant_id", "courier");
CREATE INDEX "CourierChannelAssignment_tenant_id_accountId_idx"
    ON "CourierChannelAssignment"("tenant_id", "accountId");

ALTER TABLE "CourierChannelAssignment"
    ADD CONSTRAINT "CourierChannelAssignment_accountId_fkey"
    FOREIGN KEY ("accountId") REFERENCES "CourierCredentialSet"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- Tenant isolation (0002_rls_and_tenant_guards template).
ALTER TABLE "CourierChannelAssignment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CourierChannelAssignment" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "CourierChannelAssignment";
CREATE POLICY tenant_isolation ON "CourierChannelAssignment"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "CourierChannelAssignment";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "CourierChannelAssignment"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();

ALTER TABLE "Dispatch" ADD COLUMN "courierStoreShopId" TEXT;

-- Per-account OAuth tokens: '' = legacy single row, else the account id.
ALTER TABLE "CourierAuthToken" ADD COLUMN "accountId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "CourierAuthToken" DROP CONSTRAINT "CourierAuthToken_pkey";
ALTER TABLE "CourierAuthToken" ADD CONSTRAINT "CourierAuthToken_pkey"
    PRIMARY KEY ("tenant_id", "courier", "accountId");
