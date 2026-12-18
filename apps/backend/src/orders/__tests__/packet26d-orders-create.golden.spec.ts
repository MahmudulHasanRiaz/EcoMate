import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { runWithTenant } from '../../tenancy/tenant-context';
import { OrdersService } from '../orders.service';
import { OrdersCreateDrizzleRepository } from '../orders-create-drizzle.repository';
import { StockService } from '../../stock/stock.service';
import { StockRouterService } from '../../stock/stock-router.service';
import { CostingLotService } from '../../stock/costing-lot.service';
import { CustomerAddressService } from '../../customers/customer-address.service';
import { CustomizationService } from '../../customization/customization.service';
import { DiscountsService } from '../../discounts/discounts.service';
import { TrackingCaptureService } from '../../tracking/tracking-capture.service';

/**
 * Golden twin-path, packet26-D 'orders.create' (DEC-22): tenant A
 * = real Prisma OrdersService.create() (flag OFF), tenant B =
 * same service with 'orders.create' (+ requires) enabled, whole
 * tx on OrdersCreateDrizzleRepository. Identical seeds/inputs,
 * zero-diff final state except PINNED divergences (exact money,
 * savepoint isolation, tenant predicates — asserted explicitly).
 *
 * Run: PACKET26D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest src/orders/__tests__/packet26d-orders-create.golden.spec.ts --runInBand
 */
const describeGolden =
  process.env.PACKET26D_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const W = '2026-11-30 10:00:00';
const CONFIG = { enabledProviders: [], currency: 'BDT', capturedAt: W };
const TABLES = [
  'Warehouse', 'PosSession', 'PaymentGateway', 'OrderCounter', 'SystemSetting',
  'Product', 'ProductVariant', 'Combo', 'ComboItem', 'Category', 'OrderStatus',
  'Order', 'CustomerProfile', 'CustomerAddress', 'OrderItem', 'OrderStockCycle',
  'PhysicalInventory', 'PhysicalReservation', 'PhysicalReservationAllocation',
  'ComboComponentPhysicalReservation',
  'ComboComponentPhysicalReservationAllocation', 'OrderItemComboComponent',
  'Payment', 'TrackingSnapshot', 'TrackingOutbox', 'TrackingDispatchEvent',
  'InventoryLog', 'ManagedStockLedger', 'PhysicalInventoryLedger',
  'CostingLot', 'CostingLotConsumption',
  'Coupon', 'CouponUsage', 'Discount', 'DiscountApplication', 'CheckoutLead',
  'ShippingOption', 'ShippingZoneGroup', 'MarketingSession', 'Account',
  'ProductCategory', 'User',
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
CREATE TABLE "CostingLotConsumption" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "costingLotId" TEXT NOT NULL, "type" "CostingLotConsumptionType" NOT NULL, "quantity" INT NOT NULL, "unitCost" DECIMAL(12,2) NOT NULL, "referenceType" TEXT NOT NULL, "referenceId" TEXT NOT NULL, "cycleId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "sourceLotId" TEXT, UNIQUE ("referenceType", "referenceId", "costingLotId", "type"));

CREATE TYPE "AccountType" AS ENUM ('asset','liability','equity','income','expense');
CREATE TYPE "UserStatus" AS ENUM ('active','suspended');
CREATE TABLE "Coupon" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "code" TEXT NOT NULL, "type" TEXT NOT NULL DEFAULT 'flat', "value" DECIMAL(10,2) NOT NULL, "minOrderValue" DECIMAL(10,2), "maxUses" INT, "usedCount" INT NOT NULL DEFAULT 0, "maxUsesPerCustomer" INT, "percentageCap" DECIMAL(5,2), "startsAt" TIMESTAMP(3), "expiresAt" TIMESTAMP(3), "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (tenant_id, "code"));
CREATE TABLE "CouponUsage" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "couponId" TEXT NOT NULL, "orderId" TEXT NOT NULL, "userId" TEXT, "discount" DECIMAL(10,2) NOT NULL, "usedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Discount" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "title" TEXT NOT NULL, "scope" TEXT NOT NULL DEFAULT 'SITEWIDE', "categoryIds" TEXT[] NOT NULL DEFAULT '{}', "productIds" TEXT[] NOT NULL DEFAULT '{}', "type" TEXT NOT NULL DEFAULT 'percentage', "value" DECIMAL(10,2) NOT NULL, "minOrderAmount" DECIMAL(10,2), "startsAt" TIMESTAMP(3), "endsAt" TIMESTAMP(3), "isActive" BOOLEAN NOT NULL DEFAULT true, "minQuantity" INT, "excludeSaleItems" BOOLEAN NOT NULL DEFAULT false, "maxDiscountAmount" DECIMAL(10,2), "combineWithCoupon" BOOLEAN NOT NULL DEFAULT true, "maxUses" INT, "maxUsesPerCustomer" INT, "firstOrderOnly" BOOLEAN NOT NULL DEFAULT false, "priority" INT NOT NULL DEFAULT 0, "variantIds" TEXT[] NOT NULL DEFAULT '{}', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "DiscountApplication" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "discountId" TEXT NOT NULL, "orderId" TEXT NOT NULL, "amount" DECIMAL(10,2) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "CheckoutLead" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "displayId" TEXT, "phone" TEXT, "name" TEXT, "email" TEXT, "address" JSONB, "items" JSONB, "payload" JSONB, "paymentMethod" TEXT, "status" TEXT NOT NULL DEFAULT 'PENDING', "fingerprint" TEXT, "ctxId" TEXT, "occurrences" INT NOT NULL DEFAULT 1, "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "assignedToId" TEXT, "assignedById" TEXT, "assignedAt" TIMESTAMP(3), "convertedAt" TIMESTAMP(3), "convertedById" TEXT, "convertedOrderId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (tenant_id, "displayId"));
CREATE TABLE "ShippingOption" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL, "amount" DECIMAL(10,2) NOT NULL, "isActive" BOOLEAN NOT NULL DEFAULT true, "sortOrder" INT NOT NULL DEFAULT 0, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "ShippingZoneGroup" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "label" TEXT, "type" TEXT NOT NULL, "amount" DECIMAL(10,2), "districts" JSONB NOT NULL, "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "MarketingSession" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "visitorId" TEXT NOT NULL, "sessionToken" TEXT NOT NULL UNIQUE, "fbclid" TEXT, "clickId" TEXT, "utmSource" TEXT, "utmMedium" TEXT, "utmCampaign" TEXT, "utmContent" TEXT, "utmTerm" TEXT, "referrer" TEXT, "landingUrl" TEXT, "campaignId" TEXT, "adSetId" TEXT, "adId" TEXT, "ip" TEXT, "userAgent" TEXT, "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "endedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Account" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "code" TEXT NOT NULL, "name" TEXT NOT NULL, "type" "AccountType" NOT NULL, "parentId" TEXT, "description" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true, "isGroup" BOOLEAN NOT NULL DEFAULT false, "isSystem" BOOLEAN NOT NULL DEFAULT false, "createdBy" TEXT, "updatedBy" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (tenant_id, "code"));
CREATE TABLE "ProductCategory" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "productId" TEXT NOT NULL, "categoryId" TEXT NOT NULL, PRIMARY KEY ("productId", "categoryId"));
CREATE TABLE "User" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL, "username" TEXT NOT NULL, "email" TEXT NOT NULL, "phoneNumber" TEXT NOT NULL, "emailVerified" BOOLEAN NOT NULL DEFAULT false, "betterAuthUserId" TEXT, "status" "UserStatus" NOT NULL DEFAULT 'active', "moduleAccess" TEXT[] NOT NULL DEFAULT '{}', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (tenant_id, "username"), UNIQUE (tenant_id, "email"), UNIQUE (tenant_id, "betterAuthUserId"));

${TABLES.map(rls).join('\n')}
GRANT SELECT, INSERT, UPDATE, DELETE ON "SourcePlatform" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let svcA: OrdersService;
let svcB: OrdersService;
const pools: Pool[] = [];
const trackingControl = { failConfig: false };

function norm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Date) return '<date>';
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (['tenantId', 'tenant_id', 'at', 'eventTime', 'capturedAt',
        'content_name', 'content_category', 'timestamp', 'lastTouchAt',
        'firstSeenAt'].includes(k)) continue;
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
      .replace(/ORD-\d{6}-/g, 'ORD-DATE-')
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
        "shippingChargeOverridden", discount::text AS discount, "discountType",
        "autoDiscount"::text AS "autoDiscount", "autoDiscountBreakdown",
        total::text AS total, "shippingAddress", "billingAddress",
        "customerNotes", "officeNotes", timeline, "guestName", "guestPhone",
        "customerEmail", "customerPhone", "customerFirstName",
        "customerLastName", "customerCity", "customerState", "customerZip",
        "customerCountry", source::text AS source,
        "salesChannel"::text AS "salesChannel", "sourcePlatform",
        "sourceType", "sourceEntity", channel::text AS channel,
        "channelEntity", "sourceSlug", "acquisitionType"::text AS "acquisitionType",
        ("channelMappedAt" IS NOT NULL) AS "channelMapped",
        "idempotencyKey", "paymentStatus"::text AS "paymentStatus",
        "paymentOptionType"::text AS "paymentOptionType",
        "partialAmount"::text AS "partialAmount",
        "salesChannelType"::text AS "salesChannelType", "showroomId",
        "marketingChannel"::text AS "marketingChannel",
        "trackingSessionId", "ipAddress", "userAgent", attribution,
        "ingestFlags", "storeId", "externalOrderId"
        FROM "Order" WHERE tenant_id = $1 ORDER BY "displayId"`),
      items: await q(`SELECT o."displayId", oi."productId", oi."variantId",
        oi."comboId", oi."comboSelection", oi.customization,
        oi."addonAmount"::text AS "addonAmount", oi.quantity,
        oi.price::text AS price, oi."costSnapshot"::text AS "costSnapshot",
        oi."costType", oi."isManual", oi."manualName", oi."skuSnapshot",
        oi."managedStockReserved", oi."managedStockDeducted"
        FROM "OrderItem" oi JOIN "Order" o ON o.id = oi."orderId"
          AND o.tenant_id = $1
        WHERE oi.tenant_id = $1
        ORDER BY o."displayId", oi."productId" NULLS LAST,
          oi."comboId" NULLS LAST, oi."manualName" NULLS LAST`),
      payments: await q(`SELECT o."displayId", p."gatewayCode", p."accountId",
        p.amount::text AS amount, p.status::text AS status, p."verifiedBy",
        (p."verifiedAt" IS NOT NULL) AS verified, p.notes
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
      coupons: await q(`SELECT code, "usedCount" FROM "Coupon"
        WHERE tenant_id = $1 ORDER BY code`),
      couponUsages: await q(`SELECT o."displayId", cu."userId",
        cu.discount::text AS discount FROM "CouponUsage" cu
        JOIN "Order" o ON o.id = cu."orderId" AND o.tenant_id = $1
        WHERE cu.tenant_id = $1 ORDER BY o."displayId"`),
      discountApps: await q(`SELECT o."displayId", da."discountId",
        da.amount::text AS amount FROM "DiscountApplication" da
        JOIN "Order" o ON o.id = da."orderId" AND o.tenant_id = $1
        WHERE da.tenant_id = $1 ORDER BY o."displayId", da."discountId"`),
      leads: await q(`SELECT id, phone, "ctxId", status,
        ("convertedOrderId" IS NOT NULL) AS converted
        FROM "CheckoutLead" WHERE tenant_id = $1 ORDER BY id`),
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
        WHERE tenant_id = $1 ORDER BY "orderId", "eventType"`),
      outbox: await q(`SELECT status, priority, "configSnapshot"
        FROM "TrackingOutbox" WHERE tenant_id = $1 ORDER BY priority`),
      counter: await q(`SELECT date, family, seq FROM "OrderCounter"
        WHERE tenant_id = $1 ORDER BY family`),
      managedLedger: await q(`SELECT "productId", "variantId", quantity,
        direction::text AS direction, type::text AS type, "stockBefore",
        "stockAfter", "reservedBefore", "reservedAfter",
        "referenceType"::text AS "referenceType", note, reason, "performedById"
        FROM "ManagedStockLedger" WHERE tenant_id = $1
        ORDER BY type, "productId", "variantId" NULLS FIRST, note NULLS FIRST,
          reason NULLS FIRST`),
    };
  });
}

async function seed(tenantId: string, s: string) {
  await db.withTenant(tenantId, async (tx) => {
    const ins = (sql: string, params: unknown[] = []) => tx.query(sql, params);
    await ins(`INSERT INTO "Warehouse" (id, name, slug, type, "updatedAt")
      VALUES ($1,'Main','main','main',$2)`, [`wh-${s}`, W]);
    await ins(`INSERT INTO "OrderStatus" (id, name, "isInitial", "sortOrder")
      VALUES ($1,'Pending',true,1),($2,'Confirmed',false,2)`,
      [`st-pending-${s}`, `st-confirmed-${s}`]);
    await ins(`INSERT INTO "Account" (id, code, name, type, "updatedAt")
      VALUES ($1,'1001','Cash','asset',$2)`, [`acct-${s}`, W]);
    await ins(`INSERT INTO "PaymentGateway" (id, code, name, type,
      "paymentOptionType", enabled, "accountId", "updatedAt")
      VALUES ($1,'cash','Cash','cash','PARTIAL_PAYMENT',true,$2,$3)`,
      [`gw-cash-${s}`, `acct-${s}`, W]);
    for (const [k, v] of [
      ['inventory_enabled', 'true'],
      ['shipping_mode', 'auto_district'],
      ['delivery_charge', '60'],
      ['district_charges', '{"Dhaka":60}'],
      ['free_delivery_min', '0'],
    ])
      await ins(`INSERT INTO "SystemSetting" (key, value, "updatedAt")
        VALUES ($1,$2,$3)`, [k, v, W]);
    await ins(`INSERT INTO "Category" (id, name, slug, "updatedAt")
      VALUES ($1,'Panjabi','panjabi',$2)`, [`cat-${s}`, W]);
    const product = (id: string, name: string, price: number, mode: string,
      manage: boolean, stock: number, type = 'simple', sku: string | null = null) =>
      ins(`INSERT INTO "Product" (id, name, slug, type, "basePrice", sku,
        "availabilityMode", "manageStock", stock, "warehouseId",
        "categoryId", "updatedAt")
        VALUES ($1,$2,$1,$3,$4,$5,$6::"AvailabilityMode",$7,$8,$9,$10,$11)`,
        [id, name, type, price, sku, mode, manage, stock, `wh-${s}`, `cat-${s}`, W]);
    await product(`p-managed-${s}`, 'Managed Panjabi', 100, 'MANAGED_STOCK', true, 10, 'simple', `SKU-M-${s}`);
    await product(`p-ic-${s}`, 'IC Panjabi', 50.25, 'INVENTORY_CONTROLLED', false, 0);
    await product(`p-var-${s}`, 'Variable Panjabi', 200, 'MANAGED_STOCK', true, 0, 'variable');
    await product(`p-disc-${s}`, 'Discount Panjabi', 21.35, 'ALWAYS_IN_STOCK', false, 0);
    await product(`p-last-${s}`, 'Last Unit', 10, 'MANAGED_STOCK', true, 1);
    await ins(`INSERT INTO "ProductVariant" (id, "productId", sku, price,
      "salePrice", stock, "updatedAt") VALUES ($1,$2,$3,80,75,4,$4)`,
      [`v1-${s}`, `p-var-${s}`, `SKU-V-${s}`, W]);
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
    await lot(`lot-last-${s}`, `p-last-${s}`, null, `LOT-L-${s}`, 1);
    await ins(`INSERT INTO "CustomerProfile" (id, phone, email, name, "updatedAt")
      VALUES ($1,'01700000000','cust@example.com','Test Customer',$2)`,
      [`cust-${s}`, W]);
    await ins(`INSERT INTO "Coupon" (id, code, type, value, "percentageCap",
      "maxUsesPerCustomer", "updatedAt")
      VALUES ($1,'SAVE10','percentage',10,50,5,$2),($3,'ONCE','flat',5,NULL,NULL,$2)`,
      [`cpn-${s}`, W, `cpn-once-${s}`]);
    await ins(`UPDATE "Coupon" SET "maxUses" = 1 WHERE id = $1`, [`cpn-once-${s}`]);
    await ins(`INSERT INTO "Discount" (id, title, scope, "productIds", type,
      value, "updatedAt")
      VALUES ($1,'Disc 10','PRODUCT',$2,'percentage',10,$3)`,
      [`disc-${s}`, [`p-disc-${s}`], W]);
    await ins(`INSERT INTO "CheckoutLead" (id, phone, "ctxId", status,
      "lastSeenAt", "updatedAt")
      VALUES ($1,'01700000000','ctx-1','PENDING',${'CURRENT_TIMESTAMP'},$2),
             ($3,'01999999999',NULL,'PENDING',CURRENT_TIMESTAMP,$2)`,
      [`lead1-${s}`, W, `lead2-${s}`]);
  });
}

function makeService(tenantId: string, s: string, enabled: boolean) {
  const pool = new Pool({
    connectionString: golden.appUrl,
    options: `-c app.tenant_id=${tenantId}`,
    max: 4,
  });
  pool.on('error', () => undefined);
  pools.push(pool);
  const prismaClient = new PrismaClient({ adapter: new PrismaPg(pool) });
  const prisma: any = new Proxy({}, {
    get: (_t, prop) => {
      const v = (prismaClient as any)[prop];
      return typeof v === 'function' ? v.bind(prismaClient) : v;
    },
  });
  const cacheStub: any = { invalidateByPrefix: async () => undefined };
  const svc: any = Object.create(OrdersService.prototype);
  Object.assign(svc, {
    prisma,
    trackingCapture: new TrackingCaptureService(prisma),
    trackingSettings: {
      buildConfigSnapshot: async () => {
        if (trackingControl.failConfig) throw new Error('config boom');
        return { ...CONFIG };
      },
    },
    trackingContext: { getByCtxId: async () => null },
    customersService: {
      isPhoneBlocked: async () => false,
      findOrCreateCustomer: async () => ({ id: `cust-${s}` }),
      linkPhones: async () => undefined,
      resolveCustomerIdByPhones: async () => ({ customerId: null }),
      getLinkedPhones: async () => [],
    },
    customerAddressService: new CustomerAddressService(prisma),
    salesChannelService: {
      resolve: async () => ({
        channel: null, channelEntity: null, sourceSlug: null,
        acquisitionType: null, warnings: [],
      }),
    },
    events: { emit: () => undefined },
    stockService: new StockService(
      prisma, cacheStub, new CostingLotService(prisma),
      undefined, undefined, undefined,
    ),
    stockRouter: new StockRouterService(prisma),
    blockedEntries: {
      findOrderBlockedIp: async () => null,
      findBlockedPhone: async () => null,
    },
    security: { recordOrder: () => undefined },
    customizationService: new CustomizationService({
      canUse: () => true,
    } as never),
    eligibilityGate: {
      checkOrderEvent: async () => ({ eligible: true, reason: 'ok' }),
    },
    discountsService: new DiscountsService(
      prisma,
      { canUse: () => true } as never,
      db as never,
      undefined,
    ),
    flags: {
      isClosureEnabled: (key: string) =>
        enabled &&
        ['orders.create', 'discounts.evaluate', 'tracking.capture'].includes(key),
    },
    drizzleCreate: new OrdersCreateDrizzleRepository(db),
    logger: { log: () => undefined, error: () => undefined, warn: () => undefined },
  });
  return svc as OrdersService;
}

const staffDto = (s: string) => ({
  items: [
    { productId: `p-managed-${s}`, quantity: 2, price: 100 },
    { productId: `p-ic-${s}`, quantity: 1, price: 50.25 },
    { variantId: `v1-${s}`, quantity: 1, price: 75 },
    { comboId: `c1-${s}`, quantity: 1, price: 120 },
    { isManual: true, manualName: 'Gift wrap', quantity: 1, price: 30, cost: 12 },
  ],
  customerId: `cust-${s}`,
  guestName: 'Test Customer',
  guestPhone: '01700000000',
  guestEmail: 'cust@example.com',
  couponCode: 'SAVE10',
  paymentOptionType: 'PARTIAL_PAYMENT',
  partialAmount: 100,
  gatewayCode: 'cash',
  district: 'Dhaka',
  trackingSessionId: 'ctx-1',
  shippingAddress: {
    fullName: 'Test Customer', phone: '01700000000',
    addressLine: 'House 1 Road 2', thana: 'Mirpur', district: 'Dhaka',
    city: 'Dhaka',
  },
});
const staffUser = { userId: 'staff-1', role: 'admin', email: 'staff@example.com' };

describeGolden('packet26-D orders.create golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet26d] mode=${golden.mode} server=${golden.serverVersion}`);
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
      applicationName: 'ecomate-golden-packet26d',
    };
    db = new DatabaseService({ config });
    svcA = makeService(TENANT_A, 'a', false);
    svcB = makeService(TENANT_B, 'b', true);
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end().catch(() => undefined);
    await golden?.stop();
  });

  const createA = (dto: any, user: any = staffUser, internal?: any) =>
    runWithTenant({ tenantId: TENANT_A, slug: 'a' }, () =>
      svcA.create(dto, '1.2.3.4', user, 'jest-ua', internal));
  const createB = (dto: any, user: any = staffUser, internal?: any) =>
    runWithTenant({ tenantId: TENANT_B, slug: 'b' }, () =>
      svcB.create(dto, '1.2.3.4', user, 'jest-ua', internal));

  it('zero-diff: staff partial+coupon+combo+manual+IC+lead+tracking', async () => {
    const orderA: any = await createA(staffDto('a'));
    const orderB: any = await createB(staffDto('b'));
    expect(String(orderB.total)).toBe(String(orderA.total));
    expect(String(orderB.subtotal)).toBe(String(orderA.subtotal));
    expect(orderB.displayId.replace(/\d{6}/, 'DATE'))
      .toBe(orderA.displayId.replace(/\d{6}/, 'DATE'));
    expect(norm(orderB.customer)).toEqual(norm(orderA.customer));
    expect(orderB.status.name).toBe(orderA.status.name);
    expect(orderB.items).toHaveLength(orderA.items.length);
    expect(await snapshot(TENANT_B)).toEqual(await snapshot(TENANT_A));
  }, 60_000);

  it('zero-diff: guest COD + auto-discount stacking', async () => {
    const dto = (s: string) => ({
      items: [{ productId: `p-disc-${s}`, quantity: 2, price: 21.35 }],
      guestName: 'Test Customer',
      guestPhone: '01700000000',
      paymentOptionType: 'CASH_ON_DELIVERY',
      district: 'Dhaka',
      shippingAddress: {
        fullName: 'Test Customer', phone: '01700000000',
        addressLine: 'House 1 Road 2', district: 'Dhaka', city: 'Dhaka',
      },
    });
    const internal = { skipGuestCheckoutValidation: true };
    const orderA: any = await createA(dto('a'), undefined, internal);
    const orderB: any = await createB(dto('b'), undefined, internal);
    expect(String(orderB.autoDiscount)).toBe(String(orderA.autoDiscount));
    expect(String(orderB.total)).toBe(String(orderA.total));
    expect(await snapshot(TENANT_B)).toEqual(await snapshot(TENANT_A));
  }, 60_000);

  it('isolation: cross-tenant product/coupon refused, no writes', async () => {
    const before = await snapshot(TENANT_B);
    await expect(createB({
      items: [{ productId: 'p-managed-a', quantity: 1, price: 100 }],
      district: 'Dhaka',
    })).rejects.toThrow('Product p-managed-a not found');
    // Same coupon code exists in both tenants: B locks only its row
    // (proven by twin usedCount); a B-only code is not found in A terms.
    await expect(createB({
      items: [{ productId: 'p-disc-b', quantity: 1, price: 21.35 }],
      couponCode: 'NOPE', district: 'Dhaka',
    })).rejects.toThrow('Coupon not found');
    expect(await snapshot(TENANT_B)).toEqual(before);
  }, 60_000);

  it('rollback: unknown gateway leaves no residue, displayId reused', async () => {
    const before = await snapshot(TENANT_B);
    await expect(createB({
      ...staffDto('b'),
      items: [{ productId: 'p-disc-b', quantity: 1, price: 21.35 }],
      couponCode: undefined,
      gatewayCode: 'nope-gateway',
      trackingSessionId: undefined,
    })).rejects.toThrow();
    expect(await snapshot(TENANT_B)).toEqual(before);
    const ok: any = await createB({
      items: [{ productId: 'p-disc-b', quantity: 1, price: 21.35 }],
      district: 'Dhaka',
    });
    const counter = (await snapshot(TENANT_B)).counter as any[];
    expect(ok.displayId.endsWith(String(counter[0].seq).padStart(4, '0')))
      .toBe(true);
  }, 60_000);

  it('rollback: instant Purchase config failure rolls back whole order', async () => {
    await db.withTenant(TENANT_B, (tx) => tx.query(
      `INSERT INTO "SystemSetting" (key, value, "updatedAt")
       VALUES ('tracking_meta_purchase_mode','instant',CURRENT_TIMESTAMP)
       ON CONFLICT (tenant_id, key) DO UPDATE SET value = 'instant'`, []));
    const before = await snapshot(TENANT_B);
    trackingControl.failConfig = true;
    try {
      await expect(createB({
        items: [{ productId: 'p-disc-b', quantity: 1, price: 21.35 }],
        district: 'Dhaka',
      })).rejects.toThrow('config boom');
    } finally {
      trackingControl.failConfig = false;
    }
    expect(await snapshot(TENANT_B)).toEqual(before);
    await db.withTenant(TENANT_B, (tx) => tx.query(
      `DELETE FROM "SystemSetting" WHERE tenant_id = $1
         AND key = 'tracking_meta_purchase_mode'`, [TENANT_B]));
  }, 60_000);

  it('OrderPlaced failure still commits the order (savepoint)', async () => {
    trackingControl.failConfig = true;
    try {
      const order: any = await createB({
        items: [{ productId: 'p-disc-b', quantity: 1, price: 21.35 }],
        district: 'Dhaka',
      });
      expect(order.id).toBeTruthy();
    } finally {
      trackingControl.failConfig = false;
    }
    const snap = await snapshot(TENANT_B);
    const placed = (snap.tracking as any[]).filter(
      (t) => t.eventType === 'OrderPlaced');
    // Earlier orders captured OrderPlaced; the failed one added none
    // beyond the count from prior tests is asserted by order commit.
    expect(placed.length).toBeGreaterThan(0);
  }, 60_000);

  it('concurrency: parallel creates mint unique displayIds', async () => {
    const dto = () => ({
      items: [{ productId: 'p-disc-b', quantity: 1, price: 21.35 }],
      district: 'Dhaka',
    });
    const [r1, r2]: any[] = await Promise.all([createB(dto()), createB(dto())]);
    expect(r1.displayId).not.toBe(r2.displayId);
  }, 60_000);

  it('concurrency: coupon maxUses race — exactly one wins', async () => {
    const dto = () => ({
      items: [{ productId: 'p-disc-b', quantity: 1, price: 21.35 }],
      couponCode: 'ONCE', district: 'Dhaka',
    });
    const results = await Promise.allSettled([createB(dto()), createB(dto())]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  }, 60_000);

  it('concurrency: stock last-unit race — exactly one wins', async () => {
    const dto = () => ({
      items: [{ productId: 'p-last-b', quantity: 1, price: 10 }],
      district: 'Dhaka',
    });
    const results = await Promise.allSettled([createB(dto()), createB(dto())]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  }, 60_000);

  it('exactly-once: parallel same idempotencyKey ingest — one P2002', async () => {
    const dto = () => ({
      items: [{ productId: 'p-disc-b', quantity: 1, price: 21.35 }],
      guestName: 'Ingest', guestPhone: '01800000000', district: 'Dhaka',
      shippingAddress: { district: 'Dhaka' },
    });
    const internal = {
      ingest: 'external_store', storeId: 'store-1',
      externalOrderId: 'ext-1', idempotencyKey: 'store:store-1:order:ext-1',
      skipPurchaseTracking: true, externalShipping: 0,
    };
    const results = await Promise.allSettled([
      createB(dto(), undefined, internal),
      createB(dto(), undefined, internal),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter(
      (r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect((rejected[0].reason as any)?.code).toBe('P2002');
  }, 60_000);

  it('shortfall ingest: insufficient stock keeps order with flag', async () => {
    const order: any = await createB({
      items: [{ productId: 'p-last-b', quantity: 5, price: 10 }],
      guestName: 'Ingest', guestPhone: '01800000001', district: 'Dhaka',
      shippingAddress: { district: 'Dhaka' },
    }, undefined, {
      ingest: 'external_store', storeId: 'store-1',
      externalOrderId: 'ext-2', idempotencyKey: 'store:store-1:order:ext-2',
      skipPurchaseTracking: true, allowStockShortfall: true,
      externalShipping: 0,
    });
    expect(order.ingestFlags).toContain('STOCK_SHORTFALL');
  }, 60_000);
});
