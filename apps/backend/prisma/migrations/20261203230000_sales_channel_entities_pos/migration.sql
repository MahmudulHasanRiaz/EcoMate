-- Sales Channels redesign: messaging/phone entities, POS showroom staff
-- multi-role, terminals, logos. Additive only; RLS pattern mirrors 0002.
ALTER TABLE "Warehouse" ADD COLUMN "logoUrl" TEXT;
ALTER TABLE "Warehouse" ADD COLUMN "hours" TEXT;
ALTER TABLE "Store" ADD COLUMN "logoUrl" TEXT;

CREATE TABLE "SalesChannelEntity" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL, "channel" TEXT NOT NULL, "platform" TEXT,
    "name" TEXT NOT NULL, "username" TEXT, "link" TEXT, "phone" TEXT,
    "address" TEXT, "note" TEXT, "logoUrl" TEXT, "icon" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true, "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SalesChannelEntity_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SalesChannelEntity_tenant_id_channel_isActive_sortOrder_idx" ON "SalesChannelEntity"("tenant_id", "channel", "isActive", "sortOrder");

CREATE TABLE "PosShowroomStaff" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL, "showroomId" TEXT NOT NULL, "userId" TEXT NOT NULL,
    "roles" TEXT[] NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PosShowroomStaff_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PosShowroomStaff_showroomId_userId_key" ON "PosShowroomStaff"("showroomId", "userId");
CREATE INDEX "PosShowroomStaff_tenant_id_showroomId_idx" ON "PosShowroomStaff"("tenant_id", "showroomId");
CREATE INDEX "PosShowroomStaff_tenant_id_userId_idx" ON "PosShowroomStaff"("tenant_id", "userId");
ALTER TABLE "PosShowroomStaff" ADD CONSTRAINT "PosShowroomStaff_showroomId_fkey" FOREIGN KEY ("showroomId") REFERENCES "Warehouse"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PosShowroomStaff" ADD CONSTRAINT "PosShowroomStaff_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "PosTerminal" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL, "showroomId" TEXT NOT NULL, "name" TEXT NOT NULL,
    "device" TEXT, "printer" TEXT, "cashDrawer" TEXT, "barcodeScanner" TEXT,
    "cardMachine" TEXT, "offlineSelling" BOOLEAN NOT NULL DEFAULT true,
    "shift" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PosTerminal_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PosTerminal_tenant_id_showroomId_isActive_idx" ON "PosTerminal"("tenant_id", "showroomId", "isActive");
ALTER TABLE "PosTerminal" ADD CONSTRAINT "PosTerminal_showroomId_fkey" FOREIGN KEY ("showroomId") REFERENCES "Warehouse"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['SalesChannelEntity','PosShowroomStaff','PosTerminal'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('DROP TRIGGER IF EXISTS tenant_id_guard ON %I', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ecomate_app') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
    END IF;
  END LOOP;
END $$;
