-- Wave 25 tenant additions: warehouses/stock/payments/inbox proof.
-- Enum values = every value Rust casts (verify vs Node DDL at golden).
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'PENDING';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'FAILED';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'VOID';
ALTER TYPE "ManagedStockMovementType" ADD VALUE IF NOT EXISTS 'ADJUSTMENT';
ALTER TYPE "ManagedStockMovementType" ADD VALUE IF NOT EXISTS 'MANUAL_ADD';
ALTER TYPE "ManagedStockMovementType" ADD VALUE IF NOT EXISTS 'MANUAL_REMOVE';
ALTER TYPE "ManagedStockMovementType" ADD VALUE IF NOT EXISTS 'PHYSICAL_ADJUSTMENT';
ALTER TYPE "ReferenceEntity" ADD VALUE IF NOT EXISTS 'ADJUSTMENT';

CREATE TYPE "WarehouseType" AS ENUM ('warehouse','showroom','store','office');
ALTER TABLE "Warehouse" ADD COLUMN name text;
ALTER TABLE "Warehouse" ADD COLUMN slug text;
ALTER TABLE "Warehouse" ALTER COLUMN type DROP DEFAULT;
ALTER TABLE "Warehouse" ALTER COLUMN type DROP NOT NULL;
ALTER TABLE "Order" ADD COLUMN "orderNumber" text;
ALTER TABLE "Order" ADD COLUMN status text;
ALTER TABLE "Order" ADD COLUMN "paymentMethod" text;
ALTER TABLE "Warehouse" ALTER COLUMN type TYPE "WarehouseType" USING type::"WarehouseType";
ALTER TABLE "Warehouse" ADD COLUMN address text;
ALTER TABLE "Warehouse" ADD COLUMN city text;
ALTER TABLE "Warehouse" ADD COLUMN country text;
ALTER TABLE "Warehouse" ADD COLUMN phone text;
ALTER TABLE "Warehouse" ADD COLUMN email text;
ALTER TABLE "Warehouse" ADD COLUMN "logoUrl" text;
ALTER TABLE "Warehouse" ADD COLUMN hours text;
ALTER TABLE "Warehouse" ADD COLUMN "isActive" boolean DEFAULT true;
ALTER TABLE "Warehouse" ADD COLUMN "createdAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC');
ALTER TABLE "Warehouse" ADD COLUMN "updatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC');
CREATE UNIQUE INDEX warehouse_slug_uq ON "Warehouse"(tenant_id, slug);

CREATE TABLE "BinLocation" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "warehouseId" text NOT NULL, code text NOT NULL,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "PhysicalInventory" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "productId" text NOT NULL, "variantId" text,
  quantity int NOT NULL DEFAULT 0, "reservedQuantity" int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "CostingLot" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "productId" text NOT NULL, "variantId" text,
  "remainingQty" int NOT NULL DEFAULT 0, "unitCost" numeric NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id));
ALTER TABLE "Product" ADD COLUMN "categoryId" text;
ALTER TABLE "Product" ADD COLUMN "standardCost" numeric;
ALTER TABLE "ManagedStockLedger" ADD COLUMN reason text;
ALTER TABLE "ManagedStockLedger" ADD COLUMN "createdAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC');
ALTER TABLE "InventoryLog" ADD COLUMN "createdAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC');

ALTER TABLE "Payment" ADD COLUMN "transactionId" text;
ALTER TABLE "Payment" ADD COLUMN "providerPaymentId" text;
ALTER TABLE "Payment" ADD COLUMN screenshot text;
ALTER TABLE "Payment" ADD COLUMN account text;
ALTER TABLE "Payment" ADD COLUMN "recordedBy" text;
ALTER TABLE "Payment" ADD COLUMN "submittedBy" text;
ALTER TABLE "Payment" ADD COLUMN "verificationSource" text;
ALTER TABLE "Payment" ADD COLUMN "sourceOrderId" text;
ALTER TABLE "Payment" ADD COLUMN "sourcePaymentId" text;
ALTER TABLE "Payment" ADD COLUMN "journalEntryId" text;
ALTER TABLE "Payment" ADD COLUMN "reversalJournalEntryId" text;
ALTER TABLE "Payment" ADD COLUMN "feeAmount" numeric DEFAULT 0;
ALTER TABLE "PaymentGateway" ADD COLUMN type text DEFAULT 'manual';
ALTER TABLE "PaymentGateway" ADD COLUMN "staffAutoVerifiedOverride" boolean;
ALTER TABLE "PaymentGateway" ADD COLUMN credentials jsonb;
ALTER TABLE "PaymentGateway" ADD COLUMN name text;
ALTER TABLE "PaymentGateway" ADD COLUMN "isActive" boolean DEFAULT true;
ALTER TABLE "PaymentGateway" ADD COLUMN "createdAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC');
ALTER TABLE "PaymentGateway" ADD COLUMN "updatedAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC');
CREATE TABLE "CustomerCreditEntry" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, "customerId" text, "orderId" text, "paymentId" text,
  amount numeric NOT NULL, reason text,
  "createdAt" timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "Refund" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, amount numeric NOT NULL, status text,
  "sourcePaymentId" text, PRIMARY KEY (tenant_id, id));
CREATE TABLE "Account" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, name text, type text, "isGroup" boolean DEFAULT false,
  "isActive" boolean DEFAULT true, PRIMARY KEY (tenant_id, id));

CREATE TABLE "InboxConversation" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, status text NOT NULL, channel text NOT NULL,
  "connectionId" text, "unreadCount" int NOT NULL DEFAULT 0,
  "assignedToUserId" text, PRIMARY KEY (tenant_id, id));
CREATE TABLE "InboxChannelConnection" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, channel text, status text, "externalAccountId" text,
  "displayName" text, "lastError" text, "salesChannelEntityId" text,
  "connectedAt" timestamp, "createdAt" timestamp DEFAULT (now() AT TIME ZONE 'UTC'),
  PRIMARY KEY (tenant_id, id));
CREATE TABLE "SalesChannelEntity" (
  tenant_id uuid NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id',true),''))::uuid,
  id text NOT NULL, name text, username text, phone text,
  PRIMARY KEY (tenant_id, id));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['BinLocation','PhysicalInventory','CostingLot',
    'CustomerCreditEntry','Refund','Account','InboxConversation',
    'InboxChannelConnection','SalesChannelEntity']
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

-- Seed (replica role bypasses guard; app role still RLS-bound).
SET session_replication_role = replica;
INSERT INTO "PhysicalInventory" (tenant_id,id,"productId",quantity,"reservedQuantity") VALUES
 ('11111111-1111-4111-8111-111111111111','pi-a','prod-a',10,2),
 ('22222222-2222-4222-8222-222222222222','pi-b','prod-b',5,0);
INSERT INTO "CostingLot" (tenant_id,id,"productId","remainingQty","unitCost") VALUES
 ('11111111-1111-4111-8111-111111111111','lot-a','prod-a',10,300.50),
 ('22222222-2222-4222-8222-222222222222','lot-b','prod-b',5,100.00);
UPDATE "Product" SET "standardCost"=300.50 WHERE id='prod-a';
UPDATE "Product" SET "standardCost"=100.00 WHERE id='prod-b';
INSERT INTO "InboxConversation" (tenant_id,id,status,channel,"unreadCount") VALUES
 ('11111111-1111-4111-8111-111111111111','conv-a1','OPEN','MESSENGER',3),
 ('11111111-1111-4111-8111-111111111111','conv-a2','RESOLVED','WEBSITE',0),
 ('22222222-2222-4222-8222-222222222222','conv-b1','OPEN','WHATSAPP',1);
INSERT INTO "PaymentGateway" (tenant_id,id,code,type,enabled) VALUES
 ('11111111-1111-4111-8111-111111111111','gw-a','bkash','manual',true),
 ('22222222-2222-4222-8222-222222222222','gw-b','bkash','manual',true);
INSERT INTO "SystemSetting" (tenant_id,key,value) VALUES
 ('11111111-1111-4111-8111-111111111111','store_name','Shop A'),
 ('11111111-1111-4111-8111-111111111111','api_secret','xyz-secret'),
 ('11111111-1111-4111-8111-111111111111','smtp_pass','hunter2')
ON CONFLICT (tenant_id,key) DO UPDATE SET value=EXCLUDED.value;
SET session_replication_role = DEFAULT;
SET session_replication_role = replica;
INSERT INTO "SystemSetting" (tenant_id,key,value) VALUES
 ('11111111-1111-4111-8111-111111111111','payments.staffAutoVerified','false')
ON CONFLICT (tenant_id,key) DO UPDATE SET value=EXCLUDED.value;
SET session_replication_role = DEFAULT;
