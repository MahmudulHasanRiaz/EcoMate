-- Storage/SWU daily meters used by entitlements services; RLS mirrors 0002.
CREATE TABLE "StorageDailyGauge" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL, "date" DATE NOT NULL, "bytes" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "StorageDailyGauge_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StorageDailyGauge_tenant_id_date_key" ON "StorageDailyGauge"("tenant_id", "date");
CREATE INDEX "StorageDailyGauge_tenant_id_date_idx" ON "StorageDailyGauge"("tenant_id", "date");

CREATE TABLE "SwuDailyCounter" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL, "date" DATE NOT NULL,
    "renders" INTEGER NOT NULL DEFAULT 0, "missHeavy" INTEGER NOT NULL DEFAULT 0,
    "missMedium" INTEGER NOT NULL DEFAULT 0, "missLight" INTEGER NOT NULL DEFAULT 0,
    "apiCalls" INTEGER NOT NULL DEFAULT 0, "enumUnits" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SwuDailyCounter_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SwuDailyCounter_tenant_id_date_key" ON "SwuDailyCounter"("tenant_id", "date");
CREATE INDEX "SwuDailyCounter_tenant_id_date_idx" ON "SwuDailyCounter"("tenant_id", "date");

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['StorageDailyGauge','SwuDailyCounter'] LOOP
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
