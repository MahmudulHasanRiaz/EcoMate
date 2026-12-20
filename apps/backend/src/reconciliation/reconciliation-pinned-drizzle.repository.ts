import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { Decimal } from '../database/shared-types';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import { getTenantContext } from '../tenancy/tenant-context';

/**
 * Pinned-legs conversion (Prisma removal wave3, reconciliation): every
 * remaining Prisma delegate leg in this module, served by
 * parameterized pure SQL on DatabaseService.withTenant — same
 * contract as marketing-pinned-drizzle.repository.ts:
 * - withTenant sets the tx-local app.tenant_id GUC (RLS FORCE) AND
 *   every tenant statement carries an explicit tenant_id predicate
 *   (defence in depth). Tenant id comes from the validated tenant
 *   context, else the operator DEFAULT_TENANT_ID bridge (the exact
 *   PrismaService/tenantCompound resolution, placeholder rejected
 *   in production); never request input. No tenant -> throw, no
 *   silent fallback.
 * - Money exact: DECIMAL columns selected ::text and mapped through
 *   Prisma.Decimal (identical class, exact string, never float);
 *   writes bind ::numeric. BigInt ::text -> BigInt. TIMESTAMP(3)
 *   read AT TIME ZONE 'UTC', bound naive-UTC; @db.Date ::text ->
 *   UTC-midnight Date, bound ::date; enums ::text read, cast on
 *   write; JSON ::jsonb (Prisma.DbNull -> SQL NULL, plain null ->
 *   JSON null, matching Prisma).
 * - The delegate surface (findFirst/findUnique/findMany/count/
 *   create/createMany/update/updateMany/upsert/delete/deleteMany/
 *   aggregate/groupBy, $transaction, $queryRaw/$executeRaw(+Unsafe),
 *   rawQuery/rawSystemQuery) mirrors the Prisma call shapes the
 *   services already use, so behaviour (where/select/include/
 *   orderBy/take/skip/distinct, increment/decrement, nested
 *   relation filters and _count) is preserved leg-for-leg.
 *   Relations load parent-first in bounded child queries, tenant-
 *   scoped on every table. Error parity: pg 23505 -> P2002,
 *   23503 -> P2003, missing-row update/delete -> P2025.
 * - $transaction(fn) runs every leg in ONE withTenant read-write
 *   tx; standalone reads use a read-only tx, writes read-write.
 * - rawSystemQuery (restore-state probe, no tenant rows) runs in
 *   the read-only system-lookup tx: no tenant GUC, so RLS denies
 *   tenant rows exactly like the old nil-tenant Prisma client.
 * Model metadata below is generated from prisma/schema.prisma
 * (table/column @map, kinds, relations) for the models this
 * module's pinned legs reach.
 */

// [field, column, kind] kind: string|int|float|decimal|bool|date|
// dateOnly|json|bigint|bytes|enum:<DbType>, optional '[]' suffix.
// Relation: [targetModel, isList, fkFields, refFields].
type FieldSpec = readonly [string, string, string];
type RelSpec = readonly [string, number, string[], string[]];
interface ModelSpec {
  t: string;
  f: FieldSpec[];
  r: Record<string, RelSpec>;
}
const MODELS: Record<string, ModelSpec> = {
  "Category":{"t":"Category","f":[["tenantId","tenant_id","string"],["id","id","string"],["name","name","string"],["slug","slug","string"],["parentId","parentId","string"],["image","image","string"],["sortOrder","sortOrder","int"],["showInMenu","showInMenu","bool"],["menuSortOrder","menuSortOrder","int"],["isActive","isActive","bool"],["createdAt","createdAt","date"],["updatedAt","updatedAt","date"],["sizeChartId","sizeChartId","string"]],"r":{"parent":["Category",0,["parentId"],["id"]]}},
  "ComboComponentPhysicalReservation":{"t":"ComboComponentPhysicalReservation","f":[["tenantId","tenant_id","string"],["id","id","string"],["componentId","componentId","string"],["orderId","orderId","string"],["cycleId","cycleId","string"],["productId","productId","string"],["variantId","variantId","string"],["warehouseId","warehouseId","string"],["quantity","quantity","int"],["status","status","string"],["createdAt","createdAt","date"],["updatedAt","updatedAt","date"]],"r":{"component":["OrderItemComboComponent",0,["componentId"],["id"]],"warehouse":["Warehouse",0,["warehouseId"],["id"]],"allocations":["ComboComponentPhysicalReservationAllocation",1,[],[]]}},
  "ComboComponentPhysicalReservationAllocation":{"t":"ComboComponentPhysicalReservationAllocation","f":[["tenantId","tenant_id","string"],["id","id","string"],["reservationId","reservationId","string"],["physicalInventoryId","physicalInventoryId","string"],["binLocationId","binLocationId","string"],["quantity","quantity","int"]],"r":{"reservation":["ComboComponentPhysicalReservation",0,["reservationId"],["id"]],"physicalInventory":["PhysicalInventory",0,["physicalInventoryId"],["id"]]}},
  "CostingLot":{"t":"CostingLot","f":[["tenantId","tenant_id","string"],["id","id","string"],["purchaseId","purchaseId","string"],["grnId","grnId","string"],["productId","productId","string"],["variantId","variantId","string"],["warehouseId","warehouseId","string"],["lotNumber","lotNumber","string"],["unitCost","unitCost","decimal"],["totalCost","totalCost","decimal"],["quantity","quantity","int"],["remainingQty","remainingQty","int"],["receivedAt","receivedAt","date"],["createdAt","createdAt","date"],["transferId","transferId","string"],["sourceConsumptionId","sourceConsumptionId","string"]],"r":{"warehouse":["Warehouse",0,["warehouseId"],["id"]],"sourceConsumption":["CostingLotConsumption",0,["sourceConsumptionId"],["id"]]}},
  "CostingLotConsumption":{"t":"CostingLotConsumption","f":[["tenantId","tenant_id","string"],["id","id","string"],["costingLotId","costingLotId","string"],["type","type","enum:CostingLotConsumptionType"],["quantity","quantity","int"],["unitCost","unitCost","decimal"],["referenceType","referenceType","string"],["referenceId","referenceId","string"],["cycleId","cycleId","string"],["createdAt","createdAt","date"],["sourceLotId","sourceLotId","string"]],"r":{"costingLot":["CostingLot",0,["costingLotId"],["id"]],"sourceLot":["CostingLot",0,["sourceLotId"],["id"]]}},
  "Dispatch":{"t":"Dispatch","f":[["tenantId","tenant_id","string"],["id","id","string"],["orderId","orderId","string"],["courier","courier","enum:CourierService"],["courierInvoiceRef","courierInvoiceRef","string"],["consignmentId","consignmentId","string"],["trackingCode","trackingCode","string"],["trackingUrl","trackingUrl","string"],["status","status","enum:DispatchStatus"],["courierStatus","courierStatus","string"],["courierStatusAt","courierStatusAt","date"],["courierAmount","courierAmount","decimal"],["courierCancelRef","courierCancelRef","string"],["courierCancelAt","courierCancelAt","date"],["courierCancelResponse","courierCancelResponse","json"],["courierCancelMode","courierCancelMode","enum:CourierCancelMode"],["panelCancelConfirmedAt","panelCancelConfirmedAt","date"],["panelCancelConfirmedBy","panelCancelConfirmedBy","string"],["credentialSetId","credentialSetId","string"],["courierStoreShopId","courierStoreShopId","string"],["lastSyncedAt","lastSyncedAt","date"],["handedOverAt","handedOverAt","date"],["pickedUpAt","pickedUpAt","date"],["deliveredAt","deliveredAt","date"],["productMapping","productMapping","json"],["notes","notes","string"],["flaggedAt","flaggedAt","date"],["createdAt","createdAt","date"],["updatedAt","updatedAt","date"]],"r":{"order":["Order",0,["orderId"],["id"]]}},
  "ManagedStockLedger":{"t":"ManagedStockLedger","f":[["tenantId","tenant_id","string"],["id","id","string"],["productId","productId","string"],["variantId","variantId","string"],["comboId","comboId","string"],["quantity","quantity","int"],["direction","direction","enum:MovementDirection"],["type","type","enum:ManagedStockMovementType"],["stockBefore","stockBefore","int"],["stockAfter","stockAfter","int"],["reservedBefore","reservedBefore","int"],["reservedAfter","reservedAfter","int"],["referenceType","referenceType","enum:ReferenceEntity"],["referenceId","referenceId","string"],["note","note","string"],["reason","reason","string"],["performedById","performedById","string"],["performedAt","performedAt","date"]],"r":{}},
  "Order":{"t":"Order","f":[["tenantId","tenant_id","string"],["id","id","string"],["displayId","displayId","string"],["kind","kind","enum:OrderKind"],["returnOfOrderId","returnOfOrderId","string"],["exchangeOfOrderId","exchangeOfOrderId","string"],["exchangeScope","exchangeScope","string"],["returnedAt","returnedAt","date"],["firstDeliveredAt","firstDeliveredAt","date"],["revenueDate","revenueDate","date"],["revenueDateSource","revenueDateSource","string"],["stockRestored","stockRestored","bool"],["customerId","customerId","string"],["statusId","statusId","string"],["subtotal","subtotal","decimal"],["shippingCharge","shippingCharge","decimal"],["discount","discount","decimal"],["discountType","discountType","string"],["autoDiscount","autoDiscount","decimal"],["autoDiscountBreakdown","autoDiscountBreakdown","json"],["total","total","decimal"],["shippingAddress","shippingAddress","json"],["billingAddress","billingAddress","json"],["customerNotes","customerNotes","string"],["officeNotes","officeNotes","string"],["courierService","courierService","enum:CourierService"],["courierConsignmentId","courierConsignmentId","string"],["courierTrackingCode","courierTrackingCode","string"],["courierStatus","courierStatus","string"],["assignedToId","assignedToId","string"],["assignedAt","assignedAt","date"],["timeline","timeline","json"],["createdAt","createdAt","date"],["updatedAt","updatedAt","date"],["guestName","guestName","string"],["guestPhone","guestPhone","string"],["secondaryPhone","secondaryPhone","string"],["customerEmail","customerEmail","string"],["customerPhone","customerPhone","string"],["customerFirstName","customerFirstName","string"],["customerLastName","customerLastName","string"],["customerCity","customerCity","string"],["customerState","customerState","string"],["customerZip","customerZip","string"],["customerCountry","customerCountry","string"],["paymentOptionType","paymentOptionType","enum:PaymentOptionType"],["source","source","enum:OrderSource"],["salesChannel","salesChannel","enum:SalesChannel"],["sourcePlatform","sourcePlatform","string"],["sourceType","sourceType","string"],["sourceEntity","sourceEntity","string"],["channel","channel","enum:SalesChannelV2"],["channelEntity","channelEntity","string"],["sourceSlug","sourceSlug","string"],["acquisitionType","acquisitionType","enum:AcquisitionType"],["channelMappedAt","channelMappedAt","date"],["posSessionId","posSessionId","string"],["idempotencyKey","idempotencyKey","string"],["paymentStatus","paymentStatus","enum:PaymentStatus"],["paymentProof","paymentProof","json"],["partialAmount","partialAmount","decimal"],["viewToken","viewToken","string"],["trackingSessionId","trackingSessionId","string"],["selectedShippingOptionId","selectedShippingOptionId","string"],["shippingChargeOverridden","shippingChargeOverridden","bool"],["shippingCost","shippingCost","decimal"],["shippingCostSource","shippingCostSource","string"],["trashedAt","trashedAt","date"],["exchangedCreditAmount","exchangedCreditAmount","decimal"],["settlementStatus","settlementStatus","string"],["settlementDelta","settlementDelta","decimal"],["settlementSettledAt","settlementSettledAt","date"],["ipAddress","ipAddress","string"],["userAgent","userAgent","string"],["attribution","attribution","json"],["salesChannelType","salesChannelType","enum:SalesChannelType"],["showroomId","showroomId","string"],["marketingChannel","marketingChannel","enum:MarketingChannel"],["storeId","storeId","string"],["externalOrderId","externalOrderId","string"],["ingestFlags","ingestFlags","string[]"],["storeMetadata","storeMetadata","json"]],"r":{"showroom":["Warehouse",0,["showroomId"],["id"]],"returnOfOrder":["Order",0,["returnOfOrderId"],["id"]],"exchangeOfOrder":["Order",0,["exchangeOfOrderId"],["id"]],"status":["OrderStatus",0,["statusId"],["id"]],"items":["OrderItem",1,[],[]]}},
  "OrderItem":{"t":"OrderItem","f":[["tenantId","tenant_id","string"],["id","id","string"],["orderId","orderId","string"],["productId","productId","string"],["variantId","variantId","string"],["comboId","comboId","string"],["comboSelection","comboSelection","json"],["customization","customization","json"],["addonAmount","addonAmount","decimal"],["addonCostAmount","addonCostAmount","decimal"],["quantity","quantity","int"],["price","price","decimal"],["costSnapshot","costSnapshot","decimal"],["costType","costType","string"],["isManual","isManual","bool"],["manualName","manualName","string"],["skuSnapshot","skuSnapshot","string"],["managedStockReserved","managedStockReserved","bool"],["managedStockDeducted","managedStockDeducted","bool"],["sourceWarehouseId","sourceWarehouseId","string"],["sourceOrderItemId","sourceOrderItemId","string"],["createdAt","createdAt","date"]],"r":{"order":["Order",0,["orderId"],["id"]],"product":["Product",0,["productId"],["id"]],"variant":["ProductVariant",0,["variantId"],["id"]],"sourceWarehouse":["Warehouse",0,["sourceWarehouseId"],["id"]]}},
  "OrderItemComboComponent":{"t":"OrderItemComboComponent","f":[["tenantId","tenant_id","string"],["id","id","string"],["orderItemId","orderItemId","string"],["comboItemId","comboItemId","string"],["productId","productId","string"],["variantId","variantId","string"],["unitQuantity","unitQuantity","int"],["totalQuantity","totalQuantity","int"],["managedStockReserved","managedStockReserved","bool"],["managedStockDeducted","managedStockDeducted","bool"],["createdAt","createdAt","date"],["updatedAt","updatedAt","date"]],"r":{"orderItem":["OrderItem",0,["orderItemId"],["id"]],"product":["Product",0,["productId"],["id"]]}},
  "OrderStatus":{"t":"OrderStatus","f":[["tenantId","tenant_id","string"],["id","id","string"],["name","name","string"],["color","color","string"],["nextStatuses","nextStatuses","json"],["isInitial","isInitial","bool"],["isFinal","isFinal","bool"],["sortOrder","sortOrder","int"],["createdAt","createdAt","date"]],"r":{}},
  "PhysicalInventory":{"t":"PhysicalInventory","f":[["tenantId","tenant_id","string"],["id","id","string"],["productId","productId","string"],["variantId","variantId","string"],["warehouseId","warehouseId","string"],["binLocationId","binLocationId","string"],["quantity","quantity","int"],["reservedQuantity","reservedQuantity","int"],["createdAt","createdAt","date"],["updatedAt","updatedAt","date"]],"r":{"product":["Product",0,["productId"],["id"]],"variant":["ProductVariant",0,["variantId"],["id"]],"warehouse":["Warehouse",0,["warehouseId"],["id"]]}},
  "PhysicalInventoryLedger":{"t":"PhysicalInventoryLedger","f":[["tenantId","tenant_id","string"],["id","id","string"],["productId","productId","string"],["variantId","variantId","string"],["warehouseId","warehouseId","string"],["quantity","quantity","int"],["direction","direction","enum:MovementDirection"],["stockBefore","stockBefore","int"],["stockAfter","stockAfter","int"],["reservedBefore","reservedBefore","int"],["reservedAfter","reservedAfter","int"],["type","type","string"],["reason","reason","string"],["performedBy","performedBy","string"],["unitCost","unitCost","decimal"],["createdAt","createdAt","date"]],"r":{"product":["Product",0,["productId"],["id"]],"variant":["ProductVariant",0,["variantId"],["id"]],"warehouse":["Warehouse",0,["warehouseId"],["id"]]}},
  "PhysicalReservation":{"t":"PhysicalReservation","f":[["tenantId","tenant_id","string"],["id","id","string"],["orderId","orderId","string"],["orderItemId","orderItemId","string"],["cycleId","cycleId","string"],["productId","productId","string"],["variantId","variantId","string"],["warehouseId","warehouseId","string"],["quantity","quantity","int"],["status","status","string"],["createdAt","createdAt","date"],["updatedAt","updatedAt","date"]],"r":{"product":["Product",0,["productId"],["id"]],"warehouse":["Warehouse",0,["warehouseId"],["id"]],"allocations":["PhysicalReservationAllocation",1,[],[]]}},
  "PhysicalReservationAllocation":{"t":"PhysicalReservationAllocation","f":[["tenantId","tenant_id","string"],["id","id","string"],["reservationId","reservationId","string"],["physicalInventoryId","physicalInventoryId","string"],["binLocationId","binLocationId","string"],["quantity","quantity","int"]],"r":{"reservation":["PhysicalReservation",0,["reservationId"],["id"]],"physicalInventory":["PhysicalInventory",0,["physicalInventoryId"],["id"]]}},
  "Product":{"t":"Product","f":[["tenantId","tenant_id","string"],["id","id","string"],["name","name","string"],["slug","slug","string"],["type","type","string"],["description","description","string"],["shortDesc","shortDesc","string"],["basePrice","basePrice","decimal"],["salePrice","salePrice","decimal"],["effectivePrice","effectivePrice","decimal"],["sku","sku","string"],["managedStockQuantity","stock","int"],["lowStockQty","lowStockQty","int"],["weightGram","weightGram","int"],["customizations","customizations","json"],["availabilityMode","availabilityMode","enum:AvailabilityMode"],["standardCost","standardCost","decimal"],["categoryId","categoryId","string"],["tags","tags","json"],["images","images","json"],["seoMeta","seoMeta","json"],["isFeatured","isFeatured","bool"],["isActive","isActive","bool"],["status","status","string"],["manageStock","manageStock","bool"],["syncManagedStock","syncManagedStock","bool"],["createdAt","createdAt","date"],["updatedAt","updatedAt","date"],["brandId","brandId","string"],["reservedStock","reservedStock","int"],["warehouseId","warehouseId","string"],["defaultBinLocationId","defaultBinLocationId","string"],["sizeChartId","sizeChartId","string"],["videoUrl","videoUrl","string"],["detailRows","detailRows","json"],["descriptionSections","descriptionSections","json"]],"r":{"warehouse":["Warehouse",0,["warehouseId"],["id"]],"category":["Category",0,["categoryId"],["id"]],"variants":["ProductVariant",1,[],[]]}},
  "ProductVariant":{"t":"ProductVariant","f":[["tenantId","tenant_id","string"],["id","id","string"],["productId","productId","string"],["sku","sku","string"],["sortOrder","sortOrder","int"],["price","price","decimal"],["salePrice","salePrice","decimal"],["managedStockQuantity","stock","int"],["standardCost","standardCost","decimal"],["image","image","string"],["images","images","json"],["isActive","isActive","bool"],["createdAt","createdAt","date"],["updatedAt","updatedAt","date"],["reservedStock","reservedStock","int"],["warehouseId","warehouseId","string"],["binLocationId","binLocationId","string"]],"r":{"product":["Product",0,["productId"],["id"]],"warehouse":["Warehouse",0,["warehouseId"],["id"]]}},
  "ReconciliationRun":{"t":"ReconciliationRun","f":[["tenantId","tenant_id","string"],["id","id","string"],["performedBy","performedBy","string"],["backupId","backupId","string"],["appliedCount","appliedCount","int"],["skippedCount","skippedCount","int"],["result","result","json"],["status","status","string"],["createdAt","createdAt","date"],["finishedAt","finishedAt","date"]],"r":{}},
  "Return":{"t":"Return","f":[["tenantId","tenant_id","string"],["id","id","string"],["orderId","orderId","string"],["displayId","displayId","string"],["type","type","enum:ReturnType"],["status","status","enum:ReturnStatus"],["items","items","json"],["reason","reason","string"],["source","source","enum:ReturnSource"],["courier","courier","string"],["createdBy","createdBy","string"],["courierReturnId","courierReturnId","string"],["courierStatus","courierStatus","string"],["stockReconciled","stockReconciled","bool"],["stockReconciledAt","stockReconciledAt","date"],["receivedAt","receivedAt","date"],["receivedById","receivedById","string"],["refundId","refundId","string"],["exchangeOrderId","exchangeOrderId","string"],["createdAt","createdAt","date"],["updatedAt","updatedAt","date"]],"r":{"order":["Order",0,["orderId"],["id"]]}},
  "ReturnCounter":{"t":"ReturnCounter","f":[["tenantId","tenant_id","string"],["date","date","string"],["seq","seq","int"]],"r":{}},
  "Warehouse":{"t":"Warehouse","f":[["tenantId","tenant_id","string"],["id","id","string"],["name","name","string"],["slug","slug","string"],["type","type","enum:WarehouseType"],["address","address","string"],["city","city","string"],["country","country","string"],["phone","phone","string"],["email","email","string"],["logoUrl","logoUrl","string"],["hours","hours","string"],["isActive","isActive","bool"],["createdAt","createdAt","date"],["updatedAt","updatedAt","date"]],"r":{"variants":["ProductVariant",1,[],[]]}},
};

export type Row = Record<string, any>;
type Tx = Pick<TenantTx, 'query'>;
const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;
const WRITE_OPTIONS = { accessMode: 'read-write', operationClass: 'write' } as const;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}
function rethrowPg(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') throw codedError('P2002', 'Unique constraint failed', err);
  if (code === '23503') throw codedError('P2003', 'Foreign key constraint failed', err);
  throw err;
}
function spec(model: string): ModelSpec {
  const s = MODELS[model];
  if (!s) throw new Error(`Unknown reconciliation pinned model ${model}`);
  return s;
}
function field(model: string, name: string): FieldSpec {
  const f = spec(model).f.find((x) => x[0] === name);
  if (!f) throw new Error(`Unknown field ${model}.${name}`);
  return f;
}
function hasTenant(model: string): boolean {
  return spec(model).f.some((f) => f[0] === 'tenantId');
}
const isDbNull = (v: unknown): boolean =>
  v !== null && typeof v === 'object' &&
  ((v as object) === (Prisma as any).DbNull ||
    (v as any)?.constructor?.name === 'DbNull');
const isJsonNull = (v: unknown): boolean =>
  v !== null && typeof v === 'object' &&
  ((v as object) === (Prisma as any).JsonNull ||
    (v as any)?.constructor?.name === 'JsonNull');

function selectExpr(alias: string, f: FieldSpec): string {
  const [name, col, kind] = f;
  const c = `${alias}."${col}"`;
  if (kind === 'decimal' || kind === 'bigint' || kind === 'dateOnly' || kind.startsWith('enum:'))
    return `${c}::text AS "${name}"`;
  if (kind === 'date') return `(${c} AT TIME ZONE 'UTC') AS "${name}"`;
  return `${c} AS "${name}"`;
}
function selectList(model: string, alias: string, only?: string[]): string {
  return spec(model).f
    .filter((f) => !only || only.includes(f[0]))
    .map((f) => selectExpr(alias, f))
    .join(', ');
}
function mapValue(kind: string, v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (kind === 'decimal') return new Decimal(String(v));
  if (kind === 'bigint') return BigInt(String(v));
  if (kind === 'date') return v instanceof Date ? v : new Date(v as string);
  if (kind === 'dateOnly')
    return v instanceof Date ? v : new Date(`${String(v).slice(0, 10)}T00:00:00.000Z`);
  if (kind === 'int' || kind === 'float') return typeof v === 'number' ? v : Number(v);
  return v;
}
function mapRow(model: string, row: Row, only?: string[]): Row {
  const out: Row = {};
  for (const f of spec(model).f) {
    if (only && !only.includes(f[0])) continue;
    out[f[0]] = mapValue(f[2], row[f[0]]);
  }
  return out;
}

/** Bind one scalar by kind; returns placeholder SQL. */
function bind(params: unknown[], f: FieldSpec, value: unknown): string {
  const kind = f[2];
  if (isDbNull(value)) { params.push(null); return `$${params.length}::jsonb`; }
  if (isJsonNull(value)) { params.push('null'); return `$${params.length}::jsonb`; }
  if (value === null || value === undefined) {
    params.push(null);
    const p = `$${params.length}`;
    if (kind === 'decimal') return `${p}::numeric`;
    if (kind === 'date') return `(${p}::timestamptz AT TIME ZONE 'UTC')`;
    if (kind === 'dateOnly') return `${p}::date`;
    if (kind.startsWith('enum:')) return `${p}::"${kind.slice(5)}"`;
    if (kind === 'json') return `${p}::jsonb`;
    if (kind === 'bigint') return `${p}::bigint`;
    if (kind.endsWith('[]')) return `${p}::text[]`;
    return p;
  }
  if (kind.endsWith('[]')) {
    params.push((value as unknown[]).map((v) => String(v)));
    return `$${params.length}::text[]`;
  }
  if (kind === 'decimal' || kind === 'bigint') {
    params.push(String(value));
    return `$${params.length}::${kind === 'decimal' ? 'numeric' : 'bigint'}`;
  }
  if (kind === 'date') {
    params.push(value instanceof Date ? value.toISOString() : String(value));
    return `($${params.length}::timestamptz AT TIME ZONE 'UTC')`;
  }
  if (kind === 'dateOnly') {
    params.push(value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
    return `$${params.length}::date`;
  }
  if (kind.startsWith('enum:')) {
    params.push(String(value));
    return `$${params.length}::"${kind.slice(5)}"`;
  }
  if (kind === 'json') {
    params.push(JSON.stringify(value));
    return `$${params.length}::jsonb`;
  }
  params.push(value);
  return `$${params.length}`;
}
function escapeLike(v: string): string {
  return v.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const OPS = new Set(['equals','not','in','notIn','lt','lte','gt','gte','contains','startsWith','endsWith','mode','has','hasEvery','hasSome','isEmpty']);
function isOpObject(v: unknown): v is Row {
  return v !== null && typeof v === 'object' && !Array.isArray(v) &&
    !(v instanceof Date) && !(Decimal.isDecimal(v)) &&
    Object.keys(v as Row).length > 0 &&
    Object.keys(v as Row).every((k) => OPS.has(k));
}

/** Relation join predicate: child rows belonging to parent alias. */
function relJoin(parentModel: string, parentAlias: string, relName: string, childAlias: string): string {
  const rel = spec(parentModel).r[relName];
  const target = rel[0];
  if (rel[2].length) {
    // to-one: parent fk -> child ref
    return rel[2].map((fk, i) =>
      `${childAlias}."${field(target, rel[3][i])[1]}" = ${parentAlias}."${field(parentModel, fk)[1]}"`).join(' AND ');
  }
  // to-many: child fk -> parent ref; find inverse fk on child
  const inverse = Object.values(spec(target).r).find(
    (r) => r[0] === parentModel && r[2].length > 0);
  if (!inverse) throw new Error(`No inverse relation ${parentModel}.${relName}`);
  return inverse[2].map((fk, i) =>
    `${childAlias}."${field(target, fk)[1]}" = ${parentAlias}."${field(parentModel, inverse[3][i])[1]}"`).join(' AND ');
}

let aliasSeq = 0;
function whereSql(model: string, alias: string, where: Row | undefined, params: unknown[], tenantId: string): string[] {
  const parts: string[] = [];
  if (!where) return parts;
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (key === 'AND' || key === 'OR') {
      const list = Array.isArray(value) ? value : [value];
      const inner = list.map((w) => {
        const p = whereSql(model, alias, w as Row, params, tenantId);
        return p.length ? `(${p.join(' AND ')})` : 'TRUE';
      });
      parts.push(`(${inner.join(key === 'AND' ? ' AND ' : ' OR ')})`);
      continue;
    }
    if (key === 'NOT') {
      const list = Array.isArray(value) ? value : [value];
      for (const w of list) {
        const p = whereSql(model, alias, w as Row, params, tenantId);
        if (p.length) parts.push(`NOT (${p.join(' AND ')})`);
      }
      continue;
    }
    const rel = spec(model).r[key];
    if (rel) {
      parts.push(relationWhere(model, alias, key, value, params, tenantId));
      continue;
    }
    const f = spec(model).f.find((x) => x[0] === key);
    if (!f) {
      // composite unique key e.g. tenantId_key: { tenantId, key }
      if (value !== null && typeof value === 'object' && !Array.isArray(value) &&
          Object.keys(value as Row).every((k) =>
            spec(model).f.some((x) => x[0] === k))) {
        parts.push(...whereSql(model, alias, value as Row, params, tenantId));
        continue;
      }
      throw new Error(`Unknown where field ${model}.${key}`);
    }
    parts.push(...scalarWhere(alias, f, value, params));
  }
  return parts;
}
function relationWhere(model: string, alias: string, relName: string, value: unknown, params: unknown[], tenantId: string): string {
  const rel = spec(model).r[relName];
  const target = rel[0];
  const child = `r${++aliasSeq}`;
  const join = relJoin(model, alias, relName, child);
  const tenantPart = hasTenant(target)
    ? (() => { params.push(tenantId); return ` AND ${child}.tenant_id = $${params.length}`; })()
    : '';
  const exists = (inner: string[]) =>
    `EXISTS (SELECT 1 FROM "${spec(target).t}" ${child} WHERE ${join}${tenantPart}` +
    (inner.length ? ` AND ${inner.join(' AND ')}` : '') + ')';
  if (value === null) return `NOT ${exists([])}`;
  const v = value as Row;
  if (rel[1] === 1) {
    if ('some' in v) return exists(whereSql(target, child, v.some as Row, params, tenantId));
    if ('none' in v) return `NOT ${exists(whereSql(target, child, v.none as Row, params, tenantId))}`;
    if ('every' in v) {
      const inner = whereSql(target, child, v.every as Row, params, tenantId);
      return `NOT EXISTS (SELECT 1 FROM "${spec(target).t}" ${child} WHERE ${join}${tenantPart}` +
        (inner.length ? ` AND NOT (${inner.join(' AND ')})` : '') + ')';
    }
    return exists(whereSql(target, child, v, params, tenantId));
  }
  if ('is' in v) {
    if (v.is === null) return `NOT ${exists([])}`;
    return exists(whereSql(target, child, v.is as Row, params, tenantId));
  }
  if ('isNot' in v) {
    if (v.isNot === null) return exists([]);
    return `NOT ${exists(whereSql(target, child, v.isNot as Row, params, tenantId))}`;
  }
  return exists(whereSql(target, child, v, params, tenantId));
}
function scalarWhere(alias: string, f: FieldSpec, value: unknown, params: unknown[]): string[] {
  const col = `${alias}."${f[1]}"`;
  const kind = f[2];
  if (!isOpObject(value)) {
    if (value === null) return [`${col} IS NULL`];
    if (isDbNull(value)) return [`${col} IS NULL`];
    if (isJsonNull(value)) return [`${col} = 'null'::jsonb`];
    return [`${col} = ${bind(params, f, value)}`];
  }
  const parts: string[] = [];
  const mode = value.mode as string | undefined;
  for (const [op, v] of Object.entries(value)) {
    if (op === 'mode' || v === undefined) continue;
    if (op === 'equals') parts.push(...scalarWhere(alias, f, v, params));
    else if (op === 'not') {
      if (v === null) parts.push(`${col} IS NOT NULL`);
      else if (isOpObject(v)) {
        const inner = scalarWhere(alias, f, v, params);
        parts.push(`NOT (${inner.join(' AND ')})`);
      } else parts.push(`${col} IS DISTINCT FROM ${bind(params, f, v)}`);
    } else if (op === 'in' || op === 'notIn') {
      const list = v as unknown[];
      if (!list.length) { parts.push(op === 'in' ? 'FALSE' : 'TRUE'); continue; }
      const placeholders = list.map((item) => bind(params, f, item));
      parts.push(`${col} ${op === 'in' ? 'IN' : 'NOT IN'} (${placeholders.join(', ')})`);
    } else if (op === 'contains' || op === 'startsWith' || op === 'endsWith') {
      const raw = String(v);
      const pat = op === 'contains' ? `%${escapeLike(raw)}%`
        : op === 'startsWith' ? `${escapeLike(raw)}%` : `%${escapeLike(raw)}`;
      params.push(pat);
      const lhs = kind.startsWith('enum:') || kind === 'json' ? `${col}::text` : col;
      parts.push(`${lhs} ${mode === 'insensitive' ? 'ILIKE' : 'LIKE'} $${params.length} ESCAPE '\\'`);
    } else if (op === 'has') {
      parts.push(`${col} @> ${bind(params, f, [v])}`);
    } else if (op === 'hasEvery') {
      parts.push(`${col} @> ${bind(params, f, v)}`);
    } else if (op === 'hasSome') {
      parts.push(`${col} && ${bind(params, f, v)}`);
    } else if (op === 'isEmpty') {
      parts.push(v ? `cardinality(${col}) = 0` : `cardinality(${col}) > 0`);
    } else {
      const sqlOp = { lt: '<', lte: '<=', gt: '>', gte: '>=' }[op as string];
      if (sqlOp) parts.push(`${col} ${sqlOp} ${bind(params, f, v)}`);
    }
  }
  return parts;
}
function orderSql(model: string, alias: string, orderBy: unknown, params: unknown[], tenantId: string): string {
  if (!orderBy) return '';
  const list = Array.isArray(orderBy) ? orderBy : [orderBy];
  const parts: string[] = [];
  for (const item of list) {
    for (const [key, dir] of Object.entries(item as Row)) {
      if (dir === undefined) continue;
      const rel = spec(model).r[key];
      if (rel && dir !== null && typeof dir === 'object') {
        // relation orderBy: { rel: { _count: 'desc' } } or { rel: { field: 'asc' } }
        const child = `r${++aliasSeq}`;
        const join = relJoin(model, alias, key, child);
        const tenantPart = hasTenant(rel[0])
          ? (() => { params.push(tenantId); return ` AND ${child}.tenant_id = $${params.length}`; })() : '';
        for (const [sub, subDir] of Object.entries(dir as Row)) {
          const d = String(subDir).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
          if (sub === '_count') {
            parts.push(`(SELECT count(*) FROM "${spec(rel[0]).t}" ${child} WHERE ${join}${tenantPart}) ${d}`);
          } else {
            parts.push(`(SELECT ${child}."${field(rel[0], sub)[1]}" FROM "${spec(rel[0]).t}" ${child} WHERE ${join}${tenantPart} LIMIT 1) ${d}`);
          }
        }
        continue;
      }
      const d = String(dir).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
      parts.push(`${alias}."${field(model, key)[1]}" ${d}`);
    }
  }
  return parts.length ? ` ORDER BY ${parts.join(', ')}` : '';
}

/** Flatten Prisma.sql / join / raw fragments to text+params. */
function flattenSql(input: unknown, params: unknown[]): string {
  if (typeof input === 'string') return input;
  const obj = input as Row;
  if (obj && Array.isArray(obj.strings) && Array.isArray(obj.values)) {
    let out = '';
    (obj.strings as string[]).forEach((s, i) => {
      out += s;
      if (i < (obj.values as unknown[]).length) out += flattenValue(obj.values[i], params);
    });
    return out;
  }
  throw new Error('Unsupported raw SQL fragment in pinned repository');
}
function flattenValue(v: unknown, params: unknown[]): string {
  if (v !== null && typeof v === 'object' && Array.isArray((v as Row).strings))
    return flattenSql(v, params);
  if (Array.isArray(v)) {
    // Prisma.join: values already carry separators as fragments
    return v.map((item) => flattenValue(item, params)).join('');
  }
  params.push(Decimal.isDecimal(v) ? String(v) : v);
  return `$${params.length}`;
}

export class ReconciliationPinnedDrizzleRepository {
  constructor(private readonly database: DatabaseService) {}

  private tenantId(): string {
    const configured = process.env.DEFAULT_TENANT_ID;
    const tenantId = getTenantContext()?.tenantId ||
      (process.env.NODE_ENV === 'production' &&
      configured === '00000000-0000-4000-8000-000000000000'
        ? undefined : configured);
    if (!tenantId)
      throw new Error('Tenant context is required (no tenant in context and no DEFAULT_TENANT_ID configured)');
    return tenantId;
  }

  /** Delegate client mirroring the Prisma surface the services use. */
  client(): any {
    const tenantId = this.tenantId();
    return this.makeClient(tenantId, null);
  }

  private makeClient(tenantId: string, tx: Tx | null): any {
    const run = async <T>(write: boolean, fn: (t: Tx) => Promise<T>): Promise<T> => {
      if (tx) return fn(tx);
      return this.database.withTenant(tenantId, (t: TenantTx) => fn(t),
        write ? WRITE_OPTIONS : READ_OPTIONS);
    };
    const client: Row = {};
    for (const model of Object.keys(MODELS)) {
      const delegate = model[0].toLowerCase() + model.slice(1);
      client[delegate] = {
        findFirst: (args: Row = {}) => run(false, (t) => this.find(t, tenantId, model, args, true)),
        findUnique: (args: Row = {}) => run(false, (t) => this.find(t, tenantId, model, args, true)),
        findUniqueOrThrow: async (args: Row = {}) => {
          const row = await run(false, (t) => this.find(t, tenantId, model, args, true));
          if (!row) throw codedError('P2025', 'Record not found');
          return row;
        },
        findFirstOrThrow: async (args: Row = {}) => {
          const row = await run(false, (t) => this.find(t, tenantId, model, args, true));
          if (!row) throw codedError('P2025', 'Record not found');
          return row;
        },
        findMany: (args: Row = {}) => run(false, (t) => this.find(t, tenantId, model, args, false)),
        count: (args: Row = {}) => run(false, (t) => this.count(t, tenantId, model, args)),
        aggregate: (args: Row = {}) => run(false, (t) => this.aggregate(t, tenantId, model, args)),
        groupBy: (args: Row = {}) => run(false, (t) => this.groupBy(t, tenantId, model, args)),
        create: (args: Row) => run(true, async (t) => {
          const row = await this.insert(t, tenantId, model, args.data ?? {});
          return this.shape(t, tenantId, model, [row], args).then((r) => r[0]);
        }),
        createMany: (args: Row) => run(true, async (t) => {
          let count = 0;
          for (const data of (args.data ?? []) as Row[]) {
            await this.insert(t, tenantId, model, data, args.skipDuplicates === true);
            count++;
          }
          return { count };
        }),
        update: (args: Row) => run(true, async (t) => {
          const rows = await this.updateWhere(t, tenantId, model, args.where, args.data ?? {}, true);
          return this.shape(t, tenantId, model, rows, args).then((r) => r[0]);
        }),
        updateMany: (args: Row) => run(true, async (t) => ({
          count: (await this.updateWhere(t, tenantId, model, args.where, args.data ?? {}, false)).length,
        })),
        upsert: (args: Row) => run(true, async (t) => {
          const row = await this.upsert(t, tenantId, model, args);
          return this.shape(t, tenantId, model, [row], args).then((r) => r[0]);
        }),
        delete: (args: Row) => run(true, async (t) => {
          const rows = await this.deleteWhere(t, tenantId, model, args.where, true);
          return this.shape(t, tenantId, model, rows, args).then((r) => r[0]);
        }),
        deleteMany: (args: Row = {}) => run(true, async (t) => ({
          count: (await this.deleteWhere(t, tenantId, model, args.where, false)).length,
        })),
      };
    }
    client.$transaction = async (arg: unknown, _opts?: unknown) => {
      if (tx) {
        // Already inside a pinned tx: join it (same tenant).
        return typeof arg === 'function'
          ? (arg as (c: any) => Promise<unknown>)(client)
          : Promise.all(arg as Promise<unknown>[]);
      }
      return this.database.withTenant(tenantId,
        (t: TenantTx) => typeof arg === 'function'
          ? (arg as (c: any) => Promise<unknown>)(this.makeClient(tenantId, t))
          : Promise.all(arg as Promise<unknown>[]),
        WRITE_OPTIONS);
    };
    client.$queryRaw = (sql: unknown) => run(false, async (t) => {
      const params: unknown[] = [];
      const text = flattenSql(sql, params);
      try { return await t.query(text, params); } catch (e) { return rethrowPg(e); }
    });
    client.$executeRaw = (sql: unknown) => run(true, async (t) => {
      const params: unknown[] = [];
      let text = flattenSql(sql, params);
      const dml = /^\s*(insert|update|delete)\b/i.test(text) && !/\breturning\b/i.test(text);
      if (dml) text += ' RETURNING 1 AS __pinned_one';
      try {
        const rows = await t.query(text, params);
        return rows.length;
      } catch (e) { return rethrowPg(e); }
    });
    client.$queryRawUnsafe = (text: string, ...values: unknown[]) =>
      run(false, async (t) => {
        try { return await t.query(text, values); } catch (e) { return rethrowPg(e); }
      });
    client.$executeRawUnsafe = (text: string, ...values: unknown[]) =>
      run(true, async (t) => {
        const dml = /^\s*(insert|update|delete)\b/i.test(text) && !/\breturning\b/i.test(text);
        try {
          const rows = await t.query(dml ? text + ' RETURNING 1 AS __pinned_one' : text, values);
          return rows.length;
        } catch (e) { return rethrowPg(e); }
      });
    client.rawQuery = (text: string) => client.$queryRawUnsafe(text);
    client.rawSystemQuery = (text: string) =>
      this.database.withSystemLookup('tenant-status-check',
        (t: any) => t.query(text));
    return client;
  }

  private async query(tx: Tx, sql: string, params: unknown[]): Promise<Row[]> {
    try { return await tx.query(sql, params); } catch (e) { return rethrowPg(e); }
  }
  private tenantWhere(model: string, alias: string, params: unknown[], tenantId: string): string[] {
    if (!hasTenant(model)) return [];
    params.push(tenantId);
    return [`${alias}.tenant_id = $${params.length}`];
  }

  private async find(tx: Tx, tenantId: string, model: string, args: Row, one: boolean): Promise<any> {
    const params: unknown[] = [];
    const where = [
      ...this.tenantWhere(model, 'a', params, tenantId),
      ...whereSql(model, 'a', args.where as Row, params, tenantId),
    ];
    const distinct = (args.distinct as string[] | undefined)?.length
      ? `DISTINCT ON (${(args.distinct as string[]).map((d) => `a."${field(model, d)[1]}"`).join(', ')}) `
      : '';
    let sql = `SELECT ${distinct}${selectList(model, 'a')} FROM "${spec(model).t}" a` +
      (where.length ? ` WHERE ${where.join(' AND ')}` : '');
    sql += orderSql(model, 'a', args.orderBy, params, tenantId);
    let skip = args.skip as number | undefined;
    if (args.cursor) {
      // Prisma cursor+skip:1 = rows strictly after the cursor row
      // in orderBy order (single/multi-field tuple comparison).
      const cursor = args.cursor as Row;
      const keys = Object.keys(cursor).filter((k) =>
        spec(model).f.some((f) => f[0] === k));
      if (keys.length) {
        const orderList = (Array.isArray(args.orderBy) ? args.orderBy : [args.orderBy ?? {}]) as Row[];
        const dirOf = (k: string): string => {
          for (const o of orderList) if (o && k in o) return String(o[k]);
          return 'asc';
        };
        const cols = keys.map((k) => `a."${field(model, k)[1]}"`).join(', ');
        const vals = keys.map((k) => bind(params, field(model, k), cursor[k])).join(', ');
        const op = dirOf(keys[0]).toLowerCase() === 'desc' ? '<' : '>';
        const cond = keys.length === 1 ? `${cols} ${op} ${vals}` : `(${cols}) ${op} (${vals})`;
        if (/ ORDER BY /.test(sql))
          sql = sql.replace(/ ORDER BY /, `${where.length ? ' AND' : ' WHERE'} ${cond} ORDER BY `);
        else sql += `${where.length ? ' AND' : ' WHERE'} ${cond}`;
        // The strict comparison already excludes the cursor row;
        // Prisma's accompanying skip:1 must not skip another row.
        if (skip === 1) skip = 0;
      }
    }
    const take = one ? 1 : (args.take as number | undefined);
    if (take !== undefined) { params.push(take); sql += ` LIMIT $${params.length}`; }
    if (skip) { params.push(skip); sql += ` OFFSET $${params.length}`; }
    const rows = (await this.query(tx, sql, params)).map((r) => mapRow(model, r));
    const shaped = await this.shape(tx, tenantId, model, rows, args);
    return one ? (shaped[0] ?? null) : shaped;
  }

  /** Apply select/include/_count shaping to full rows. */
  private async shape(tx: Tx, tenantId: string, model: string, rows: Row[], args: Row): Promise<Row[]> {
    const select = args.select as Row | undefined;
    const include = args.include as Row | undefined;
    if (!select && !include) return rows;
    const wanted = select ?? include!;
    const out: Row[] = rows.map((row) => {
      if (!select) return { ...row };
      const shaped: Row = {};
      for (const key of Object.keys(select)) {
        if (spec(model).f.some((f) => f[0] === key)) shaped[key] = row[key];
      }
      return shaped;
    });
    for (const [key, sub] of Object.entries(wanted)) {
      if (sub === false || sub === undefined) continue;
      if (key === '_count') {
        const countSelect = ((sub as Row).select ?? {}) as Row;
        for (const relName of Object.keys(countSelect)) {
          if (relName === '_all') continue;
          const counts = await this.relationCounts(tx, tenantId, model, rows, relName);
          out.forEach((row, i) => {
            row._count = { ...(row._count ?? {}), [relName]: counts[i] };
          });
        }
        continue;
      }
      const rel = spec(model).r[key];
      if (!rel) continue;
      const children = await this.loadRelation(tx, tenantId, model, rows, key,
        sub === true ? {} : (sub as Row));
      out.forEach((row, i) => { row[key] = children[i]; });
    }
    return out;
  }

  private relationKeys(model: string, relName: string): { parentKey: string; childKey: string } {
    const rel = spec(model).r[relName];
    if (rel[2].length) return { parentKey: rel[2][0], childKey: rel[3][0] };
    const inverse = Object.values(spec(rel[0]).r).find(
      (r) => r[0] === model && r[2].length > 0)!;
    return { parentKey: inverse[3][0], childKey: inverse[2][0] };
  }

  private async loadRelation(tx: Tx, tenantId: string, model: string, parents: Row[], relName: string, sub: Row): Promise<any[]> {
    const rel = spec(model).r[relName];
    const target = rel[0];
    const { parentKey, childKey } = this.relationKeys(model, relName);
    const keys = [...new Set(parents.map((p) => p[parentKey]).filter((v) => v != null))];
    const empty = parents.map(() => (rel[1] === 1 ? [] : null));
    if (!keys.length) return empty;
    const params: unknown[] = [];
    const where = [
      ...this.tenantWhere(target, 'a', params, tenantId),
      ...scalarWhere('a', field(target, childKey), { in: keys }, params),
      ...whereSql(target, 'a', sub.where as Row, params, tenantId),
    ];
    let sql = `SELECT ${selectList(target, 'a')} FROM "${spec(target).t}" a WHERE ${where.join(' AND ')}`;
    sql += orderSql(target, 'a', sub.orderBy, params, tenantId);
    const rows = (await this.query(tx, sql, params)).map((r) => mapRow(target, r));
    const shaped = await this.shape(tx, tenantId, target, rows, sub);
    const byKey = new Map<unknown, Row[]>();
    rows.forEach((row, i) => {
      const list = byKey.get(row[childKey]) ?? [];
      list.push(shaped[i]);
      byKey.set(row[childKey], list);
    });
    return parents.map((p) => {
      const list = byKey.get(p[parentKey]) ?? [];
      if (rel[1] === 1) {
        const start = (sub.skip as number | undefined) ?? 0;
        return sub.take !== undefined
          ? list.slice(start, start + (sub.take as number))
          : list.slice(start);
      }
      return list[0] ?? null;
    });
  }

  private async relationCounts(tx: Tx, tenantId: string, model: string, parents: Row[], relName: string): Promise<number[]> {
    const rel = spec(model).r[relName];
    const target = rel[0];
    const { parentKey, childKey } = this.relationKeys(model, relName);
    const keys = [...new Set(parents.map((p) => p[parentKey]).filter((v) => v != null))];
    if (!keys.length) return parents.map(() => 0);
    const params: unknown[] = [];
    const where = [
      ...this.tenantWhere(target, 'a', params, tenantId),
      ...scalarWhere('a', field(target, childKey), { in: keys }, params),
    ];
    const col = field(target, childKey)[1];
    const rows = await this.query(tx,
      `SELECT a."${col}" AS k, count(*)::text AS c FROM "${spec(target).t}" a ` +
      `WHERE ${where.join(' AND ')} GROUP BY a."${col}"`, params);
    const byKey = new Map(rows.map((r) => [r.k, Number(r.c)]));
    return parents.map((p) => byKey.get(p[parentKey]) ?? 0);
  }

  private async count(tx: Tx, tenantId: string, model: string, args: Row): Promise<any> {
    const params: unknown[] = [];
    const where = [
      ...this.tenantWhere(model, 'a', params, tenantId),
      ...whereSql(model, 'a', args.where as Row, params, tenantId),
    ];
    const select = args.select as Row | undefined;
    if (select) {
      const out: Row = {};
      for (const key of Object.keys(select)) {
        if (key === '_all') {
          const rows = await this.query(tx,
            `SELECT count(*)::text AS c FROM "${spec(model).t}" a` +
            (where.length ? ` WHERE ${where.join(' AND ')}` : ''), params);
          out._all = Number(rows[0]?.c ?? 0);
        } else {
          const p2 = [...params];
          const rows = await this.query(tx,
            `SELECT count(a."${field(model, key)[1]}")::text AS c FROM "${spec(model).t}" a` +
            (where.length ? ` WHERE ${where.join(' AND ')}` : ''), p2);
          out[key] = Number(rows[0]?.c ?? 0);
        }
      }
      return out;
    }
    const rows = await this.query(tx,
      `SELECT count(*)::text AS c FROM "${spec(model).t}" a` +
      (where.length ? ` WHERE ${where.join(' AND ')}` : ''), params);
    return Number(rows[0]?.c ?? 0);
  }

  private aggExpr(model: string, alias: string, kind: string, fname: string): string {
    const f = field(model, fname);
    const col = `${alias}."${f[1]}"`;
    if (kind === '_count') return `count(${col})::text`;
    if (kind === '_sum' || kind === '_avg') return `${kind.slice(1)}(${col})::text`;
    return `${kind.slice(1)}(${col})::text`;
  }
  private mapAgg(model: string, kind: string, fname: string, v: unknown): unknown {
    if (v === null || v === undefined) return null;
    const f = field(model, fname);
    if (kind === '_count') return Number(v);
    if (f[2] === 'decimal') return new Decimal(String(v));
    if (f[2] === 'date' || f[2] === 'dateOnly') return mapValue(f[2], v);
    return Number(v);
  }
  private async aggregate(tx: Tx, tenantId: string, model: string, args: Row): Promise<Row> {
    const params: unknown[] = [];
    const where = [
      ...this.tenantWhere(model, 'a', params, tenantId),
      ...whereSql(model, 'a', args.where as Row, params, tenantId),
    ];
    const selects: string[] = [];
    const kinds = ['_count', '_sum', '_avg', '_min', '_max'].filter((k) => args[k]);
    for (const kind of kinds) {
      const sel = args[kind] as Row;
      for (const fname of Object.keys(sel)) {
        if (fname === '_all') selects.push(`count(*)::text AS "${kind}__all"`);
        else selects.push(`${this.aggExpr(model, 'a', kind, fname)} AS "${kind}_${fname}"`);
      }
    }
    const rows = await this.query(tx,
      `SELECT ${selects.join(', ')} FROM "${spec(model).t}" a` +
      (where.length ? ` WHERE ${where.join(' AND ')}` : ''), params);
    const row = rows[0] ?? {};
    const out: Row = {};
    for (const kind of kinds) {
      out[kind] = {};
      for (const fname of Object.keys(args[kind] as Row)) {
        out[kind][fname] = fname === '_all'
          ? Number(row[`${kind}__all`] ?? 0)
          : this.mapAgg(model, kind, fname, row[`${kind}_${fname}`]);
      }
    }
    return out;
  }
  private async groupBy(tx: Tx, tenantId: string, model: string, args: Row): Promise<Row[]> {
    const by = (Array.isArray(args.by) ? args.by : [args.by]) as string[];
    const params: unknown[] = [];
    const where = [
      ...this.tenantWhere(model, 'a', params, tenantId),
      ...whereSql(model, 'a', args.where as Row, params, tenantId),
    ];
    const selects = by.map((b) => selectExpr('a', field(model, b)));
    const kinds = ['_count', '_sum', '_avg', '_min', '_max'].filter((k) => args[k]);
    for (const kind of kinds) {
      for (const fname of Object.keys(args[kind] as Row)) {
        if (fname === '_all') selects.push(`count(*)::text AS "${kind}__all"`);
        else selects.push(`${this.aggExpr(model, 'a', kind, fname)} AS "${kind}_${fname}"`);
      }
    }
    let sql = `SELECT ${selects.join(', ')} FROM "${spec(model).t}" a` +
      (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
      ` GROUP BY ${by.map((b) => `a."${field(model, b)[1]}"`).join(', ')}`;
    if (args.having) {
      const having: string[] = [];
      for (const [fname, cond] of Object.entries(args.having as Row)) {
        for (const [agg, ops] of Object.entries(cond as Row)) {
          const expr = this.aggExpr(model, 'a', agg, fname).replace(/::text$/, '');
          for (const [op, v] of Object.entries(ops as Row)) {
            const sqlOp = { lt: '<', lte: '<=', gt: '>', gte: '>=', equals: '=' }[op];
            if (sqlOp) { params.push(String(v)); having.push(`${expr} ${sqlOp} $${params.length}::numeric`); }
          }
        }
      }
      if (having.length) sql += ` HAVING ${having.join(' AND ')}`;
    }
    sql += orderSql(model, 'a', args.orderBy, params, tenantId);
    if (args.take !== undefined) { params.push(args.take); sql += ` LIMIT $${params.length}`; }
    if (args.skip) { params.push(args.skip); sql += ` OFFSET $${params.length}`; }
    const rows = await this.query(tx, sql, params);
    return rows.map((row) => {
      const out: Row = {};
      for (const b of by) out[b] = mapValue(field(model, b)[2], row[b]);
      for (const kind of kinds) {
        out[kind] = {};
        for (const fname of Object.keys(args[kind] as Row)) {
          out[kind][fname] = fname === '_all'
            ? Number(row[`${kind}__all`] ?? 0)
            : this.mapAgg(model, kind, fname, row[`${kind}_${fname}`]);
        }
      }
      return out;
    });
  }

  /** Scalar data entries; nested relation writes resolved to fk. */
  private async dataEntries(tx: Tx, tenantId: string, model: string, data: Row, forUpdate: boolean): Promise<Array<[FieldSpec, unknown]>> {
    const entries: Array<[FieldSpec, unknown]> = [];
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      const rel = spec(model).r[key];
      if (rel) {
        const v = value as Row;
        if (v.connect) {
          const target = await this.find(tx, tenantId, rel[0],
            { where: v.connect as Row }, true);
          if (!target) throw codedError('P2025', `Connected ${rel[0]} not found`);
          rel[2].forEach((fk, i) => entries.push([field(model, fk), target[rel[3][i]]]));
        } else if (v.create && !rel[1]) {
          const created = await this.insert(tx, tenantId, rel[0], v.create as Row);
          rel[2].forEach((fk, i) => entries.push([field(model, fk), created[rel[3][i]]]));
        } else if (v.disconnect) {
          rel[2].forEach((fk) => entries.push([field(model, fk), null]));
        }
        // to-many nested writes are not used by the pinned legs;
        // failing loudly beats silently dropping rows.
        else if (rel[1] && (v.create || v.createMany || v.connect)) {
          throw new Error(`Nested to-many write ${model}.${key} is not supported by the pinned repository`);
        }
        continue;
      }
      entries.push([field(model, key), value]);
    }
    void forUpdate;
    return entries;
  }

  private async insert(tx: Tx, tenantId: string, model: string, data: Row, skipDuplicates = false): Promise<Row> {
    const entries = await this.dataEntries(tx, tenantId, model, data, false);
    const present = new Set(entries.map(([f]) => f[0]));
    if (hasTenant(model) && !present.has('tenantId'))
      entries.unshift([field(model, 'tenantId'), tenantId]);
    if (spec(model).f.some((f) => f[0] === 'id' && f[2] === 'string') && !present.has('id'))
      entries.push([field(model, 'id'), randomUUID()]);
    for (const nowField of ['createdAt', 'updatedAt']) {
      if (spec(model).f.some((f) => f[0] === nowField) && !present.has(nowField))
        entries.push([field(model, nowField), new Date()]);
    }
    const params: unknown[] = [];
    const cols = entries.map(([f]) => `"${f[1]}"`).join(', ');
    const vals = entries.map(([f, v]) => bind(params, f, v)).join(', ');
    const sql = `INSERT INTO "${spec(model).t}" (${cols}) VALUES (${vals})` +
      (skipDuplicates ? ' ON CONFLICT DO NOTHING' : '') +
      ` RETURNING ${selectList(model, `"${spec(model).t}"`)}`;
    const rows = await this.query(tx, sql, params);
    return rows.length ? mapRow(model, rows[0]) : { ...data };
  }


  /**
   * Atomic upsert: INSERT ... ON CONFLICT (unique-key fields from
   * where) DO UPDATE, so counter increments cannot race. When the
   * where key does not match a unique index exactly (42P10), roll
   * back to a savepoint and fall back to find+update/insert inside
   * the same tx.
   */
  private async upsert(tx: Tx, tenantId: string, model: string, args: Row): Promise<Row> {
    const flat: Row = {};
    for (const [k, v] of Object.entries((args.where ?? {}) as Row)) {
      if (v !== null && typeof v === 'object' && !Array.isArray(v) &&
          !(v instanceof Date) && !spec(model).f.some((f) => f[0] === k))
        Object.assign(flat, v as Row);
      else flat[k] = v;
    }
    const conflictFields = Object.keys(flat).filter((k) =>
      spec(model).f.some((f) => f[0] === k) &&
      (flat[k] === null || typeof flat[k] !== 'object' || flat[k] instanceof Date));
    if (conflictFields.length) {
      try {
        await tx.query('SAVEPOINT pinned_upsert');
        const createEntries = await this.dataEntries(tx, tenantId, model, args.create ?? {}, false);
        const present = new Set(createEntries.map(([f]) => f[0]));
        if (hasTenant(model) && !present.has('tenantId'))
          createEntries.unshift([field(model, 'tenantId'), tenantId]);
        if (spec(model).f.some((f) => f[0] === 'id' && f[2] === 'string') && !present.has('id'))
          createEntries.push([field(model, 'id'), randomUUID()]);
        for (const nowField of ['createdAt', 'updatedAt']) {
          if (spec(model).f.some((f) => f[0] === nowField) && !present.has(nowField))
            createEntries.push([field(model, nowField), new Date()]);
        }
        const updateEntries = await this.dataEntries(tx, tenantId, model, args.update ?? {}, true);
        if (spec(model).f.some((f) => f[0] === 'updatedAt') &&
            !updateEntries.some(([f]) => f[0] === 'updatedAt'))
          updateEntries.push([field(model, 'updatedAt'), new Date()]);
        const params: unknown[] = [];
        const cols = createEntries.map(([f]) => `"${f[1]}"`).join(', ');
        const vals = createEntries.map(([f, v]) => bind(params, f, v)).join(', ');
        const target = conflictFields.map((k) => `"${field(model, k)[1]}"`).join(', ');
        const sets = updateEntries.map(([f, v]) => {
          if (v !== null && typeof v === 'object' && !Array.isArray(v) &&
              !(v instanceof Date) && !(Decimal.isDecimal(v)) &&
              !isDbNull(v) && !isJsonNull(v)) {
            const op = v as Row;
            if ('increment' in op) return `"${f[1]}" = "${spec(model).t}"."${f[1]}" + ${bind(params, f, op.increment)}`;
            if ('decrement' in op) return `"${f[1]}" = "${spec(model).t}"."${f[1]}" - ${bind(params, f, op.decrement)}`;
            if ('set' in op) return `"${f[1]}" = ${bind(params, f, op.set)}`;
          }
          return `"${f[1]}" = ${bind(params, f, v)}`;
        });
        const sql = `INSERT INTO "${spec(model).t}" (${cols}) VALUES (${vals}) ` +
          `ON CONFLICT (${target}) DO UPDATE SET ${sets.join(', ')} ` +
          `RETURNING ${selectList(model, `"${spec(model).t}"`)}`;
        const rows = await tx.query(sql, params);
        await tx.query('RELEASE SAVEPOINT pinned_upsert');
        return mapRow(model, rows[0]);
      } catch (err) {
        await tx.query('ROLLBACK TO SAVEPOINT pinned_upsert').catch(() => undefined);
        await tx.query('RELEASE SAVEPOINT pinned_upsert').catch(() => undefined);
        if ((err as { code?: string })?.code !== '42P10') return rethrowPg(err);
      }
    }
    const existing = await this.find(tx, tenantId, model, { where: args.where }, true);
    return existing
      ? (await this.updateWhere(tx, tenantId, model, args.where, args.update ?? {}, true))[0]
      : this.insert(tx, tenantId, model, args.create ?? {});
  }

  private async updateWhere(tx: Tx, tenantId: string, model: string, where: Row | undefined, data: Row, requireOne: boolean): Promise<Row[]> {
    const entries = await this.dataEntries(tx, tenantId, model, data, true);
    if (spec(model).f.some((f) => f[0] === 'updatedAt') &&
        !entries.some(([f]) => f[0] === 'updatedAt'))
      entries.push([field(model, 'updatedAt'), new Date()]);
    const params: unknown[] = [];
    const sets = entries.map(([f, v]) => {
      if (v !== null && typeof v === 'object' && !Array.isArray(v) &&
          !(v instanceof Date) && !(Decimal.isDecimal(v)) &&
          !isDbNull(v) && !isJsonNull(v)) {
        const op = v as Row;
        if ('increment' in op) return `"${f[1]}" = "${f[1]}" + ${bind(params, f, op.increment)}`;
        if ('decrement' in op) return `"${f[1]}" = "${f[1]}" - ${bind(params, f, op.decrement)}`;
        if ('multiply' in op) return `"${f[1]}" = "${f[1]}" * ${bind(params, f, op.multiply)}`;
        if ('divide' in op) return `"${f[1]}" = "${f[1]}" / ${bind(params, f, op.divide)}`;
        if ('set' in op) return `"${f[1]}" = ${bind(params, f, op.set)}`;
        if ('push' in op) return `"${f[1]}" = array_cat("${f[1]}", ${bind(params, f, Array.isArray(op.push) ? op.push : [op.push])})`;
      }
      return `"${f[1]}" = ${bind(params, f, v)}`;
    });
    const alias = `"${spec(model).t}"`;
    const whereParts = [
      ...this.tenantWhere(model, alias, params, tenantId),
      ...whereSql(model, alias, where, params, tenantId),
    ];
    const sql = `UPDATE "${spec(model).t}" SET ${sets.join(', ')}` +
      (whereParts.length ? ` WHERE ${whereParts.join(' AND ')}` : '') +
      ` RETURNING ${selectList(model, alias)}`;
    const rows = (await this.query(tx, sql, params)).map((r) => mapRow(model, r));
    if (requireOne && rows.length === 0)
      throw codedError('P2025', 'Record to update not found');
    return rows;
  }

  private async deleteWhere(tx: Tx, tenantId: string, model: string, where: Row | undefined, requireOne: boolean): Promise<Row[]> {
    const params: unknown[] = [];
    const alias = `"${spec(model).t}"`;
    const whereParts = [
      ...this.tenantWhere(model, alias, params, tenantId),
      ...whereSql(model, alias, where, params, tenantId),
    ];
    const sql = `DELETE FROM "${spec(model).t}"` +
      (whereParts.length ? ` WHERE ${whereParts.join(' AND ')}` : '') +
      ` RETURNING ${selectList(model, alias)}`;
    const rows = (await this.query(tx, sql, params)).map((r) => mapRow(model, r));
    if (requireOne && rows.length === 0)
      throw codedError('P2025', 'Record to delete not found');
    return rows;
  }
}

/**
 * Selection for pinned legs: DatabaseService must be wired;
 * anything else throws (no Prisma fallback exists anymore).
 * NODE_ENV=test keeps the injected mock client as the test seam
 * for service unit specs that construct services positionally.
 */
export function ReconciliationPinnedClient(
  repository: ReconciliationPinnedDrizzleRepository | undefined,
  testSeam: unknown,
): any {
  if (repository) return repository.client();
  if (process.env.NODE_ENV === 'test' && testSeam) return testSeam;
  throw new Error(
    'Reconciliation pinned Drizzle repository is not wired (DatabaseService missing); refusing to fall back to Prisma',
  );
}
