-- packet17a golden schema: reconciliation.reads + refunds.reads tables.
-- Scalar columns selected by the two repositories / Prisma twin shapes,
-- types/enum/@map faithful to prisma/schema.prisma (Product/ProductVariant
-- managedStockQuantity -> "stock", UserProfile -> "User"); FKs omitted
-- (packet10 precedent) so corrupt cross-tenant references can exist,
-- non-id columns nullable, defaults dropped. FORCE RLS +
-- tenant_isolation + guard trigger on every table.
DO $$ BEGIN CREATE TYPE "ReturnType" AS ENUM ('FULL','PARTIAL','EXCHANGE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "MovementDirection" AS ENUM ('IN','OUT'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ManagedStockMovementType" AS ENUM ('INITIAL','ORDER_DEDUCTION','MANUAL_ADD','MANUAL_REMOVE','ADJUSTMENT','RETURN','CANCEL_RELEASE','RESERVE','RELEASE','RETURN_HOLD','PURCHASE_RECEIVE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "ReferenceEntity" AS ENUM ('ORDER','ORDER_ITEM','RETURN','MANUAL','ADJUSTMENT','IMPORT','PURCHASE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "AvailabilityMode" AS ENUM ('ALWAYS_IN_STOCK','ALWAYS_OUT_OF_STOCK','MANAGED_STOCK','INVENTORY_CONTROLLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "DispatchStatus" AS ENUM ('DISPATCHED','HANDED_OVER','PICKED_UP','IN_TRANSIT','ASSIGNED_TO_RIDER','PICKUP_FAILED','ASSIGNED_TO_HUB','HOLD','DELIVERED','PARTIAL','RETURN_PENDING','RETURNED','CANCELLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "CostingLotConsumptionType" AS ENUM ('FULFILLMENT','ADJUSTMENT','TRANSFER_OUT'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE "Return" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "orderId" TEXT, "displayId" TEXT,
  "type" "ReturnType", "status" "ReturnStatus", "items" JSONB,
  "stockReconciled" BOOLEAN,
  CONSTRAINT "Return_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "ManagedStockLedger" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "productId" TEXT, "variantId" TEXT,
  "quantity" INTEGER, "direction" "MovementDirection",
  "type" "ManagedStockMovementType", "referenceType" "ReferenceEntity",
  "referenceId" TEXT, "note" TEXT, "performedAt" TIMESTAMP(3),
  CONSTRAINT "ManagedStockLedger_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "PhysicalInventoryLedger" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "productId" TEXT, "variantId" TEXT,
  "warehouseId" TEXT, "quantity" INTEGER,
  "direction" "MovementDirection", "type" TEXT, "reason" TEXT,
  CONSTRAINT "PhysicalInventoryLedger_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Order" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "displayId" TEXT, "statusId" TEXT,
  "trashedAt" TIMESTAMP(3), "timeline" JSONB,
  CONSTRAINT "Order_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "OrderItem" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "orderId" TEXT, "productId" TEXT,
  "variantId" TEXT, "quantity" INTEGER,
  "managedStockReserved" BOOLEAN, "managedStockDeducted" BOOLEAN,
  "costType" TEXT,
  CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Product" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT, "type" TEXT, "stock" INTEGER,
  "reservedStock" INTEGER, "availabilityMode" "AvailabilityMode",
  "manageStock" BOOLEAN, "sku" TEXT,
  CONSTRAINT "Product_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "ProductVariant" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "productId" TEXT, "stock" INTEGER,
  "reservedStock" INTEGER, "sku" TEXT,
  CONSTRAINT "ProductVariant_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "PhysicalReservation" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "orderId" TEXT, "productId" TEXT,
  "variantId" TEXT, "status" TEXT,
  CONSTRAINT "PhysicalReservation_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "ComboComponentPhysicalReservation" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "orderId" TEXT, "productId" TEXT,
  "variantId" TEXT, "status" TEXT,
  CONSTRAINT "ComboComponentPhysicalReservation_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "OrderStatus" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "name" TEXT,
  CONSTRAINT "OrderStatus_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "OrderItemComboComponent" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "orderItemId" TEXT, "productId" TEXT,
  "variantId" TEXT, "totalQuantity" INTEGER,
  "managedStockReserved" BOOLEAN, "managedStockDeducted" BOOLEAN,
  CONSTRAINT "OrderItemComboComponent_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Dispatch" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "orderId" TEXT, "status" "DispatchStatus",
  CONSTRAINT "Dispatch_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "PhysicalInventory" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "productId" TEXT, "variantId" TEXT,
  "warehouseId" TEXT, "quantity" INTEGER, "reservedQuantity" INTEGER,
  CONSTRAINT "PhysicalInventory_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "CostingLot" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "productId" TEXT, "variantId" TEXT,
  "warehouseId" TEXT,
  CONSTRAINT "CostingLot_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "CostingLotConsumption" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "referenceId" TEXT, "referenceType" TEXT,
  "type" "CostingLotConsumptionType",
  CONSTRAINT "CostingLotConsumption_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "Refund" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "orderId" TEXT, "amount" DECIMAL(10,2),
  "reason" TEXT, "status" TEXT, "processedBy" TEXT,
  "processedAt" TIMESTAMP(3), "notes" TEXT, "method" TEXT,
  "exchangeOrderId" TEXT, "sourcePaymentId" TEXT,
  "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  CONSTRAINT "Refund_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE TABLE "User" (
  "tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  "id" TEXT NOT NULL, "firstName" TEXT, "lastName" TEXT,
  CONSTRAINT "User_pkey" PRIMARY KEY ("tenant_id", "id")
);
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$ DECLARE ctx text; BEGIN ctx := NULLIF(current_setting('app.tenant_id', true), ''); IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF; NEW.tenant_id := ctx::uuid; RETURN NEW; END; $$ LANGUAGE plpgsql;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['Return','ManagedStockLedger','PhysicalInventoryLedger','Order','OrderItem','Product','ProductVariant','PhysicalReservation','ComboComponentPhysicalReservation','OrderStatus','OrderItemComboComponent','Dispatch','PhysicalInventory','CostingLot','CostingLotConsumption','Refund','User'] LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t); EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t); EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t); EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t); END LOOP; END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
