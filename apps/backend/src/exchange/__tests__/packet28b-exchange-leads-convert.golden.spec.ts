import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { StockRouterService } from '../../stock/stock-router.service';
import { ExchangeCreateDrizzleRepository } from '../exchange-create-drizzle.repository';
import { CheckoutLeadsConvertDrizzleRepository } from '../../checkout-leads/checkout-leads-convert-drizzle.repository';

/**
 * Golden embedded-PG, packet28-B 'exchange.create' +
 * 'checkout-leads.convert' (DEC-22, flag OFF in prod):
 * repository-level whole-tx proof on real PostgreSQL + FORCE RLS.
 *  - exchange: parallel exchanges serialise on the original row;
 *    paid credit consumed at most once (600 credit + 400 refund,
 *    second exchange due 600, zero credit), managed reserve held,
 *    Return(EXCHANGE) legs created, original Return Pending.
 *    (Distinct returning quantities: identical parallel exchanges
 *    hit the returns 60s duplicate guard on BOTH paths.)
 *  - leads: 8 parallel converts of one lead -> exactly 1 order,
 *    7 Conflict; capture snapshot exactly once; cross-tenant
 *    claim sees nothing (RLS + tenant predicate).
 *
 * Run: PACKET28B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet28b-exchange-leads-convert.golden --runInBand
 */
const describeGolden =
  process.env.PACKET28B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const router = new StockRouterService(undefined as never);
const resolveStockDecision = (
  m: string | null | undefined,
  op: string,
  im: boolean,
  sync?: boolean,
) => router.resolve(m, op, im, sync);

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
  'ProductCategory', 'User', 'Return', 'ReturnCounter', 'Refund', 'Dispatch',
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


CREATE TYPE "ReturnType" AS ENUM ('FULL','PARTIAL','EXCHANGE');
CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED','IN_TRANSIT','DELIVERED','RECEIVED','RESTOCKED','CLOSED');
CREATE TYPE "ReturnSource" AS ENUM ('STAFF','COURIER','EXCHANGE');
CREATE TYPE "DispatchStatus" AS ENUM ('DISPATCHED','HANDED_OVER','PICKED_UP','IN_TRANSIT','DELIVERED','CANCELLED','RETURNED','PARTIAL');
CREATE TABLE "Return" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "orderId" TEXT NOT NULL, "displayId" TEXT NOT NULL, "type" "ReturnType" NOT NULL, "status" "ReturnStatus" NOT NULL DEFAULT 'REQUESTED', "items" JSONB NOT NULL DEFAULT '[]', "reason" TEXT, "source" "ReturnSource" NOT NULL, "courier" TEXT, "createdBy" TEXT, "courierReturnId" TEXT, "courierStatus" TEXT, "stockReconciled" BOOLEAN NOT NULL DEFAULT false, "stockReconciledAt" TIMESTAMP(3), "receivedAt" TIMESTAMP(3), "receivedById" TEXT, "refundId" TEXT, "exchangeOrderId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE (tenant_id, "displayId"));
CREATE TABLE "ReturnCounter" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "date" TEXT NOT NULL, "seq" INT NOT NULL, PRIMARY KEY (tenant_id, "date"));
CREATE TABLE "Refund" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "orderId" TEXT NOT NULL, "amount" DECIMAL(10,2) NOT NULL, "reason" TEXT, "status" TEXT NOT NULL DEFAULT 'pending', "processedBy" TEXT, "processedAt" TIMESTAMP(3), "notes" TEXT, "method" TEXT, "exchangeOrderId" TEXT, "sourcePaymentId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "Dispatch" (tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, "id" TEXT NOT NULL PRIMARY KEY, "orderId" TEXT, "courier" "CourierService" NOT NULL, "courierInvoiceRef" TEXT, "consignmentId" TEXT, "trackingCode" TEXT, "status" "DispatchStatus" NOT NULL DEFAULT 'DISPATCHED', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);

${TABLES.map(rls).join('\n')}
GRANT SELECT, INSERT, UPDATE, DELETE ON "SourcePlatform" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let exchange: ExchangeCreateDrizzleRepository;
let leads: CheckoutLeadsConvertDrizzleRepository;

async function seed(tenantId: string, s: string) {
  await db.withTenant(tenantId, async (tx) => {
    const ins = (sql: string, params: unknown[] = []) => tx.query(sql, params);
    await ins(
      `INSERT INTO "OrderStatus" (tenant_id, id, name, "isInitial", "sortOrder")
       VALUES ($1,$2,'Pending',true,1),($1,$3,'Confirmed',false,2),
              ($1,$4,'Delivered',false,3),($1,$5,'Return Pending',false,4)`,
      [tenantId, `st-p-${s}`, `st-c-${s}`, `st-d-${s}`, `st-rp-${s}`],
    );
    await ins(
      `INSERT INTO "Product" (tenant_id, id, name, slug, "basePrice",
         "availabilityMode", "manageStock", stock, "reservedStock", "updatedAt")
       VALUES ($1,$2,'Panjabi','panjabi',600,'MANAGED_STOCK',true,10,0,now())`,
      [tenantId, `p1-${s}`],
    );
    await ins(
      `INSERT INTO "Order" (tenant_id, id, "displayId", "statusId", subtotal,
         total, timeline, "guestName", "guestPhone", "createdAt", "updatedAt")
       VALUES ($1,$2,$3,$4,1000,1000,'[]'::jsonb,'A','01700000000',now(),now())`,
      [tenantId, `orig-${s}`, `ORD-260101-000${s}`, `st-d-${s}`],
    );
    await ins(
      `INSERT INTO "OrderItem" (tenant_id, id, "orderId", "productId", quantity, price)
       VALUES ($1,$2,$3,$4,2,500)`,
      [tenantId, `oi-${s}`, `orig-${s}`, `p1-${s}`],
    );
    await ins(
      `INSERT INTO "Payment" (tenant_id, id, "orderId", "gatewayCode", amount, status)
       VALUES ($1,$2,$3,'cash',1000,'PAID')`,
      [tenantId, `pay-${s}`, `orig-${s}`],
    );
    await ins(
      `INSERT INTO "PaymentGateway" (tenant_id, id, code, name, type,
         "paymentOptionType", enabled, "updatedAt")
       VALUES ($1,$2,'cash','Cash','cash','CASH_ON_DELIVERY',true,now())`,
      [tenantId, `gw-${s}`],
    );
    await ins(
      `INSERT INTO "CheckoutLead" (tenant_id, id, "displayId", phone, name,
         status, items, "paymentMethod")
       VALUES ($1,$2,$3,'01700000000','A','PENDING',$4::jsonb,'cash')`,
      [
        tenantId,
        `lead-${s}`,
        `LEAD-260101-000${s}`,
        JSON.stringify([{ productId: `p1-${s}`, quantity: 2, price: 100 }]),
      ],
    );
  });
}

const exchangeCtx = (s: string, displayId: string, returnQty = 1) =>
  ({
    original: {
      id: `orig-${s}`,
      displayId: `ORD-260101-000${s}`,
      statusName: 'Delivered',
      customerId: null,
      customerEmail: null,
      customerPhone: null,
      customerFirstName: null,
      customerLastName: null,
      customerCity: null,
      customerState: null,
      customerZip: null,
      customerCountry: 'BD',
      guestName: 'A',
      guestPhone: '01700000000',
      shippingAddress: {},
    },
    mode: 'FULL',
    displayId,
    items: [{ productId: `p1-${s}`, variantId: null, quantity: 1, price: 600 }],
    shipping: 0,
    discount: 0,
    discountType: 'flat',
    subtotal: 600,
    total: 600,
    paymentOptionType: 'CASH_ON_DELIVERY',
    customerNotes: null,
    officeNotes: null,
    actor: { userId: 'u1', email: 'a@b.c' },
    nowIso: new Date().toISOString(),
    paidConfirmed: null,
    paidAdjustmentReason: null,
    returningItems: [{ productId: `p1-${s}`, quantity: returnQty }],
    returnReason: null,
    resolveStockDecision,
  }) as never;

const leadCtx = (s: string) =>
  ({
    leadId: `lead-${s}`,
    leadDisplayId: `LEAD-260101-000${s}`,
    leadEmail: null,
    leadCtxId: null,
    userId: 'u1',
    userName: 'U',
    displayId: `ORD-260101-100${s}`,
    initialStatus: { id: `st-p-${s}`, name: 'Pending' },
    items: [{ productId: `p1-${s}`, comboId: null, variantId: null, quantity: 2, price: 100 }],
    resolvedCustomerId: null,
    shippingCharge: 0,
    discountAmount: 0,
    discountType: 'flat',
    shippingAddress: {},
    billingAddress: {},
    canonical: {
      channel: 'PHONE_CALL',
      channelEntity: null,
      sourceSlug: null,
      acquisitionType: null,
      channelMappedAt: new Date(),
    },
    customerNotes: null,
    officeNotes: null,
    guestName: 'A',
    guestPhone: '01700000000',
    salesChannel: 'OFFLINE',
    sourcePlatform: 'PHONE',
    sourceType: 'CALL',
    sourceEntity: null,
    salesChannelType: 'OFFLINE',
    marketingChannel: null,
    attributionSnapshot: null,
    paymentOptionType: 'CASH_ON_DELIVERY',
    partialAmount: null,
    paymentMethod: 'cash',
    paymentMode: 'cod',
    accountId: null,
    recognition: {
      firstDeliveredAt: null,
      revenueDate: null,
      revenueDateSource: null,
    },
    resolveStockDecision,
    buildCapture: async (order: { id: string; displayId: string; total: number; createdAt: Date }) => ({
      eventId: `purchase_${order.id}`,
      eventType: 'Purchase',
      orderId: order.displayId,
      eventTime: Math.floor(order.createdAt.getTime() / 1000),
      actionSource: 'phone_call',
      payload: { triggerMode: 'offline', value: order.total, currency: 'BDT' },
      configSnapshot: { currency: 'BDT' },
    }),
    onCaptureError: (err: unknown) => {
      throw err;
    },
  }) as never;

describeGolden('packet28-B exchange.create + checkout-leads.convert golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(`[golden-packet28b] mode=${golden.mode} server=${golden.serverVersion}`);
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
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet28b',
    };
    db = new DatabaseService({ config });
    exchange = new ExchangeCreateDrizzleRepository(db);
    leads = new CheckoutLeadsConvertDrizzleRepository(db);
    await seed(TENANT_A, '1');
    await seed(TENANT_B, '2');
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('exchange parallel: credit consumed once, refund once, reserve held', async () => {
    const results = await Promise.all([
      exchange.createExchange(TENANT_A, exchangeCtx('1', 'Ex-260101-0001')),
      exchange.createExchange(TENANT_A, exchangeCtx('1', 'Ex-260101-0002', 2)),
    ]);
    const credits = results.map((r) => r.settlement.creditApplied).sort();
    expect(credits).toEqual([0, 600]);
    const statuses = results.map((r) => r.settlement.status).sort();
    expect(statuses).toEqual(['SETTLED_DUE', 'SETTLED_REFUND']);
    await db.withTenant(TENANT_A, async (tx) => {
      const refunds = await tx.query(
        `SELECT amount::text AS amount FROM "Refund" WHERE tenant_id = $1`,
        [TENANT_A],
      );
      expect(refunds).toHaveLength(1);
      expect(refunds[0].amount).toBe('400.00');
      const transfers = await tx.query(
        `SELECT amount::text AS amount FROM "Payment"
         WHERE tenant_id = $1 AND "gatewayCode" = 'exchange_transfer'`,
        [TENANT_A],
      );
      expect(transfers).toHaveLength(1);
      expect(transfers[0].amount).toBe('600.00');
      const returns = await tx.query(
        `SELECT type::text AS type FROM "Return" WHERE tenant_id = $1`,
        [TENANT_A],
      );
      expect(returns).toHaveLength(2);
      const product = await tx.query(
        `SELECT "reservedStock" FROM "Product" WHERE tenant_id = $1 AND id = $2`,
        [TENANT_A, 'p1-1'],
      );
      expect(product[0].reservedStock).toBe(2);
      const original = await tx.query(
        `SELECT s.name FROM "Order" o JOIN "OrderStatus" s ON s.id = o."statusId"
         WHERE o.tenant_id = $1 AND o.id = $2`,
        [TENANT_A, 'orig-1'],
      );
      expect(original[0].name).toBe('Return Pending');
    });
  });

  it('leads parallel: 8 converts, exactly one order wins', async () => {
    const settled = await Promise.allSettled(
      Array.from({ length: 8 }, () => leads.convertLead(TENANT_A, leadCtx('1'))),
    );
    const won = settled.filter((r) => r.status === 'fulfilled');
    const lost = settled.filter((r) => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(7);
    for (const r of lost) {
      expect(String((r as PromiseRejectedResult).reason)).toMatch(/PENDING/);
    }
    await db.withTenant(TENANT_A, async (tx) => {
      const orders = await tx.query(
        `SELECT total::text AS total FROM "Order"
         WHERE tenant_id = $1 AND "displayId" = 'ORD-260101-1001'`,
        [TENANT_A],
      );
      expect(orders).toHaveLength(1);
      expect(orders[0].total).toBe('200.00');
      const lead = await tx.query(
        `SELECT status, "convertedOrderId" FROM "CheckoutLead"
         WHERE tenant_id = $1 AND id = 'lead-1'`,
        [TENANT_A],
      );
      expect(lead[0].status).toBe('CONVERTED');
      expect(lead[0].convertedOrderId).toBeTruthy();
      const payments = await tx.query(
        `SELECT p.status::text AS status, p.amount::text AS amount
         FROM "Payment" p JOIN "Order" o ON o.id = p."orderId"
         WHERE p.tenant_id = $1 AND o."displayId" = 'ORD-260101-1001'`,
        [TENANT_A],
      );
      expect(payments).toEqual([{ status: 'PENDING', amount: '200.00' }]);
      const snapshots = await tx.query(
        `SELECT "eventType" FROM "TrackingSnapshot" WHERE tenant_id = $1`,
        [TENANT_A],
      );
      expect(snapshots).toHaveLength(1);
      const product = await tx.query(
        `SELECT "reservedStock" FROM "Product" WHERE tenant_id = $1 AND id = $2`,
        [TENANT_A, 'p1-1'],
      );
      // 2 from exchanges + 2 from the one converted lead.
      expect(product[0].reservedStock).toBe(4);
    });
  });

  it('cross-tenant: tenant B cannot claim tenant A lead or exchange original', async () => {
    await expect(leads.convertLead(TENANT_B, leadCtx('1'))).rejects.toThrow(
      /PENDING/,
    );
    await expect(
      exchange.createExchange(TENANT_B, exchangeCtx('1', 'Ex-260101-9999')),
    ).rejects.toThrow(/Order not found/);
    // Tenant B's own lead still converts cleanly.
    const out = await leads.convertLead(TENANT_B, leadCtx('2'));
    expect(out.orderId).toBeTruthy();
  });
});
