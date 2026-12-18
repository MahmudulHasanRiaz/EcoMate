-- Golden harness schema, packet-2 batches: Brand/Product, Warehouse/
-- BinLocation, Attribute/AttributeValue, Employee + relation tables
-- (Department, Designation, AccessPreset, EmployeeBankAccount,
-- SalaryStructure, "User" profile for employee search).
-- Sources (checked 2026-12-17):
--   prisma/schema.prisma models Brand, Product (brandId only — minimal
--   cols the brands repository count touches), Warehouse, BinLocation,
--   Attribute, AttributeValue, Employee, Department, Designation,
--   AccessPreset, EmployeeBankAccount, SalaryStructure, UserProfile
--   (@@map("User"); only cols the employees search touches)
--   prisma/migrations/0002_rls_and_tenant_guards/migration.sql
--     (enforce_tenant_id(), ENABLE+FORCE RLS, tenant_isolation policy,
--      tenant_id_guard trigger, ecomate_app role posture)
-- Column types/defaults/uniques mirror the Prisma models; FKs mirror
-- the relations the repositories join/count/include. Zone/Rack/Shelf
-- tables are omitted (BinLocation zoneId/rackId/shelfId stay plain
-- nullable TEXT, exactly as the repository selects them).
-- Run as the table owner (ecomate_owner, NOSUPERUSER NOBYPASSRLS).
-- ecomate_app must already exist (created by embedded-pg.ts).
-- Separate file from schema.sql (Department pilot) so neither spec
-- can break the other; both boot their own disposable database.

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

CREATE TYPE "WarehouseType" AS ENUM ('main', 'showroom', 'storage');
CREATE TYPE "EmploymentType" AS ENUM ('full_time', 'part_time', 'contract', 'internship');
CREATE TYPE "EmployeeStatus" AS ENUM ('active', 'inactive', 'terminated', 'resigned', 'on_leave', 'suspended');
CREATE TYPE "EmployeeGender" AS ENUM ('MALE', 'FEMALE', 'OTHER');
CREATE TYPE "AttendanceMethod" AS ENUM ('APP', 'MACHINE', 'NONE');
CREATE TYPE "BankAccountType" AS ENUM ('SAVINGS', 'CURRENT', 'OTHERS');
CREATE TYPE "BankVerificationStatus" AS ENUM ('PENDING', 'VERIFIED', 'REJECTED');

-- tenant_id on every table: UUID NOT NULL with the GUC default, as in
-- the baseline migration (guard trigger below also stamps it).
CREATE TABLE "Brand" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "logo" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Brand_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Brand_tenant_id_slug_key" ON "Brand"("tenant_id", "slug");
CREATE INDEX "Brand_tenant_id_idx" ON "Brand"("tenant_id");

-- Minimal Product: only the cols the brands _count subquery touches.
CREATE TABLE "Product" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "brandId" TEXT,
    CONSTRAINT "Product_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Product_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "Brand"("id") ON DELETE SET NULL
);
CREATE INDEX "Product_tenant_id_brandId_idx" ON "Product"("tenant_id", "brandId");

CREATE TABLE "Warehouse" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "type" "WarehouseType" NOT NULL DEFAULT 'main',
    "address" TEXT,
    "city" TEXT,
    "country" TEXT NOT NULL DEFAULT 'Bangladesh',
    "phone" TEXT,
    "email" TEXT,
    "logoUrl" TEXT,
    "hours" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Warehouse_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Warehouse_tenant_id_slug_key" ON "Warehouse"("tenant_id", "slug");
CREATE INDEX "Warehouse_tenant_id_isActive_idx" ON "Warehouse"("tenant_id", "isActive");

CREATE TABLE "BinLocation" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "warehouseId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "zoneId" TEXT,
    "rackId" TEXT,
    "shelfId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BinLocation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BinLocation_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse"("id")
);
CREATE UNIQUE INDEX "BinLocation_warehouseId_code_key" ON "BinLocation"("warehouseId", "code");
CREATE INDEX "BinLocation_tenant_id_warehouseId_idx" ON "BinLocation"("tenant_id", "warehouseId");

CREATE TABLE "Attribute" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "swatchFit" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Attribute_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Attribute_tenant_id_name_key" ON "Attribute"("tenant_id", "name");
CREATE INDEX "Attribute_tenant_id_idx" ON "Attribute"("tenant_id");

CREATE TABLE "AttributeValue" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "hexCode" TEXT,
    "image" TEXT,
    "attributeId" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "AttributeValue_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AttributeValue_attributeId_fkey" FOREIGN KEY ("attributeId") REFERENCES "Attribute"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX "AttributeValue_tenant_id_attributeId_value_key" ON "AttributeValue"("tenant_id", "attributeId", "value");
CREATE INDEX "AttributeValue_tenant_id_idx" ON "AttributeValue"("tenant_id");

CREATE TABLE "Department" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Department_tenant_id_name_key" ON "Department"("tenant_id", "name");
CREATE UNIQUE INDEX "Department_tenant_id_slug_key" ON "Department"("tenant_id", "slug");
CREATE INDEX "Department_tenant_id_idx" ON "Department"("tenant_id");

CREATE TABLE "Designation" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "level" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Designation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Designation_tenant_id_name_key" ON "Designation"("tenant_id", "name");
CREATE UNIQUE INDEX "Designation_tenant_id_slug_key" ON "Designation"("tenant_id", "slug");
CREATE INDEX "Designation_tenant_id_idx" ON "Designation"("tenant_id");

CREATE TABLE "AccessPreset" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "permissions" TEXT[] NOT NULL,
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AccessPreset_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AccessPreset_tenant_id_name_key" ON "AccessPreset"("tenant_id", "name");
CREATE INDEX "AccessPreset_tenant_id_idx" ON "AccessPreset"("tenant_id");

CREATE TABLE "Employee" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "betterAuthUserId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "departmentId" TEXT,
    "designationId" TEXT,
    "accessPresetId" TEXT,
    "reportingToId" TEXT,
    "employmentType" "EmploymentType" NOT NULL DEFAULT 'full_time',
    "status" "EmployeeStatus" NOT NULL DEFAULT 'active',
    "joiningDate" TIMESTAMP(3) NOT NULL,
    "exitDate" TIMESTAMP(3),
    "salary" DECIMAL(10,2),
    "bankAccountNo" TEXT,
    "bankName" TEXT,
    "profilePictureUrl" TEXT,
    "notes" TEXT,
    "dateOfBirth" TIMESTAMP(3),
    "gender" "EmployeeGender",
    "nationality" TEXT,
    "nidNumber" TEXT,
    "presentAddress" TEXT,
    "permanentAddress" TEXT,
    "emergencyContactName" TEXT,
    "emergencyContactPhone" TEXT,
    "emergencyContactRelation" TEXT,
    "confirmationDate" TIMESTAMP(3),
    "exitReason" TEXT,
    "attendanceMethod" "AttendanceMethod" NOT NULL DEFAULT 'APP',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Employee_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Employee_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE SET NULL,
    CONSTRAINT "Employee_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "Designation"("id") ON DELETE SET NULL,
    CONSTRAINT "Employee_accessPresetId_fkey" FOREIGN KEY ("accessPresetId") REFERENCES "AccessPreset"("id") ON DELETE SET NULL,
    CONSTRAINT "Employee_reportingToId_fkey" FOREIGN KEY ("reportingToId") REFERENCES "Employee"("id") ON DELETE SET NULL
);
CREATE UNIQUE INDEX "Employee_tenant_id_employeeId_key" ON "Employee"("tenant_id", "employeeId");
CREATE UNIQUE INDEX "Employee_tenant_id_betterAuthUserId_key" ON "Employee"("tenant_id", "betterAuthUserId");
CREATE INDEX "Employee_tenant_id_status_createdAt_idx" ON "Employee"("tenant_id", "status", "createdAt");

CREATE TABLE "EmployeeBankAccount" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "bankName" TEXT NOT NULL,
    "branchName" TEXT,
    "accountName" TEXT NOT NULL,
    "accountNumber" TEXT NOT NULL,
    "accountType" "BankAccountType",
    "routingNumber" TEXT,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "verificationStatus" "BankVerificationStatus" NOT NULL DEFAULT 'PENDING',
    "notes" TEXT,
    "verificationNote" TEXT,
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "EmployeeBankAccount_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EmployeeBankAccount_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE
);
CREATE INDEX "EmployeeBankAccount_tenant_id_employeeId_idx" ON "EmployeeBankAccount"("tenant_id", "employeeId");

CREATE TABLE "SalaryStructure" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "basicSalary" DECIMAL(10,2) NOT NULL,
    "houseAllowance" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "medicalAllowance" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "transportAllowance" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "otherAllowance" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "taxDeduction" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "insuranceDeduction" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "otherDeduction" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "totalEarnings" DECIMAL(10,2) NOT NULL,
    "totalDeductions" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "netSalary" DECIMAL(10,2) NOT NULL,
    "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "effectiveTo" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SalaryStructure_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SalaryStructure_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id")
);
CREATE INDEX "SalaryStructure_tenant_id_employeeId_idx" ON "SalaryStructure"("tenant_id", "employeeId");

-- UserProfile (@@map("User")): only cols the employees search reads.
CREATE TABLE "User" (
    "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
    "id" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "betterAuthUserId" TEXT,
    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "User_tenant_id_email_key" ON "User"("tenant_id", "email");
CREATE UNIQUE INDEX "User_tenant_id_betterAuthUserId_key" ON "User"("tenant_id", "betterAuthUserId");

-- ENABLE+FORCE RLS + tenant_isolation policy + guard trigger + runtime
-- grants on every packet-2 table, identical posture to schema.sql.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Brand', 'Product', 'Warehouse', 'BinLocation', 'Attribute',
    'AttributeValue', 'Department', 'Designation', 'AccessPreset',
    'Employee', 'EmployeeBankAccount', 'SalaryStructure', 'User'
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
