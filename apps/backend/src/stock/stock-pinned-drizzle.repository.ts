import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Pinned-legs conversion (Prisma removal wave3, lane C): every remaining
 * Prisma delegate leg in the stock module served by parameterized
 * pure SQL on DatabaseService.withTenant (marketing/inbox pinned pattern).
 *
 * Contract:
 * - withTenant sets the tx-local app.tenant_id GUC (RLS FORCE) AND every
 *   tenant statement carries an explicit tenant_id predicate (defence in
 *   depth). tenantId comes from requireTenantId() (validated context),
 *   never request input. Models without tenantId are global registries
 *   and get no tenant predicate.
 * - Money exact: DECIMAL columns selected ::text and mapped through
 *   Prisma.Decimal (identical class Prisma returns, exact string, never
 *   float); writes bind decimal as string ::numeric. Int sums ::text ->
 *   Number. Service-side money math unchanged.
 * - TIMESTAMP(3) read `AT TIME ZONE 'UTC'`, bind naive-UTC; @db.Date
 *   ::text -> UTC-midnight Date, bind ::date; enums ::text read, cast on
 *   write; JSON ::jsonb; arrays bound as PG arrays.
 * - Error parity: pg 23505 -> P2002, 23503 -> P2003, missing-row
 *   update/delete -> P2025.
 * - No silent fallback: DatabaseService unwired or tenant context
 *   missing throws. Nested same-tenant withTenant joins the open tx
 *   (DatabaseService nesting), so cross-service closures stay atomic.
 */

// [field, column, kind, enumType?, literalDefault?]
type FieldSpec = readonly [string, string, string, (string | null)?, unknown?];

const TABLES: Record<string, string> = {
  "ManagedStockLedger": "ManagedStockLedger",
  "Order": "Order",
  "OrderItem": "OrderItem",
  "OrderItemComboComponent": "OrderItemComboComponent",
  "Product": "Product",
  "Combo": "Combo",
  "OrderStockCycle": "OrderStockCycle",
  "PhysicalReservation": "PhysicalReservation",
  "ComboComponentPhysicalReservation": "ComboComponentPhysicalReservation",
  "PhysicalInventoryLedger": "PhysicalInventoryLedger",
  "PhysicalInventory": "PhysicalInventory",
  "ProductVariant": "ProductVariant",
  "OrderStatus": "OrderStatus",
  "CostingLotConsumption": "CostingLotConsumption"
};

const NOW_FIELDS: Record<string, readonly string[]> = {
  "ManagedStockLedger": [
    "performedAt"
  ],
  "Order": [
    "createdAt",
    "updatedAt"
  ],
  "OrderItem": [
    "createdAt"
  ],
  "OrderItemComboComponent": [
    "createdAt",
    "updatedAt"
  ],
  "Product": [
    "createdAt",
    "updatedAt"
  ],
  "Combo": [
    "createdAt",
    "updatedAt"
  ],
  "OrderStockCycle": [
    "createdAt",
    "updatedAt"
  ],
  "PhysicalReservation": [
    "createdAt",
    "updatedAt"
  ],
  "ComboComponentPhysicalReservation": [
    "createdAt",
    "updatedAt"
  ],
  "PhysicalInventoryLedger": [
    "createdAt"
  ],
  "PhysicalInventory": [
    "createdAt",
    "updatedAt"
  ],
  "ProductVariant": [
    "createdAt",
    "updatedAt"
  ],
  "OrderStatus": [
    "createdAt"
  ],
  "CostingLotConsumption": [
    "createdAt"
  ]
};

const MODELS: Record<string, readonly FieldSpec[]> = {
  ManagedStockLedger: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['productId', 'productId', 'string'],
    ['variantId', 'variantId', 'string'],
    ['comboId', 'comboId', 'string'],
    ['quantity', 'quantity', 'int'],
    ['direction', 'direction', 'enum', 'MovementDirection'],
    ['type', 'type', 'enum', 'ManagedStockMovementType'],
    ['stockBefore', 'stockBefore', 'int'],
    ['stockAfter', 'stockAfter', 'int'],
    ['reservedBefore', 'reservedBefore', 'int'],
    ['reservedAfter', 'reservedAfter', 'int'],
    ['referenceType', 'referenceType', 'enum', 'ReferenceEntity'],
    ['referenceId', 'referenceId', 'string'],
    ['note', 'note', 'string'],
    ['reason', 'reason', 'string'],
    ['performedById', 'performedById', 'string'],
    ['performedAt', 'performedAt', 'date'],
  ],
  Order: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['displayId', 'displayId', 'string'],
    ['kind', 'kind', 'enum', 'OrderKind', "SALE"],
    ['returnOfOrderId', 'returnOfOrderId', 'string'],
    ['exchangeOfOrderId', 'exchangeOfOrderId', 'string'],
    ['exchangeScope', 'exchangeScope', 'string'],
    ['returnedAt', 'returnedAt', 'date'],
    ['firstDeliveredAt', 'firstDeliveredAt', 'date'],
    ['revenueDate', 'revenueDate', 'date'],
    ['revenueDateSource', 'revenueDateSource', 'string'],
    ['stockRestored', 'stockRestored', 'bool', null, false],
    ['customerId', 'customerId', 'string'],
    ['statusId', 'statusId', 'string'],
    ['subtotal', 'subtotal', 'decimal'],
    ['shippingCharge', 'shippingCharge', 'decimal', null, 0],
    ['discount', 'discount', 'decimal', null, 0],
    ['discountType', 'discountType', 'string', null, "flat"],
    ['autoDiscount', 'autoDiscount', 'decimal', null, 0],
    ['autoDiscountBreakdown', 'autoDiscountBreakdown', 'json'],
    ['total', 'total', 'decimal'],
    ['shippingAddress', 'shippingAddress', 'json', null, "{}"],
    ['billingAddress', 'billingAddress', 'json', null, "{}"],
    ['customerNotes', 'customerNotes', 'string'],
    ['officeNotes', 'officeNotes', 'string'],
    ['courierService', 'courierService', 'enum', 'CourierService'],
    ['courierConsignmentId', 'courierConsignmentId', 'string'],
    ['courierTrackingCode', 'courierTrackingCode', 'string'],
    ['courierStatus', 'courierStatus', 'string'],
    ['assignedToId', 'assignedToId', 'string'],
    ['assignedAt', 'assignedAt', 'date'],
    ['timeline', 'timeline', 'json', null, "[]"],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
    ['guestName', 'guestName', 'string'],
    ['guestPhone', 'guestPhone', 'string'],
    ['secondaryPhone', 'secondaryPhone', 'string'],
    ['customerEmail', 'customerEmail', 'string'],
    ['customerPhone', 'customerPhone', 'string'],
    ['customerFirstName', 'customerFirstName', 'string'],
    ['customerLastName', 'customerLastName', 'string'],
    ['customerCity', 'customerCity', 'string'],
    ['customerState', 'customerState', 'string'],
    ['customerZip', 'customerZip', 'string'],
    ['customerCountry', 'customerCountry', 'string', null, "BD"],
    ['paymentOptionType', 'paymentOptionType', 'enum', 'PaymentOptionType'],
    ['source', 'source', 'enum', 'OrderSource', "ECOMMERCE"],
    ['salesChannel', 'salesChannel', 'enum', 'SalesChannel'],
    ['sourcePlatform', 'sourcePlatform', 'string'],
    ['sourceType', 'sourceType', 'string'],
    ['sourceEntity', 'sourceEntity', 'string'],
    ['channel', 'channel', 'enum', 'SalesChannelV2'],
    ['channelEntity', 'channelEntity', 'string'],
    ['sourceSlug', 'sourceSlug', 'string'],
    ['acquisitionType', 'acquisitionType', 'enum', 'AcquisitionType'],
    ['channelMappedAt', 'channelMappedAt', 'date'],
    ['posSessionId', 'posSessionId', 'string'],
    ['idempotencyKey', 'idempotencyKey', 'string'],
    ['paymentStatus', 'paymentStatus', 'enum', 'PaymentStatus', "PAYMENT_PENDING"],
    ['paymentProof', 'paymentProof', 'json', null, "{}"],
    ['partialAmount', 'partialAmount', 'decimal'],
    ['viewToken', 'viewToken', 'string'],
    ['trackingSessionId', 'trackingSessionId', 'string'],
    ['selectedShippingOptionId', 'selectedShippingOptionId', 'string'],
    ['shippingChargeOverridden', 'shippingChargeOverridden', 'bool', null, false],
    ['shippingCost', 'shippingCost', 'decimal'],
    ['shippingCostSource', 'shippingCostSource', 'string'],
    ['trashedAt', 'trashedAt', 'date'],
    ['exchangedCreditAmount', 'exchangedCreditAmount', 'decimal'],
    ['settlementStatus', 'settlementStatus', 'string'],
    ['settlementDelta', 'settlementDelta', 'decimal'],
    ['settlementSettledAt', 'settlementSettledAt', 'date'],
    ['ipAddress', 'ipAddress', 'string'],
    ['userAgent', 'userAgent', 'string'],
    ['attribution', 'attribution', 'json'],
    ['salesChannelType', 'salesChannelType', 'enum', 'SalesChannelType'],
    ['showroomId', 'showroomId', 'string'],
    ['marketingChannel', 'marketingChannel', 'enum', 'MarketingChannel'],
    ['storeId', 'storeId', 'string'],
    ['externalOrderId', 'externalOrderId', 'string'],
    ['ingestFlags', 'ingestFlags', 'stringArray', null, []],
    ['storeMetadata', 'storeMetadata', 'json'],
  ],
  OrderItem: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['orderId', 'orderId', 'string'],
    ['productId', 'productId', 'string'],
    ['variantId', 'variantId', 'string'],
    ['comboId', 'comboId', 'string'],
    ['comboSelection', 'comboSelection', 'json'],
    ['customization', 'customization', 'json'],
    ['addonAmount', 'addonAmount', 'decimal'],
    ['addonCostAmount', 'addonCostAmount', 'decimal'],
    ['quantity', 'quantity', 'int', null, 1],
    ['price', 'price', 'decimal'],
    ['costSnapshot', 'costSnapshot', 'decimal'],
    ['costType', 'costType', 'string'],
    ['isManual', 'isManual', 'bool', null, false],
    ['manualName', 'manualName', 'string'],
    ['skuSnapshot', 'skuSnapshot', 'string'],
    ['managedStockReserved', 'managedStockReserved', 'bool', null, false],
    ['managedStockDeducted', 'managedStockDeducted', 'bool', null, false],
    ['sourceWarehouseId', 'sourceWarehouseId', 'string'],
    ['sourceOrderItemId', 'sourceOrderItemId', 'string'],
    ['createdAt', 'createdAt', 'date'],
  ],
  OrderItemComboComponent: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['orderItemId', 'orderItemId', 'string'],
    ['comboItemId', 'comboItemId', 'string'],
    ['productId', 'productId', 'string'],
    ['variantId', 'variantId', 'string'],
    ['unitQuantity', 'unitQuantity', 'int'],
    ['totalQuantity', 'totalQuantity', 'int'],
    ['managedStockReserved', 'managedStockReserved', 'bool', null, false],
    ['managedStockDeducted', 'managedStockDeducted', 'bool', null, false],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  Product: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['name', 'name', 'string'],
    ['slug', 'slug', 'string'],
    ['type', 'type', 'string', null, "simple"],
    ['description', 'description', 'string'],
    ['shortDesc', 'shortDesc', 'string'],
    ['basePrice', 'basePrice', 'decimal'],
    ['salePrice', 'salePrice', 'decimal'],
    ['effectivePrice', 'effectivePrice', 'decimal', null, 0],
    ['sku', 'sku', 'string'],
    ['managedStockQuantity', 'stock', 'int', null, 0],
    ['lowStockQty', 'lowStockQty', 'int'],
    ['weightGram', 'weightGram', 'int'],
    ['customizations', 'customizations', 'json'],
    ['availabilityMode', 'availabilityMode', 'enum', 'AvailabilityMode', "MANAGED_STOCK"],
    ['standardCost', 'standardCost', 'decimal'],
    ['categoryId', 'categoryId', 'string'],
    ['tags', 'tags', 'json', null, "[]"],
    ['images', 'images', 'json', null, "[]"],
    ['seoMeta', 'seoMeta', 'json', null, "{}"],
    ['isFeatured', 'isFeatured', 'bool', null, false],
    ['isActive', 'isActive', 'bool', null, true],
    ['status', 'status', 'string', null, "active"],
    ['manageStock', 'manageStock', 'bool', null, false],
    ['syncManagedStock', 'syncManagedStock', 'bool', null, false],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
    ['brandId', 'brandId', 'string'],
    ['reservedStock', 'reservedStock', 'int', null, 0],
    ['warehouseId', 'warehouseId', 'string'],
    ['defaultBinLocationId', 'defaultBinLocationId', 'string'],
    ['sizeChartId', 'sizeChartId', 'string'],
    ['videoUrl', 'videoUrl', 'string'],
    ['detailRows', 'detailRows', 'json'],
    ['descriptionSections', 'descriptionSections', 'json'],
  ],
  Combo: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['name', 'name', 'string'],
    ['slug', 'slug', 'string'],
    ['description', 'description', 'string'],
    ['shortDesc', 'shortDesc', 'string'],
    ['basePrice', 'basePrice', 'decimal'],
    ['salePrice', 'salePrice', 'decimal'],
    ['image', 'image', 'string'],
    ['images', 'images', 'json', null, "[]"],
    ['categoryId', 'categoryId', 'string'],
    ['tags', 'tags', 'json', null, "[]"],
    ['seoMeta', 'seoMeta', 'json', null, "{}"],
    ['isFeatured', 'isFeatured', 'bool', null, false],
    ['isActive', 'isActive', 'bool', null, true],
    ['manageStock', 'manageStock', 'bool', null, false],
    ['stock', 'stock', 'int', null, 0],
    ['startDate', 'startDate', 'date'],
    ['endDate', 'endDate', 'date'],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
    ['reservedStock', 'reservedStock', 'int', null, 0],
    ['warehouseId', 'warehouseId', 'string'],
  ],
  OrderStockCycle: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['orderId', 'orderId', 'string'],
    ['status', 'status', 'string', null, "ACTIVE"],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  PhysicalReservation: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['orderId', 'orderId', 'string'],
    ['orderItemId', 'orderItemId', 'string'],
    ['cycleId', 'cycleId', 'string'],
    ['productId', 'productId', 'string'],
    ['variantId', 'variantId', 'string'],
    ['warehouseId', 'warehouseId', 'string'],
    ['quantity', 'quantity', 'int'],
    ['status', 'status', 'string', null, "ACTIVE"],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  ComboComponentPhysicalReservation: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['componentId', 'componentId', 'string'],
    ['orderId', 'orderId', 'string'],
    ['cycleId', 'cycleId', 'string'],
    ['productId', 'productId', 'string'],
    ['variantId', 'variantId', 'string'],
    ['warehouseId', 'warehouseId', 'string'],
    ['quantity', 'quantity', 'int'],
    ['status', 'status', 'string', null, "ACTIVE"],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  PhysicalInventoryLedger: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['productId', 'productId', 'string'],
    ['variantId', 'variantId', 'string'],
    ['warehouseId', 'warehouseId', 'string'],
    ['quantity', 'quantity', 'int'],
    ['direction', 'direction', 'enum', 'MovementDirection'],
    ['stockBefore', 'stockBefore', 'int'],
    ['stockAfter', 'stockAfter', 'int'],
    ['reservedBefore', 'reservedBefore', 'int'],
    ['reservedAfter', 'reservedAfter', 'int'],
    ['type', 'type', 'string'],
    ['reason', 'reason', 'string'],
    ['performedBy', 'performedBy', 'string'],
    ['unitCost', 'unitCost', 'decimal'],
    ['createdAt', 'createdAt', 'date'],
  ],
  PhysicalInventory: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['productId', 'productId', 'string'],
    ['variantId', 'variantId', 'string'],
    ['warehouseId', 'warehouseId', 'string'],
    ['binLocationId', 'binLocationId', 'string'],
    ['quantity', 'quantity', 'int', null, 0],
    ['reservedQuantity', 'reservedQuantity', 'int', null, 0],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
  ],
  ProductVariant: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['productId', 'productId', 'string'],
    ['sku', 'sku', 'string'],
    ['sortOrder', 'sortOrder', 'int', null, 0],
    ['price', 'price', 'decimal'],
    ['salePrice', 'salePrice', 'decimal'],
    ['managedStockQuantity', 'stock', 'int', null, 0],
    ['standardCost', 'standardCost', 'decimal'],
    ['image', 'image', 'string'],
    ['images', 'images', 'json'],
    ['isActive', 'isActive', 'bool', null, true],
    ['createdAt', 'createdAt', 'date'],
    ['updatedAt', 'updatedAt', 'date'],
    ['reservedStock', 'reservedStock', 'int', null, 0],
    ['warehouseId', 'warehouseId', 'string'],
    ['binLocationId', 'binLocationId', 'string'],
  ],
  OrderStatus: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['name', 'name', 'string'],
    ['color', 'color', 'string', null, "#6B7280"],
    ['nextStatuses', 'nextStatuses', 'json', null, "[]"],
    ['isInitial', 'isInitial', 'bool', null, false],
    ['isFinal', 'isFinal', 'bool', null, false],
    ['sortOrder', 'sortOrder', 'int', null, 0],
    ['createdAt', 'createdAt', 'date'],
  ],
  CostingLotConsumption: [
    ['tenantId', 'tenant_id', 'string'],
    ['id', 'id', 'string'],
    ['costingLotId', 'costingLotId', 'string'],
    ['type', 'type', 'enum', 'CostingLotConsumptionType'],
    ['quantity', 'quantity', 'int'],
    ['unitCost', 'unitCost', 'decimal'],
    ['referenceType', 'referenceType', 'string'],
    ['referenceId', 'referenceId', 'string'],
    ['cycleId', 'cycleId', 'string'],
    ['createdAt', 'createdAt', 'date'],
    ['sourceLotId', 'sourceLotId', 'string'],
  ],
};

export type Row = Record<string, any>;
export type Cond =
  | readonly [string, string, unknown?]
  | { or: readonly Cond[] }
  | { and: readonly Cond[] };

type Tx = Pick<TenantTx, 'query'>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowPg(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError('P2002', 'Unique constraint failed', err);
  if (code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed', err);
  throw err;
}

function fields(model: string): readonly FieldSpec[] {
  const f = MODELS[model];
  if (!f) throw new Error(`Unknown stock pinned model ${model}`);
  return f;
}

function field(model: string, name: string): FieldSpec {
  const f = fields(model).find((x) => x[0] === name);
  if (!f) throw new Error(`Unknown field ${model}.${name}`);
  return f;
}

function hasTenant(model: string): boolean {
  return fields(model).some((f) => f[0] === 'tenantId');
}

function table(model: string): string {
  fields(model);
  return TABLES[model] ?? model;
}

function selectList(model: string, alias: string, only?: string[]): string {
  return fields(model)
    .filter((f) => !only || only.includes(f[0]))
    .map(([name, col, kind]) => {
      if (kind === 'decimal') return `${alias}."${col}"::text AS "${name}"`;
      if (kind === 'date')
        return `(${alias}."${col}" AT TIME ZONE 'UTC') AS "${name}"`;
      if (kind === 'dateOnly' || kind === 'enum' || kind === 'bigint')
        return `${alias}."${col}"::text AS "${name}"`;
      return `${alias}."${col}" AS "${name}"`;
    })
    .join(', ');
}

function mapValue(kind: string, v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (kind === 'decimal') return new Prisma.Decimal(String(v));
  if (kind === 'date') return v instanceof Date ? v : new Date(v as string);
  if (kind === 'dateOnly')
    return v instanceof Date
      ? v
      : new Date(`${String(v).slice(0, 10)}T00:00:00.000Z`);
  if (kind === 'bigint') return BigInt(String(v));
  if (kind === 'int' || kind === 'float') return Number(v);
  return v;
}

function mapRow(model: string, row: Row, only?: string[]): Row {
  const out: Row = {};
  for (const [name, , kind] of fields(model)) {
    if (only && !only.includes(name)) continue;
    out[name] = mapValue(kind, row[name]);
  }
  return out;
}

/** Bind one value by field kind; returns the placeholder SQL. */
function bind(params: unknown[], spec: FieldSpec, value: unknown): string {
  const [, , kind, enumType] = spec;
  if (value === null || value === undefined) {
    params.push(null);
    const p = `$${params.length}`;
    if (kind === 'decimal') return `${p}::numeric`;
    if (kind === 'date') return `(${p}::timestamptz AT TIME ZONE 'UTC')`;
    if (kind === 'dateOnly') return `${p}::date`;
    if (kind === 'enum') return `${p}::"${enumType}"`;
    if (kind === 'json') return `${p}::jsonb`;
    if (kind === 'stringArray') return `${p}::text[]`;
    if (kind === 'intArray') return `${p}::int[]`;
    if (kind === 'bigint') return `${p}::bigint`;
    return p;
  }
  if (kind === 'decimal') {
    params.push(String(value));
    return `$${params.length}::numeric`;
  }
  if (kind === 'date') {
    params.push(value instanceof Date ? value.toISOString() : String(value));
    return `($${params.length}::timestamptz AT TIME ZONE 'UTC')`;
  }
  if (kind === 'dateOnly') {
    params.push(
      value instanceof Date
        ? value.toISOString().slice(0, 10)
        : String(value).slice(0, 10),
    );
    return `$${params.length}::date`;
  }
  if (kind === 'enum') {
    params.push(String(value));
    return `$${params.length}::"${enumType}"`;
  }
  if (kind === 'json') {
    params.push(JSON.stringify(value));
    return `$${params.length}::jsonb`;
  }
  if (kind === 'bigint') {
    params.push(String(value));
    return `$${params.length}::bigint`;
  }
  if (kind === 'stringArray') {
    params.push(value);
    return `$${params.length}::text[]`;
  }
  if (kind === 'intArray') {
    params.push(value);
    return `$${params.length}::int[]`;
  }
  params.push(value);
  return `$${params.length}`;
}

function condSql(
  model: string,
  alias: string,
  conds: readonly Cond[],
  params: unknown[],
): string[] {
  const parts: string[] = [];
  for (const cond of conds) {
    if (!Array.isArray(cond)) {
      const group = cond as { or?: readonly Cond[]; and?: readonly Cond[] };
      if (group.or) {
        const inner = condSql(model, alias, group.or, params);
        parts.push(`(${inner.join(' OR ')})`);
      } else if (group.and) {
        const inner = condSql(model, alias, group.and, params);
        parts.push(`(${inner.join(' AND ')})`);
      }
      continue;
    }
    const [name, op, value] = cond;
    const spec = field(model, name);
    const col = `${alias}."${spec[1]}"`;
    if (op === 'isNull') parts.push(`${col} IS NULL`);
    else if (op === 'notNull') parts.push(`${col} IS NOT NULL`);
    else if (op === 'in' || op === 'notIn') {
      const values = value as unknown[];
      if (values.length === 0) {
        parts.push(op === 'in' ? 'FALSE' : 'TRUE');
        continue;
      }
      if (spec[2] === 'enum' || spec[2] === 'string' || spec[2] === 'int') {
        params.push(values.map((v) => (spec[2] === 'int' ? Number(v) : String(v))));
        parts.push(
          `${col}::text ${op === 'in' ? '=' : '<>'} ANY($${params.length}::text[])`,
        );
      } else if (spec[2] === 'date' || spec[2] === 'dateOnly') {
        const ors = values.map(
          (v) => `${col} = ${bind(params, spec, v)}`,
        );
        parts.push(
          op === 'in' ? `(${ors.join(' OR ')})` : `NOT (${ors.join(' OR ')})`,
        );
      } else {
        params.push(values);
        parts.push(
          `${col} ${op === 'in' ? '=' : '<>'} ANY($${params.length}::text[])`,
        );
      }
    } else if (op === 'ilikeEq') {
      params.push(String(value));
      parts.push(`lower(${col}::text) = lower($${params.length})`);
    } else if (op === 'contains' || op === 'startsWith' || op === 'endsWith') {
      const esc = String(value).replace(/[\\%_]/g, (c) => `\\${c}`);
      params.push(
        op === 'contains'
          ? `%${esc}%`
          : op === 'startsWith'
            ? `${esc}%`
            : `%${esc}`,
      );
      parts.push(`${col}::text ILIKE $${params.length}`);
    } else if (op === 'containsCs') {
      const esc = String(value).replace(/[\\%_]/g, (c) => `\\${c}`);
      params.push(`%${esc}%`);
      parts.push(`${col}::text LIKE $${params.length}`);
    } else if (op === 'has') {
      params.push([value]);
      parts.push(
        `${col} @> $${params.length}::${spec[2] === 'intArray' ? 'int' : 'text'}[]`,
      );
    } else if (op === 'hasSome' || op === 'hasEvery') {
      params.push(value);
      parts.push(
        `${col} ${op === 'hasSome' ? '&&' : '@>'} $${params.length}::${spec[2] === 'intArray' ? 'int' : 'text'}[]`,
      );
    } else {
      const sqlOp =
        op === 'eq'
          ? '='
          : op === 'ne'
            ? '<>'
            : op === 'gt'
              ? '>'
              : op === 'gte'
                ? '>='
                : op === 'lt'
                  ? '<'
                  : '<=';
      if (value === null && op === 'eq') parts.push(`${col} IS NULL`);
      else if (value === null && op === 'ne') parts.push(`${col} IS NOT NULL`);
      else parts.push(`${col} ${sqlOp} ${bind(params, spec, value)}`);
    }
  }
  return parts;
}

export interface AggregateSpec {
  sum?: string[];
  count?: boolean | string[];
  avg?: string[];
  min?: string[];
  max?: string[];
}

export interface PinnedOps {
  one(
    model: string,
    conds: readonly Cond[],
    opts?: {
      orderBy?: ReadonlyArray<readonly [string, 'asc' | 'desc']>;
      select?: string[];
      forUpdate?: boolean;
      skip?: number;
    },
  ): Promise<Row | null>;
  many(
    model: string,
    conds: readonly Cond[],
    opts?: {
      orderBy?: ReadonlyArray<readonly [string, 'asc' | 'desc']>;
      select?: string[];
      take?: number;
      skip?: number;
      distinct?: string[];
    },
  ): Promise<Row[]>;
  count(model: string, conds: readonly Cond[]): Promise<number>;
  create(model: string, data: Row, opts?: { select?: string[] }): Promise<Row>;
  createMany(model: string, rows: Row[]): Promise<number>;
  update(model: string, id: string, data: Row, opts?: { select?: string[] }): Promise<Row>;
  updateWhere(
    model: string,
    conds: readonly Cond[],
    data: Row,
    opts?: { requireOne?: boolean; select?: string[] },
  ): Promise<Row | null>;
  updateMany(model: string, conds: readonly Cond[], data: Row): Promise<number>;
  delete(model: string, id: string): Promise<void>;
  deleteMany(model: string, conds: readonly Cond[]): Promise<number>;
  upsert(
    model: string,
    conflictFields: string[],
    create: Row,
    update: Row,
    opts?: { select?: string[] },
  ): Promise<Row>;
  aggregate(
    model: string,
    conds: readonly Cond[],
    spec: AggregateSpec,
  ): Promise<Row>;
  groupBy(
    model: string,
    by: string[],
    conds: readonly Cond[],
    spec: AggregateSpec & {
      orderBy?: ReadonlyArray<readonly [string, 'asc' | 'desc']>;
      take?: number;
    },
  ): Promise<Row[]>;
  query(text: string, params?: unknown[]): Promise<Row[]>;
}

export class StockPinnedDrizzleRepository {
  constructor(private readonly database: DatabaseService) {}

  private ops(tx: Tx, tenantId: string): PinnedOps {
    const tenantCond = (model: string, alias: string, params: unknown[]) => {
      if (!hasTenant(model)) return null;
      params.push(tenantId);
      return `${alias}.tenant_id = $${params.length}`;
    };

    const prepareCreate = (model: string, data: Row): Row => {
      const out: Row = { ...data };
      for (const key of Object.keys(out)) field(model, key);
      for (const spec of fields(model)) {
        const [name, , , , literalDefault] = spec;
        if (out[name] !== undefined) continue;
        if (name === 'tenantId') out[name] = tenantId;
        else if (name === 'id' && spec[2] === 'string') out[name] = randomUUID();
        else if ((NOW_FIELDS[model] ?? []).includes(name)) out[name] = new Date();
        else if (literalDefault !== undefined) out[name] = literalDefault;
      }
      return out;
    };

    const insertSql = (
      model: string,
      rows: Row[],
      params: unknown[],
      conflict?: { fields: string[]; update: Row },
    ): string => {
      const prepared = rows.map((r) => prepareCreate(model, r));
      const cols = fields(model).filter((f) =>
        prepared.some((r) => r[f[0]] !== undefined),
      );
      const tuples = prepared.map(
        (r) =>
          `(${cols
            .map((spec) =>
              r[spec[0]] === undefined
                ? 'NULL'
                : bind(params, spec, r[spec[0]]),
            )
            .join(', ')})`,
      );
      let sql =
        `INSERT INTO "${table(model)}" (${cols.map((f) => `"${f[1]}"`).join(', ')}) ` +
        `VALUES ${tuples.join(', ')}`;
      if (conflict) {
        const target = conflict.fields
          .map((name) => `"${field(model, name)[1]}"`)
          .join(', ');
        const update: Row = { ...conflict.update };
        for (const key of Object.keys(update)) field(model, key);
        if (
          fields(model).some((f) => f[0] === 'updatedAt') &&
          update.updatedAt === undefined
        )
          update.updatedAt = new Date();
        const sets = setSql(model, update, params);
        sql +=
          sets.length > 0
            ? ` ON CONFLICT (${target}) DO UPDATE SET ${sets.join(', ')}`
            : ` ON CONFLICT (${target}) DO NOTHING`;
      }
      sql += ` RETURNING ${selectList(model, `"${table(model)}"`)}`;
      return sql;
    };

    const setSql = (model: string, data: Row, params: unknown[]): string[] => {
      const sets: string[] = [];
      for (const [name, value] of Object.entries(data)) {
        if (value === undefined) continue;
        const spec = field(model, name);
        const col = `"${spec[1]}"`;
        if (
          value !== null &&
          typeof value === 'object' &&
          !(value instanceof Date) &&
          !Array.isArray(value) &&
          !(value instanceof Prisma.Decimal) &&
          ('increment' in value ||
            'decrement' in value ||
            'multiply' in value ||
            'divide' in value ||
            'set' in value)
        ) {
          const v = value as Row;
          if ('set' in v) sets.push(`${col} = ${bind(params, spec, v.set)}`);
          else if ('increment' in v)
            sets.push(`${col} = ${col} + ${bind(params, spec, v.increment)}`);
          else if ('decrement' in v)
            sets.push(`${col} = ${col} - ${bind(params, spec, v.decrement)}`);
          else if ('multiply' in v)
            sets.push(`${col} = ${col} * ${bind(params, spec, v.multiply)}`);
          else if ('divide' in v)
            sets.push(`${col} = ${col} / ${bind(params, spec, v.divide)}`);
        } else {
          sets.push(`${col} = ${bind(params, spec, value)}`);
        }
      }
      return sets;
    };

    const run = async (sql: string, params: unknown[]): Promise<Row[]> => {
      try {
        return await tx.query(sql, params);
      } catch (err) {
        return rethrowPg(err);
      }
    };

    const whereSql = (
      model: string,
      alias: string,
      conds: readonly Cond[],
      params: unknown[],
    ): string => {
      const where: string[] = [];
      const tc = tenantCond(model, alias, params);
      if (tc) where.push(tc);
      where.push(...condSql(model, alias, conds, params));
      return where.length ? ` WHERE ${where.join(' AND ')}` : '';
    };

    const select = async (
      model: string,
      conds: readonly Cond[],
      opts: {
        orderBy?: ReadonlyArray<readonly [string, 'asc' | 'desc']>;
        select?: string[];
        take?: number;
        skip?: number;
        forUpdate?: boolean;
        distinct?: string[];
      } = {},
    ): Promise<Row[]> => {
      const params: unknown[] = [];
      let sql =
        `SELECT ${opts.distinct?.length ? 'DISTINCT ' : ''}${selectList(model, 'a', opts.select)} FROM "${table(model)}" a` +
        whereSql(model, 'a', conds, params);
      if (opts.orderBy?.length) {
        sql +=
          ' ORDER BY ' +
          opts.orderBy
            .map(
              ([name, dir]) =>
                `a."${field(model, name)[1]}" ${dir.toUpperCase()}`,
            )
            .join(', ');
      }
      if (opts.take !== undefined) {
        params.push(opts.take);
        sql += ` LIMIT $${params.length}`;
      }
      if (opts.skip !== undefined) {
        params.push(opts.skip);
        sql += ` OFFSET $${params.length}`;
      }
      if (opts.forUpdate) sql += ' FOR UPDATE';
      const rows = await run(sql, params);
      return rows.map((r) => mapRow(model, r, opts.select));
    };

    const updateWhereRows = async (
      model: string,
      conds: readonly Cond[],
      data: Row,
      requireOne: boolean,
      select?: string[],
    ): Promise<Row[]> => {
      const params: unknown[] = [];
      const update: Row = { ...data };
      for (const key of Object.keys(update)) field(model, key);
      if (
        fields(model).some((f) => f[0] === 'updatedAt') &&
        update.updatedAt === undefined
      )
        update.updatedAt = new Date();
      const sets = setSql(model, update, params);
      const sql =
        `UPDATE "${table(model)}" SET ${sets.join(', ')}` +
        whereSql(model, `"${table(model)}"`, conds, params) +
        ` RETURNING ${selectList(model, `"${table(model)}"`)}`;
      const rows = await run(sql, params);
      if (requireOne && rows.length === 0)
        throw codedError('P2025', 'Record to update not found');
      return rows.map((r) => mapRow(model, r, select));
    };

    const aggSelect = (
      model: string,
      spec: AggregateSpec,
    ): { sql: string[]; keys: Array<[string, string, string]> } => {
      const sql: string[] = [];
      const keys: Array<[string, string, string]> = [];
      const add = (bucket: string, fn: string, names?: string[]) => {
        for (const name of names ?? []) {
          const f = field(model, name);
          sql.push(`${fn}(a."${f[1]}")::text AS "${bucket}_${name}"`);
          keys.push([bucket, name, f[2]]);
        }
      };
      add('_sum', 'sum', spec.sum);
      add('_avg', 'avg', spec.avg);
      add('_min', 'min', spec.min);
      add('_max', 'max', spec.max);
      if (spec.count === true) {
        sql.push('count(*)::text AS "_count_all"');
        keys.push(['_count', '_all', 'int']);
      } else if (Array.isArray(spec.count)) {
        for (const name of spec.count) {
          const f = field(model, name);
          sql.push(`count(a."${f[1]}")::text AS "_count_${name}"`);
          keys.push(['_count', name, 'int']);
        }
      }
      return { sql, keys };
    };

    const mapAgg = (
      row: Row,
      keys: Array<[string, string, string]>,
      spec: AggregateSpec,
    ): Row => {
      const out: Row = {};
      for (const [bucket, name, kind] of keys) {
        const v = row[`${bucket}_${name}`];
        const mapped =
          v === null || v === undefined
            ? bucket === '_count'
              ? 0
              : null
            : kind === 'decimal' && bucket !== '_count'
              ? new Prisma.Decimal(String(v))
              : kind === 'date' || kind === 'dateOnly'
                ? mapValue(kind, v)
                : Number(v);
        if (bucket === '_count' && spec.count === true) {
          out._count = mapped;
        } else {
          out[bucket] = out[bucket] ?? {};
          out[bucket][name] = mapped;
        }
      }
      return out;
    };

    return {
      one: async (model, conds, opts) =>
        (await select(model, conds, { ...opts, take: 1 }))[0] ?? null,
      many: (model, conds, opts) => select(model, conds, opts),
      count: async (model, conds) => {
        const params: unknown[] = [];
        const rows = await run(
          `SELECT count(*)::text AS n FROM "${table(model)}" a` +
            whereSql(model, 'a', conds, params),
          params,
        );
        return Number(rows[0]?.n ?? 0);
      },
      create: async (model, data, opts) => {
        const params: unknown[] = [];
        const rows = await run(insertSql(model, [data], params), params);
        return mapRow(model, rows[0], opts?.select);
      },
      createMany: async (model, rows) => {
        let count = 0;
        for (let i = 0; i < rows.length; i += 500) {
          const params: unknown[] = [];
          const inserted = await run(
            insertSql(model, rows.slice(i, i + 500), params),
            params,
          );
          count += inserted.length;
        }
        return count;
      },
      update: async (model, id, data, opts) =>
        (await updateWhereRows(model, [['id', 'eq', id]], data, true, opts?.select))[0],
      updateWhere: async (model, conds, data, opts) =>
        (await updateWhereRows(model, conds, data, !!opts?.requireOne, opts?.select))[0] ??
        null,
      updateMany: async (model, conds, data) =>
        (await updateWhereRows(model, conds, data, false)).length,
      delete: async (model, id) => {
        const params: unknown[] = [];
        const rows = await run(
          `DELETE FROM "${table(model)}"` +
            whereSql(model, `"${table(model)}"`, [['id', 'eq', id]], params) +
            ' RETURNING id',
          params,
        );
        if (rows.length === 0)
          throw codedError('P2025', 'Record to delete not found');
      },
      deleteMany: async (model, conds) => {
        const params: unknown[] = [];
        const rows = await run(
          `DELETE FROM "${table(model)}"` +
            whereSql(model, `"${table(model)}"`, conds, params) +
            ' RETURNING id',
          params,
        );
        return rows.length;
      },
      upsert: async (model, conflictFields, create, update, opts) => {
        const params: unknown[] = [];
        const rows = await run(
          insertSql(model, [create], params, {
            fields: conflictFields,
            update,
          }),
          params,
        );
        if (rows.length === 0) {
          // DO NOTHING path (empty update): re-read by conflict fields.
          const conds: Cond[] = conflictFields
            .filter((f) => f !== 'tenantId')
            .map((f) => [f, 'eq', create[f]] as Cond);
          const found = await select(model, conds, { take: 1, select: opts?.select });
          return found[0];
        }
        return mapRow(model, rows[0], opts?.select);
      },
      aggregate: async (model, conds, spec) => {
        const params: unknown[] = [];
        const { sql, keys } = aggSelect(model, spec);
        const rows = await run(
          `SELECT ${sql.join(', ')} FROM "${table(model)}" a` +
            whereSql(model, 'a', conds, params),
          params,
        );
        return mapAgg(rows[0] ?? {}, keys, spec);
      },
      groupBy: async (model, by, conds, spec) => {
        const params: unknown[] = [];
        const { sql, keys } = aggSelect(model, spec);
        const byCols = by.map((name) => {
          const f = field(model, name);
          return f[2] === 'decimal' || f[2] === 'enum' || f[2] === 'dateOnly'
            ? `a."${f[1]}"::text AS "${name}"`
            : f[2] === 'date'
              ? `(a."${f[1]}" AT TIME ZONE 'UTC') AS "${name}"`
              : `a."${f[1]}" AS "${name}"`;
        });
        let text =
          `SELECT ${[...byCols, ...sql].join(', ')} FROM "${table(model)}" a` +
          whereSql(model, 'a', conds, params) +
          ` GROUP BY ${by.map((name) => `a."${field(model, name)[1]}"`).join(', ')}`;
        if (spec.orderBy?.length) {
          text +=
            ' ORDER BY ' +
            spec.orderBy
              .map(([name, dir]) => {
                if (name.startsWith('_')) return `"${name}" ${dir.toUpperCase()}`;
                return `a."${field(model, name)[1]}" ${dir.toUpperCase()}`;
              })
              .join(', ');
        }
        if (spec.take !== undefined) {
          params.push(spec.take);
          text += ` LIMIT $${params.length}`;
        }
        const rows = await run(text, params);
        return rows.map((r) => {
          const out: Row = {};
          for (const name of by) out[name] = mapValue(field(model, name)[2], r[name]);
          return { ...out, ...mapAgg(r, keys, spec) };
        });
      },
      query: (text, params) => run(text, params ?? []),
    };
  }

  /** Read-only tenant tx with pinned ops. */
  async read<T>(
    tenantId: string,
    fn: (ops: PinnedOps) => Promise<T>,
  ): Promise<T> {
    return this.database.withTenant(
      tenantId,
      (tx) => fn(this.ops(tx, tenantId)),
      READ_OPTIONS,
    );
  }

  /** Read-write tenant tx with pinned ops (one atomic closure). */
  async write<T>(
    tenantId: string,
    fn: (ops: PinnedOps) => Promise<T>,
  ): Promise<T> {
    return this.database.withTenant(
      tenantId,
      (tx) => fn(this.ops(tx, tenantId)),
      WRITE_OPTIONS,
    );
  }

  one(
    tenantId: string,
    model: string,
    conds: readonly Cond[],
    opts?: Parameters<PinnedOps['one']>[2],
  ): Promise<Row | null> {
    return this.read(tenantId, (ops) => ops.one(model, conds, opts));
  }

  many(
    tenantId: string,
    model: string,
    conds: readonly Cond[],
    opts?: Parameters<PinnedOps['many']>[2],
  ): Promise<Row[]> {
    return this.read(tenantId, (ops) => ops.many(model, conds, opts));
  }

  count(
    tenantId: string,
    model: string,
    conds: readonly Cond[],
  ): Promise<number> {
    return this.read(tenantId, (ops) => ops.count(model, conds));
  }

  create(
    tenantId: string,
    model: string,
    data: Row,
    opts?: { select?: string[] },
  ): Promise<Row> {
    return this.write(tenantId, (ops) => ops.create(model, data, opts));
  }

  update(
    tenantId: string,
    model: string,
    id: string,
    data: Row,
    opts?: { select?: string[] },
  ): Promise<Row> {
    return this.write(tenantId, (ops) => ops.update(model, id, data, opts));
  }

  updateWhere(
    tenantId: string,
    model: string,
    conds: readonly Cond[],
    data: Row,
    opts?: { requireOne?: boolean; select?: string[] },
  ): Promise<Row | null> {
    return this.write(tenantId, (ops) =>
      ops.updateWhere(model, conds, data, opts),
    );
  }

  deleteMany(
    tenantId: string,
    model: string,
    conds: readonly Cond[],
  ): Promise<number> {
    return this.write(tenantId, (ops) => ops.deleteMany(model, conds));
  }

  upsert(
    tenantId: string,
    model: string,
    conflictFields: string[],
    create: Row,
    update: Row,
    opts?: { select?: string[] },
  ): Promise<Row> {
    return this.write(tenantId, (ops) =>
      ops.upsert(model, conflictFields, create, update, opts),
    );
  }

  aggregate(
    tenantId: string,
    model: string,
    conds: readonly Cond[],
    spec: AggregateSpec,
  ): Promise<Row> {
    return this.read(tenantId, (ops) => ops.aggregate(model, conds, spec));
  }
}

export function stockPinned(
  repository: StockPinnedDrizzleRepository | undefined,
): { repository: StockPinnedDrizzleRepository; tenantId: string } {
  if (!repository) {
    throw new Error(
      'Stock pinned Drizzle repository is not wired (DatabaseService ' +
        'missing); refusing to fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export function stockPinnedOptional(
  repository: StockPinnedDrizzleRepository | undefined,
): { repository: StockPinnedDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!repository || !tenantId) return null;
  return { repository, tenantId };
}
