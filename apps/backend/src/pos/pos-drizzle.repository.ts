import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for POS (packet11-E, dual-path flag-off,
 * stock pattern). READ-ONLY cluster ONLY — 10 Prisma sites:
 * SessionsService.getActive (1); PosOrdersService
 * getSessionShowroom (1), getDescendantCategoryIds (1, recursive
 * CTE replacing the recursive Prisma walk), findProducts physical
 * showroom+network pair (2), validateStock variant->product map
 * + product modes + other-locations (3), getProductAvailability
 * product mode + network records (2).
 *
 * Packet20d write census: NO safe POS write exists, so no
 * 'pos.writes' closure is minted. Every write site is PINNED:
 * create() sale tx (orderCounter upsert, order/orderItem/
 * orderStockCycle/reservation/combo snapshot/customerProfile
 * updateMany/payment creates — money/stock/sale completion),
 * initiateTransfer stockTransfer+items create (stock),
 * quickCreateCustomer userProfile create (identity),
 * SessionsService.open/close posSession create/update
 * (opening/closing/expected cash-drawer balances — money).
 * They stay Prisma until their own money/stock/identity gates.
 *
 * EXCLUSIONS — stay on Prisma: every POS write and every read
 * inside a write closure (create/order/stock-deduction tx sites,
 * session open/close guard reads, transfer initiation),
 * findCustomerByPhone/quickCreateCustomer (identity + write),
 * findProducts product list+count (deep variants/attributeValues
 * include — own closure later), getOrderForReceipt and
 * SessionsService.getOrders (deep order include — orders.reads
 * territory), resolveCanonicalPos guard reads.
 *
 * SQL-first (DECISIONS/PLAN-v3 §1.5): parameterized pure SQL on
 * tx.query, tenant_id = $1 explicit on every query/join plus
 * withTenant RLS GUC. TIMESTAMP(3) via AT TIME ZONE 'UTC'
 * (Prisma wall-time-as-UTC), enums ::text, Decimal columns
 * (session balances) pinned ::text -> new Prisma.Decimal(exact
 * string), never float. No secret/credential column is selected.
 * Deliberate stabilisations: id tiebreakers on quantity-desc
 * sorts; descendant ids come back level-ordered (consumer uses
 * them as an IN list only) and UNION dedups a corrupt category
 * cycle instead of recursing forever as Prisma would.
 * Failure contract: errors surface; flag-off is the rollback.
 */

type Kind = 'date' | 'date?' | 'dec' | 'dec?';
type Col = [field: string, expr?: string, kind?: Kind];
type Row = Record<string, unknown>;

function cols(alias: string, spec: Col[], prefix = ''): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql =
        k === 'date' || k === 'date?'
          ? `(${base} AT TIME ZONE 'UTC')`
          : k === 'dec' || k === 'dec?'
            ? `${base}::text`
            : base;
      return `${sql} AS "${prefix}${f}"`;
    })
    .join(', ');
}

function mapRow(row: Row, spec: Col[], prefix = ''): any {
  const out: Row = {};
  for (const [f, , k] of spec) {
    const v = row[`${prefix}${f}`];
    out[f] =
      v === null || v === undefined
        ? null
        : k === 'date' || k === 'date?'
          ? v instanceof Date
            ? v
            : new Date(v as string)
          : k === 'dec' || k === 'dec?'
            ? new Prisma.Decimal(v as string)
            : v;
  }
  return out;
}

const SESSION: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['showroomId'],
  ['cashierId'],
  ['openingBalance', undefined, 'dec'],
  ['closingBalance', undefined, 'dec?'],
  ['expectedBalance', undefined, 'dec?'],
  ['status', '@.status::text'],
  ['terminalId'],
  ['openedAt', undefined, 'date'],
  ['closedAt', undefined, 'date?'],
  ['notes'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const WAREHOUSE: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['name'],
  ['slug'],
  ['type', '@.type::text'],
  ['address'],
  ['city'],
  ['country'],
  ['phone'],
  ['email'],
  ['logoUrl'],
  ['hours'],
  ['isActive'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const PHYSICAL: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['productId'],
  ['variantId'],
  ['warehouseId'],
  ['binLocationId'],
  ['quantity'],
  ['reservedQuantity'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export function selectPosReads(
  flags: ClosureFlagsService | undefined,
  repository: PosDrizzleRepository | undefined,
): { repository: PosDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('pos.reads', tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "pos.reads" is enabled but DatabaseService is not wired ' +
        'into PosModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export class PosDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async getActiveSession(
    tenantId: string,
    cashierId: string,
    showroomId: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('s', SESSION)}, ${cols('w', WAREHOUSE, 'wh__')} ` +
            `FROM "PosSession" s LEFT JOIN "Warehouse" w ` +
            `ON w.id = s."showroomId" AND w.tenant_id = $1 ` +
            `WHERE s.tenant_id = $1 AND s."cashierId" = $2 ` +
            `AND s."showroomId" = $3 AND s.status::text = 'open' ` +
            `ORDER BY s.id ASC LIMIT 1`,
          [tenantId, cashierId, showroomId],
        );
        if (!rows[0]) return null;
        return {
          ...mapRow(rows[0], SESSION),
          showroom:
            rows[0]['wh__id'] == null
              ? null
              : mapRow(rows[0], WAREHOUSE, 'wh__'),
        };
      },
      READ_OPTIONS,
    );
  }

  async getSessionShowroom(tenantId: string, sessionId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT s."showroomId" FROM "PosSession" s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
          [tenantId, sessionId],
        );
        return rows[0] ? { showroomId: rows[0].showroomId as string } : null;
      },
      READ_OPTIONS,
    );
  }

  async descendantCategoryIds(
    tenantId: string,
    categoryId: string,
  ): Promise<string[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `WITH RECURSIVE tree AS (` +
            `SELECT c.id FROM "Category" c WHERE c.tenant_id = $1 ` +
            `AND c."parentId" = $2 AND c."isActive" = true ` +
            `UNION SELECT c.id FROM "Category" c JOIN tree t ` +
            `ON c."parentId" = t.id WHERE c.tenant_id = $1 ` +
            `AND c."isActive" = true) SELECT id FROM tree`,
          [tenantId, categoryId],
        );
        return rows.map((r) => r.id as string);
      },
      READ_OPTIONS,
    );
  }

  /** findProducts showroom+network physical pair, one snapshot. */
  async physicalForProducts(
    tenantId: string,
    productIds: string[],
    variantIds: string[],
    showroomId: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const shape =
          `((pi."productId" = ANY($2) AND pi."variantId" IS NULL) ` +
          `OR pi."variantId" = ANY($3))`;
        const showroom = await tx.query(
          `SELECT ${cols('pi', PHYSICAL)} FROM "PhysicalInventory" pi ` +
            `WHERE pi.tenant_id = $1 AND pi."warehouseId" = $4 AND ${shape}`,
          [tenantId, productIds, variantIds, showroomId],
        );
        const network = await tx.query(
          `SELECT ${cols('pi', PHYSICAL)} FROM "PhysicalInventory" pi ` +
            `WHERE pi.tenant_id = $1 AND ${shape}`,
          [tenantId, productIds, variantIds],
        );
        return {
          showroomRecords: showroom.map((r) => mapRow(r, PHYSICAL)),
          networkRecords: network.map((r) => mapRow(r, PHYSICAL)),
        };
      },
      READ_OPTIONS,
    );
  }

  async variantProducts(tenantId: string, variantIds: string[]) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT v.id, v."productId" FROM "ProductVariant" v ` +
            `WHERE v.tenant_id = $1 AND v.id = ANY($2)`,
          [tenantId, variantIds],
        );
        return rows.map((r) => ({
          id: r.id as string,
          productId: r.productId as string,
        }));
      },
      READ_OPTIONS,
    );
  }

  async productModes(tenantId: string, productIds: string[]) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT p.id, p."availabilityMode"::text AS "availabilityMode" ` +
            `FROM "Product" p WHERE p.tenant_id = $1 AND p.id = ANY($2)`,
          [tenantId, productIds],
        );
        return rows.map((r) => ({
          id: r.id as string,
          availabilityMode: r.availabilityMode as string,
        }));
      },
      READ_OPTIONS,
    );
  }

  async productMode(tenantId: string, productId: string) {
    const rows = await this.productModes(tenantId, [productId]);
    return rows[0] ? { availabilityMode: rows[0].availabilityMode } : null;
  }

  /** Other-warehouse physical rows + warehouse select (validateStock
   *  alternatives and getProductAvailability network share this). */
  async otherLocations(
    tenantId: string,
    productId: string,
    showroomId: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('pi', PHYSICAL)}, w.id AS "wh__id", ` +
            `w.name AS "wh__name", w.type::text AS "wh__type" ` +
            `FROM "PhysicalInventory" pi JOIN "Warehouse" w ` +
            `ON w.id = pi."warehouseId" AND w.tenant_id = $1 ` +
            `WHERE pi.tenant_id = $1 AND pi."productId" = $2 ` +
            `AND pi."warehouseId" <> $3 AND pi.quantity > 0 ` +
            `ORDER BY pi.quantity DESC, pi.id ASC`,
          [tenantId, productId, showroomId],
        );
        return rows.map((r) => ({
          ...mapRow(r, PHYSICAL),
          warehouse: {
            id: r['wh__id'] as string,
            name: r['wh__name'] as string,
            type: r['wh__type'] as string,
          },
        }));
      },
      READ_OPTIONS,
    );
  }
}
