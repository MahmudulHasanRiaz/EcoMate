import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PosOrdersService } from '../pos-orders.service';
import { PosSaleDrizzleRepository } from '../pos-sale-drizzle.repository';
import { StockService } from '../../stock/stock.service';
import { StockRouterService } from '../../stock/stock-router.service';
import { CostingLotService } from '../../stock/costing-lot.service';
import { CustomerAddressService } from '../../customers/customer-address.service';
import { SalesChannelService } from '../../sales-channel/sales-channel.service';
import { SourcePlatformsService } from '../../sales-channel/source-platforms.service';
import { TrackingCaptureService } from '../../tracking/tracking-capture.service';

/**
 * Golden twin-path, packet24-C 'pos.sale-create' (DEC-22):
 * tenant A = real Prisma PosOrdersService.create() (float money,
 * StockService legs), tenant B = PosSaleDrizzleRepository (exact
 * bignumber, one withTenant tx). Identical seeds/inputs, zero-diff
 * final state except PINNED divergences asserted explicitly:
 *  - payment 1.005 vs total 1.01: exact validation accepts
 *    (roundMoney HALF_UP), float Math.round rejects.
 *  - counter not burned on rollback / session lock / idempotency
 *    advisory lock (B-only hardening, asserted in B tests).
 * Flags OFF in production; repository exercised directly.
 *
 * Run: PACKET24C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest src/pos/__tests__/packet24c-pos-sale-create.golden.spec.ts --runInBand
 */
const describeGolden =
  process.env.PACKET24C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = '2026-11-30 10:00:00';
const CONFIG = { enabledProviders: [], currency: 'BDT', capturedAt: W };
const TABLES = [
  'Warehouse','PosSession','PaymentGateway','OrderCounter','SystemSetting',
  'Product','ProductVariant','Combo','ComboItem','Category','OrderStatus',
  'Order','CustomerProfile','CustomerAddress','OrderItem','OrderStockCycle',
  'PhysicalInventory','PhysicalReservation','PhysicalReservationAllocation',
  'ComboComponentPhysicalReservation',
  'ComboComponentPhysicalReservationAllocation','OrderItemComboComponent',
  'Payment','TrackingSnapshot','TrackingOutbox','TrackingDispatchEvent',
  'InventoryLog','ManagedStockLedger','PhysicalInventoryLedger',
  'CostingLot','CostingLotConsumption',
];
const rls = (t: string) => `
ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "${t}"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "${t}"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "${t}" TO ecomate_app;`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TYPE "AcquisitionType" AS ENUM ('PAID', 'ORGANIC', 'UNKNOWN');
CREATE TYPE "AvailabilityMode" AS ENUM ('ALWAYS_IN_STOCK', 'ALWAYS_OUT_OF_STOCK', 'MANAGED_STOCK', 'INVENTORY_CONTROLLED');
CREATE TYPE "CostingLotConsumptionType" AS ENUM ('FULFILLMENT', 'ADJUSTMENT', 'TRANSFER_OUT');
CREATE TYPE "CourierService" AS ENUM ('steadfast', 'pathao', 'redx', 'carrybee');
CREATE TYPE "CustomerAddressType" AS ENUM ('SHIPPING', 'BILLING');
CREATE TYPE "ManagedStockMovementType" AS ENUM ('INITIAL', 'ORDER_DEDUCTION', 'MANUAL_ADD', 'MANUAL_REMOVE', 'ADJUSTMENT', 'RETURN', 'CANCEL_RELEASE', 'RESERVE', 'RELEASE', 'RETURN_HOLD', 'PURCHASE_RECEIVE');
CREATE TYPE "MarketingChannel" AS ENUM ('FACEBOOK', 'MESSENGER', 'INSTAGRAM', 'INSTAGRAM_INBOX', 'TIKTOK', 'TIKTOK_INBOX', 'WHATSAPP', 'THREADS', 'OTHER');
CREATE TYPE "MovementDirection" AS ENUM ('IN', 'OUT');
CREATE TYPE "OrderKind" AS ENUM ('SALE', 'RETURN', 'EXCHANGE');
CREATE TYPE "OrderSource" AS ENUM ('POS', 'ECOMMERCE', 'MANUAL');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT', 'PARTIAL_PAYMENT', 'CASH_ON_DELIVERY');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING', 'PENDING', 'PAID', 'PARTIAL_PAID', 'PARTIAL_REFUNDED', 'UNPAID', 'FAILED', 'CANCELLED', 'REFUNDED', 'PAYMENT_VERIFYING', 'VOID');
CREATE TYPE "PosSessionStatus" AS ENUM ('open', 'closed', 'cancelled');
CREATE TYPE "ReferenceEntity" AS ENUM ('ORDER', 'ORDER_ITEM', 'RETURN', 'MANUAL', 'ADJUSTMENT', 'IMPORT', 'PURCHASE');
CREATE TYPE "SalesChannel" AS ENUM ('CALL', 'FACEBOOK', 'INSTAGRAM', 'TIKTOK', 'MESSENGER', 'WHATSAPP', 'THREADS', 'WALK_IN', 'WEBSITE', 'OFFLINE', 'POS', 'OTHER');
CREATE TYPE "SalesChannelType" AS ENUM ('ONLINE', 'OFFLINE');
CREATE TYPE "SalesChannelV2" AS ENUM ('WEBSITE', 'MESSAGING', 'PHONE_CALL', 'POS');
CREATE TYPE "WarehouseType" AS ENUM ('main', 'showroom', 'storage');
CREATE TABLE "Warehouse" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "type" "WarehouseType" NOT NULL DEFAULT 'main', "address" TEXT, "city" TEXT, "country" TEXT NOT NULL DEFAULT 'Bangladesh', "phone" TEXT, "email" TEXT, "logoUrl" TEXT, "hours" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (tenant_id, "slug"));
CREATE TABLE "PosSession" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "showroomId" TEXT NOT NULL, "cashierId" TEXT NOT NULL, "openingBalance" DECIMAL(10,2) NOT NULL, "closingBalance" DECIMAL(10,2), "expectedBalance" DECIMAL(10,2), "status" "PosSessionStatus" NOT NULL DEFAULT 'open', "terminalId" TEXT, "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "closedAt" TIMESTAMP(3), "notes" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "PaymentGateway" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "code" TEXT NOT NULL, "name" TEXT NOT NULL, "type" TEXT NOT NULL, "paymentOptionType" "PaymentOptionType" NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT false, "mode" TEXT NOT NULL DEFAULT 'personal', "phoneNumber" TEXT, "accountId" TEXT, "credentials" JSONB DEFAULT '{}', "sortOrder" INT NOT NULL DEFAULT 0, "staffAutoVerifiedOverride" BOOLEAN, "editAllowedOverride" BOOLEAN, "showOnStorefront" BOOLEAN NOT NULL DEFAULT true, "showOnAdmin" BOOLEAN NOT NULL DEFAULT true, "showOnPos" BOOLEAN NOT NULL DEFAULT true, "logoUrl" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (tenant_id, "code"));
CREATE TABLE "OrderCounter" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "date" TEXT NOT NULL, "family" TEXT NOT NULL DEFAULT 'ORD', "seq" INT NOT NULL, PRIMARY KEY (tenant_id, "date", "family"));
CREATE TABLE "SystemSetting" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "key" TEXT NOT NULL, "value" TEXT NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (tenant_id, "key"));
CREATE TABLE "Product" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "type" TEXT NOT NULL DEFAULT 'simple', "description" TEXT, "shortDesc" TEXT, "basePrice" DECIMAL(10,2) NOT NULL, "salePrice" DECIMAL(10,2), "effectivePrice" DECIMAL(10,2) NOT NULL DEFAULT 0, "sku" TEXT, "stock" INT NOT NULL DEFAULT 0, "lowStockQty" INT, "weightGram" INT, "customizations" JSONB, "availabilityMode" "AvailabilityMode" NOT NULL DEFAULT 'MANAGED_STOCK', "standardCost" DECIMAL(10,2), "categoryId" TEXT, "tags" JSONB DEFAULT '[]', "images" JSONB DEFAULT '[]', "seoMeta" JSONB DEFAULT '{}', "isFeatured" BOOLEAN NOT NULL DEFAULT false, "isActive" BOOLEAN NOT NULL DEFAULT true, "status" TEXT NOT NULL DEFAULT 'active', "manageStock" BOOLEAN NOT NULL DEFAULT false, "syncManagedStock" BOOLEAN NOT NULL DEFAULT false, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "brandId" TEXT, "reservedStock" INT NOT NULL DEFAULT 0, "warehouseId" TEXT, "defaultBinLocationId" TEXT, "sizeChartId" TEXT, "videoUrl" TEXT, "detailRows" JSONB, "descriptionSections" JSONB, UNIQUE (tenant_id, "slug"));
CREATE TABLE "ProductVariant" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "productId" TEXT NOT NULL, "sku" TEXT NOT NULL, "sortOrder" INT NOT NULL DEFAULT 0, "price" DECIMAL(10,2), "salePrice" DECIMAL(10,2), "stock" INT NOT NULL DEFAULT 0, "standardCost" DECIMAL(10,2), "image" TEXT, "images" JSONB, "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "reservedStock" INT NOT NULL DEFAULT 0, "warehouseId" TEXT, "binLocationId" TEXT, UNIQUE (tenant_id, "sku"));
CREATE TABLE "Combo" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "description" TEXT, "shortDesc" TEXT, "basePrice" DECIMAL(10,2) NOT NULL, "salePrice" DECIMAL(10,2), "image" TEXT, "images" JSONB DEFAULT '[]', "categoryId" TEXT, "tags" JSONB DEFAULT '[]', "seoMeta" JSONB DEFAULT '{}', "isFeatured" BOOLEAN NOT NULL DEFAULT false, "isActive" BOOLEAN NOT NULL DEFAULT true, "manageStock" BOOLEAN NOT NULL DEFAULT false, "stock" INT NOT NULL DEFAULT 0, "startDate" TIMESTAMP(3), "endDate" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "reservedStock" INT NOT NULL DEFAULT 0, "warehouseId" TEXT, UNIQUE (tenant_id, "slug"));
CREATE TABLE "ComboItem" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "comboId" TEXT NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT, "quantity" INT NOT NULL DEFAULT 1, "price" DECIMAL(10,2), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE ("comboId", "productId", "variantId"));
CREATE TABLE "Category" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "parentId" TEXT, "image" TEXT, "sortOrder" INT NOT NULL DEFAULT 0, "showInMenu" BOOLEAN NOT NULL DEFAULT true, "menuSortOrder" INT NOT NULL DEFAULT 0, "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "sizeChartId" TEXT, UNIQUE (tenant_id, "slug"));
CREATE TABLE "OrderStatus" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL, "color" TEXT NOT NULL DEFAULT '#6B7280', "nextStatuses" JSONB DEFAULT '[]', "isInitial" BOOLEAN NOT NULL DEFAULT false, "isFinal" BOOLEAN NOT NULL DEFAULT false, "sortOrder" INT NOT NULL DEFAULT 0, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (tenant_id, "name"));
CREATE TABLE "SourcePlatform" ("slug" TEXT NOT NULL PRIMARY KEY, "displayName" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true, "capabilities" TEXT[] NOT NULL DEFAULT '{}', "sortOrder" INT NOT NULL DEFAULT 0, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Order" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "displayId" TEXT NOT NULL, "kind" "OrderKind" NOT NULL DEFAULT 'SALE', "returnOfOrderId" TEXT, "exchangeOfOrderId" TEXT, "exchangeScope" TEXT, "returnedAt" TIMESTAMP(3), "firstDeliveredAt" TIMESTAMP(3), "revenueDate" TIMESTAMP(3), "revenueDateSource" TEXT, "stockRestored" BOOLEAN NOT NULL DEFAULT false, "customerId" TEXT, "statusId" TEXT NOT NULL, "subtotal" DECIMAL(10,2) NOT NULL, "shippingCharge" DECIMAL(10,2) NOT NULL DEFAULT 0, "discount" DECIMAL(10,2) NOT NULL DEFAULT 0, "discountType" TEXT NOT NULL DEFAULT 'flat', "autoDiscount" DECIMAL(10,2) NOT NULL DEFAULT 0, "autoDiscountBreakdown" JSONB, "total" DECIMAL(10,2) NOT NULL, "shippingAddress" JSONB DEFAULT '{}', "billingAddress" JSONB DEFAULT '{}', "customerNotes" TEXT, "officeNotes" TEXT, "courierService" "CourierService", "courierConsignmentId" TEXT, "courierTrackingCode" TEXT, "courierStatus" TEXT, "assignedToId" TEXT, "assignedAt" TIMESTAMP(3), "timeline" JSONB DEFAULT '[]', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "guestName" TEXT, "guestPhone" TEXT, "secondaryPhone" TEXT, "customerEmail" TEXT, "customerPhone" TEXT, "customerFirstName" TEXT, "customerLastName" TEXT, "customerCity" TEXT, "customerState" TEXT, "customerZip" TEXT, "customerCountry" TEXT DEFAULT 'BD', "paymentOptionType" "PaymentOptionType", "source" "OrderSource" DEFAULT 'ECOMMERCE', "salesChannel" "SalesChannel", "sourcePlatform" TEXT, "sourceType" TEXT, "sourceEntity" TEXT, "channel" "SalesChannelV2", "channelEntity" TEXT, "sourceSlug" TEXT, "acquisitionType" "AcquisitionType", "channelMappedAt" TIMESTAMP(3), "posSessionId" TEXT, "idempotencyKey" TEXT, "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'PAYMENT_PENDING', "paymentProof" JSONB DEFAULT '{}', "partialAmount" DECIMAL(10,2), "viewToken" TEXT UNIQUE, "trackingSessionId" TEXT, "selectedShippingOptionId" TEXT, "shippingChargeOverridden" BOOLEAN NOT NULL DEFAULT false, "shippingCost" DECIMAL(10,2), "shippingCostSource" TEXT, "trashedAt" TIMESTAMP(3), "exchangedCreditAmount" DECIMAL(10,2), "settlementStatus" TEXT, "settlementDelta" DECIMAL(10,2), "settlementSettledAt" TIMESTAMP(3), "ipAddress" TEXT, "userAgent" TEXT, "attribution" JSONB, "salesChannelType" "SalesChannelType", "showroomId" TEXT, "marketingChannel" "MarketingChannel", "storeId" TEXT, "externalOrderId" TEXT, "ingestFlags" TEXT[] NOT NULL DEFAULT '{}', "storeMetadata" JSONB, UNIQUE (tenant_id, "displayId"), UNIQUE (tenant_id, "idempotencyKey"));
CREATE TABLE "CustomerProfile" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "betterAuthUserId" TEXT, "externalId" TEXT, "phone" TEXT NOT NULL, "email" TEXT, "name" TEXT NOT NULL, "dateOfBirth" TIMESTAMP(3), "company" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lastOrderIp" TEXT, "lastOrderAt" TIMESTAMP(3), UNIQUE (tenant_id, "externalId"), UNIQUE (tenant_id, "phone"), UNIQUE (tenant_id, "betterAuthUserId"));
CREATE TABLE "CustomerAddress" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "customerProfileId" TEXT NOT NULL, "type" "CustomerAddressType" NOT NULL DEFAULT 'SHIPPING', "label" TEXT, "isDefault" BOOLEAN NOT NULL DEFAULT false, "fullName" TEXT NOT NULL, "phone" TEXT NOT NULL, "addressLine" TEXT NOT NULL, "area" TEXT, "thana" TEXT, "district" TEXT, "division" TEXT, "postalCode" TEXT, "country" TEXT NOT NULL DEFAULT 'Bangladesh', "normalizedHash" TEXT, "sourceOrderId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE ("customerProfileId", "type", "normalizedHash"));
CREATE TABLE "OrderItem" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "orderId" TEXT NOT NULL, "productId" TEXT, "variantId" TEXT, "comboId" TEXT, "comboSelection" JSONB, "customization" JSONB, "addonAmount" DECIMAL(10,2), "addonCostAmount" DECIMAL(10,2), "quantity" INT NOT NULL DEFAULT 1, "price" DECIMAL(10,2) NOT NULL, "costSnapshot" DECIMAL(10,2), "costType" TEXT, "isManual" BOOLEAN NOT NULL DEFAULT false, "manualName" TEXT, "skuSnapshot" TEXT, "managedStockReserved" BOOLEAN NOT NULL DEFAULT false, "managedStockDeducted" BOOLEAN NOT NULL DEFAULT false, "sourceWarehouseId" TEXT, "sourceOrderItemId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "OrderStockCycle" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "orderId" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'ACTIVE', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "PhysicalInventory" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "productId" TEXT NOT NULL, "variantId" TEXT, "warehouseId" TEXT NOT NULL, "binLocationId" TEXT, "quantity" INT NOT NULL DEFAULT 0, "reservedQuantity" INT NOT NULL DEFAULT 0, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "PhysicalReservation" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "orderId" TEXT NOT NULL, "orderItemId" TEXT NOT NULL, "cycleId" TEXT NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT, "warehouseId" TEXT NOT NULL, "quantity" INT NOT NULL, "status" TEXT NOT NULL DEFAULT 'ACTIVE', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE ("orderItemId", "cycleId"));
CREATE TABLE "PhysicalReservationAllocation" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "reservationId" TEXT NOT NULL, "physicalInventoryId" TEXT NOT NULL, "binLocationId" TEXT, "quantity" INT NOT NULL, UNIQUE ("reservationId", "physicalInventoryId"));
CREATE TABLE "ComboComponentPhysicalReservation" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "componentId" TEXT NOT NULL, "orderId" TEXT NOT NULL, "cycleId" TEXT NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT, "warehouseId" TEXT NOT NULL, "quantity" INT NOT NULL, "status" TEXT NOT NULL DEFAULT 'ACTIVE', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE ("componentId", "cycleId"));
CREATE TABLE "ComboComponentPhysicalReservationAllocation" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "reservationId" TEXT NOT NULL, "physicalInventoryId" TEXT NOT NULL, "binLocationId" TEXT, "quantity" INT NOT NULL, UNIQUE ("reservationId", "physicalInventoryId"));
CREATE TABLE "OrderItemComboComponent" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "orderItemId" TEXT NOT NULL, "comboItemId" TEXT NOT NULL, "productId" TEXT NOT NULL, "variantId" TEXT, "unitQuantity" INT NOT NULL, "totalQuantity" INT NOT NULL, "managedStockReserved" BOOLEAN NOT NULL DEFAULT false, "managedStockDeducted" BOOLEAN NOT NULL DEFAULT false, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE ("orderItemId", "comboItemId"));
CREATE TABLE "Payment" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "orderId" TEXT NOT NULL, "gatewayCode" TEXT NOT NULL, "accountId" TEXT, "amount" DECIMAL(10,2) NOT NULL, "transactionId" TEXT, "providerPaymentId" TEXT, "screenshot" TEXT, "account" TEXT, "recordedBy" TEXT, "submittedBy" TEXT, "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING', "verifiedBy" TEXT, "verifiedAt" TIMESTAMP(3), "verificationSource" TEXT, "notes" TEXT, "feeAmount" DECIMAL(10,2), "sourceOrderId" TEXT, "appliedCreditAmount" DECIMAL(10,2), "sourcePaymentId" TEXT, "journalEntryId" TEXT UNIQUE, "reversalJournalEntryId" TEXT UNIQUE, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (tenant_id, "transactionId", "gatewayCode"), UNIQUE (tenant_id, "providerPaymentId"));
CREATE TABLE "TrackingSnapshot" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "eventId" TEXT NOT NULL UNIQUE, "eventType" TEXT NOT NULL, "orderId" TEXT, "ctxId" TEXT, "eventTime" BIGINT NOT NULL, "actionSource" TEXT, "schemaVersion" INT NOT NULL DEFAULT 1, "payload" JSONB NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (tenant_id, "orderId", "eventType"));
CREATE TABLE "TrackingOutbox" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "snapshotId" TEXT NOT NULL UNIQUE, "configSnapshot" JSONB NOT NULL DEFAULT '{}', "status" TEXT NOT NULL DEFAULT 'PENDING', "attemptCount" INT NOT NULL DEFAULT 0, "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "priority" INT NOT NULL DEFAULT 0, "lockedAt" TIMESTAMP(3), "lockedBy" TEXT, "lastError" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "publishedAt" TIMESTAMP(3), "dispatchedAt" TIMESTAMP(3));
CREATE TABLE "TrackingDispatchEvent" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "snapshotId" TEXT NOT NULL, "eventId" TEXT NOT NULL, "orderId" TEXT, "ctxId" TEXT, "provider" TEXT, "queueJobId" TEXT, "fromStatus" TEXT, "toStatus" TEXT NOT NULL, "attempt" INT, "message" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "InventoryLog" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "productId" TEXT, "variantId" TEXT, "comboId" TEXT, "quantity" INT NOT NULL, "type" TEXT NOT NULL, "reason" TEXT, "performedBy" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "ManagedStockLedger" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "productId" TEXT, "variantId" TEXT, "comboId" TEXT, "quantity" INT NOT NULL, "direction" "MovementDirection" NOT NULL, "type" "ManagedStockMovementType" NOT NULL, "stockBefore" INT, "stockAfter" INT, "reservedBefore" INT, "reservedAfter" INT, "referenceType" "ReferenceEntity", "referenceId" TEXT, "note" TEXT, "reason" TEXT, "performedById" TEXT, "performedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "PhysicalInventoryLedger" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "productId" TEXT NOT NULL, "variantId" TEXT, "warehouseId" TEXT NOT NULL, "quantity" INT NOT NULL, "direction" "MovementDirection" NOT NULL, "stockBefore" INT NOT NULL, "stockAfter" INT NOT NULL, "reservedBefore" INT, "reservedAfter" INT, "type" TEXT NOT NULL, "reason" TEXT, "performedBy" TEXT, "unitCost" DECIMAL(12,2), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "CostingLot" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "purchaseId" TEXT, "grnId" TEXT, "productId" TEXT NOT NULL, "variantId" TEXT, "warehouseId" TEXT NOT NULL, "lotNumber" TEXT NOT NULL, "unitCost" DECIMAL(12,2) NOT NULL, "totalCost" DECIMAL(14,2) NOT NULL, "quantity" INT NOT NULL, "remainingQty" INT NOT NULL, "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "transferId" TEXT, "sourceConsumptionId" TEXT UNIQUE, UNIQUE (tenant_id, "lotNumber"));
CREATE TABLE "CostingLotConsumption" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "costingLotId" TEXT NOT NULL, "type" "CostingLotConsumptionType" NOT NULL, "quantity" INT NOT NULL, "unitCost" DECIMAL(12,2) NOT NULL, "referenceType" TEXT NOT NULL, "referenceId" TEXT NOT NULL, "cycleId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "sourceLotId" TEXT, UNIQUE ("referenceType", "referenceId", "costingLotId", "type"));${TABLES.map(rls).join('\n')}
GRANT SELECT, INSERT, UPDATE, DELETE ON "SourcePlatform" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let repo: PosSaleDrizzleRepository;
let svcA: PosOrdersService;
const pools: Pool[] = [];

function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return '<date>';
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // content_name follows Prisma's unspecified include order on A;
      // B is deterministic dto-first (asserted separately).
      if (['tenantId', 'tenant_id', 'at', 'eventTime', 'capturedAt',
        'content_name', 'content_category'].includes(k)) continue;
      // Prisma include order is unspecified; tracking contents order
      // follows it on A, dto order on B — compare as a set.
      out[k] = k === 'contents' && Array.isArray(v)
        ? norm([...v].sort((x: any, y: any) => String(x.id).localeCompare(String(y.id))))
        : k === 'content_ids' && Array.isArray(v)
          ? norm([...v].sort())
          : norm(v);
    }
    return out;
  }
  if (typeof value === 'string') {
    return value
      .replace(/-[ab]\b/g, '-X')
      .replace(/POS-\d{6}-/g, 'POS-DATE-')
      .replace(/#[a-z0-9]+-[a-z0-9]+/g, '#X')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, 'UUID');
  }
  return value;
}

async function snapshot(tenantId: string) {
  return db.withTenant(tenantId, async (tx) => {
    const q = async (sql: string) => norm(await tx.query(sql, [tenantId]));
    return {
      orders: await q(`SELECT "displayId", kind::text AS kind, "customerId",
        subtotal::text AS subtotal, "shippingCharge"::text AS "shippingCharge",
        discount::text AS discount, "discountType", total::text AS total,
        "shippingAddress", "billingAddress", "customerNotes", timeline,
        "guestName", "guestPhone", "customerPhone", "customerFirstName",
        "customerLastName", source::text AS source,
        "salesChannel"::text AS "salesChannel", "sourcePlatform",
        "sourceType", "sourceEntity", channel::text AS channel,
        "channelEntity", "sourceSlug", "acquisitionType"::text AS "acquisitionType",
        ("channelMappedAt" IS NOT NULL) AS "channelMapped",
        "posSessionId", "idempotencyKey", "paymentStatus"::text AS "paymentStatus",
        "salesChannelType"::text AS "salesChannelType", "showroomId",
        "marketingChannel"::text AS "marketingChannel"
        FROM "Order" WHERE tenant_id = $1 ORDER BY "displayId"`),
      items: await q(`SELECT o."displayId", oi."productId", oi."variantId",
        oi."comboId", oi."comboSelection", oi.quantity, oi.price::text AS price,
        oi."managedStockReserved", oi."managedStockDeducted",
        oi."sourceWarehouseId"
        FROM "OrderItem" oi JOIN "Order" o ON o.id = oi."orderId"
          AND o.tenant_id = $1
        WHERE oi.tenant_id = $1
        ORDER BY o."displayId", oi."productId" NULLS LAST, oi."comboId" NULLS LAST`),
      payments: await q(`SELECT o."displayId", p."gatewayCode", p."accountId",
        p.amount::text AS amount, p.status::text AS status, p."verifiedBy",
        (p."verifiedAt" IS NOT NULL) AS verified
        FROM "Payment" p JOIN "Order" o ON o.id = p."orderId"
          AND o.tenant_id = $1
        WHERE p.tenant_id = $1 ORDER BY o."displayId", p."gatewayCode"`),
      products: await q(`SELECT id, stock, "reservedStock" FROM "Product"
        WHERE tenant_id = $1 ORDER BY id`),
      variants: await q(`SELECT id, stock, "reservedStock"
        FROM "ProductVariant" WHERE tenant_id = $1 ORDER BY id`),
      physical: await q(`SELECT "productId", "variantId", "warehouseId",
        quantity, "reservedQuantity" FROM "PhysicalInventory"
        WHERE tenant_id = $1 ORDER BY "productId", "variantId" NULLS FIRST`),
      cycles: await q(`SELECT o."displayId", c.status FROM "OrderStockCycle" c
        JOIN "Order" o ON o.id = c."orderId" AND o.tenant_id = $1
        WHERE c.tenant_id = $1 ORDER BY o."displayId"`),
      reservations: await q(`SELECT o."displayId", r."productId", r."variantId",
        r."warehouseId", r.quantity, r.status, a.quantity AS "allocQty"
        FROM "PhysicalReservation" r
        JOIN "Order" o ON o.id = r."orderId" AND o.tenant_id = $1
        LEFT JOIN "PhysicalReservationAllocation" a
          ON a."reservationId" = r.id AND a.tenant_id = $1
        WHERE r.tenant_id = $1 ORDER BY o."displayId", r."productId"`),
      comboReservations: await q(`SELECT o."displayId", r."productId",
        r."variantId", r."warehouseId", r.quantity, r.status,
        a.quantity AS "allocQty"
        FROM "ComboComponentPhysicalReservation" r
        JOIN "Order" o ON o.id = r."orderId" AND o.tenant_id = $1
        LEFT JOIN "ComboComponentPhysicalReservationAllocation" a
          ON a."reservationId" = r.id AND a.tenant_id = $1
        WHERE r.tenant_id = $1 ORDER BY o."displayId", r."productId"`),
      comboSnapshots: await q(`SELECT s."comboItemId", s."productId",
        s."variantId", s."unitQuantity", s."totalQuantity",
        s."managedStockReserved", s."managedStockDeducted"
        FROM "OrderItemComboComponent" s WHERE s.tenant_id = $1
        ORDER BY s."productId"`),
      inventoryLog: await q(`SELECT "productId", "variantId", quantity, type,
        reason, "performedBy" FROM "InventoryLog" WHERE tenant_id = $1
        ORDER BY reason, type, "productId", "variantId" NULLS FIRST, quantity`),
      managedLedger: await q(`SELECT "productId", "variantId", quantity,
        direction::text AS direction, type::text AS type, "stockBefore",
        "stockAfter", "reservedBefore", "reservedAfter",
        "referenceType"::text AS "referenceType", note, reason, "performedById",
        ("referenceId" IS NOT NULL) AS "hasRef"
        FROM "ManagedStockLedger" WHERE tenant_id = $1
        ORDER BY type, "productId", "variantId" NULLS FIRST, note NULLS FIRST, reason NULLS FIRST`),
      physicalLedger: await q(`SELECT "productId", "variantId", "warehouseId",
        quantity, direction::text AS direction, "stockBefore", "stockAfter",
        "reservedBefore", "reservedAfter", type, reason, "performedBy",
        "unitCost"::text AS "unitCost"
        FROM "PhysicalInventoryLedger" WHERE tenant_id = $1
        ORDER BY reason, "productId", "variantId" NULLS FIRST`),
      lots: await q(`SELECT "productId", "variantId", "warehouseId",
        "lotNumber", "unitCost"::text AS "unitCost", quantity, "remainingQty"
        FROM "CostingLot" WHERE tenant_id = $1 ORDER BY "lotNumber"`),
      consumptions: await q(`SELECT l."lotNumber", c.type::text AS type,
        c.quantity, c."unitCost"::text AS "unitCost", c."referenceType"
        FROM "CostingLotConsumption" c
        JOIN "CostingLot" l ON l.id = c."costingLotId" AND l.tenant_id = $1
        WHERE c.tenant_id = $1 ORDER BY l."lotNumber", c.quantity`),
      customer: await q(`SELECT id, phone, email, name,
        ("lastOrderAt" IS NOT NULL) AS "hasLastOrder", "lastOrderIp"
        FROM "CustomerProfile" WHERE tenant_id = $1 ORDER BY id`),
      addresses: await q(`SELECT "customerProfileId", type::text AS type,
        "isDefault", "fullName", phone, "addressLine", area, thana, district,
        division, "postalCode", country,
        ("sourceOrderId" IS NOT NULL) AS "hasSource"
        FROM "CustomerAddress" WHERE tenant_id = $1 ORDER BY type`),
      tracking: await q(`SELECT "eventType", "orderId", "actionSource",
        "schemaVersion", payload FROM "TrackingSnapshot"
        WHERE tenant_id = $1 ORDER BY "orderId"`),
      outbox: await q(`SELECT status, priority, "configSnapshot"
        FROM "TrackingOutbox" WHERE tenant_id = $1 ORDER BY priority`),
      counter: await q(`SELECT date, family, seq FROM "OrderCounter"
        WHERE tenant_id = $1 ORDER BY family`),
    };
  });
}

async function seed(tenantId: string, s: string) {
  await db.withTenant(tenantId, async (tx) => {
    const ins = (sql: string, params: unknown[] = []) => tx.query(sql, params);
    await ins(`INSERT INTO "Warehouse" (id, name, slug, type, "updatedAt")
      VALUES ($1,'Showroom','showroom','showroom',$2)`, [`wh-${s}`, W]);
    await ins(`INSERT INTO "PosSession" (id, "showroomId", "cashierId",
      "openingBalance", status, "updatedAt")
      VALUES ($1,$2,'u1',1000,'open',$3)`, [`sess-${s}`, `wh-${s}`, W]);
    for (const n of ['Delivered', 'Confirmed'])
      await ins(`INSERT INTO "OrderStatus" (id, name) VALUES ($1,$2)`,
        [`st-${n.toLowerCase()}-${s}`, n]);
    await ins(`INSERT INTO "PaymentGateway" (id, code, name, type,
      "paymentOptionType", enabled, "accountId", "showOnPos", "updatedAt")
      VALUES ($1,'CASH','Cash','cash','FULL_PAYMENT',true,$2,true,$3),
             ($4,'bkash','bKash','manual','FULL_PAYMENT',true,NULL,true,$3)`,
      [`gw-cash-${s}`, `acct-${s}`, W, `gw-bkash-${s}`]);
    await ins(`INSERT INTO "SystemSetting" (key, value, "updatedAt")
      VALUES ('inventory_enabled','true',$1)`, [W]);
    await ins(`INSERT INTO "Category" (id, name, slug, "updatedAt")
      VALUES ($1,'Panjabi','panjabi',$2)`, [`cat-${s}`, W]);
    const product = (id: string, name: string, price: number, mode: string,
      manage: boolean, stock: number, type = 'simple') =>
      ins(`INSERT INTO "Product" (id, name, slug, type, "basePrice",
        "availabilityMode", "manageStock", stock, "warehouseId",
        "categoryId", "updatedAt")
        VALUES ($1,$2,$1,$3,$4,$5::"AvailabilityMode",$6,$7,$8,$9,$10)`,
        [id, name, type, price, mode, manage, stock, `wh-${s}`, `cat-${s}`, W]);
    await product(`p-managed-${s}`, 'Managed Panjabi', 100, 'MANAGED_STOCK', true, 10);
    await product(`p-ic-${s}`, 'IC Panjabi', 50.25, 'INVENTORY_CONTROLLED', false, 0);
    await product(`p-var-${s}`, 'Variable Panjabi', 200, 'MANAGED_STOCK', true, 0, 'variable');
    await product(`p-disc-${s}`, 'Discount Panjabi', 21.35, 'ALWAYS_IN_STOCK', false, 0);
    await product(`p-pay-${s}`, 'Pay Panjabi', 1.01, 'ALWAYS_IN_STOCK', false, 0);
    await ins(`INSERT INTO "ProductVariant" (id, "productId", sku, price,
      "salePrice", stock, "updatedAt") VALUES ($1,$2,'SKU-1',80,75,4,$3)`,
      [`v1-${s}`, `p-var-${s}`, W]);
    await ins(`INSERT INTO "Combo" (id, name, slug, "basePrice", "updatedAt")
      VALUES ($1,'Combo Pack','combo-pack',120,$2)`, [`c1-${s}`, W]);
    await ins(`INSERT INTO "ComboItem" (id, "comboId", "productId", quantity)
      VALUES ($1,$3,$4,1),($2,$3,$5,2)`,
      [`ci1-${s}`, `ci2-${s}`, `c1-${s}`, `p-managed-${s}`, `p-ic-${s}`]);
    const physical = (id: string, pid: string, vid: string | null, qty: number) =>
      ins(`INSERT INTO "PhysicalInventory" (id, "productId", "variantId",
        "warehouseId", quantity, "reservedQuantity", "updatedAt")
        VALUES ($1,$2,$3,$4,$5,0,$6)`, [id, pid, vid, `wh-${s}`, qty, W]);
    await physical(`pi-managed-${s}`, `p-managed-${s}`, null, 10);
    await physical(`pi-ic-${s}`, `p-ic-${s}`, null, 5);
    await physical(`pi-var-${s}`, `p-var-${s}`, `v1-${s}`, 4);
    const lot = (id: string, pid: string, vid: string | null, num: string, qty: number) =>
      ins(`INSERT INTO "CostingLot" (id, "productId", "variantId",
        "warehouseId", "lotNumber", "unitCost", "totalCost", quantity,
        "remainingQty", "receivedAt")
        VALUES ($1,$2,$3,$4,$5,60,600,$6,$6,$7)`,
        [id, pid, vid, `wh-${s}`, num, qty, W]);
    await lot(`lot-managed-${s}`, `p-managed-${s}`, null, `LOT-M-${s}`, 10);
    await lot(`lot-var-${s}`, `p-var-${s}`, `v1-${s}`, `LOT-V-${s}`, 4);
    await ins(`INSERT INTO "CustomerProfile" (id, phone, email, name, "updatedAt")
      VALUES ($1,'01700000000','cust@example.com','Test Customer',$2)`,
      [`cust-${s}`, W]);
  });
}

const saleDto = (s: string) => ({
  items: [
    { productId: `p-managed-${s}`, quantity: 2, price: 100 },
    { productId: `p-ic-${s}`, quantity: 1, price: 50.25 },
    { variantId: `v1-${s}`, quantity: 1, price: 75 },
    { comboId: `c1-${s}`, quantity: 1, price: 120 },
  ],
  payments: [
    { method: 'CASH', amount: 200.73 },
    { method: 'bkash', amount: 200 },
  ],
  customerId: `cust-${s}`,
  guestName: 'Test Customer',
  guestPhone: '01700000000',
  discount: 10,
  discountType: 'percentage',
  shippingAddress: {
    fullName: 'Test Customer', phone: '01700000000',
    addressLine: 'House 1 Road 2', thana: 'Mirpur', district: 'Dhaka',
  },
  sourceSlug: 'facebook',
});

describeGolden('packet24-C pos sale-create golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet24c] mode=${golden.mode} server=${golden.serverVersion}`);
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet24c',
    };
    db = new DatabaseService({ config });
    repo = new PosSaleDrizzleRepository(db);
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 4,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    const prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
    const prismaFake: any = new Proxy({}, {
      get: (_t, prop) => {
        const v = (prismaA as any)[prop];
        return typeof v === 'function' ? v.bind(prismaA) : v;
      },
    });
    const cacheStub: any = { invalidateByPrefix: async () => undefined };
    const stock = new StockService(
      prismaFake, cacheStub, new CostingLotService(prismaFake),
      undefined, undefined, undefined,
    );
    svcA = new PosOrdersService(
      prismaFake, stock, new StockRouterService(prismaFake),
      { get: () => '' } as never, {} as never,
      new TrackingCaptureService(prismaFake),
      { buildConfigSnapshot: async () => ({ ...CONFIG }) } as never,
      { processOrderCommissions: async () => undefined } as never,
      new CustomerAddressService(prismaFake),
      new SalesChannelService(prismaFake, new SourcePlatformsService(prismaFake)),
      undefined, undefined, undefined, undefined,
    );
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end().catch(() => undefined);
    await golden?.stop();
  });

  const router = new StockRouterService(undefined as never);
  const createB = (dto: any, opts: Record<string, unknown> = {}) =>
    repo.createSale(TENANT_B, {
      dto, sessionId: 'sess-b', cashierId: 'u1', dateStr: '261217',
      trackingConfig: { ...CONFIG },
      resolveStock: (m, op, im) => router.resolve(m, op, im),
      ...opts,
    } as never);

  it('zero-diff: full sale (managed+IC+variant+combo, split pay, customer)', async () => {
    const orderA: any = await runWithTenant(
      { tenantId: TENANT_A, slug: 'a' },
      () => svcA.create(saleDto('a') as never, 'sess-a', 'u1', 'key-1'),
    );
    const snapA = await snapshot(TENANT_A);
    // SourcePlatform is global: reset so B sees the same first-sale state.
    await db.withTenant(TENANT_B, (tx) => tx.query(`DELETE FROM "SourcePlatform"`, []));
    const outB = await createB(saleDto('b'), { idempotencyKey: 'key-1' });
    const snapB = await snapshot(TENANT_B);
    expect(outB.replayed).toBe(false);
    expect(String((outB.order as any).total)).toBe(String(orderA.total));
    expect(snapB).toEqual(snapA);
    const rawB = await db.withTenant(TENANT_B, (tx) => tx.query(
      `SELECT payload FROM "TrackingSnapshot" WHERE tenant_id = $1`, [TENANT_B]));
    expect((rawB[0].payload as any).content_name).toBe('Managed Panjabi');
  }, 60_000);

  it('pinned divergence: payment 1.005 exact-accepts, float rejects', async () => {
    // 21.35 @10%: exact discount 2.135 -> 2.14; Prisma float also
    // lands 2.14 (number shortest-repr "2.135" into numeric).
    const dto = (s: string) => ({
      items: [{ productId: `p-disc-${s}`, quantity: 1, price: 21.35 }],
      discount: 10, discountType: 'percentage',
    });
    const orderA: any = await runWithTenant(
      { tenantId: TENANT_A, slug: 'a' },
      () => svcA.create(dto('a') as never, 'sess-a', 'u1'),
    );
    const outB = await createB(dto('b'));
    expect(String(orderA.discount)).toBe('2.14');
    expect(String((outB.order as any).discount)).toBe('2.14');
    expect(String((outB.order as any).total)).toBe('19.22');
    // Payment-sum validation: exact roundMoney(1.005)=1.01 matches
    // total 1.01; float Math.round(1.005*100)/100 = 1.00 rejects.
    const payDto = (s: string) => ({
      items: [{ productId: `p-pay-${s}`, quantity: 1, price: 1.01 }],
      payments: [{ method: 'CASH', amount: 1.005 }],
    });
    await expect(runWithTenant(
      { tenantId: TENANT_A, slug: 'a' },
      () => svcA.create(payDto('a') as never, 'sess-a', 'u1'),
    )).rejects.toThrow('less than order total');
    const payB = await createB(payDto('b'));
    expect(String((payB.order as any).payments[0].amount)).toBe('1.01');
  }, 60_000);

  it('isolation: cross-tenant session/product refused, no writes', async () => {
    const before = await snapshot(TENANT_B);
    await expect(createB(saleDto('b'), { sessionId: 'sess-a' }))
      .rejects.toThrow('POS session not found');
    await expect(createB({
      items: [{ productId: 'p-managed-a', quantity: 1, price: 100 }],
    })).rejects.toThrow('Product p-managed-a not found');
    expect(await snapshot(TENANT_B)).toEqual(before);
  }, 60_000);

  it('rollback: insufficient second line leaves no order/stock/counter burn', async () => {
    const before = await snapshot(TENANT_B);
    await expect(createB({
      items: [
        { productId: 'p-managed-b', quantity: 1, price: 100 },
        { productId: 'p-ic-b', quantity: 99, price: 50.25 },
      ],
    })).rejects.toThrow('Insufficient stock');
    expect(await snapshot(TENANT_B)).toEqual(before);
  }, 60_000);

  it('concurrency: parallel same-session sales both land, distinct displayIds', async () => {
    const dto = () => ({
      items: [{ productId: 'p-managed-b', quantity: 1, price: 100 }],
    });
    const [r1, r2] = await Promise.all([createB(dto()), createB(dto())]);
    const ids = [r1.order.displayId, r2.order.displayId].sort();
    expect(new Set(ids).size).toBe(2);
    const snap = await snapshot(TENANT_B);
    const managed = (snap.products as any[]).find((p) => p.id === 'p-managed-X');
    // seed 10 - sale1 (2 + combo 1) - 2 parallel = 5
    expect(managed.stock).toBe(5);
  }, 60_000);

  it('concurrency: parallel same idempotency key = one order + one replay', async () => {
    const dto = () => ({
      items: [{ productId: 'p-disc-b', quantity: 1, price: 21.35 }],
    });
    const [r1, r2] = await Promise.all([
      createB(dto(), { idempotencyKey: 'key-par' }),
      createB(dto(), { idempotencyKey: 'key-par' }),
    ]);
    expect(r1.order.id).toBe(r2.order.id);
    expect([r1.replayed, r2.replayed].sort()).toEqual([false, true]);
    const again = await createB(dto(), { idempotencyKey: 'key-par' });
    expect(again.replayed).toBe(true);
    expect(again.order.id).toBe(r1.order.id);
  }, 60_000);

  it('concurrency: parallel oversell of IC stock — exactly one wins', async () => {
    // IC physical: seed 5 - sale1 (1 + combo 2) = 2 left.
    const dto = () => ({
      items: [{ productId: 'p-ic-b', quantity: 2, price: 50.25 }],
    });
    const results = await Promise.allSettled([createB(dto()), createB(dto())]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const snap = await snapshot(TENANT_B);
    const ic = (snap.physical as any[]).find((p) => p.productId === 'p-ic-X');
    expect(ic.quantity).toBe(0);
  }, 60_000);
});
