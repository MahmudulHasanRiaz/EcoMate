-- Golden harness schema, packet-3 batches: Supplier/Purchase/
-- SupplierPayment/SupplierPaymentInvoice, ShippingOption/
-- ShippingZoneGroup, CmsPage, Tag/ProductTag/Product.
-- Sources (checked 2026-12-17):
--   prisma/schema.prisma models Supplier, Purchase (supplierId only —
--   minimal cols the suppliers repository _count touches),
--   SupplierPayment, SupplierPaymentInvoice, ShippingOption,
--   ShippingZoneGroup, CmsPage, Tag, ProductTag, Product (isActive +
--   status only — the cols the tags facet EXISTS touches)
--   prisma/migrations/0002_rls_and_tenant_guards/migration.sql
--     (enforce_tenant_id(), ENABLE+FORCE RLS, tenant_isolation policy,
--      tenant_id_guard trigger, ecomate_app role posture)
-- Column types/defaults/uniques mirror the Prisma models; FKs mirror
-- the relations the repositories count/include/EXISTS over. Account /
-- journal tables are omitted (SupplierPayment accountId/journalEntryId/
-- reversalJournalEntryId stay plain nullable TEXT, exactly as the
-- repository selects them).
-- Run as the table owner (ecomate_owner, NOSUPERUSER NOBYPASSRLS).
-- ecomate_app must already exist (created by embedded-pg.ts).
-- Separate file from schema.sql / packet2-schema.sql so no spec can
-- break another; each boots its own disposable database.

CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE
  ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN
    RAISE EXCEPTION 'tenant context missing';
  END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- tenant_id on every table: UUID NOT NULL with the GUC default, as in
-- the baseline migration (guard trigger below also stamps it).
CREATE TABLE "Supplier" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "contactPerson" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "address" TEXT,
    "city" TEXT,
    "country" TEXT NOT NULL DEFAULT 'Bangladesh',
    "taxId" TEXT,
    "paymentTerms" TEXT,
    "notes" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "totalPurchases" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "totalPaid" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "balance" DECIMAL(14,2) NOT NULL DEFAULT 0,
    CONSTRAINT "Supplier_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Supplier_tenant_id_slug_key" ON "Supplier"("tenant_id", "slug");
CREATE INDEX "Supplier_tenant_id_isActive_idx" ON "Supplier"("tenant_id", "isActive");

-- Minimal Purchase: only the cols the suppliers _count subquery touches.
CREATE TABLE "Purchase" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    CONSTRAINT "Purchase_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Purchase_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id")
);
CREATE INDEX "Purchase_tenant_id_supplierId_idx" ON "Purchase"("tenant_id", "supplierId");

CREATE TABLE "SupplierPayment" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paymentMethod" TEXT,
    "accountId" TEXT,
    "reference" TEXT,
    "notes" TEXT,
    "journalEntryId" TEXT,
    "reversalJournalEntryId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SupplierPayment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SupplierPayment_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id")
);
CREATE UNIQUE INDEX "SupplierPayment_journalEntryId_key" ON "SupplierPayment"("journalEntryId");
CREATE UNIQUE INDEX "SupplierPayment_reversalJournalEntryId_key" ON "SupplierPayment"("reversalJournalEntryId");
CREATE INDEX "SupplierPayment_tenant_id_supplierId_idx" ON "SupplierPayment"("tenant_id", "supplierId");
CREATE INDEX "SupplierPayment_tenant_id_accountId_idx" ON "SupplierPayment"("tenant_id", "accountId");

CREATE TABLE "SupplierPaymentInvoice" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "invoiceNo" TEXT NOT NULL,
    CONSTRAINT "SupplierPaymentInvoice_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SupplierPaymentInvoice_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "SupplierPayment"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX "SupplierPaymentInvoice_tenant_id_invoiceNo_key" ON "SupplierPaymentInvoice"("tenant_id", "invoiceNo");
CREATE INDEX "SupplierPaymentInvoice_tenant_id_idx" ON "SupplierPaymentInvoice"("tenant_id");

CREATE TABLE "ShippingOption" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ShippingOption_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ShippingOption_tenant_id_idx" ON "ShippingOption"("tenant_id");

CREATE TABLE "ShippingZoneGroup" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "label" TEXT,
    "type" TEXT NOT NULL,
    "amount" DECIMAL(10,2),
    "districts" JSONB NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ShippingZoneGroup_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ShippingZoneGroup_tenant_id_idx" ON "ShippingZoneGroup"("tenant_id");

CREATE TABLE "CmsPage" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "showInFooter" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "type" TEXT NOT NULL DEFAULT 'content',
    "templateKey" TEXT,
    "config" JSONB,
    "metaDescription" TEXT,
    "ogImage" TEXT,
    "effectiveDate" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CmsPage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CmsPage_tenant_id_slug_key" ON "CmsPage"("tenant_id", "slug");
CREATE UNIQUE INDEX "CmsPage_tenant_id_templateKey_key" ON "CmsPage"("tenant_id", "templateKey");
CREATE INDEX "CmsPage_tenant_id_isActive_showInFooter_idx" ON "CmsPage"("tenant_id", "isActive", "showInFooter");
CREATE INDEX "CmsPage_tenant_id_type_idx" ON "CmsPage"("tenant_id", "type");

CREATE TABLE "Tag" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "productCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Tag_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Tag_tenant_id_name_key" ON "Tag"("tenant_id", "name");
CREATE UNIQUE INDEX "Tag_tenant_id_slug_key" ON "Tag"("tenant_id", "slug");
CREATE INDEX "Tag_tenant_id_idx" ON "Tag"("tenant_id");

-- Minimal Product: only the cols the tags facet EXISTS touches.
CREATE TABLE "Product" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'active',
    CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ProductTag" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "productId" TEXT NOT NULL,
    "tagId" TEXT NOT NULL,
    CONSTRAINT "ProductTag_pkey" PRIMARY KEY ("productId", "tagId"),
    CONSTRAINT "ProductTag_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE,
    CONSTRAINT "ProductTag_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "Tag"("id") ON DELETE CASCADE
);
CREATE INDEX "ProductTag_tenant_id_idx" ON "ProductTag"("tenant_id");

-- ENABLE+FORCE RLS + tenant_isolation policy + guard trigger + runtime
-- grants on every packet-3 table, identical posture to packet2-schema.sql.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Supplier', 'Purchase', 'SupplierPayment', 'SupplierPaymentInvoice',
    'ShippingOption', 'ShippingZoneGroup', 'CmsPage', 'Tag', 'Product',
    'ProductTag'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('DROP TRIGGER IF EXISTS tenant_id_guard ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA public TO ecomate_app;
