import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  addMoney,
  divMoney,
  money,
  moneyToString,
  mulMoney,
  roundMoney,
  type MoneyValue,
} from '../common/finance/money';
import {
  operateManagedInTx,
  operatePhysicalInTx,
  withSerializableRetry,
} from '../stock/stock-write-drizzle.repository';
import type { DatabaseService } from '../database/database.service';
import {
  mapProductRow,
  mapVariantRow,
} from '../products/products-drizzle.repository';
import { mapSupplierRow } from '../suppliers/suppliers-drizzle.repository';

/**
 * Drizzle read path for purchases (packet15-G, dual-path flag-off,
 * suppliers pattern). Covers the safe pure reads:
 *   - findAll()  (Purchase list + supplier + items{product select,
 *                 variant full + attributeValues} + grns{id} + count)
 *   - findOne()  (Purchase + supplier + items{product/variant full}
 *                 + costingLots + grns{items} + events take 100;
 *                 buildSummary stays in the service, unchanged)
 *   - getGrns()  (GRN list + items + costingLots + warehouse select)
 *   - getGrn()   (GRN + items + costingLots + purchase{supplier,items})
 * Exact Prisma include shape / key order on both paths.
 *
 * packet20h writes ('purchases.writes', flag OFF): ONLY the
 * config leg of update (supplier/dates/notes, items absent) and
 * remove (no-GRN delete).
 *
 * packet22 batch E money ('purchases.create', granular key, flag
 * OFF — registry/env companions land in parent integration, never
 * extend coarse 'purchases.writes'): create() whole closure
 * (supplier/product/variant validation, PO counter mint, purchase
 * + items + 'created' event) and items-bearing update() whole
 * closure (GRN-lock/cancelled guards, validation, item replace,
 * totals, status reset, 'updated' event). Exact bignumber money
 * (DEC-13): DTO totalBill is a JS number at the edge, read via
 * String(totalBill) (shortest round-trip decimal the JSON carried,
 * never money(number)); unitPrice = roundMoney(divMoney(total,
 * qty)) rounding ONCE at persist; totalPrice/totalBill =
 * roundMoney(total); subtotal/total = roundMoney(exact sum).
 * PINNED exact divergences vs Prisma float path (golden-proven):
 * totalBill 1.005 qty 3 -> unitPrice 0.34 exact vs 0.33 float
 * (0.33499999999999996); 'created' event message/data subtotal
 * exact (0.3) vs float string (0.30000000000000004). All other
 * money zero-diff at column scale.
 * Foundation leaves (tx-scoped, caller owns the tx):
 * mintNumberInTx (PO/GRN/LOT share ONE per-date counter exactly
 * as Prisma generateNumber; atomic ON CONFLICT increment;
 * [tenant_id, referenceNo] unique is the exactly-once backstop,
 * 23505 -> P2002) and recomputeStatusInTx (disposition gate).
 * packet23 batch E ('purchases.short-close' + 'purchases.cancel',
 * granular keys, flag OFF): shortClose/cancel WHOLE closures
 * converted — they carry NO stock/money legs (quantity
 * short-close increments + status recompute + event + findOne
 * shape), default read-committed tx, so one withTenant tx is
 * atomicity-identical. Guards move inside the tx (Prisma
 * pre-read status/items outside; hardening, messages/order
 * identical). Duplicate short-close lines keep Prisma's stale-
 * snapshot remaining check + unconditional increments.
 * packet24 batch B ('purchases.grn', granular key, flag OFF):
 * createGrn WHOLE Serializable owning closure converted now
 * that packet23 batch A landed the stock SQL leaf
 * (operateManagedInTx/operatePhysicalInTx): GRN + items +
 * purchaseItem increments + costing lots (FIFO birth) + managed
 * /physical stock legs + supplier money increments + status
 * recompute + 'grn' event in ONE withTenant Serializable tx,
 * whole-tx retry on 40001/40P01 (Prisma P2034 twin, max 3),
 * clientKey replay + 23505 winner lookup. Cache-invalidate +
 * stock-status notify return as an outcome list; the service
 * fires them POST-commit (Prisma fired them in-tx before the
 * outer commit — hardening, same targets/reasons, invalidation
 * collapsed to once). Router decision stays StockRouterService
 * truth via callback; IM setting read in-tx (Prisma read it on
 * the root client mid-tx — hardening). Exact money: unitBase =
 * totalBill/quantity unrounded, company-damage spread
 * unrounded, roundMoney ONCE at unitCost and totalCost persist
 * (totalCost from UNROUNDED line unit, never round-then-mul);
 * lot/supplier legs carry persisted 2dp values exactly.
 * Pinned divergences: 1.005-class exact-vs-float (golden:
 * totalBill 10 qty64 accepted11 rejected1 company -> totalCost
 * 1.88 exact vs 1.87 float, supplier +0.01); event damageValue
 * exact JSON number vs float; DB-clock timestamps; guards
 * inside tx; dto not mutated with __eff; duplicate-line
 * find-first eff + stale remaining check PRESERVED; quantity-0
 * line fails loud (divMoney) vs Prisma Infinity persist error;
 * retry-exhausted raw 40001 vs Prisma P2034. buildSummary
 * Number() display math unchanged on both paths.
 *
 * SQL-first parameterized pure SQL, tenant_id = $1 on every table,
 * read-only withTenant tx. Decimals ::text -> Prisma.Decimal exact
 * (never Number()/float in this layer; buildSummary's pre-existing
 * Number() display math is identical on both paths because it
 * receives identical Decimal instances). TIMESTAMP(3) AT TIME ZONE
 * 'UTC'. ILIKE escapes % _ \. Nested collections: one bound-array
 * query each, grouped in memory, id-ASC pin inside Prisma's
 * unspecified nested order; explicit Prisma orderings kept with id
 * tiebreaker. Product/Variant/Supplier full-row mappers are REUSED
 * from products/suppliers repositories (single mapping truth); the
 * column lists below mirror theirs for the joined aliases.
 *
 * Errors surface, no silent fallback. 'purchases.reads' default OFF
 * (fail-to-Prisma); golden proof (DEC-22) owed before enabling.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const WRITE_SER_OPTIONS = {
  ...WRITE_OPTIONS,
  isolationLevel: 'serializable',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowPgAsPrisma(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505' || code === '23503') {
    const e = new Error(
      code === '23505'
        ? 'Unique constraint failed (Purchase tenant/referenceNo)'
        : 'Foreign key constraint failed (Purchase)',
    ) as Error & { code: string; cause?: unknown };
    e.code = code === '23505' ? 'P2002' : 'P2003';
    e.cause = err;
    throw e;
  }
  throw err;
}

export interface PurchaseItemMoneyInput {
  productId: string;
  variantId?: string;
  quantity: number;
  /** JS number at the DTO edge; exact decimal via String(). */
  totalBill: number;
}

export interface CreatePurchaseMoneyInput {
  supplierId: string;
  /** Vendor-ref-prefixed notes, composed by the service. */
  notes: string;
  orderDate?: string;
  expectedDate?: string;
  items: PurchaseItemMoneyInput[];
}

export interface UpdatePurchaseItemsInput {
  supplierId?: string;
  orderDate?: string;
  expectedDate?: string;
  notes?: string;
  items: PurchaseItemMoneyInput[];
}

/** Exact line money: division unrounded, roundMoney once (2dp). */
function lineMoney(item: PurchaseItemMoneyInput): {
  unitPrice: string;
  total: string;
  exactTotal: MoneyValue;
} {
  const exactTotal = money(String(item.totalBill));
  return {
    unitPrice: moneyToString(
      roundMoney(divMoney(exactTotal, String(item.quantity))),
    ),
    total: moneyToString(roundMoney(exactTotal)),
    exactTotal,
  };
}

/** Exact subtotal: sum unrounded, roundMoney once at persist. */
function subtotalMoney(items: PurchaseItemMoneyInput[]): {
  exact: MoneyValue;
  persisted: string;
} {
  const exact = items.reduce(
    (sum, item) => addMoney(sum, money(String(item.totalBill))),
    money('0'),
  );
  return { exact, persisted: moneyToString(roundMoney(exact)) };
}

export interface UpdatePurchaseConfigInput {
  supplierId?: string;
  orderDate?: string;
  expectedDate?: string;
  notes?: string;
}

export interface GrnLineInput {
  purchaseItemId: string;
  productId?: string;
  variantId?: string;
  receivedQty: number;
  acceptedQty: number;
  rejectedQty: number;
  damageResponsibility?: 'supplier' | 'company';
  freeOfCharge?: boolean;
  lineWarehouseId?: string;
}

export interface CreateGrnInput {
  warehouseId: string;
  notes?: string;
  items: GrnLineInput[];
}

/** StockRouterService decision shape (service-owned truth). */
export interface GrnStockDecision {
  ms: string;
  pi: string;
}
export type GrnResolveDecision = (
  availabilityMode: string,
  imEnabled: boolean,
) => GrnStockDecision;

export interface GrnOutcome {
  grn: Row;
  /** Post-commit cache/notify targets, leg order (service fires). */
  notify: { productId: string; variantId: string | null; reason: string }[];
}

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

function toDate(v: unknown): Date {
  return v instanceof Date ? v : new Date(v as string);
}
function dec(v: unknown): Prisma.Decimal {
  if (v instanceof Prisma.Decimal) return v;
  if (typeof v !== 'string')
    throw new Error(`Expected DECIMAL wire string, got ${typeof v}`);
  return new Prisma.Decimal(v);
}
export function escapeLike(v: string): string {
  return v.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const PURCHASE_COLS = (a: string) =>
  [
    `${a}.tenant_id AS "tenantId"`, `${a}.id`, `${a}."supplierId"`,
    `${a}."referenceNo"`, `(${a}."orderDate" AT TIME ZONE 'UTC') AS "orderDate"`,
    `(${a}."expectedDate" AT TIME ZONE 'UTC') AS "expectedDate"`,
    `${a}.status::text AS status`, `${a}.subtotal::text AS subtotal`,
    `${a}."taxAmount"::text AS "taxAmount"`, `${a}.discount::text AS discount`,
    `${a}.total::text AS total`, `${a}."paidAmount"::text AS "paidAmount"`,
    `${a}.notes`, `${a}."createdBy"`,
    `(${a}."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
    `(${a}."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  ].join(', ');

function mapPurchase(r: Row): Row {
  return {
    tenantId: r.tenantId, id: r.id, supplierId: r.supplierId,
    referenceNo: r.referenceNo, orderDate: toDate(r.orderDate),
    expectedDate: r.expectedDate == null ? null : toDate(r.expectedDate),
    status: r.status, subtotal: dec(r.subtotal), taxAmount: dec(r.taxAmount),
    discount: dec(r.discount), total: dec(r.total),
    paidAmount: dec(r.paidAmount), notes: r.notes, createdBy: r.createdBy,
    createdAt: toDate(r.createdAt), updatedAt: toDate(r.updatedAt),
  };
}

/** Supplier full columns for alias s (mirrors suppliers repository). */
const SUPPLIER_COLS = [
  's.tenant_id AS "tenantId"', 's.id', 's.name', 's.slug',
  's."contactPerson"', 's.email', 's.phone', 's.address', 's.city',
  's.country', 's."taxId"', 's."paymentTerms"', 's.notes', 's."isActive"',
  `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  's."totalPurchases"::text AS "totalPurchases"',
  's."totalPaid"::text AS "totalPaid"', 's.balance::text AS balance',
].join(', ');

/** Product full columns for alias p (mirrors products repository). */
const PRODUCT_COLS = [
  'p.tenant_id AS "tenantId"', 'p.id', 'p.name', 'p.slug', 'p.type',
  'p.description', 'p."shortDesc"', 'p."basePrice"::text AS "basePrice"',
  'p."salePrice"::text AS "salePrice"',
  'p."effectivePrice"::text AS "effectivePrice"', 'p.sku',
  'p.stock AS "managedStockQuantity"', 'p."lowStockQty"', 'p."weightGram"',
  'p.customizations', 'p."availabilityMode"::text AS "availabilityMode"',
  'p."standardCost"::text AS "standardCost"', 'p."categoryId"', 'p.tags',
  'p.images', 'p."seoMeta"', 'p."isFeatured"', 'p."isActive"', 'p.status',
  'p."manageStock"', 'p."syncManagedStock"',
  `(p."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(p."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'p."brandId"', 'p."reservedStock"', 'p."warehouseId"',
  'p."defaultBinLocationId"', 'p."sizeChartId"', 'p."videoUrl"',
  'p."detailRows"', 'p."descriptionSections"',
].join(', ');

/** Variant full columns for alias v (mirrors products repository). */
const VARIANT_COLS = [
  'v.tenant_id AS "tenantId"', 'v.id', 'v."productId"', 'v.sku',
  'v."sortOrder"', 'v.price::text AS price',
  'v."salePrice"::text AS "salePrice"',
  'v.stock AS "managedStockQuantity"',
  'v."standardCost"::text AS "standardCost"', 'v.image', 'v.images',
  'v."isActive"', `(v."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(v."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'v."reservedStock"', 'v."warehouseId"', 'v."binLocationId"',
].join(', ');

const ITEM_COLS = (a: string) =>
  [
    `${a}.tenant_id AS "tenantId"`, `${a}.id`, `${a}."purchaseId"`,
    `${a}."productId"`, `${a}."variantId"`, `${a}.description`,
    `${a}.quantity`, `${a}."unitPrice"::text AS "unitPrice"`,
    `${a}."totalPrice"::text AS "totalPrice"`,
    `${a}."totalBill"::text AS "totalBill"`, `${a}."receivedQty"`,
    `${a}."shortClosedQty"`, `${a}."shortCloseReason"`,
  ].join(', ');

function mapItem(r: Row): Row {
  return {
    tenantId: r.tenantId, id: r.id, purchaseId: r.purchaseId,
    productId: r.productId, variantId: r.variantId,
    description: r.description, quantity: r.quantity,
    unitPrice: dec(r.unitPrice), totalPrice: dec(r.totalPrice),
    totalBill: dec(r.totalBill), receivedQty: r.receivedQty,
    shortClosedQty: r.shortClosedQty, shortCloseReason: r.shortCloseReason,
  };
}

const GRN_COLS = (a: string) =>
  [
    `${a}.tenant_id AS "tenantId"`, `${a}.id`, `${a}."grnNumber"`,
    `${a}."purchaseId"`, `${a}."warehouseId"`, `${a}."receivedBy"`,
    `(${a}."receivedAt" AT TIME ZONE 'UTC') AS "receivedAt"`,
    `${a}.status`, `${a}.notes`,
    `(${a}."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
    `${a}."clientKey"`,
  ].join(', ');

function mapGrn(r: Row): Row {
  return {
    tenantId: r.tenantId, id: r.id, grnNumber: r.grnNumber,
    purchaseId: r.purchaseId, warehouseId: r.warehouseId,
    receivedBy: r.receivedBy, receivedAt: toDate(r.receivedAt),
    status: r.status, notes: r.notes, createdAt: toDate(r.createdAt),
    clientKey: r.clientKey,
  };
}

const GRN_ITEM_COLS = (a: string) =>
  [
    `${a}.tenant_id AS "tenantId"`, `${a}.id`, `${a}."grnId"`,
    `${a}."purchaseItemId"`, `${a}."productId"`, `${a}."variantId"`,
    `${a}."expectedQty"`, `${a}."receivedQty"`, `${a}."acceptedQty"`,
    `${a}."rejectedQty"`, `${a}."unitCost"::text AS "unitCost"`,
    `${a}."totalCost"::text AS "totalCost"`, `${a}."damageResponsibility"`,
    `${a}."freeOfCharge"`, `${a}."lineWarehouseId"`,
  ].join(', ');

function mapGrnItem(r: Row): Row {
  return {
    tenantId: r.tenantId, id: r.id, grnId: r.grnId,
    purchaseItemId: r.purchaseItemId, productId: r.productId,
    variantId: r.variantId, expectedQty: r.expectedQty,
    receivedQty: r.receivedQty, acceptedQty: r.acceptedQty,
    rejectedQty: r.rejectedQty, unitCost: dec(r.unitCost),
    totalCost: dec(r.totalCost),
    damageResponsibility: r.damageResponsibility,
    freeOfCharge: r.freeOfCharge, lineWarehouseId: r.lineWarehouseId,
  };
}

const LOT_COLS = (a: string) =>
  [
    `${a}.tenant_id AS "tenantId"`, `${a}.id`, `${a}."purchaseId"`,
    `${a}."grnId"`, `${a}."productId"`, `${a}."variantId"`,
    `${a}."warehouseId"`, `${a}."lotNumber"`,
    `${a}."unitCost"::text AS "unitCost"`,
    `${a}."totalCost"::text AS "totalCost"`, `${a}.quantity`,
    `${a}."remainingQty"`,
    `(${a}."receivedAt" AT TIME ZONE 'UTC') AS "receivedAt"`,
    `(${a}."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
    `${a}."transferId"`, `${a}."sourceConsumptionId"`,
  ].join(', ');

function mapLot(r: Row): Row {
  return {
    tenantId: r.tenantId, id: r.id, purchaseId: r.purchaseId,
    grnId: r.grnId, productId: r.productId, variantId: r.variantId,
    warehouseId: r.warehouseId, lotNumber: r.lotNumber,
    unitCost: dec(r.unitCost), totalCost: dec(r.totalCost),
    quantity: r.quantity, remainingQty: r.remainingQty,
    receivedAt: toDate(r.receivedAt), createdAt: toDate(r.createdAt),
    transferId: r.transferId, sourceConsumptionId: r.sourceConsumptionId,
  };
}

async function groupBy(
  tx: Tx,
  sql: string,
  params: unknown[],
  key: string,
  map: (r: Row) => Row,
): Promise<Map<string, Row[]>> {
  const map2 = new Map<string, Row[]>();
  const rows = await tx.query(sql, params);
  for (const r of rows) {
    const k = r[key] as string;
    const list = map2.get(k);
    if (list) list.push(map(r));
    else map2.set(k, [map(r)]);
  }
  return map2;
}

export class PurchasesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async supplierFor(tx: Tx, tenantId: string, supplierId: string) {
    const rows = await tx.query(
      `SELECT ${SUPPLIER_COLS} FROM "Supplier" s WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
      [tenantId, supplierId],
    );
    return rows.length ? mapSupplierRow(rows[0]) : null;
  }

  /** Items with product-select + variant-full + attributeValues (findAll). */
  private async itemsForList(tx: Tx, tenantId: string, purchaseIds: string[]) {
    if (purchaseIds.length === 0) return new Map<string, Row[]>();
    const rows = await tx.query(
      `SELECT ${ITEM_COLS('i')}, p.id AS "prod__id", p.name AS "prod__name", ` +
        `p.images AS "prod__images", p.sku AS "prod__sku" ` +
        `FROM "PurchaseItem" i ` +
        `LEFT JOIN "Product" p ON p.id = i."productId" AND p.tenant_id = $1 ` +
        `WHERE i.tenant_id = $1 AND i."purchaseId" = ANY($2) ORDER BY i.id ASC`,
      [tenantId, purchaseIds],
    );
    const variantIds = rows.map((r) => r.variantId).filter(Boolean) as string[];
    const variants = new Map<string, Row>();
    if (variantIds.length) {
      const vRows = await tx.query(
        `SELECT ${VARIANT_COLS} FROM "ProductVariant" v ` +
          `WHERE v.tenant_id = $1 AND v.id = ANY($2)`,
        [tenantId, [...new Set(variantIds)]],
      );
      const avByVariant = await groupBy(
        tx,
        `SELECT pv.tenant_id AS "tenantId", pv.id, pv."variantId", pv."attributeValueId", ` +
          `av.tenant_id AS "av__tenantId", av.id AS "av__id", av.value AS "av__value", ` +
          `av."hexCode" AS "av__hexCode", av.image AS "av__image", ` +
          `av."attributeId" AS "av__attributeId", av."sortOrder" AS "av__sortOrder" ` +
          `FROM "ProductVariantAttributeValue" pv ` +
          `JOIN "AttributeValue" av ON av.id = pv."attributeValueId" AND av.tenant_id = $1 ` +
          `WHERE pv.tenant_id = $1 AND pv."variantId" = ANY($2) ORDER BY pv.id ASC`,
        [tenantId, [...new Set(variantIds)]],
        'variantId',
        (r) => ({
          tenantId: r.tenantId, id: r.id, variantId: r.variantId,
          attributeValueId: r.attributeValueId,
          attributeValue: {
            tenantId: r.av__tenantId, id: r.av__id, value: r.av__value,
            hexCode: r.av__hexCode, image: r.av__image,
            attributeId: r.av__attributeId, sortOrder: r.av__sortOrder,
          },
        }),
      );
      for (const v of vRows) {
        variants.set(v.id as string, {
          ...mapVariantRow(v),
          attributeValues: avByVariant.get(v.id as string) ?? [],
        });
      }
    }
    const byPurchase = new Map<string, Row[]>();
    for (const r of rows) {
      const item: Row = {
        ...mapItem(r),
        product:
          r.prod__id == null
            ? null
            : { id: r.prod__id, name: r.prod__name, images: r.prod__images ?? null, sku: r.prod__sku },
        variant: r.variantId ? variants.get(r.variantId as string) ?? null : null,
      };
      const list = byPurchase.get(r.purchaseId as string);
      if (list) list.push(item);
      else byPurchase.set(r.purchaseId as string, [item]);
    }
    return byPurchase;
  }

  async findAll(
    tenantId: string,
    page: number,
    perPage: number,
    status?: string,
    supplierId?: string,
    search?: string,
  ): Promise<{ data: Row[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['pu.tenant_id = $1'];
        const bind = (v: unknown) => {
          params.push(v);
          return `$${params.length}`;
        };
        if (status) where.push(`pu.status::text = ${bind(status)}`);
        if (supplierId) where.push(`pu."supplierId" = ${bind(supplierId)}`);
        if (search?.trim()) {
          const p = bind(`%${escapeLike(search)}%`);
          where.push(
            `(pu."referenceNo" ILIKE ${p} ESCAPE '\\' OR s.name ILIKE ${p} ESCAPE '\\')`,
          );
        }
        const whereSql = where.join(' AND ');
        const from =
          `FROM "Purchase" pu LEFT JOIN "Supplier" s ` +
          `ON s.id = pu."supplierId" AND s.tenant_id = $1`;
        const rows = await tx.query(
          `SELECT ${PURCHASE_COLS('pu')} ${from} WHERE ${whereSql} ` +
            `ORDER BY pu."createdAt" DESC, pu.id DESC ` +
            `LIMIT ${bind(perPage)} OFFSET ${bind((page - 1) * perPage)}`,
          params,
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total ${from} WHERE ${whereSql}`,
          params.slice(0, params.length - 2),
        );
        const ids = rows.map((r) => r.id as string);
        const items = await this.itemsForList(tx, tenantId, ids);
        const grnIds = ids.length
          ? await groupBy(
              tx,
              `SELECT id, "purchaseId" FROM "GoodsReceiptNote" ` +
                `WHERE tenant_id = $1 AND "purchaseId" = ANY($2) ORDER BY id ASC`,
              [tenantId, ids],
              'purchaseId',
              (r) => ({ id: r.id }),
            )
          : new Map<string, Row[]>();
        const data: Row[] = [];
        for (const r of rows) {
          data.push({
            ...mapPurchase(r),
            supplier: await this.supplierFor(tx, tenantId, r.supplierId as string),
            items: items.get(r.id as string) ?? [],
            grns: grnIds.get(r.id as string) ?? [],
          });
        }
        return { data, total: Number(countRows[0]?.total ?? 0) };
      },
      READ_OPTIONS,
    );
  }

  async findOne(tenantId: string, id: string): Promise<Row | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => this.findOneInTx(tx, tenantId, id),
      READ_OPTIONS,
    );
  }

  /** findOne body on a caller-owned tx (packet23 shortClose/cancel
   *  return shape inside their write tx; Prisma findOneTx parity). */
  private async findOneInTx(
    tx: Tx,
    tenantId: string,
    id: string,
  ): Promise<Row | null> {
        const rows = await tx.query(
          `SELECT ${PURCHASE_COLS('pu')} FROM "Purchase" pu ` +
            `WHERE pu.tenant_id = $1 AND pu.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        const r = rows[0];

        const itemRows = await tx.query(
          `SELECT ${ITEM_COLS('i')} FROM "PurchaseItem" i ` +
            `WHERE i.tenant_id = $1 AND i."purchaseId" = $2 ORDER BY i.id ASC`,
          [tenantId, id],
        );
        const items: Row[] = [];
        for (const ir of itemRows) {
          let product: Row | null = null;
          let variant: Row | null = null;
          if (ir.productId) {
            const p = await tx.query(
              `SELECT ${PRODUCT_COLS} FROM "Product" p WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
              [tenantId, ir.productId],
            );
            product = p.length ? (mapProductRow(p[0]) as unknown as Row) : null;
          }
          if (ir.variantId) {
            const v = await tx.query(
              `SELECT ${VARIANT_COLS} FROM "ProductVariant" v WHERE v.tenant_id = $1 AND v.id = $2 LIMIT 1`,
              [tenantId, ir.variantId],
            );
            variant = v.length ? (mapVariantRow(v[0]) as unknown as Row) : null;
          }
          items.push({ ...mapItem(ir), product, variant });
        }

        const lots = await tx.query(
          `SELECT ${LOT_COLS('cl')} FROM "CostingLot" cl ` +
            `WHERE cl.tenant_id = $1 AND cl."purchaseId" = $2 ORDER BY cl.id ASC`,
          [tenantId, id],
        );
        const grnRows = await tx.query(
          `SELECT ${GRN_COLS('g')} FROM "GoodsReceiptNote" g ` +
            `WHERE g.tenant_id = $1 AND g."purchaseId" = $2 ` +
            `ORDER BY g."createdAt" DESC, g.id DESC`,
          [tenantId, id],
        );
        const grnItems = grnRows.length
          ? await groupBy(
              tx,
              `SELECT ${GRN_ITEM_COLS('gi')} FROM "GoodsReceiptNoteItem" gi ` +
                `WHERE gi.tenant_id = $1 AND gi."grnId" = ANY($2) ORDER BY gi.id ASC`,
              [tenantId, grnRows.map((g) => g.id as string)],
              'grnId',
              mapGrnItem,
            )
          : new Map<string, Row[]>();
        const eventRows = await tx.query(
          `SELECT tenant_id AS "tenantId", id, "purchaseId", type, message, data, ` +
            `"performedBy", ("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
            `FROM "PurchaseEvent" WHERE tenant_id = $1 AND "purchaseId" = $2 ` +
            `ORDER BY "createdAt" DESC, id DESC LIMIT 100`,
          [tenantId, id],
        );

        return {
          ...mapPurchase(r),
          supplier: await this.supplierFor(tx, tenantId, r.supplierId as string),
          items,
          costingLots: lots.map(mapLot),
          grns: grnRows.map((g) => ({
            ...mapGrn(g),
            items: grnItems.get(g.id as string) ?? [],
          })),
          events: eventRows.map((e) => ({
            tenantId: e.tenantId, id: e.id, purchaseId: e.purchaseId,
            type: e.type, message: e.message, data: e.data ?? null,
            performedBy: e.performedBy, createdAt: toDate(e.createdAt),
          })),
        };
  }

  /** Null = purchase missing (service throws identical 404). */
  async getGrns(tenantId: string, purchaseId: string): Promise<Row[] | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const exists = await tx.query(
          `SELECT id FROM "Purchase" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, purchaseId],
        );
        if (exists.length === 0) return null;
        const grnRows = await tx.query(
          `SELECT ${GRN_COLS('g')}, w.id AS "wh__id", w.name AS "wh__name" ` +
            `FROM "GoodsReceiptNote" g ` +
            `LEFT JOIN "Warehouse" w ON w.id = g."warehouseId" AND w.tenant_id = $1 ` +
            `WHERE g.tenant_id = $1 AND g."purchaseId" = $2 ` +
            `ORDER BY g."createdAt" DESC, g.id DESC`,
          [tenantId, purchaseId],
        );
        const ids = grnRows.map((g) => g.id as string);
        const items = ids.length
          ? await groupBy(tx,
              `SELECT ${GRN_ITEM_COLS('gi')} FROM "GoodsReceiptNoteItem" gi ` +
                `WHERE gi.tenant_id = $1 AND gi."grnId" = ANY($2) ORDER BY gi.id ASC`,
              [tenantId, ids], 'grnId', mapGrnItem)
          : new Map<string, Row[]>();
        const lots = ids.length
          ? await groupBy(tx,
              `SELECT ${LOT_COLS('cl')} FROM "CostingLot" cl ` +
                `WHERE cl.tenant_id = $1 AND cl."grnId" = ANY($2) ORDER BY cl.id ASC`,
              [tenantId, ids], 'grnId', mapLot)
          : new Map<string, Row[]>();
        return grnRows.map((g) => ({
          ...mapGrn(g),
          items: items.get(g.id as string) ?? [],
          costingLots: lots.get(g.id as string) ?? [],
          warehouse: g.wh__id == null ? null : { id: g.wh__id, name: g.wh__name },
        }));
      },
      READ_OPTIONS,
    );
  }

  async getGrn(tenantId: string, grnId: string): Promise<Row | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${GRN_COLS('g')} FROM "GoodsReceiptNote" g ` +
            `WHERE g.tenant_id = $1 AND g.id = $2 LIMIT 1`,
          [tenantId, grnId],
        );
        if (rows.length === 0) return null;
        const g = rows[0];
        const itemRows = await tx.query(
          `SELECT ${GRN_ITEM_COLS('gi')} FROM "GoodsReceiptNoteItem" gi ` +
            `WHERE gi.tenant_id = $1 AND gi."grnId" = $2 ORDER BY gi.id ASC`,
          [tenantId, grnId],
        );
        const lotRows = await tx.query(
          `SELECT ${LOT_COLS('cl')} FROM "CostingLot" cl ` +
            `WHERE cl.tenant_id = $1 AND cl."grnId" = $2 ORDER BY cl.id ASC`,
          [tenantId, grnId],
        );
        const purchaseRows = await tx.query(
          `SELECT ${PURCHASE_COLS('pu')} FROM "Purchase" pu ` +
            `WHERE pu.tenant_id = $1 AND pu.id = $2 LIMIT 1`,
          [tenantId, g.purchaseId],
        );
        let purchase: Row | null = null;
        if (purchaseRows.length) {
          const pr = purchaseRows[0];
          const pItems = await tx.query(
            `SELECT ${ITEM_COLS('i')} FROM "PurchaseItem" i ` +
              `WHERE i.tenant_id = $1 AND i."purchaseId" = $2 ORDER BY i.id ASC`,
            [tenantId, pr.id],
          );
          purchase = {
            ...mapPurchase(pr),
            supplier: await this.supplierFor(tx, tenantId, pr.supplierId as string),
            items: pItems.map(mapItem),
          };
        }
        return {
          ...mapGrn(g),
          items: itemRows.map(mapGrnItem),
          costingLots: lotRows.map(mapLot),
          purchase,
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * packet20h update-config leg: load (404) -> GRN-lock/cancelled
   * guards (exact service order/messages; items leg never reaches
   * here) -> supplier validate (404) -> UPDATE ... RETURNING +
   * 'updated' event + supplier/items/grns include shape, ONE tx.
   * Empty input still bumps updatedAt + records the event
   * (Prisma @updatedAt parity). Dates bind as timestamptz ->
   * AT TIME ZONE 'UTC' wall time (Prisma TIMESTAMP(3) parity).
   */
  async updatePurchaseConfig(
    tenantId: string,
    id: string,
    input: UpdatePurchaseConfigInput,
  ): Promise<Row> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT pu.id, pu.status::text AS status FROM "Purchase" pu ` +
            `WHERE pu.tenant_id = $1 AND pu.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0)
          throw new NotFoundException(`Purchase with ID ${id} not found`);
        const grnRows = await tx.query(
          `SELECT count(*)::int AS count FROM "GoodsReceiptNote" g ` +
            `WHERE g.tenant_id = $1 AND g."purchaseId" = $2`,
          [tenantId, id],
        );
        const commercial =
          input.supplierId !== undefined ||
          input.orderDate !== undefined ||
          input.expectedDate !== undefined;
        if (Number(grnRows[0].count) > 0 && commercial)
          throw new ConflictException(
            'Only notes can be updated after goods have been received',
          );
        if (current[0].status === 'cancelled' && commercial)
          throw new ConflictException(
            'Cancelled purchases are read-only except notes',
          );
        if (input.supplierId !== undefined) {
          const supplier = await tx.query(
            `SELECT s.id FROM "Supplier" s ` +
              `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
            [tenantId, input.supplierId],
          );
          if (supplier.length === 0)
            throw new NotFoundException(
              `Supplier with ID ${input.supplierId} not found`,
            );
        }
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const bind = (v: unknown) => {
          params.push(v);
          return `$${params.length}`;
        };
        if (input.supplierId !== undefined)
          sets.push(`"supplierId" = ${bind(input.supplierId)}`);
        if (input.orderDate !== undefined)
          sets.push(
            `"orderDate" = (${bind(new Date(input.orderDate).toISOString())}::timestamptz AT TIME ZONE 'UTC')`,
          );
        if (input.expectedDate !== undefined)
          sets.push(
            `"expectedDate" = (${bind(new Date(input.expectedDate).toISOString())}::timestamptz AT TIME ZONE 'UTC')`,
          );
        if (input.notes !== undefined) sets.push(`notes = ${bind(input.notes)}`);
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        let updated: Row;
        try {
          const rows = await tx.query(
            `UPDATE "Purchase" AS pu SET ${sets.join(', ')} ` +
              `WHERE pu.tenant_id = $1 AND pu.id = $2 ` +
              `RETURNING ${PURCHASE_COLS('pu')}`,
            params,
          );
          if (rows.length === 0)
            throw new NotFoundException(`Purchase with ID ${id} not found`);
          updated = mapPurchase(rows[0]);
        } catch (err) {
          if (err instanceof NotFoundException) throw err;
          rethrowPgAsPrisma(err);
        }
        await tx.query(
          `INSERT INTO "PurchaseEvent" AS e ` +
            `(tenant_id, id, "purchaseId", type, message, data, ` +
            `"performedBy", "createdAt") ` +
            `VALUES ($1, $2, $3, 'updated', 'Purchase order updated', ` +
            `$4::jsonb, NULL, ${NOW_UTC}) RETURNING e.id AS "id"`,
          [tenantId, randomUUID(), id, JSON.stringify({})],
        );
        const itemRows = await tx.query(
          `SELECT ${ITEM_COLS('i')} FROM "PurchaseItem" i ` +
            `WHERE i.tenant_id = $1 AND i."purchaseId" = $2 ORDER BY i.id ASC`,
          [tenantId, id],
        );
        const grnList = await tx.query(
          `SELECT ${GRN_COLS('g')} FROM "GoodsReceiptNote" g ` +
            `WHERE g.tenant_id = $1 AND g."purchaseId" = $2 ORDER BY g.id ASC`,
          [tenantId, id],
        );
        return {
          ...updated,
          supplier: await this.supplierFor(
            tx,
            tenantId,
            updated.supplierId as string,
          ),
          items: itemRows.map(mapItem),
          grns: grnList.map(mapGrn),
        };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * packet20h remove leg: load (404) -> GRN guard (409) -> DELETE
   * ... RETURNING scalar row (Prisma delete shape, no include),
   * ONE tx. Items/events cascade via FK exactly as Prisma.
   */
  async removePurchase(tenantId: string, id: string): Promise<Row> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT pu.id FROM "Purchase" pu ` +
            `WHERE pu.tenant_id = $1 AND pu.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0)
          throw new NotFoundException(`Purchase with ID ${id} not found`);
        const grnRows = await tx.query(
          `SELECT count(*)::int AS count FROM "GoodsReceiptNote" g ` +
            `WHERE g.tenant_id = $1 AND g."purchaseId" = $2`,
          [tenantId, id],
        );
        if (Number(grnRows[0].count) > 0)
          throw new ConflictException(
            'Cannot delete purchase with existing GRNs. Cancel it instead.',
          );
        try {
          const rows = await tx.query(
            `DELETE FROM "Purchase" AS pu ` +
              `WHERE pu.tenant_id = $1 AND pu.id = $2 ` +
              `RETURNING ${PURCHASE_COLS('pu')}`,
            [tenantId, id],
          );
          if (rows.length === 0)
            throw new NotFoundException(`Purchase with ID ${id} not found`);
          return mapPurchase(rows[0]);
        } catch (err) {
          if (err instanceof NotFoundException) throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  // ---- packet22 batch E money legs ('purchases.create') ----

  /**
   * Number mint leaf (PO/GRN/LOT): ONE shared per-date counter,
   * Dhaka business date, atomic upsert+increment in the caller's
   * tx — identical semantics to Prisma generateNumber(tx). The
   * non-tx legacy findFirst path is NOT ported (no caller needs
   * it; check-then-mint would break exactly-once).
   */
  async mintNumberInTx(
    tx: Tx,
    tenantId: string,
    prefix: 'PO' | 'GRN' | 'LOT',
  ): Promise<string> {
    const now = new Date(Date.now() + 6 * 60 * 60 * 1000);
    const yy = String(now.getUTCFullYear()).slice(2);
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(now.getUTCDate()).padStart(2, '0');
    const rows = await tx.query(
      `INSERT INTO "PurchaseCounter" (tenant_id, date, seq) ` +
        `VALUES ($1, $2, 1) ` +
        `ON CONFLICT (tenant_id, date) DO UPDATE ` +
        `SET seq = "PurchaseCounter".seq + 1 RETURNING seq`,
      [tenantId, `${yy}${mm}${dd}`],
    );
    return `${prefix}-${yy}${mm}${dd}-${String(rows[0].seq).padStart(4, '0')}`;
  }

  /**
   * Disposition-gate leaf: identical done/partial logic to Prisma
   * recomputeStatus, one aggregate query, explicit tenant_id on
   * both tables. Converted callers: shortClose/cancel
   * (packet23), GRN (packet24); this leaf must only run inside
   * a converted caller's withTenant tx.
   */
  async recomputeStatusInTx(
    tx: Tx,
    tenantId: string,
    purchaseId: string,
    fallback: string,
  ): Promise<string> {
    const rows = await tx.query(
      `SELECT i.quantity, i."shortClosedQty", ` +
        `COALESCE(SUM(g."receivedQty"), 0)::int AS received, ` +
        `COALESCE(SUM(g."acceptedQty"), 0)::int AS accepted, ` +
        `COALESCE(SUM(g."rejectedQty"), 0)::int AS rejected ` +
        `FROM "PurchaseItem" i ` +
        `LEFT JOIN "GoodsReceiptNoteItem" g ` +
        `ON g."purchaseItemId" = i.id AND g.tenant_id = $1 ` +
        `WHERE i.tenant_id = $1 AND i."purchaseId" = $2 ` +
        `GROUP BY i.id, i.quantity, i."shortClosedQty"`,
      [tenantId, purchaseId],
    );
    if (rows.length === 0) return fallback;
    const done = (r: Row) =>
      Number(r.accepted) + Number(r.rejected) +
        Number(r.shortClosedQty || 0) >=
      Number(r.quantity);
    if (rows.every(done)) return 'received';
    if (
      rows.some(
        (r) => Number(r.received) > 0 || Number(r.shortClosedQty || 0) > 0,
      )
    )
      return 'partially_received';
    return fallback;
  }

  private async validateSupplierInTx(
    tx: Tx,
    tenantId: string,
    supplierId: string,
  ): Promise<void> {
    const rows = await tx.query(
      `SELECT s.id FROM "Supplier" s ` +
        `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
      [tenantId, supplierId],
    );
    if (rows.length === 0)
      throw new NotFoundException(`Supplier with ID ${supplierId} not found`);
  }

  /** Product/variant validation, exact Prisma order + messages. */
  private async validateItemsInTx(
    tx: Tx,
    tenantId: string,
    items: PurchaseItemMoneyInput[],
  ): Promise<void> {
    for (const item of items) {
      const products = await tx.query(
        `SELECT p.id, p.type FROM "Product" p ` +
          `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
        [tenantId, item.productId],
      );
      if (products.length === 0)
        throw new BadRequestException(`Product ${item.productId} not found`);
      if (item.variantId) {
        const variants = await tx.query(
          `SELECT v.id, v."productId" FROM "ProductVariant" v ` +
            `WHERE v.tenant_id = $1 AND v.id = $2 LIMIT 1`,
          [tenantId, item.variantId],
        );
        if (
          variants.length === 0 ||
          variants[0].productId !== item.productId
        )
          throw new BadRequestException(
            `Variant ${item.variantId} does not belong to product ${item.productId}`,
          );
      } else if (products[0].type === 'variable') {
        throw new BadRequestException(
          `Product ${item.productId} is variable — select a variant`,
        );
      }
    }
  }

  private async insertEventInTx(
    tx: Tx,
    tenantId: string,
    purchaseId: string,
    type: string,
    message: string,
    data: Record<string, unknown>,
    performedBy?: string,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO "PurchaseEvent" AS e ` +
        `(tenant_id, id, "purchaseId", type, message, data, ` +
        `"performedBy", "createdAt") ` +
        `VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, ${NOW_UTC}) ` +
        `RETURNING e.id AS "id"`,
      [
        tenantId, randomUUID(), purchaseId, type, message,
        JSON.stringify(data), performedBy ?? null,
      ],
    );
  }

  private async insertItemsInTx(
    tx: Tx,
    tenantId: string,
    purchaseId: string,
    items: PurchaseItemMoneyInput[],
  ): Promise<Row[]> {
    const inserted: Row[] = [];
    for (const item of items) {
      const line = lineMoney(item);
      const rows = await tx.query(
        `INSERT INTO "PurchaseItem" AS i ` +
          `(tenant_id, id, "purchaseId", "productId", "variantId", ` +
          `description, quantity, "unitPrice", "totalPrice", ` +
          `"totalBill", "receivedQty", "shortClosedQty", ` +
          `"shortCloseReason") ` +
          `VALUES ($1, $2, $3, $4, $5, NULL, $6, $7::numeric, ` +
          `$8::numeric, $8::numeric, 0, 0, NULL) ` +
          `RETURNING ${ITEM_COLS('i')}`,
        [
          tenantId, randomUUID(), purchaseId, item.productId,
          item.variantId ?? null, item.quantity, line.unitPrice, line.total,
        ],
      );
      inserted.push(mapItem(rows[0]));
    }
    return inserted;
  }

  /**
   * packet22E create leg: supplier 404 -> items-empty 400 ->
   * product/variant 400s -> counter mint -> purchase + items
   * (input order) + 'created' event, ONE read-committed tx
   * (Prisma default; Serializable is GRN-only, pinned). Return
   * shape = Prisma include { supplier, items }.
   */
  async createPurchase(
    tenantId: string,
    input: CreatePurchaseMoneyInput,
  ): Promise<Row> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await this.validateSupplierInTx(tx, tenantId, input.supplierId);
        if (!input.items || input.items.length === 0)
          throw new BadRequestException('At least one item is required');
        await this.validateItemsInTx(tx, tenantId, input.items);
        const poNumber = await this.mintNumberInTx(tx, tenantId, 'PO');
        const subtotal = subtotalMoney(input.items);
        const purchaseId = randomUUID();
        let created: Row;
        try {
          const params: unknown[] = [
            tenantId, purchaseId, input.supplierId, poNumber,
          ];
          const bind = (v: unknown) => {
            params.push(v);
            return `$${params.length}`;
          };
          const orderDateSql = input.orderDate
            ? `(${bind(new Date(input.orderDate).toISOString())}::timestamptz AT TIME ZONE 'UTC')`
            : NOW_UTC;
          const expectedDateSql = input.expectedDate
            ? `(${bind(new Date(input.expectedDate).toISOString())}::timestamptz AT TIME ZONE 'UTC')`
            : 'NULL';
          const sub = bind(subtotal.persisted);
          const notes = bind(input.notes);
          const rows = await tx.query(
            `INSERT INTO "Purchase" AS pu ` +
              `(tenant_id, id, "supplierId", "referenceNo", "orderDate", ` +
              `"expectedDate", status, subtotal, "taxAmount", discount, ` +
              `total, "paidAmount", notes, "createdBy", "createdAt", ` +
              `"updatedAt") VALUES ($1, $2, $3, $4, ${orderDateSql}, ` +
              `${expectedDateSql}, 'ordered', ${sub}::numeric, 0, 0, ` +
              `${sub}::numeric, 0, ${notes}, NULL, ${NOW_UTC}, ` +
              `${NOW_UTC}) RETURNING ${PURCHASE_COLS('pu')}`,
            params,
          );
          created = mapPurchase(rows[0]);
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
        let items: Row[];
        try {
          items = await this.insertItemsInTx(
            tx, tenantId, purchaseId, input.items,
          );
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
        await this.insertEventInTx(
          tx, tenantId, purchaseId, 'created',
          `Purchase order ${poNumber} created (${input.items.length} item(s), ৳${moneyToString(subtotal.exact)})`,
          {
            items: input.items.length,
            subtotal: Number(moneyToString(subtotal.exact)),
          },
        );
        return {
          ...created!,
          supplier: await this.supplierFor(tx, tenantId, input.supplierId),
          items: items!,
        };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * packet22E items-update leg: 404 -> GRN-lock 409 -> cancelled
   * 409 -> supplier 404 -> items-empty/product/variant 400s ->
   * delete + re-insert items -> totals/status='ordered' update
   * -> 'updated' event, ONE tx (status read inside tx; Prisma
   * pre-read it outside — hardening, guard messages identical).
   * Return shape = Prisma include { supplier, items, grns }.
   */
  async updatePurchaseItems(
    tenantId: string,
    id: string,
    input: UpdatePurchaseItemsInput,
  ): Promise<Row> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT pu.id, pu.status::text AS status FROM "Purchase" pu ` +
            `WHERE pu.tenant_id = $1 AND pu.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0)
          throw new NotFoundException(`Purchase with ID ${id} not found`);
        const grnRows = await tx.query(
          `SELECT count(*)::int AS count FROM "GoodsReceiptNote" g ` +
            `WHERE g.tenant_id = $1 AND g."purchaseId" = $2`,
          [tenantId, id],
        );
        if (Number(grnRows[0].count) > 0)
          throw new ConflictException(
            'Only notes can be updated after goods have been received',
          );
        if (current[0].status === 'cancelled')
          throw new ConflictException(
            'Cancelled purchases are read-only except notes',
          );
        if (input.supplierId !== undefined)
          await this.validateSupplierInTx(tx, tenantId, input.supplierId);
        if (!input.items || input.items.length === 0)
          throw new BadRequestException('At least one item is required');
        await this.validateItemsInTx(tx, tenantId, input.items);

        await tx.query(
          `DELETE FROM "PurchaseItem" i ` +
            `WHERE i.tenant_id = $1 AND i."purchaseId" = $2 ` +
            `RETURNING i.id AS "id"`,
          [tenantId, id],
        );
        let items: Row[];
        try {
          items = await this.insertItemsInTx(tx, tenantId, id, input.items);
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
        const subtotal = subtotalMoney(input.items);
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const bind = (v: unknown) => {
          params.push(v);
          return `$${params.length}`;
        };
        if (input.supplierId !== undefined)
          sets.push(`"supplierId" = ${bind(input.supplierId)}`);
        if (input.orderDate !== undefined)
          sets.push(
            `"orderDate" = (${bind(new Date(input.orderDate).toISOString())}::timestamptz AT TIME ZONE 'UTC')`,
          );
        if (input.expectedDate !== undefined)
          sets.push(
            `"expectedDate" = (${bind(new Date(input.expectedDate).toISOString())}::timestamptz AT TIME ZONE 'UTC')`,
          );
        if (input.notes !== undefined) sets.push(`notes = ${bind(input.notes)}`);
        const sub = bind(subtotal.persisted);
        sets.push(`subtotal = ${sub}::numeric`, `total = ${sub}::numeric`);
        sets.push(`status = 'ordered'`, `"updatedAt" = ${NOW_UTC}`);
        let updated: Row;
        try {
          const rows = await tx.query(
            `UPDATE "Purchase" AS pu SET ${sets.join(', ')} ` +
              `WHERE pu.tenant_id = $1 AND pu.id = $2 ` +
              `RETURNING ${PURCHASE_COLS('pu')}`,
            params,
          );
          if (rows.length === 0)
            throw new NotFoundException(`Purchase with ID ${id} not found`);
          updated = mapPurchase(rows[0]);
        } catch (err) {
          if (err instanceof NotFoundException) throw err;
          rethrowPgAsPrisma(err);
        }
        await this.insertEventInTx(
          tx, tenantId, id, 'updated', 'Purchase order updated', {},
        );
        const grnList = await tx.query(
          `SELECT ${GRN_COLS('g')} FROM "GoodsReceiptNote" g ` +
            `WHERE g.tenant_id = $1 AND g."purchaseId" = $2 ORDER BY g.id ASC`,
          [tenantId, id],
        );
        return {
          ...updated!,
          supplier: await this.supplierFor(
            tx, tenantId, updated!.supplierId as string,
          ),
          items: items!,
          grns: grnList.map(mapGrn),
        };
      },
      WRITE_OPTIONS,
    );
  }

  // ---- packet23 batch E shortClose/cancel ('purchases.short-close'
  //      + 'purchases.cancel', granular, flag OFF) ----

  private async purchaseGuardInTx(
    tx: Tx,
    tenantId: string,
    id: string,
  ): Promise<string> {
    const rows = await tx.query(
      `SELECT pu.id, pu.status::text AS status FROM "Purchase" pu ` +
        `WHERE pu.tenant_id = $1 AND pu.id = $2 LIMIT 1`,
      [tenantId, id],
    );
    if (rows.length === 0)
      throw new NotFoundException(`Purchase with ID ${id} not found`);
    return rows[0].status as string;
  }

  /** Prior GRN received qty per purchase item (Prisma parity). */
  private async receivedByItemInTx(
    tx: Tx,
    tenantId: string,
    itemIds: string[],
  ): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (itemIds.length === 0) return map;
    const rows = await tx.query(
      `SELECT "purchaseItemId", "receivedQty" FROM "GoodsReceiptNoteItem" ` +
        `WHERE tenant_id = $1 AND "purchaseItemId" = ANY($2)`,
      [tenantId, itemIds],
    );
    for (const r of rows) {
      if (!r.purchaseItemId) continue;
      const k = r.purchaseItemId as string;
      map.set(k, (map.get(k) || 0) + Number(r.receivedQty));
    }
    return map;
  }

  private async setPurchaseStatusInTx(
    tx: Tx,
    tenantId: string,
    id: string,
    status: string,
  ): Promise<void> {
    await tx.query(
      `UPDATE "Purchase" AS pu SET status = $3, "updatedAt" = ${NOW_UTC} ` +
        `WHERE pu.tenant_id = $1 AND pu.id = $2 RETURNING pu.id AS "id"`,
      [tenantId, id, status],
    );
  }

  /**
   * packet23 shortClose whole closure: guards -> per-line
   * remaining check + shortClosedQty increment -> recomputeStatus
   * -> status update -> 'short_closed' event -> findOne shape,
   * ONE read-committed withTenant tx (Prisma default isolation;
   * no stock/money leg). Exact guard order/messages.
   */
  async shortClosePurchase(
    tenantId: string,
    id: string,
    items: { purchaseItemId: string; qty: number; reason: string }[],
    userId?: string,
  ): Promise<Row> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const status = await this.purchaseGuardInTx(tx, tenantId, id);
        if (status === 'cancelled')
          throw new ConflictException('Purchase is cancelled');
        if (status === 'received')
          throw new ConflictException('Purchase is already fully received');
        const itemIds = items.map((i) => i.purchaseItemId);
        const itemRows = await tx.query(
          `SELECT ${ITEM_COLS('i')} FROM "PurchaseItem" i ` +
            `WHERE i.tenant_id = $1 AND i.id = ANY($2) AND i."purchaseId" = $3`,
          [tenantId, itemIds, id],
        );
        const piMap = new Map(itemRows.map((r) => [r.id as string, r]));
        const receivedByItem = await this.receivedByItemInTx(
          tx, tenantId, itemIds,
        );
        for (const d of items) {
          const pi = piMap.get(d.purchaseItemId);
          if (!pi)
            throw new NotFoundException(
              `Purchase item ${d.purchaseItemId} not found in purchase`,
            );
          if (!d.reason || !d.reason.trim())
            throw new BadRequestException(
              `A reason is required to short-close item ${d.purchaseItemId}`,
            );
          const remaining =
            Number(pi.quantity) -
            (receivedByItem.get(d.purchaseItemId) || 0) -
            Number(pi.shortClosedQty || 0);
          if (d.qty > remaining)
            throw new ConflictException(
              `Short-close qty (${d.qty}) exceeds remaining qty (${remaining}) for item ${d.purchaseItemId}`,
            );
          await tx.query(
            `UPDATE "PurchaseItem" AS i ` +
              `SET "shortClosedQty" = i."shortClosedQty" + $3, ` +
              `"shortCloseReason" = $4 ` +
              `WHERE i.tenant_id = $1 AND i.id = $2 RETURNING i.id AS "id"`,
            [tenantId, d.purchaseItemId, d.qty, d.reason.trim()],
          );
        }
        const newStatus = await this.recomputeStatusInTx(
          tx, tenantId, id, status,
        );
        await this.setPurchaseStatusInTx(tx, tenantId, id, newStatus);
        await this.insertEventInTx(
          tx, tenantId, id, 'short_closed',
          `Short-closed ${items.reduce((s, i) => s + i.qty, 0)} unit(s) across ${items.length} line(s)`,
          { lines: items, status: newStatus },
          userId,
        );
        const out = await this.findOneInTx(tx, tenantId, id);
        if (!out)
          throw new NotFoundException(`Purchase with ID ${id} not found`);
        return out;
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * packet23 cancel whole closure: guards -> short-close every
   * outstanding remainder -> status='cancelled' -> 'cancelled'
   * event -> findOne shape, ONE read-committed withTenant tx.
   * Already-received stock untouched (Prisma parity); no stock
   * leg exists in this closure.
   */
  async cancelPurchase(
    tenantId: string,
    id: string,
    reason: string,
    userId?: string,
  ): Promise<Row> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const status = await this.purchaseGuardInTx(tx, tenantId, id);
        if (status === 'cancelled')
          throw new ConflictException('Purchase is already cancelled');
        if (status === 'received')
          throw new ConflictException(
            'Purchase is fully received — cancel is no longer possible',
          );
        if (!reason || !reason.trim())
          throw new BadRequestException(
            'A reason is required to cancel a purchase',
          );
        const itemRows = await tx.query(
          `SELECT ${ITEM_COLS('i')} FROM "PurchaseItem" i ` +
            `WHERE i.tenant_id = $1 AND i."purchaseId" = $2 ORDER BY i.id ASC`,
          [tenantId, id],
        );
        const receivedByItem = await this.receivedByItemInTx(
          tx, tenantId, itemRows.map((r) => r.id as string),
        );
        let closedQty = 0;
        for (const pi of itemRows) {
          const remaining =
            Number(pi.quantity) -
            (receivedByItem.get(pi.id as string) || 0) -
            Number(pi.shortClosedQty || 0);
          if (remaining > 0) {
            await tx.query(
              `UPDATE "PurchaseItem" AS i ` +
                `SET "shortClosedQty" = i."shortClosedQty" + $3, ` +
                `"shortCloseReason" = $4 ` +
                `WHERE i.tenant_id = $1 AND i.id = $2 RETURNING i.id AS "id"`,
              [
                tenantId, pi.id, remaining,
                `PO cancelled: ${reason.trim()}`,
              ],
            );
            closedQty += remaining;
          }
        }
        await this.setPurchaseStatusInTx(tx, tenantId, id, 'cancelled');
        await this.insertEventInTx(
          tx, tenantId, id, 'cancelled',
          `Purchase cancelled (${closedQty} outstanding unit(s) short-closed): ${reason.trim()}`,
          { closedQty, reason: reason.trim() },
          userId,
        );
        const out = await this.findOneInTx(tx, tenantId, id);
        if (!out)
          throw new NotFoundException(`Purchase with ID ${id} not found`);
        return out;
      },
      WRITE_OPTIONS,
    );
  }
  // ---- packet24 batch B GRN ('purchases.grn', granular, flag OFF) ----

  /** clientKey replay lookup (read tx); null = no winner yet. */
  private async grnByClientKey(
    tenantId: string,
    key: string,
  ): Promise<Row | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${GRN_COLS('g')} FROM "GoodsReceiptNote" g ` +
            `WHERE g.tenant_id = $1 AND g."clientKey" = $2 LIMIT 1`,
          [tenantId, key],
        );
        if (rows.length === 0) return null;
        const itemRows = await tx.query(
          `SELECT ${GRN_ITEM_COLS('gi')} FROM "GoodsReceiptNoteItem" gi ` +
            `WHERE gi.tenant_id = $1 AND gi."grnId" = $2 ORDER BY gi.id ASC`,
          [tenantId, rows[0].id],
        );
        return { ...mapGrn(rows[0]), items: itemRows.map(mapGrnItem) };
      },
      READ_OPTIONS,
    );
  }

  /**
   * packet24 createGrn whole Serializable closure: purchase guard
   * (404/cancelled, inside tx) -> clientKey replay -> warehouse
   * validation -> line validation (exact Prisma order/messages,
   * duplicate-line stale-snapshot semantics preserved) -> GRN
   * counter mint -> GRN + items (exact money, rounding once) ->
   * purchaseItem receivedQty increments -> IM setting + product
   * modes -> per accepted line: LOT mint + costing lot + managed
   * and/or physical stock leg via the packet23 stock SQL leaf
   * (lock order identical: counter row, then products-then-
   * variants id order inside operateManagedInTx; FIFO lots are
   * born here, never claimed) -> supplier totalPurchases/balance
   * increments -> disposition status recompute -> 'grn' event.
   * ONE withTenant Serializable tx; whole-tx retry on
   * 40001/40P01 max 3 (Prisma P2034 parity). 23505 with a
   * clientKey returns the race winner (Prisma P2002 parity);
   * other 23505/23503 map to P2002/P2003 shapes. Notify targets
   * return for post-commit firing by the service.
   */
  async createGrn(
    tenantId: string,
    purchaseId: string,
    input: CreateGrnInput,
    userId: string | undefined,
    idempotencyKey: string | undefined,
    resolveDecision: GrnResolveDecision,
  ): Promise<GrnOutcome> {
    const key = idempotencyKey?.trim() || undefined;
    try {
      return await withSerializableRetry(() =>
        this.database.withTenant(
          tenantId,
          async (tx) => {
            const purchaseRows = await tx.query(
              `SELECT pu.id, pu."supplierId", pu.status::text AS status ` +
                `FROM "Purchase" pu ` +
                `WHERE pu.tenant_id = $1 AND pu.id = $2 LIMIT 1`,
              [tenantId, purchaseId],
            );
            if (purchaseRows.length === 0)
              throw new NotFoundException(
                `Purchase with ID ${purchaseId} not found`,
              );
            const purchase = purchaseRows[0];
            if (purchase.status === 'cancelled')
              throw new ConflictException(
                'Cannot create GRN for a cancelled purchase',
              );
            // Idempotent replay: same key returns the original GRN,
            // never re-posts (checked after cancelled, Prisma order).
            if (key) {
              const existing = await tx.query(
                `SELECT ${GRN_COLS('g')} FROM "GoodsReceiptNote" g ` +
                  `WHERE g.tenant_id = $1 AND g."clientKey" = $2 LIMIT 1`,
                [tenantId, key],
              );
              if (existing.length > 0) {
                const itemRows = await tx.query(
                  `SELECT ${GRN_ITEM_COLS('gi')} FROM "GoodsReceiptNoteItem" gi ` +
                    `WHERE gi.tenant_id = $1 AND gi."grnId" = $2 ORDER BY gi.id ASC`,
                  [tenantId, existing[0].id],
                );
                return {
                  grn: { ...mapGrn(existing[0]), items: itemRows.map(mapGrnItem) },
                  notify: [],
                };
              }
            }

            const warehouseIds = Array.from(
              new Set(
                [
                  input.warehouseId,
                  ...input.items.map((i) => i.lineWarehouseId).filter(Boolean),
                ] as string[],
              ),
            );
            for (const wid of warehouseIds) {
              const wh = await tx.query(
                `SELECT w.id FROM "Warehouse" w ` +
                  `WHERE w.tenant_id = $1 AND w.id = $2 LIMIT 1`,
                [tenantId, wid],
              );
              if (wh.length === 0)
                throw new BadRequestException(`Warehouse ${wid} not found`);
            }

            const itemIds = input.items.map((i) => i.purchaseItemId);
            const purchaseItems = itemIds.length
              ? await tx.query(
                  `SELECT ${ITEM_COLS('i')} FROM "PurchaseItem" i ` +
                    `WHERE i.tenant_id = $1 AND i.id = ANY($2) ` +
                    `AND i."purchaseId" = $3`,
                  [tenantId, itemIds, purchaseId],
                )
              : [];
            const piMap = new Map(purchaseItems.map((pi) => [pi.id as string, pi]));

            const priorLines = itemIds.length
              ? await tx.query(
                  `SELECT "purchaseItemId", "receivedQty", "acceptedQty", ` +
                    `"rejectedQty" FROM "GoodsReceiptNoteItem" ` +
                    `WHERE tenant_id = $1 AND "purchaseItemId" = ANY($2)`,
                  [tenantId, itemIds],
                )
              : [];
            const prior = new Map<
              string,
              { received: number; accepted: number; rejected: number }
            >();
            for (const l of priorLines) {
              if (!l.purchaseItemId) continue;
              const e = prior.get(l.purchaseItemId as string) || {
                received: 0, accepted: 0, rejected: 0,
              };
              e.received += Number(l.receivedQty);
              e.accepted += Number(l.acceptedQty);
              e.rejected += Number(l.rejectedQty);
              prior.set(l.purchaseItemId as string, e);
            }

            interface Eff {
              productId: string;
              variantId: string | null;
              lineWarehouseId: string;
              responsibility: string;
              freeOfCharge: boolean;
            }
            const effs: Eff[] = [];
            for (const d of input.items) {
              if (d.receivedQty < 0)
                throw new BadRequestException(
                  `receivedQty must be >= 0 for item ${d.purchaseItemId}`,
                );
              if (d.acceptedQty < 0)
                throw new BadRequestException(
                  `acceptedQty must be >= 0 for item ${d.purchaseItemId}`,
                );
              if (d.rejectedQty < 0)
                throw new BadRequestException(
                  `rejectedQty must be >= 0 for item ${d.purchaseItemId}`,
                );
              if (d.acceptedQty + d.rejectedQty > d.receivedQty)
                throw new BadRequestException(
                  `acceptedQty (${d.acceptedQty}) + rejectedQty (${d.rejectedQty}) exceeds receivedQty (${d.receivedQty}) for item ${d.purchaseItemId}`,
                );
              const pi = piMap.get(d.purchaseItemId);
              if (!pi)
                throw new NotFoundException(
                  `Purchase item ${d.purchaseItemId} not found in purchase`,
                );
              if (d.productId && pi.productId && d.productId !== pi.productId)
                throw new BadRequestException(
                  `productId ${d.productId} does not match purchase item ${d.purchaseItemId}`,
                );
              const effVariantId =
                (pi.variantId as string | null) || d.variantId || null;
              if (d.variantId && pi.variantId && d.variantId !== pi.variantId)
                throw new BadRequestException(
                  `variantId ${d.variantId} does not match purchase item ${d.purchaseItemId}`,
                );
              if (!pi.productId && !d.productId)
                throw new BadRequestException(
                  `productId is required for item ${d.purchaseItemId}`,
                );
              const prev = prior.get(d.purchaseItemId) || {
                received: 0, accepted: 0, rejected: 0,
              };
              const remaining =
                Number(pi.quantity) - prev.received -
                Number(pi.shortClosedQty || 0);
              if (d.receivedQty > remaining)
                throw new ConflictException(
                  `Received qty (${prev.received + d.receivedQty}) exceeds remaining qty (${remaining + prev.received} ordered, ${prev.received} already received, ${Number(pi.shortClosedQty || 0)} short-closed) for item ${d.purchaseItemId}`,
                );
              const effProductId = (pi.productId as string) || d.productId!;
              if (d.variantId && d.variantId !== pi.variantId) {
                const variant = await tx.query(
                  `SELECT v.id, v."productId" FROM "ProductVariant" v ` +
                    `WHERE v.tenant_id = $1 AND v.id = $2 LIMIT 1`,
                  [tenantId, d.variantId],
                );
                if (variant.length === 0 || variant[0].productId !== effProductId)
                  throw new BadRequestException(
                    `Variant ${d.variantId} does not belong to product ${effProductId}`,
                  );
              }
              effs.push({
                productId: effProductId,
                variantId: effVariantId,
                lineWarehouseId: d.lineWarehouseId || input.warehouseId,
                responsibility: d.damageResponsibility || 'supplier',
                freeOfCharge: d.freeOfCharge === true,
              });
            }

            // Exact line money, unrounded until persist (rounding once).
            const lineMoney = input.items.map((d, idx) => {
              const pi = piMap.get(d.purchaseItemId)!;
              const eff = effs[idx];
              const unitBase = divMoney(
                pi.totalBill as string,
                String(pi.quantity),
              );
              let lineUnit = unitBase;
              if (eff.freeOfCharge) {
                lineUnit = money('0');
              } else if (
                d.rejectedQty > 0 &&
                eff.responsibility === 'company' &&
                d.acceptedQty > 0
              ) {
                lineUnit = divMoney(
                  mulMoney(unitBase, String(d.acceptedQty + d.rejectedQty)),
                  String(d.acceptedQty),
                );
              }
              return {
                unitBase,
                unitCost: moneyToString(roundMoney(lineUnit)),
                totalCost: moneyToString(
                  roundMoney(mulMoney(lineUnit, String(d.acceptedQty))),
                ),
              };
            });

            const grnNumber = await this.mintNumberInTx(tx, tenantId, 'GRN');
            const grnId = randomUUID();
            const grnRows = await tx.query(
              `INSERT INTO "GoodsReceiptNote" AS g ` +
                `(tenant_id, id, "grnNumber", "purchaseId", "warehouseId", ` +
                `"receivedBy", "receivedAt", status, notes, "createdAt", ` +
                `"clientKey") VALUES ($1, $2, $3, $4, $5, $6, ${NOW_UTC}, ` +
                `'received', $7, ${NOW_UTC}, $8) RETURNING ${GRN_COLS('g')}`,
              [
                tenantId, grnId, grnNumber, purchaseId, input.warehouseId,
                userId ?? null, input.notes ?? null, key ?? null,
              ],
            );
            const createdItems: Row[] = [];
            for (let idx = 0; idx < input.items.length; idx++) {
              const d = input.items[idx];
              const pi = piMap.get(d.purchaseItemId)!;
              const eff = effs[idx];
              const rows = await tx.query(
                `INSERT INTO "GoodsReceiptNoteItem" AS gi ` +
                  `(tenant_id, id, "grnId", "purchaseItemId", "productId", ` +
                  `"variantId", "expectedQty", "receivedQty", "acceptedQty", ` +
                  `"rejectedQty", "unitCost", "totalCost", ` +
                  `"damageResponsibility", "freeOfCharge", "lineWarehouseId") ` +
                  `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, ` +
                  `$11::numeric, $12::numeric, $13, $14, $15) ` +
                  `RETURNING ${GRN_ITEM_COLS('gi')}`,
                [
                  tenantId, randomUUID(), grnId, d.purchaseItemId,
                  eff.productId, eff.variantId, pi.quantity, d.receivedQty,
                  d.acceptedQty, d.rejectedQty, lineMoney[idx].unitCost,
                  lineMoney[idx].totalCost, eff.responsibility,
                  eff.freeOfCharge, eff.lineWarehouseId,
                ],
              );
              createdItems.push(rows[0]);
            }

            for (const d of input.items) {
              await tx.query(
                `UPDATE "PurchaseItem" AS i ` +
                  `SET "receivedQty" = i."receivedQty" + $3 ` +
                  `WHERE i.tenant_id = $1 AND i.id = $2 RETURNING i.id AS "id"`,
                [tenantId, d.purchaseItemId, d.receivedQty],
              );
            }

            const settingRows = await tx.query(
              `SELECT value FROM "SystemSetting" ` +
                `WHERE tenant_id = $1 AND key = 'inventory_enabled' LIMIT 1`,
              [tenantId],
            );
            const imEnabled = settingRows[0]?.value === 'true';
            const productIds = Array.from(
              new Set(effs.map((e) => e.productId)),
            );
            const products = productIds.length
              ? await tx.query(
                  `SELECT p.id, p."availabilityMode"::text AS "availabilityMode" ` +
                    `FROM "Product" p WHERE p.tenant_id = $1 AND p.id = ANY($2)`,
                  [tenantId, productIds],
                )
              : [];
            const modeMap = new Map(
              products.map((p) => [p.id as string, p.availabilityMode as string]),
            );

            let supplierIncrement = money('0');
            const notify: GrnOutcome['notify'] = [];
            for (const created of createdItems) {
              // Prisma find-first semantics for duplicate lines: the
              // first dto line for this purchaseItemId owns eff.
              const firstIdx = input.items.findIndex(
                (i) => i.purchaseItemId === created.purchaseItemId,
              );
              const eff = effs[firstIdx];
              supplierIncrement = addMoney(
                supplierIncrement,
                created.totalCost as string,
              );
              if (Number(created.acceptedQty) <= 0) continue;

              const lotNumber = await this.mintNumberInTx(tx, tenantId, 'LOT');
              await tx.query(
                `INSERT INTO "CostingLot" AS cl ` +
                  `(tenant_id, id, "purchaseId", "grnId", "productId", ` +
                  `"variantId", "warehouseId", "lotNumber", "unitCost", ` +
                  `"totalCost", quantity, "remainingQty", "receivedAt", ` +
                  `"createdAt", "transferId", "sourceConsumptionId") ` +
                  `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::numeric, ` +
                  `$10::numeric, $11, $11, ${NOW_UTC}, ${NOW_UTC}, NULL, NULL) ` +
                  `RETURNING cl.id AS "id"`,
                [
                  tenantId, randomUUID(), purchaseId, grnId, eff.productId,
                  eff.variantId, eff.lineWarehouseId, lotNumber,
                  created.unitCost, created.totalCost, created.acceptedQty,
                ],
              );

              const decision = resolveDecision(
                modeMap.get(eff.productId) || 'MANAGED_STOCK',
                imEnabled,
              );
              if (decision.ms !== 'skip') {
                const targets = await operateManagedInTx(
                  tx, tenantId, 'add',
                  {
                    productId: eff.productId,
                    variantId: eff.variantId ?? undefined,
                    quantity: Number(created.acceptedQty),
                    reference: grnNumber,
                    referenceType: 'PURCHASE',
                    referenceId: purchaseId,
                    ledgerType: 'PURCHASE_RECEIVE',
                    performedBy: userId,
                  },
                );
                for (const t of targets)
                  notify.push({
                    productId: t.productId,
                    variantId: t.variantId,
                    reason: 'managed:add',
                  });
              }
              if (decision.pi !== 'skip') {
                const targets = await operatePhysicalInTx(
                  tx, tenantId, 'add',
                  {
                    productId: eff.productId,
                    variantId: eff.variantId ?? undefined,
                    quantity: Number(created.acceptedQty),
                    warehouseId: eff.lineWarehouseId,
                    reference: grnNumber,
                    // Persisted 2dp unit cost; String() round-trips
                    // exact inside the leaf's exactUnitCost.
                    unitCost: Number(created.unitCost),
                    performedBy: userId,
                  },
                );
                for (const t of targets)
                  notify.push({
                    productId: t.productId,
                    variantId: t.variantId,
                    reason: 'managed:add',
                  });
              }
            }

            const supplierRows = await tx.query(
              `UPDATE "Supplier" AS s SET ` +
                `"totalPurchases" = s."totalPurchases" + $3::numeric, ` +
                `balance = s.balance + $3::numeric, "updatedAt" = ${NOW_UTC} ` +
                `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING s.id AS "id"`,
              [
                tenantId, purchase.supplierId,
                moneyToString(roundMoney(supplierIncrement)),
              ],
            );
            if (supplierRows.length === 0) {
              const e = new Error(
                'Record to update not found (Supplier)',
              ) as Error & { code: string };
              e.code = 'P2025';
              throw e;
            }

            const newStatus = await this.recomputeStatusInTx(
              tx, tenantId, purchaseId, purchase.status as string,
            );
            await this.setPurchaseStatusInTx(tx, tenantId, purchaseId, newStatus);

            await this.insertEventInTx(
              tx, tenantId, purchaseId, 'grn',
              `GRN ${grnNumber} received (${input.items.length} line(s), accepted value ৳${roundMoney(supplierIncrement).toFixed(2)})`,
              {
                grnNumber,
                lines: input.items.map((d, idx) => ({
                  purchaseItemId: d.purchaseItemId,
                  receivedQty: d.receivedQty,
                  acceptedQty: d.acceptedQty,
                  rejectedQty: d.rejectedQty,
                  damageResponsibility: effs[idx].responsibility,
                  damageValue:
                    effs[idx].responsibility === 'company'
                      ? Number(
                          moneyToString(
                            mulMoney(lineMoney[idx].unitBase, String(d.rejectedQty)),
                          ),
                        )
                      : 0,
                  freeOfCharge: effs[idx].freeOfCharge,
                  warehouseId: effs[idx].lineWarehouseId,
                })),
                status: newStatus,
              },
              userId,
            );

            return {
              grn: {
                ...mapGrn(grnRows[0]),
                items: createdItems.map(mapGrnItem),
              },
              notify,
            };
          },
          WRITE_SER_OPTIONS,
        ),
      );
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (key && code === '23505') {
        // Lost the clientKey race: the winner's GRN is the truth.
        const winner = await this.grnByClientKey(tenantId, key);
        if (winner) return { grn: winner, notify: [] };
      }
      if (code === '23505' || code === '23503') {
        const e = new Error(
          code === '23505'
            ? 'Unique constraint failed (GoodsReceiptNote tenant/clientKey or grnNumber)'
            : 'Foreign key constraint failed (GoodsReceiptNote)',
        ) as Error & { code: string; cause?: unknown };
        e.code = code === '23505' ? 'P2002' : 'P2003';
        e.cause = err;
        throw e;
      }
      throw err;
    }
  }

}
