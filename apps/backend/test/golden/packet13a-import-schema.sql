-- Packet13-A import preload reads golden schema ('import.reads').
-- Category/Tag/Brand/Attribute/AttributeValue full scalar columns
-- from prisma/schema.prisma; Media/Product/ProductVariant/User
-- truncated to the columns the preload closures select (packet9/11
-- precedent). FK constraints omitted so corrupt cross-tenant
-- references can exist. No Decimal column is selected by this
-- closure (product/variant prices stay on the Prisma write path).
DO $$ BEGIN CREATE TYPE "AvailabilityMode" AS ENUM ('ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK','MANAGED_STOCK','INVENTORY_CONTROLLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE "Category" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "slug" TEXT, "parentId" TEXT,
  "image" TEXT, "sortOrder" INTEGER, "showInMenu" BOOLEAN,
  "menuSortOrder" INTEGER, "isActive" BOOLEAN,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  "sizeChartId" TEXT,
  CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Tag" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "slug" TEXT,
  "productCount" INTEGER,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Tag_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Brand" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "slug" TEXT, "logo" TEXT,
  "isActive" BOOLEAN,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Brand_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Attribute" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "swatchFit" TEXT,
  "createdAt" TIMESTAMP(3),
  CONSTRAINT "Attribute_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AttributeValue" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "value" TEXT, "hexCode" TEXT, "image" TEXT,
  "attributeId" TEXT, "sortOrder" INTEGER,
  CONSTRAINT "AttributeValue_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Media" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "sourceUrl" TEXT, "url" TEXT,
  CONSTRAINT "Media_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Product" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "slug" TEXT, "sku" TEXT,
  "availabilityMode" "AvailabilityMode",
  CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "ProductVariant" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "productId" TEXT, "sku" TEXT,
  CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "User" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "phoneNumber" TEXT, "betterAuthUserId" TEXT,
  CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$ DECLARE ctx text; BEGIN ctx := NULLIF(current_setting('app.tenant_id', true), ''); IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF; NEW.tenant_id := ctx::uuid; RETURN NEW; END; $$ LANGUAGE plpgsql;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['Category','Tag','Brand','Attribute','AttributeValue','Media','Product','ProductVariant','User'] LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t); EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t); EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t); EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t); END LOOP; END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
