-- packet16c golden schema: BackupJob / User(UserProfile) / UserSettings / Order
-- scalar columns faithful to prisma/schema.prisma (types/enum/@map/@@map);
-- FKs omitted (packet10 precedent), non-id columns nullable, defaults dropped.
-- emailVerified exists only to prove the users read never selects it.
-- FORCE RLS + tenant_isolation + guard trigger on every table.
DO $$ BEGIN CREATE TYPE "UserStatus" AS ENUM ('active','inactive','invited','suspended'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE "BackupJob" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "type" TEXT,
  "scope" TEXT,
  "status" TEXT,
  "fileKey" TEXT,
  "fileSize" BIGINT,
  "checksum" TEXT,
  "dbDumpSize" BIGINT,
  "filesSize" BIGINT,
  "locked" BOOLEAN,
  "errorMessage" TEXT,
  "progress" INTEGER,
  "stage" TEXT,
  "manifest" JSONB,
  "createdBy" TEXT,
  "expiresAt" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "BackupJob_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "User" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "firstName" TEXT,
  "lastName" TEXT,
  "username" TEXT,
  "email" TEXT,
  "phoneNumber" TEXT,
  "emailVerified" BOOLEAN,
  "betterAuthUserId" TEXT,
  "status" "UserStatus",
  "moduleAccess" TEXT[],
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "User_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "UserSettings" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "userId" TEXT,
  "theme" TEXT,
  "font" TEXT,
  "username" TEXT,
  "email" TEXT,
  "bio" TEXT,
  "urls" TEXT,
  "accountName" TEXT,
  "accountDob" TEXT,
  "accountLanguage" TEXT,
  "notificationType" TEXT,
  "notificationMobile" BOOLEAN,
  "notificationCommunicationEmail" BOOLEAN,
  "notificationSocialEmail" BOOLEAN,
  "notificationMarketingEmail" BOOLEAN,
  "notificationSecurityEmail" BOOLEAN,
  "displayItems" TEXT,
  "autoVariantSelect" BOOLEAN,
  "createdAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3),
  CONSTRAINT "UserSettings_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Order" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3),
  "trashedAt" TIMESTAMP(3),
  CONSTRAINT "Order_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$ DECLARE ctx text; BEGIN ctx := NULLIF(current_setting('app.tenant_id', true), ''); IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF; NEW.tenant_id := ctx::uuid; RETURN NEW; END; $$ LANGUAGE plpgsql;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['BackupJob','User','UserSettings','Order'] LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t); EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t); EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t); EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t); END LOOP; END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
