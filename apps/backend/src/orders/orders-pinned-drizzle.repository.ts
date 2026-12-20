import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { isInventoryManagementEnabledInTx } from '../stock/stock-read-drizzle';
import {
  fulfillAllocatedInTx,
  operateManagedInTx,
} from '../stock/stock-write-drizzle.repository';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  colsSql,
  mapSpecRow,
  rethrowMapped,
  NOW_UTC,
  type ColSpec,
} from './orders-drizzle.repository';

/**
 * Pinned-leg conversion (stores+orders lane): the remaining
 * Prisma-only closures in OrdersService, as parameterized pure
 * SQL on the withTenant tx (RLS GUC + explicit tenant_id = $1
 * on every query, defence in depth). Money columns are pinned
 * ::text and mapped to Prisma.Decimal exact (never float);
 * TIMESTAMP(3) reads AT TIME ZONE 'UTC' (Prisma wall-time
 * reading); enum columns ::text; counts ::int/::text->Number.
 * Errors 23505/23503 map to P2002/P2003 shapes callers check.
 */

export type PinnedTx = Pick<TenantTx, 'query'>;
type Row = Record<string, any>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;

export const ORDER_STATUS_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
  ['color', 'color', 'v'],
  ['nextStatuses', 'nextStatuses', 'j'],
  ['isInitial', 'isInitial', 'v'],
  ['isFinal', 'isFinal', 'v'],
  ['sortOrder', 'sortOrder', 'v'],
  ['createdAt', 'createdAt', 't'],
];

export const ORDER_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['displayId', 'displayId', 'v'],
  ['kind', 'kind', 'e'],
  ['returnOfOrderId', 'returnOfOrderId', 'v'],
  ['exchangeOfOrderId', 'exchangeOfOrderId', 'v'],
  ['exchangeScope', 'exchangeScope', 'v'],
  ['returnedAt', 'returnedAt', 'T'],
  ['firstDeliveredAt', 'firstDeliveredAt', 'T'],
  ['revenueDate', 'revenueDate', 'T'],
  ['revenueDateSource', 'revenueDateSource', 'v'],
  ['stockRestored', 'stockRestored', 'v'],
  ['customerId', 'customerId', 'v'],
  ['statusId', 'statusId', 'v'],
  ['subtotal', 'subtotal', 'd'],
  ['shippingCharge', 'shippingCharge', 'd'],
  ['discount', 'discount', 'd'],
  ['discountType', 'discountType', 'v'],
  ['autoDiscount', 'autoDiscount', 'd'],
  ['autoDiscountBreakdown', 'autoDiscountBreakdown', 'j'],
  ['total', 'total', 'd'],
  ['shippingAddress', 'shippingAddress', 'j'],
  ['billingAddress', 'billingAddress', 'j'],
  ['customerNotes', 'customerNotes', 'v'],
  ['officeNotes', 'officeNotes', 'v'],
  ['courierService', 'courierService', 'e'],
  ['courierConsignmentId', 'courierConsignmentId', 'v'],
  ['courierTrackingCode', 'courierTrackingCode', 'v'],
  ['courierStatus', 'courierStatus', 'v'],
  ['assignedToId', 'assignedToId', 'v'],
  ['assignedAt', 'assignedAt', 'T'],
  ['timeline', 'timeline', 'j'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
  ['guestName', 'guestName', 'v'],
  ['guestPhone', 'guestPhone', 'v'],
  ['secondaryPhone', 'secondaryPhone', 'v'],
  ['customerEmail', 'customerEmail', 'v'],
  ['customerPhone', 'customerPhone', 'v'],
  ['customerFirstName', 'customerFirstName', 'v'],
  ['customerLastName', 'customerLastName', 'v'],
  ['customerCity', 'customerCity', 'v'],
  ['customerState', 'customerState', 'v'],
  ['customerZip', 'customerZip', 'v'],
  ['customerCountry', 'customerCountry', 'v'],
  ['paymentOptionType', 'paymentOptionType', 'e'],
  ['source', 'source', 'e'],
  ['salesChannel', 'salesChannel', 'e'],
  ['sourcePlatform', 'sourcePlatform', 'v'],
  ['sourceType', 'sourceType', 'v'],
  ['sourceEntity', 'sourceEntity', 'v'],
  ['channel', 'channel', 'e'],
  ['channelEntity', 'channelEntity', 'v'],
  ['sourceSlug', 'sourceSlug', 'v'],
  ['acquisitionType', 'acquisitionType', 'e'],
  ['channelMappedAt', 'channelMappedAt', 'T'],
  ['posSessionId', 'posSessionId', 'v'],
  ['idempotencyKey', 'idempotencyKey', 'v'],
  ['paymentStatus', 'paymentStatus', 'e'],
  ['paymentProof', 'paymentProof', 'j'],
  ['partialAmount', 'partialAmount', 'D'],
  ['viewToken', 'viewToken', 'v'],
  ['trackingSessionId', 'trackingSessionId', 'v'],
  ['selectedShippingOptionId', 'selectedShippingOptionId', 'v'],
  ['shippingChargeOverridden', 'shippingChargeOverridden', 'v'],
  ['shippingCost', 'shippingCost', 'D'],
  ['shippingCostSource', 'shippingCostSource', 'v'],
  ['trashedAt', 'trashedAt', 'T'],
  ['exchangedCreditAmount', 'exchangedCreditAmount', 'D'],
  ['settlementStatus', 'settlementStatus', 'v'],
  ['settlementDelta', 'settlementDelta', 'D'],
  ['settlementSettledAt', 'settlementSettledAt', 'T'],
  ['ipAddress', 'ipAddress', 'v'],
  ['userAgent', 'userAgent', 'v'],
  ['attribution', 'attribution', 'j'],
  ['salesChannelType', 'salesChannelType', 'e'],
  ['showroomId', 'showroomId', 'v'],
  ['marketingChannel', 'marketingChannel', 'e'],
  ['storeId', 'storeId', 'v'],
  ['externalOrderId', 'externalOrderId', 'v'],
  ['storeMetadata', 'storeMetadata', 'j'],
];

export const ORDER_ITEM_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderId', 'orderId', 'v'],
  ['productId', 'productId', 'v'],
  ['variantId', 'variantId', 'v'],
  ['comboId', 'comboId', 'v'],
  ['comboSelection', 'comboSelection', 'j'],
  ['customization', 'customization', 'j'],
  ['addonAmount', 'addonAmount', 'D'],
  ['addonCostAmount', 'addonCostAmount', 'D'],
  ['quantity', 'quantity', 'v'],
  ['price', 'price', 'd'],
  ['costSnapshot', 'costSnapshot', 'D'],
  ['costType', 'costType', 'v'],
  ['isManual', 'isManual', 'v'],
  ['manualName', 'manualName', 'v'],
  ['skuSnapshot', 'skuSnapshot', 'v'],
  ['managedStockReserved', 'managedStockReserved', 'v'],
  ['managedStockDeducted', 'managedStockDeducted', 'v'],
  ['sourceWarehouseId', 'sourceWarehouseId', 'v'],
  ['sourceOrderItemId', 'sourceOrderItemId', 'v'],
  ['createdAt', 'createdAt', 't'],
];

export const PAYMENT_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderId', 'orderId', 'v'],
  ['gatewayCode', 'gatewayCode', 'v'],
  ['accountId', 'accountId', 'v'],
  ['amount', 'amount', 'd'],
  ['transactionId', 'transactionId', 'v'],
  ['providerPaymentId', 'providerPaymentId', 'v'],
  ['screenshot', 'screenshot', 'v'],
  ['account', 'account', 'v'],
  ['recordedBy', 'recordedBy', 'v'],
  ['submittedBy', 'submittedBy', 'v'],
  ['recordedAt', 'recordedAt', 't'],
  ['status', 'status', 'e'],
  ['verifiedBy', 'verifiedBy', 'v'],
  ['verifiedAt', 'verifiedAt', 'T'],
  ['verificationSource', 'verificationSource', 'v'],
  ['notes', 'notes', 'v'],
  ['feeAmount', 'feeAmount', 'D'],
  ['sourceOrderId', 'sourceOrderId', 'v'],
  ['appliedCreditAmount', 'appliedCreditAmount', 'D'],
  ['sourcePaymentId', 'sourcePaymentId', 'v'],
  ['journalEntryId', 'journalEntryId', 'v'],
  ['reversalJournalEntryId', 'reversalJournalEntryId', 'v'],
  ['createdAt', 'createdAt', 't'],
];

export const DISPATCH_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderId', 'orderId', 'v'],
  ['courier', 'courier', 'e'],
  ['courierInvoiceRef', 'courierInvoiceRef', 'v'],
  ['consignmentId', 'consignmentId', 'v'],
  ['trackingCode', 'trackingCode', 'v'],
  ['trackingUrl', 'trackingUrl', 'v'],
  ['status', 'status', 'e'],
  ['courierStatus', 'courierStatus', 'v'],
  ['courierStatusAt', 'courierStatusAt', 'T'],
  ['courierAmount', 'courierAmount', 'D'],
  ['courierCancelRef', 'courierCancelRef', 'v'],
  ['courierCancelAt', 'courierCancelAt', 'T'],
  ['courierCancelResponse', 'courierCancelResponse', 'j'],
  ['courierCancelMode', 'courierCancelMode', 'e'],
  ['panelCancelConfirmedAt', 'panelCancelConfirmedAt', 'T'],
  ['panelCancelConfirmedBy', 'panelCancelConfirmedBy', 'v'],
  ['credentialSetId', 'credentialSetId', 'v'],
  ['courierStoreShopId', 'courierStoreShopId', 'v'],
  ['lastSyncedAt', 'lastSyncedAt', 'T'],
  ['handedOverAt', 'handedOverAt', 'T'],
  ['pickedUpAt', 'pickedUpAt', 'T'],
  ['deliveredAt', 'deliveredAt', 'T'],
  ['productMapping', 'productMapping', 'j'],
  ['notes', 'notes', 'v'],
  ['flaggedAt', 'flaggedAt', 'T'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

export const SHIPMENT_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderId', 'orderId', 'v'],
  ['trackingNo', 'trackingNo', 'v'],
  ['courier', 'courier', 'v'],
  ['status', 'status', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

export const CUSTOMER_PROFILE_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['betterAuthUserId', 'betterAuthUserId', 'v'],
  ['externalId', 'externalId', 'v'],
  ['phone', 'phone', 'v'],
  ['email', 'email', 'v'],
  ['name', 'name', 'v'],
  ['dateOfBirth', 'dateOfBirth', 'T'],
  ['company', 'company', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
  ['lastOrderIp', 'lastOrderIp', 'v'],
  ['lastOrderAt', 'lastOrderAt', 'T'],
];

export const USER_PROFILE_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['firstName', 'firstName', 'v'],
  ['lastName', 'lastName', 'v'],
  ['username', 'username', 'v'],
  ['email', 'email', 'v'],
  ['phoneNumber', 'phoneNumber', 'v'],
  ['emailVerified', 'emailVerified', 'v'],
  ['betterAuthUserId', 'betterAuthUserId', 'v'],
  ['status', 'status', 'e'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

export const PRODUCT_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
  ['slug', 'slug', 'v'],
  ['type', 'type', 'v'],
  ['description', 'description', 'v'],
  ['shortDesc', 'shortDesc', 'v'],
  ['basePrice', 'basePrice', 'd'],
  ['salePrice', 'salePrice', 'D'],
  ['effectivePrice', 'effectivePrice', 'd'],
  ['sku', 'sku', 'v'],
  ['managedStockQuantity', 'stock', 'v'],
  ['lowStockQty', 'lowStockQty', 'v'],
  ['weightGram', 'weightGram', 'v'],
  ['customizations', 'customizations', 'j'],
  ['availabilityMode', 'availabilityMode', 'e'],
  ['standardCost', 'standardCost', 'D'],
  ['categoryId', 'categoryId', 'v'],
  ['tags', 'tags', 'j'],
  ['images', 'images', 'j'],
  ['seoMeta', 'seoMeta', 'j'],
  ['isFeatured', 'isFeatured', 'v'],
  ['isActive', 'isActive', 'v'],
  ['status', 'status', 'v'],
  ['manageStock', 'manageStock', 'v'],
  ['syncManagedStock', 'syncManagedStock', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
  ['brandId', 'brandId', 'v'],
  ['reservedStock', 'reservedStock', 'v'],
  ['warehouseId', 'warehouseId', 'v'],
  ['defaultBinLocationId', 'defaultBinLocationId', 'v'],
  ['sizeChartId', 'sizeChartId', 'v'],
  ['videoUrl', 'videoUrl', 'v'],
  ['detailRows', 'detailRows', 'j'],
  ['descriptionSections', 'descriptionSections', 'j'],
];

export const PRODUCT_VARIANT_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['productId', 'productId', 'v'],
  ['sku', 'sku', 'v'],
  ['sortOrder', 'sortOrder', 'v'],
  ['price', 'price', 'D'],
  ['salePrice', 'salePrice', 'D'],
  ['managedStockQuantity', 'stock', 'v'],
  ['standardCost', 'standardCost', 'D'],
  ['image', 'image', 'v'],
  ['images', 'images', 'j'],
  ['isActive', 'isActive', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
  ['reservedStock', 'reservedStock', 'v'],
  ['warehouseId', 'warehouseId', 'v'],
  ['binLocationId', 'binLocationId', 'v'],
];

export const COMBO_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['name', 'name', 'v'],
  ['slug', 'slug', 'v'],
  ['description', 'description', 'v'],
  ['shortDesc', 'shortDesc', 'v'],
  ['basePrice', 'basePrice', 'd'],
  ['salePrice', 'salePrice', 'D'],
  ['image', 'image', 'v'],
  ['images', 'images', 'j'],
  ['categoryId', 'categoryId', 'v'],
  ['tags', 'tags', 'j'],
  ['seoMeta', 'seoMeta', 'j'],
  ['isFeatured', 'isFeatured', 'v'],
  ['isActive', 'isActive', 'v'],
  ['manageStock', 'manageStock', 'v'],
  ['stock', 'stock', 'v'],
  ['startDate', 'startDate', 'T'],
  ['endDate', 'endDate', 'T'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
  ['reservedStock', 'reservedStock', 'v'],
  ['warehouseId', 'warehouseId', 'v'],
];

export const COMBO_ITEM_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['comboId', 'comboId', 'v'],
  ['productId', 'productId', 'v'],
  ['variantId', 'variantId', 'v'],
  ['quantity', 'quantity', 'v'],
  ['price', 'price', 'D'],
  ['createdAt', 'createdAt', 't'],
];

export const ORDER_ITEM_COMBO_COMPONENT_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['orderItemId', 'orderItemId', 'v'],
  ['comboItemId', 'comboItemId', 'v'],
  ['productId', 'productId', 'v'],
  ['variantId', 'variantId', 'v'],
  ['unitQuantity', 'unitQuantity', 'v'],
  ['totalQuantity', 'totalQuantity', 'v'],
  ['managedStockReserved', 'managedStockReserved', 'v'],
  ['managedStockDeducted', 'managedStockDeducted', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

export const CUSTOMER_PHONE_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['customerProfileId', 'customerProfileId', 'v'],
  ['phone', 'phone', 'v'],
  ['source', 'source', 'v'],
  ['createdAt', 'createdAt', 't'],
];

export function selectOrdersPinned(
  repository: OrdersPinnedDrizzleRepository | undefined,
): { repository: OrdersPinnedDrizzleRepository; tenantId: string } {
  void getTenantContext();
  if (!repository) {
    throw new Error(
      'Orders pinned Drizzle legs require DatabaseService wired ' +
        'into OrdersModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export class OrdersPinnedDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  read<T>(tenantId: string, fn: (tx: PinnedTx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, READ_OPTIONS);
  }

  write<T>(tenantId: string, fn: (tx: PinnedTx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }

  /** Money/stock owning tx (DEC-10 impersonation ban applies). */
  money<T>(tenantId: string, fn: (tx: PinnedTx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, MONEY_OPTIONS);
  }

  /** Payment id/status rows for the journal hook (orderId scope). */
  async paymentsForJournal(
    tenantId: string,
    orderId: string,
  ): Promise<Array<{ id: string; status: string }>> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT p.id, p.status::text AS status FROM "Payment" p ' +
          'WHERE p.tenant_id = $1 AND p."orderId" = $2 ORDER BY p.id ASC',
        [tenantId, orderId],
      );
      return rows as Array<{ id: string; status: string }>;
    });
  }

  /** Referral hook order read (phone chain + exact total text). */
  async referralOrder(
    tenantId: string,
    orderId: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT o."guestPhone", o."customerPhone", o.total::text AS total, ' +
          'c.phone AS "customer__phone" FROM "Order" o ' +
          'LEFT JOIN "CustomerProfile" c ' +
          'ON c.tenant_id = $1 AND c.id = o."customerId" ' +
          'WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1',
        [tenantId, orderId],
      );
      if (!rows[0]) return null;
      const r = rows[0] as Row;
      return {
        guestPhone: r.guestPhone ?? null,
        customerPhone: r.customerPhone ?? null,
        total: r.total,
        customer:
          r.customer__phone === null || r.customer__phone === undefined
            ? null
            : { phone: r.customer__phone },
      };
    });
  }

  /** SystemSetting rows by key (exact key set, tenant scoped). */
  async systemSettings(
    tenantId: string,
    keys: string[],
  ): Promise<Array<{ key: string; value: string }>> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT s.key, s.value FROM "SystemSetting" s ' +
          'WHERE s.tenant_id = $1 AND s.key = ANY($2::text[])',
        [tenantId, keys],
      );
      return rows as Array<{ key: string; value: string }>;
    });
  }

  async systemSetting(
    tenantId: string,
    key: string,
  ): Promise<{ key: string; value: string } | null> {
    const rows = await this.systemSettings(tenantId, [key]);
    return rows[0] ?? null;
  }

  /** OrderStatus by name, or the initial status when name is null. */
  async orderStatusByNameOrInitial(
    tenantId: string,
    name: string | null,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = name
        ? await tx.query(
            `SELECT ${colsSql('s', ORDER_STATUS_SPEC)} FROM "OrderStatus" s ` +
              'WHERE s.tenant_id = $1 AND s.name = $2 ' +
              'ORDER BY s."sortOrder" ASC, s.id ASC LIMIT 1',
            [tenantId, name],
          )
        : await tx.query(
            `SELECT ${colsSql('s', ORDER_STATUS_SPEC)} FROM "OrderStatus" s ` +
              'WHERE s.tenant_id = $1 AND s."isInitial" = true ' +
              'ORDER BY s."sortOrder" ASC, s.id ASC LIMIT 1',
            [tenantId],
          );
      return rows[0] ? mapSpecRow(rows[0], ORDER_STATUS_SPEC) : null;
    });
  }

  /** Guest-checkout payment option/gateway selects (credentials JSONB
   *  passes through exactly as the Prisma select returned it; the
   *  guestPaymentError consumer only reads enabled/type fields). */
  async guestPaymentCatalog(tenantId: string): Promise<{
    options: Row[];
    gateways: Row[];
  }> {
    return this.read(tenantId, async (tx) => {
      const options = await tx.query(
        'SELECT o.type::text AS type, o.enabled FROM "PaymentOption" o ' +
          'WHERE o.tenant_id = $1 ORDER BY o.id ASC',
        [tenantId],
      );
      const gateways = await tx.query(
        'SELECT g.code, g.enabled, g."paymentOptionType"::text AS "paymentOptionType", ' +
          'g.type, g.credentials FROM "PaymentGateway" g ' +
          'WHERE g.tenant_id = $1 ORDER BY g.id ASC',
        [tenantId],
      );
      return { options: options as Row[], gateways: gateways as Row[] };
    });
  }

  /** Linked UserProfile select for create() snapshot/suspension. */
  async linkedUserProfile(
    tenantId: string,
    id: string,
  ): Promise<Row | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT u.status::text AS status, u."phoneNumber", u."firstName", ' +
          'u."lastName", u.email FROM "User" u ' +
          'WHERE u.tenant_id = $1 AND u.id = $2 LIMIT 1',
        [tenantId, id],
      );
      return (rows[0] as Row) ?? null;
    });
  }

  /**
   * Ensure the CustomerProfile FK row exists (create() leg):
   * phone-owner conflict check + existence + insert, one write
   * tx so a concurrent create cannot split check/insert across
   * pools. Existing profile is never touched (ownership rule).
   * A unique race surfaces as P2002 exactly as Prisma did.
   */
  async ensureCustomerProfile(
    tenantId: string,
    input: {
      id: string;
      guestPhone?: string;
      desiredPhone: string;
      name: string;
      email?: string;
    },
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      let phone: string | undefined = input.desiredPhone;
      if (input.guestPhone) {
        const owner = await tx.query(
          'SELECT c.id FROM "CustomerProfile" c ' +
            'WHERE c.tenant_id = $1 AND c.phone = $2 AND c.id <> $3 LIMIT 1',
          [tenantId, input.guestPhone, input.id],
        );
        if (owner[0]) phone = undefined;
      }
      const existing = await tx.query(
        'SELECT c.id FROM "CustomerProfile" c ' +
          'WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1',
        [tenantId, input.id],
      );
      if (existing[0]) return;
      try {
        await tx.query(
          'INSERT INTO "CustomerProfile" ' +
            '(tenant_id, id, phone, name, email, "createdAt", "updatedAt") ' +
            `VALUES ($1, $2, $3, $4, $5, ${NOW_UTC}, ${NOW_UTC})`,
          [
            tenantId,
            input.id,
            phone || input.desiredPhone,
            input.name,
            input.email ?? null,
          ],
        );
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** ALWAYS_OUT_OF_STOCK guard rows for create(). */
  async alwaysOutOfStockProducts(
    tenantId: string,
    productIds: string[],
  ): Promise<Array<{ id: string; name: string }>> {
    if (productIds.length === 0) return [];
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        'SELECT p.id, p.name FROM "Product" p ' +
          'WHERE p.tenant_id = $1 AND p.id = ANY($2::text[]) ' +
          `AND p."availabilityMode" = 'ALWAYS_OUT_OF_STOCK'::"AvailabilityMode" ` +
          'ORDER BY p.id ASC',
        [tenantId, productIds],
      );
      return rows as Array<{ id: string; name: string }>;
    });
  }

  /** Generic single-row insert helper for pinned create legs. */
  async insertRow(
    tx: PinnedTx,
    table: string,
    columns: string[],
    values: unknown[],
    returning?: string,
  ): Promise<Row | null> {
    const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
    const cols = columns.map((c) => `"${c}"`).join(', ');
    try {
      const rows = await tx.query(
        `INSERT INTO "${table}" (${cols}) VALUES (${placeholders})` +
          (returning ? ` RETURNING ${returning}` : ''),
        values,
      );
      return (rows[0] as Row) ?? null;
    } catch (err) {
      rethrowMapped(err);
    }
  }

  newId(): string {
    return randomUUID();
  }
}

/** Shared row-assembly helpers for pinned closures (service tx). */
export async function orderRowInTx(
  tx: PinnedTx,
  tenantId: string,
  id: string,
): Promise<Row | null> {
  const rows = await tx.query(
    `SELECT ${colsSql('o', ORDER_SPEC)} FROM "Order" o ` +
      'WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1',
    [tenantId, id],
  );
  return rows[0] ? mapSpecRow(rows[0], ORDER_SPEC) : null;
}

export async function orderItemsInTx(
  tx: PinnedTx,
  tenantId: string,
  orderId: string,
): Promise<Row[]> {
  const rows = await tx.query(
    `SELECT ${colsSql('i', ORDER_ITEM_SPEC)} FROM "OrderItem" i ` +
      'WHERE i.tenant_id = $1 AND i."orderId" = $2 ' +
      'ORDER BY i."createdAt" ASC, i.id ASC',
    [tenantId, orderId],
  );
  return rows.map((r) => mapSpecRow(r, ORDER_ITEM_SPEC));
}

/**
 * updateOrder return shape (Prisma include parity):
 * customer select, status full, shipment full, assignee select,
 * items + product select, payments full, dispatches desc.
 */
export async function orderUpdateReturnInTx(
  tx: PinnedTx,
  tenantId: string,
  id: string,
): Promise<Row> {
  const order = await orderRowInTx(tx, tenantId, id);
  if (!order) throw new Error(`Order ${id} vanished inside update tx`);
  const custRows = order.customerId
    ? await tx.query(
        'SELECT c.id, c.name, c.email, c.phone FROM "CustomerProfile" c ' +
          'WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1',
        [tenantId, order.customerId],
      )
    : [];
  const statusRows = await tx.query(
    `SELECT ${colsSql('s', ORDER_STATUS_SPEC)} FROM "OrderStatus" s ` +
      'WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1',
    [tenantId, order.statusId],
  );
  const shipRows = await tx.query(
    `SELECT ${colsSql('sh', SHIPMENT_SPEC)} FROM "Shipment" sh ` +
      'WHERE sh.tenant_id = $1 AND sh."orderId" = $2 LIMIT 1',
    [tenantId, id],
  );
  const assigneeRows = order.assignedToId
    ? await tx.query(
        'SELECT u.id, u."firstName", u."lastName" FROM "User" u ' +
          'WHERE u.tenant_id = $1 AND u.id = $2 LIMIT 1',
        [tenantId, order.assignedToId],
      )
    : [];
  const itemRows = await tx.query(
    `SELECT ${colsSql('i', ORDER_ITEM_SPEC)}, ` +
      'p.id AS "prod__id", p.name AS "prod__name", ' +
      'p.images AS "prod__images", p.slug AS "prod__slug" ' +
      'FROM "OrderItem" i ' +
      'LEFT JOIN "Product" p ON p.tenant_id = $1 AND p.id = i."productId" ' +
      'WHERE i.tenant_id = $1 AND i."orderId" = $2 ' +
      'ORDER BY i."createdAt" ASC, i.id ASC',
    [tenantId, id],
  );
  const paymentRows = await tx.query(
    `SELECT ${colsSql('pay', PAYMENT_SPEC)} FROM "Payment" pay ` +
      'WHERE pay.tenant_id = $1 AND pay."orderId" = $2 ' +
      'ORDER BY pay."createdAt" ASC, pay.id ASC',
    [tenantId, id],
  );
  const dispatchRows = await tx.query(
    `SELECT ${colsSql('d', DISPATCH_SPEC)} FROM "Dispatch" d ` +
      'WHERE d.tenant_id = $1 AND d."orderId" = $2 ' +
      'ORDER BY d."createdAt" DESC, d.id DESC',
    [tenantId, id],
  );
  return {
    ...order,
    customer: custRows[0]
      ? {
          id: custRows[0].id,
          name: custRows[0].name,
          email: custRows[0].email ?? null,
          phone: custRows[0].phone,
        }
      : null,
    status: statusRows[0]
      ? mapSpecRow(statusRows[0], ORDER_STATUS_SPEC)
      : null,
    shipment: shipRows[0] ? mapSpecRow(shipRows[0], SHIPMENT_SPEC) : null,
    assignee: assigneeRows[0]
      ? {
          id: assigneeRows[0].id,
          firstName: assigneeRows[0].firstName ?? null,
          lastName: assigneeRows[0].lastName ?? null,
        }
      : null,
    items: itemRows.map((r) => ({
      ...mapSpecRow(r, ORDER_ITEM_SPEC),
      product:
        r.prod__id === null || r.prod__id === undefined
          ? null
          : {
              id: r.prod__id,
              name: r.prod__name,
              images: r.prod__images ?? null,
              slug: r.prod__slug,
            },
    })),
    payments: paymentRows.map((r) => mapSpecRow(r, PAYMENT_SPEC)),
    dispatches: dispatchRows.map((r) => mapSpecRow(r, DISPATCH_SPEC)),
  };
}

/**
 * Dynamic Order UPDATE from a Prisma-style data bag (undefined =
 * untouched, null = clear). Only ORDER_SPEC columns are writable;
 * unknown keys throw so a typo can never silently drop a write.
 * Money/decimal values bind as exact strings, JSON as ::jsonb.
 */
export async function updateOrderDataInTx(
  tx: PinnedTx,
  tenantId: string,
  id: string,
  data: Record<string, unknown>,
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [tenantId, id];
  for (const [field, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const spec = ORDER_SPEC.find(([f]) => f === field);
    if (!spec) throw new Error(`updateOrderDataInTx: unknown field ${field}`);
    const [, column, kind] = spec;
    params.push(
      value === null
        ? null
        : kind === 'j'
          ? JSON.stringify(value)
          : kind === 'd' || kind === 'D'
            ? String(value)
            : value instanceof Date
              ? value.toISOString()
              : value,
    );
    sets.push(
      `"${column}" = $${params.length}${kind === 'j' && value !== null ? '::jsonb' : ''}`,
    );
  }
  sets.push(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
  await tx.query(
    `UPDATE "Order" o SET ${sets.join(', ')} ` +
      'WHERE o.tenant_id = $1 AND o.id = $2',
    params,
  );
}

/**
 * SQL twin of OrderStockDeductService.deductForOrder (stock lane
 * has no leaf yet; orders Delivered closure needs it in-tx).
 * Managed deduct via operateManagedInTx, physical fulfill via
 * fulfillAllocatedInTx, costing actual-cost snapshot preserved,
 * strict Bangla errors byte-identical.
 */
export async function deductForOrderInTx(
  tx: PinnedTx,
  tenantId: string,
  resolveDecision: (
    mode: string | null | undefined,
    op: 'deduct',
    imEnabled: boolean,
    sync?: boolean,
  ) => { ms: string; pi: string },
  params: { orderId: string; reference: string; performedBy?: string },
): Promise<void> {
  const { orderId, reference, performedBy } = params;
  const imEnabled = await isInventoryManagementEnabledInTx(tx, tenantId);
  const cycleRows = await tx.query(
    'SELECT c.id FROM "OrderStockCycle" c WHERE c.tenant_id = $1 ' +
      'AND c."orderId" = $2 AND c.status = \'ACTIVE\' ' +
      'ORDER BY c."createdAt" ASC, c.id ASC LIMIT 1',
    [tenantId, orderId],
  );
  const cycleId = (cycleRows[0]?.id as string | undefined) ?? null;
  const items = await tx.query(
    'SELECT i.id, i."orderId", i."productId", i."variantId", i."comboId", ' +
      'i.quantity, i."isManual", i."managedStockDeducted", ' +
      'p.id AS "prod__id", p.name AS "prod__name", ' +
      'p."availabilityMode"::text AS "prod__availabilityMode", ' +
      'p."manageStock" AS "prod__manageStock", ' +
      'p."syncManagedStock" AS "prod__syncManagedStock", ' +
      'p."warehouseId" AS "prod__warehouseId" ' +
      'FROM "OrderItem" i LEFT JOIN "Product" p ' +
      'ON p.tenant_id = $1 AND p.id = i."productId" ' +
      'WHERE i.tenant_id = $1 AND i."orderId" = $2 ' +
      'ORDER BY i."createdAt" ASC, i.id ASC',
    [tenantId, orderId],
  );
  const productOf = (r: Row) =>
    r.prod__id
      ? {
          id: r.prod__id as string,
          name: r.prod__name as string,
          availabilityMode: r.prod__availabilityMode as string,
          manageStock: r.prod__manageStock as boolean,
          syncManagedStock: r.prod__syncManagedStock as boolean | null,
          warehouseId: r.prod__warehouseId as string | null,
        }
      : null;
  const deductManaged = async (
    productId: string,
    variantId: string | undefined,
    quantity: number,
    skipCostingLotDeduct: boolean,
  ) => {
    await operateManagedInTx(tx, tenantId, 'deduct', {
      ...(variantId ? { variantId } : { productId }),
      quantity,
      reference,
      performedBy: performedBy || 'system',
      skipCostingLotDeduct,
    });
  };
  const hasPhysical = async (productId: string, variantId: unknown) => {
    const rows = await tx.query(
      'SELECT pi.id FROM "PhysicalInventory" pi WHERE pi.tenant_id = $1 ' +
        'AND pi."productId" = $2 AND pi."variantId" IS NOT DISTINCT FROM $3 ' +
        'LIMIT 1',
      [tenantId, productId, variantId || null],
    );
    return rows.length > 0;
  };

  for (const oi of items) {
    if (oi.isManual || (!oi.productId && !oi.comboId)) continue;
    if (oi.comboId) {
      const snaps = await tx.query(
        'SELECT s.id, s."productId", s."variantId", s."totalQuantity", ' +
          's."managedStockDeducted", p.name AS "prod__name", ' +
          'p."availabilityMode"::text AS "prod__availabilityMode", ' +
          'p."syncManagedStock" AS "prod__syncManagedStock" ' +
          'FROM "OrderItemComboComponent" s ' +
          'LEFT JOIN "Product" p ON p.tenant_id = $1 AND p.id = s."productId" ' +
          'WHERE s.tenant_id = $1 AND s."orderItemId" = $2 ' +
          'ORDER BY s."createdAt" ASC, s.id ASC',
        [tenantId, oi.id],
      );
      for (const snap of snaps) {
        const decision = resolveDecision(
          snap.prod__availabilityMode as string,
          'deduct',
          imEnabled,
          (snap.prod__syncManagedStock as boolean | null) ?? undefined,
        );
        if (decision.ms === 'deduct' && !snap.managedStockDeducted) {
          await deductManaged(
            snap.productId as string,
            (snap.variantId as string | null) ?? undefined,
            Number(snap.totalQuantity),
            decision.pi === 'fulfill',
          );
          await tx.query(
            'UPDATE "OrderItemComboComponent" s SET ' +
              '"managedStockDeducted" = true, ' +
              "\"updatedAt\" = (now() AT TIME ZONE 'UTC') " +
              'WHERE s.tenant_id = $1 AND s.id = $2',
            [tenantId, snap.id],
          );
        }
        if (decision.pi === 'fulfill' && cycleId) {
          const resRows = await tx.query(
            'SELECT r.id, r.status::text AS status ' +
              'FROM "ComboComponentPhysicalReservation" r ' +
              'WHERE r.tenant_id = $1 AND r."componentId" = $2 ' +
              'AND r."cycleId" = $3 LIMIT 1',
            [tenantId, snap.id, cycleId],
          );
          const compRes = resRows[0];
          if (compRes?.status === 'CONSUMED') continue;
          if (compRes?.status === 'ACTIVE') {
            await fulfillAllocatedInTx(tx, tenantId, {
              cycleId,
              comboComponentId: snap.id as string,
              quantity: Number(snap.totalQuantity),
              reference,
              performedBy: performedBy || 'system',
            });
          } else if (!compRes) {
            if (!(await hasPhysical(snap.productId as string, snap.variantId))) {
              throw new BadRequestException(
                `"${snap.prod__name}" এর Physical Inventory-তে কোনো Stock রেকর্ড নেই।`,
              );
            }
            throw new BadRequestException(
              `"${snap.prod__name}" এর Combo Component Physical Reservation পাওয়া যায়নি — Delivery Deduction ঠিক করা যাবে না।`,
            );
          }
        }
      }
      continue;
    }
    const product = productOf(oi);
    if (!product || !oi.productId) continue;
    const decision = resolveDecision(
      product.availabilityMode,
      'deduct',
      imEnabled,
      product.syncManagedStock ?? undefined,
    );
    if (decision.ms === 'deduct' && !oi.managedStockDeducted) {
      await deductManaged(
        oi.productId as string,
        (oi.variantId as string | null) ?? undefined,
        Number(oi.quantity),
        decision.pi === 'fulfill',
      );
      await tx.query(
        'UPDATE "OrderItem" i SET "managedStockDeducted" = true ' +
          'WHERE i.tenant_id = $1 AND i.id = $2',
        [tenantId, oi.id],
      );
    }
    if (decision.pi === 'fulfill' && cycleId) {
      const resRows = await tx.query(
        'SELECT r.id, r.status::text AS status FROM "PhysicalReservation" r ' +
          'WHERE r.tenant_id = $1 AND r."orderItemId" = $2 ' +
          'AND r."cycleId" = $3 LIMIT 1',
        [tenantId, oi.id, cycleId],
      );
      const reservation = resRows[0];
      if (reservation?.status === 'CONSUMED') continue;
      if (reservation?.status === 'ACTIVE') {
        await fulfillAllocatedInTx(tx, tenantId, {
          cycleId,
          orderItemId: oi.id as string,
          quantity: Number(oi.quantity),
          reference,
          performedBy: performedBy || 'system',
        });
        const consumptions = await tx.query(
          'SELECT c."unitCost"::text AS "unitCost", c.quantity ' +
            'FROM "CostingLotConsumption" c WHERE c.tenant_id = $1 ' +
            "AND c.type = 'FULFILLMENT' AND c.\"referenceType\" = 'ORDER_ITEM' " +
            'AND c."referenceId" = $2 AND c."cycleId" = $3',
          [tenantId, oi.id, cycleId],
        );
        if (consumptions.length > 0) {
          const totalCost = consumptions.reduce(
            (sum, c) => sum + Number(c.unitCost) * Number(c.quantity),
            0,
          );
          const totalQty = consumptions.reduce(
            (sum, c) => sum + Number(c.quantity),
            0,
          );
          const actualCost = totalQty > 0 ? totalCost / totalQty : 0;
          await tx.query(
            'UPDATE "OrderItem" i SET "costSnapshot" = $3, ' +
              "\"costType\" = 'actual' WHERE i.tenant_id = $1 AND i.id = $2",
            [tenantId, oi.id, String(actualCost)],
          );
        }
      } else {
        if (!(await hasPhysical(oi.productId as string, oi.variantId))) {
          throw new BadRequestException(
            `"${product.name}" এর Physical Inventory-তে কোনো Stock রেকর্ড নেই। ` +
              `Inventory Management চালু থাকলে Physical Stock ছাড়া Deduction করা যাবে না।`,
          );
        }
        throw new BadRequestException(
          `"${product.name}" এর Physical Reservation পাওয়া যায়নি — Delivery Deduction ঠিক করা যাবে না।`,
        );
      }
    }
  }
}

/** SQL twins of returns/return-guard eligibility + duplicate
 *  guards (same messages/caps; active = status <> CLOSED). */
export async function assertReturnEligibleSql(
  tx: PinnedTx,
  tenantId: string,
  orderId: string,
  opts: {
    type: string;
    items?: Array<{ productId: string; variantId?: string | null; quantity: number }>;
  },
): Promise<void> {
  const BRE = BadRequestException;
  const NFE = NotFoundException;
  const orderRows = await tx.query(
    'SELECT o.id, o."trashedAt", s.name AS "statusName" FROM "Order" o ' +
      'LEFT JOIN "OrderStatus" s ON s.tenant_id = $1 AND s.id = o."statusId" ' +
      'WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1',
    [tenantId, orderId],
  );
  if (!orderRows[0] || orderRows[0].trashedAt) {
    throw new NFE(`Order not found: ${orderId}`);
  }
  if (opts.type === 'EXCHANGE') return;
  const eligible = ['Shipping', 'Partial', 'Delivered'];
  const statusName = orderRows[0].statusName as string | undefined;
  if (!eligible.includes(statusName as string)) {
    throw new BRE(
      `Order is not eligible for return (current: ${statusName ?? 'unknown'}). ` +
        `Returns can only be created from ${eligible.join(', ')} orders.`,
    );
  }
  const active = await tx.query(
    'SELECT r.id, r."displayId", r.type::text AS type, r.items ' +
      'FROM "Return" r WHERE r.tenant_id = $1 AND r."orderId" = $2 ' +
      "AND r.status <> 'CLOSED' ORDER BY r.\"createdAt\" DESC, r.id DESC",
    [tenantId, orderId],
  );
  if (opts.type === 'FULL' && active.length > 0) {
    const first: any = active[0];
    throw new BRE(
      `Order already has an active return ${first?.displayId ?? first?.id}; ` +
        `close or cancel it first.`,
    );
  }
  if (opts.type === 'PARTIAL') {
    const activeFull: any = active.find((r: any) => r?.type === 'FULL');
    if (activeFull) {
      throw new BRE(
        `Order already has an active return ${activeFull?.displayId ?? activeFull?.id}; ` +
          `close or cancel it first.`,
      );
    }
  }
  const lines = await tx.query(
    'SELECT i."productId", i."variantId", i.quantity FROM "OrderItem" i ' +
      'WHERE i.tenant_id = $1 AND i."orderId" = $2',
    [tenantId, orderId],
  );
  const keyOf = (p: string, v?: string | null) => `${p}::${v ?? ''}`;
  const orderedQtyByKey = new Map<string, number>();
  for (const line of lines as any[]) {
    if (!line?.productId) continue;
    const key = keyOf(line.productId, line.variantId ?? null);
    orderedQtyByKey.set(
      key,
      (orderedQtyByKey.get(key) ?? 0) + Number(line.quantity ?? 0),
    );
  }
  const returnedQtyByKey = new Map<string, number>();
  for (const row of active as any[]) {
    const items = Array.isArray(row?.items) ? row.items : [];
    for (const it of items) {
      if (!it?.productId) continue;
      const key = keyOf(it.productId, it.variantId ?? null);
      returnedQtyByKey.set(
        key,
        (returnedQtyByKey.get(key) ?? 0) +
          Math.max(0, Math.floor(Number(it.quantity ?? 0))),
      );
    }
  }
  if (opts.type === 'PARTIAL') {
    const requestItems = opts.items ?? [];
    if (requestItems.length === 0) {
      throw new BRE('Select at least one product to return.');
    }
    const fullyReturned =
      orderedQtyByKey.size > 0 &&
      [...orderedQtyByKey.entries()].every(
        ([key, ordered]) => (returnedQtyByKey.get(key) ?? 0) >= ordered,
      );
    if (fullyReturned) throw new BRE('Nothing left to return.');
    const nameRows = requestItems.length
      ? await tx.query(
          'SELECT p.id, p.name FROM "Product" p WHERE p.tenant_id = $1 ' +
            'AND p.id = ANY($2::text[])',
          [tenantId, requestItems.map((it) => it.productId)],
        )
      : [];
    const names = new Map(nameRows.map((r: any) => [r.id, r.name]));
    for (const it of requestItems) {
      const key = keyOf(it.productId, it.variantId ?? null);
      const ordered = orderedQtyByKey.get(key) ?? 0;
      const returned = returnedQtyByKey.get(key) ?? 0;
      const left = ordered - returned;
      if (it.quantity > left) {
        const label = names.get(it.productId) ?? it.productId;
        throw new BRE(`Only ${Math.max(0, left)} left to return for ${label}.`);
      }
    }
  }
}

export async function assertNoDuplicateReturnSql(
  tx: PinnedTx,
  tenantId: string,
  orderId: string,
  type: string,
  items: Array<{ productId: string; variantId?: string | null; quantity: number }>,
  canonicalKey: (orderId: string, type: string, items: any[]) => string,
): Promise<void> {
  const wanted = canonicalKey(orderId, type, items as any[]);
  const recent = await tx.query(
    'SELECT r.id, r."displayId", r.type::text AS type, r.items, ' +
      '(r."createdAt" AT TIME ZONE \'UTC\') AS "createdAt" FROM "Return" r ' +
      'WHERE r.tenant_id = $1 AND r."orderId" = $2 AND r.type = $3 ' +
      "AND r.\"createdAt\" >= (now() AT TIME ZONE 'UTC') - INTERVAL '60 seconds' " +
      'ORDER BY r."createdAt" DESC, r.id DESC',
    [tenantId, orderId, type],
  );
  for (const row of recent as any[]) {
    const rowItems = Array.isArray(row?.items) ? row.items : [];
    if (canonicalKey(orderId, row?.type ?? type, rowItems) === wanted) {
      throw new ConflictException(
        `Duplicate return request — ${row?.displayId ?? row?.id} ` +
          `with the same items was created less than a minute ago.`,
      );
    }
  }
}

/** ReturnCounter upsert twin (RTN sequence, tenant-scoped). */
export async function nextReturnSeqSql(
  tx: PinnedTx,
  tenantId: string,
  dateStr: string,
): Promise<number> {
  const rows = await tx.query(
    'INSERT INTO "ReturnCounter" (tenant_id, date, seq) VALUES ($1, $2, 1) ' +
      'ON CONFLICT (tenant_id, date) DO UPDATE SET seq = "ReturnCounter".seq + 1 ' +
      'RETURNING seq',
    [tenantId, dateStr],
  );
  return Number(rows[0].seq);
}
