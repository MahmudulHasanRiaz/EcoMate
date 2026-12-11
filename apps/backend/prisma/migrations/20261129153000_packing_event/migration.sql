-- Packing v1: PackingEvent audit trail (server-side scan state + holder identity).
-- Additive only. Mirrors the 0002 RLS pattern verbatim for the new table:
-- tenant_id default from app.tenant_id, FORCE RLS, tenant_isolation policy,
-- tenant_id_guard trigger on the existing enforce_tenant_id() function.

-- CreateEnum
CREATE TYPE "PackingEventType" AS ENUM ('OPENED', 'SCAN_VERIFIED', 'PACKED', 'HELD', 'LOCK_RELEASED');

-- CreateTable
CREATE TABLE "PackingEvent" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "packerId" TEXT NOT NULL,
    "type" "PackingEventType" NOT NULL,
    "itemId" TEXT,
    "sku" TEXT,
    "reason" TEXT,
    "notes" TEXT,
    "verificationMode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PackingEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PackingEvent_tenant_id_orderId_createdAt_idx" ON "PackingEvent"("tenant_id", "orderId", "createdAt");

-- CreateIndex
CREATE INDEX "PackingEvent_tenant_id_packerId_createdAt_idx" ON "PackingEvent"("tenant_id", "packerId", "createdAt");

-- AddForeignKey
ALTER TABLE "PackingEvent" ADD CONSTRAINT "PackingEvent_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PackingEvent" ADD CONSTRAINT "PackingEvent_packerId_fkey" FOREIGN KEY ("packerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- PackingEvent -> PackingEvent (0002 RLS pattern)
ALTER TABLE "PackingEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PackingEvent" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "PackingEvent";
CREATE POLICY tenant_isolation ON "PackingEvent"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "PackingEvent";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "PackingEvent"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();

-- The app role reads/writes this table like every other tenant table.
-- (0002's default privileges cover tables created by the migrator; this
-- grant makes the migration self-contained for deployments whose
-- migrator role differs.)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ecomate_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON "PackingEvent" TO ecomate_app';
  END IF;
END $$;
