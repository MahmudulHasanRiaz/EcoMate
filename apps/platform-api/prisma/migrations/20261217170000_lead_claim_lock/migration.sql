-- Lead claim lock (D5, Boss approved 2026-12-17): whoever is working
-- a lead, another operator cannot work on it at all. DB-backed claim
-- on the Lead row (90s window, heartbeat-extended, expiry is the
-- truth) + LeadClaimRequest for the in-console Notify. Additive only:
-- existing leads start unclaimed, exactly today's behaviour.
-- Idempotent guards throughout (redeploy-safe / self-healing).

ALTER TABLE "Lead"
  ADD COLUMN IF NOT EXISTS "claimedById" TEXT,
  ADD COLUMN IF NOT EXISTS "claimedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "claimExpiresAt" TIMESTAMP(3);

DO $$
BEGIN
  ALTER TABLE "Lead"
    ADD CONSTRAINT "Lead_claimedById_fkey"
    FOREIGN KEY ("claimedById") REFERENCES "PlatformUser"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "Lead_claimedById_idx" ON "Lead"("claimedById");
CREATE INDEX IF NOT EXISTS "Lead_claimExpiresAt_idx" ON "Lead"("claimExpiresAt");

CREATE TABLE IF NOT EXISTS "LeadClaimRequest" (
  "id" TEXT NOT NULL,
  "leadId" TEXT NOT NULL,
  "requestedById" TEXT NOT NULL,
  "holderId" TEXT,
  "acknowledgedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LeadClaimRequest_pkey" PRIMARY KEY ("id")
);

DO $$
BEGIN
  ALTER TABLE "LeadClaimRequest"
    ADD CONSTRAINT "LeadClaimRequest_leadId_fkey"
    FOREIGN KEY ("leadId") REFERENCES "Lead"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "LeadClaimRequest"
    ADD CONSTRAINT "LeadClaimRequest_requestedById_fkey"
    FOREIGN KEY ("requestedById") REFERENCES "PlatformUser"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "LeadClaimRequest"
    ADD CONSTRAINT "LeadClaimRequest_holderId_fkey"
    FOREIGN KEY ("holderId") REFERENCES "PlatformUser"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "LeadClaimRequest_leadId_acknowledgedAt_createdAt_idx"
  ON "LeadClaimRequest"("leadId", "acknowledgedAt", "createdAt");
CREATE INDEX IF NOT EXISTS "LeadClaimRequest_holderId_acknowledgedAt_idx"
  ON "LeadClaimRequest"("holderId", "acknowledgedAt");
