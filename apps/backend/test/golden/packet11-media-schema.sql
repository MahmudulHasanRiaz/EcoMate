-- Packet11-D media reads expansion golden schema.
-- Media/MediaAttachment full scalar columns from prisma/schema.prisma;
-- MediaFolder full; Product/Combo/Category/ProductVariant truncated to
-- the columns getAttachments reads (packet9 precedent). FK constraints
-- omitted so corrupt cross-tenant references can exist. No Decimal
-- column is read by this closure (size INTEGER; product price columns
-- are not selected) — Decimal exactness for products stays proven by
-- packet9-products golden.
DO $$ BEGIN CREATE TYPE "MediaProcessingStatus" AS ENUM ('UPLOADED','PROCESSING','READY','FAILED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE "Media" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "filename" TEXT, "url" TEXT, "mimeType" TEXT,
  "size" INTEGER, "hash" TEXT, "alt" TEXT, "width" INTEGER, "height" INTEGER,
  "sourceUrl" TEXT, "uploadedBy" TEXT,
  "processingStatus" "MediaProcessingStatus" DEFAULT 'UPLOADED',
  "processingError" TEXT, "derivativeManifest" JSONB, "blurUrl" TEXT,
  "folder" TEXT DEFAULT '',
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Media_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "MediaAttachment" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "mediaId" TEXT, "entityType" TEXT, "entityId" TEXT,
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "MediaAttachment_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "MediaFolder" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "path" TEXT,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "MediaFolder_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Product" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "slug" TEXT,
  CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Combo" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT,
  CONSTRAINT "Combo_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Category" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT,
  CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ProductVariant" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "productId" TEXT, "sku" TEXT,
  CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("id")
);
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$ DECLARE ctx text; BEGIN ctx := NULLIF(current_setting('app.tenant_id', true), ''); IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF; NEW.tenant_id := ctx::uuid; RETURN NEW; END; $$ LANGUAGE plpgsql;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['Media','MediaAttachment','MediaFolder','Product','Combo','Category','ProductVariant'] LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t); EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t); EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t); EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t); END LOOP; END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
