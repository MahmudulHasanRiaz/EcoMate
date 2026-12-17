-- Golden harness schema: "Department" exactly as in production DDL.
-- Sources (checked 2026-12-17):
--   prisma/schema.prisma model Department (line ~3296)
--   prisma/migrations/0001_saas_baseline/migration.sql (CREATE TABLE + indexes)
--   prisma/migrations/0002_rls_and_tenant_guards/migration.sql
--     (enforce_tenant_id(), ENABLE+FORCE RLS, tenant_isolation policy,
--      tenant_id_guard trigger, ecomate_app role posture)
-- Run as the table owner (ecomate_owner, NOSUPERUSER NOBYPASSRLS).
-- ecomate_app must already exist (created by embedded-pg.ts) for the GRANTs.
-- SQL-first (PLAN-v3 §1.5.9): this .sql is the truth NestJS and a future
-- Rust/SQLx service share; no ORM generates or owns it.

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

CREATE INDEX "Department_tenant_id_idx" ON "Department"("tenant_id");
CREATE UNIQUE INDEX "Department_tenant_id_name_key" ON "Department"("tenant_id", "name");
CREATE UNIQUE INDEX "Department_tenant_id_slug_key" ON "Department"("tenant_id", "slug");

ALTER TABLE "Department" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Department" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "Department";
CREATE POLICY tenant_isolation ON "Department"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
DROP TRIGGER IF EXISTS tenant_id_guard ON "Department";
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "Department"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();

-- Runtime role: minimum DML, no DDL, no ownership (PLAN-v3 §3.8).
GRANT USAGE ON SCHEMA public TO ecomate_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "Department" TO ecomate_app;
