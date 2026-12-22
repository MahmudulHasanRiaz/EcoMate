-- Wave 15 tenant additions: HR attendance, tasks, courier settlement.
-- Enum types where Rust casts ::text on read (Node Prisma enums), so
-- text-param binds into enum columns are genuinely tested.
CREATE TYPE "AttendanceMethod" AS ENUM ('APP','MACHINE','NONE');
CREATE TYPE "AttendanceMode" AS ENUM ('APP','MACHINE','BOTH');
CREATE TYPE "TaskStatus" AS ENUM ('backlog','todo','in progress','done','canceled');
CREATE TYPE "TaskLabel" AS ENUM ('bug','feature','documentation');
CREATE TYPE "TaskPriority" AS ENUM ('low','medium','high','critical');

ALTER TABLE "Order" ADD COLUMN "courierStatus" text;
ALTER TABLE "Order" ADD COLUMN "trashedAt" timestamp;
ALTER TABLE "Payment" ADD COLUMN "appliedCreditAmount" numeric NOT NULL DEFAULT 0;
ALTER TABLE "SystemSetting" ADD COLUMN id text;
ALTER TABLE "SystemSetting" ADD COLUMN "createdAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC');
ALTER TABLE "SystemSetting" ADD COLUMN "updatedAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC');

CREATE TABLE "Department" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, name text, PRIMARY KEY (tenant_id, id));
CREATE TABLE "Designation" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, name text, PRIMARY KEY (tenant_id, id));
CREATE TABLE "Employee" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, status text NOT NULL DEFAULT 'active',
  "attendanceMethod" "AttendanceMethod", "employeeId" text,
  "betterAuthUserId" text, "departmentId" text, "designationId" text,
  "profilePictureUrl" text, PRIMARY KEY (tenant_id, id));
CREATE TABLE "AttendanceSettings" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, mode "AttendanceMode", PRIMARY KEY (tenant_id, id));
CREATE TABLE "AttendanceDay" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "employeeId" text NOT NULL, date date NOT NULL,
  status text NOT NULL, "attendanceMethod" "AttendanceMethod", note text,
  "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL,
  PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, "employeeId", date));
CREATE TABLE "AttendanceSession" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "dayId" text NOT NULL, source text NOT NULL,
  "checkInAt" timestamp NOT NULL, "checkOutAt" timestamp,
  "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "AttendanceBreak" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "sessionId" text NOT NULL,
  "startedAt" timestamp NOT NULL, "endedAt" timestamp,
  "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "UserProfile" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "betterAuthUserId" text,
  "firstName" text, "lastName" text, email text, PRIMARY KEY (tenant_id, id));
CREATE TABLE "Task" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "displayId" text, title text NOT NULL,
  status "TaskStatus", label "TaskLabel", priority "TaskPriority",
  assignee text, "assignedEmployeeId" text, description text,
  "dueDate" timestamp, "estimatedMinutes" int,
  "actualMinutes" int NOT NULL DEFAULT 0, "createdById" text,
  "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "CourierSettlementInvoice" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, state text NOT NULL, "credentialSetId" text,
  "finalizedAt" timestamp, PRIMARY KEY (tenant_id, id));
CREATE TABLE "CourierSettlementRow" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "invoiceId" text NOT NULL, "orderId" text,
  "supersededByRowId" text, "rowClass" text, "credentialSetId" text,
  "effectiveCollected" numeric, "effectiveCharges" numeric,
  "effectiveNet" numeric, PRIMARY KEY (tenant_id, id));
CREATE TABLE "CourierSettlementException" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "invoiceId" text, severity text, status text,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "Dispatch" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "orderId" text, courier text, "credentialSetId" text,
  PRIMARY KEY (tenant_id, id));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Department','Designation','Employee','AttendanceSettings',
    'AttendanceDay','AttendanceSession','AttendanceBreak','UserProfile',
    'Task','CourierSettlementInvoice','CourierSettlementRow',
    'CourierSettlementException','Dispatch']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      'USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) '
      'WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format(
      'CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;

SET session_replication_role = replica;
-- A = 1111..., B = 2222...
INSERT INTO "SystemSetting" (tenant_id,key,value) VALUES
 ('11111111-1111-4111-8111-111111111111','api_secret','xyz-secret'),
 ('11111111-1111-4111-8111-111111111111','smtp_pass','hunter2'),
 ('11111111-1111-4111-8111-111111111111','store_name','Shop A');
INSERT INTO "Department" (tenant_id,id,name) VALUES
 ('11111111-1111-4111-8111-111111111111','dept-1','Sales');
INSERT INTO "Employee" (tenant_id,id,status,"attendanceMethod","employeeId","departmentId") VALUES
 ('11111111-1111-4111-8111-111111111111','emp-1','active','APP','E-001','dept-1');
INSERT INTO "CourierSettlementInvoice" (tenant_id,id,state,"credentialSetId","finalizedAt") VALUES
 ('11111111-1111-4111-8111-111111111111','csi-1','RECONCILED',NULL,'2026-12-15 12:00:00');
INSERT INTO "CourierSettlementRow" (tenant_id,id,"invoiceId","orderId","rowClass","effectiveCollected","effectiveCharges","effectiveNet") VALUES
 ('11111111-1111-4111-8111-111111111111','r1','csi-1','o1','DATA',1000.00,120.00,880.00),
 ('11111111-1111-4111-8111-111111111111','r2','csi-1','o2','DATA',200.00,260.00,-60.00);
INSERT INTO "CourierSettlementException" (tenant_id,id,"invoiceId",severity,status) VALUES
 ('11111111-1111-4111-8111-111111111111','ex1','csi-1','red','open'),
 ('11111111-1111-4111-8111-111111111111','ex2','csi-1','yellow','open');
INSERT INTO "Order" (tenant_id,id,"displayId",subtotal,"shippingCharge",total,"paymentOptionType","createdAt","updatedAt") VALUES
 ('11111111-1111-4111-8111-111111111111','o1','ORD-1',1000,150,1000,'CASH_ON_DELIVERY','2026-12-10 00:00:00','2026-12-10 00:00:00'),
 ('11111111-1111-4111-8111-111111111111','o2','ORD-2',300,100,300,'CASH_ON_DELIVERY','2026-12-10 00:00:00','2026-12-10 00:00:00');
SET session_replication_role = DEFAULT;
