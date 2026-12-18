import { randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  addMoney,
  money,
  moneyToString,
  roundMoney,
} from '../common/finance/money';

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
 * 'pos.writes' closure is minted.
 *
 * Packet23-C money closures (flag OFF, granular keys, never a
 * coarse 'pos.writes'): 'pos.session-open' + 'pos.session-close'
 * (cash-drawer balances, exact bignumber rounding-once HALF_UP
 * 2dp, one withTenant money tx each; see money section below).
 * Packet24-C: create() sale converted as owning closure
 * 'pos.sale-create' (pos-sale-drizzle.repository.ts, whole sale
 * one withTenant tx incl. stock SQL legs). Still PINNED Prisma:
 * initiateTransfer converted packet34-A 'pos.transfer-request'
 * (whole op, REQUESTED only, no stock movement).
 * Packet40-D 'pos.customer-lookup-create': findCustomerByPhone
 * candidates read + quickCreateCustomer profile insert (walk-in
 * profile only — no membership/password/secret; member exclusion
 * stays in the service via CentralAuthClient, both paths).
 *
 * EXCLUSIONS — stay on Prisma: every POS write and every read
 * inside a write closure (create/order/stock-deduction tx sites,
 * session open/close guard reads, transfer initiation),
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

  // ── Packet23-C money closures (flag OFF) ─────────────────────
  // 'pos.session-open' / 'pos.session-close': guard reads + the
  // balance write in ONE withTenant money tx (Prisma ran the
  // guards and the write as separate autocommitted statements).
  // Exact money (DEC-13/#32): DTO numbers enter via String(n) ->
  // money(), roundMoney HALF_UP once at the persist boundary;
  // expectedBalance = opening + SUM(PAID order totals) computed
  // exact from ::text aggregates, never Number() float sums.
  // Pinned hardening divergences: open takes a tx advisory lock
  // on (tenant, cashier, showroom) so concurrent opens cannot
  // both pass the active-session check (Prisma check-then-create
  // raced, no unique constraint); close locks the session row
  // FOR UPDATE with explicit tenant_id and updates conditionally
  // on status='open', so a double-close 404s instead of both
  // succeeding; cross-tenant session id locks nothing and 404s;
  // closedAt/updatedAt use the DB tx clock. PAID-total population
  // mirrors Prisma exactly (posSessionId + paymentStatus='PAID',
  // trashed orders included — preserved, not "fixed").

  async openSession(
    tenantId: string,
    dto: { showroomId: string; openingBalance: number },
    cashierId: string,
  ) {
    const opening = moneyToString(roundMoney(String(dto.openingBalance)));
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
          [`pos-session-open:${tenantId}:${cashierId}:${dto.showroomId}`],
        );
        const active = await tx.query(
          `SELECT s.id FROM "PosSession" s WHERE s.tenant_id = $1 ` +
            `AND s."cashierId" = $2 AND s."showroomId" = $3 ` +
            `AND s.status::text = 'open' ORDER BY s.id ASC LIMIT 1`,
          [tenantId, cashierId, dto.showroomId],
        );
        if (active[0]) {
          throw new BadRequestException(
            'Active session already exists for this showroom',
          );
        }
        const showrooms = await tx.query(
          `SELECT ${cols('w', WAREHOUSE)} FROM "Warehouse" w ` +
            `WHERE w.tenant_id = $1 AND w.id = $2 LIMIT 1`,
          [tenantId, dto.showroomId],
        );
        const showroom = showrooms[0]
          ? mapRow(showrooms[0], WAREHOUSE)
          : null;
        if (!showroom || showroom.type !== 'showroom') {
          throw new BadRequestException('Invalid showroom');
        }
        const rows = await tx.query(
          `INSERT INTO "PosSession" AS s (tenant_id, id, "showroomId", ` +
            `"cashierId", "openingBalance", status, "openedAt", ` +
            `"createdAt", "updatedAt") VALUES ($1, gen_random_uuid(), ` +
            `$2, $3, $4::numeric, 'open'::"PosSessionStatus", ` +
            `${NOW_UTC}, ${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${cols('s', SESSION)}`,
          [tenantId, dto.showroomId, cashierId, opening],
        );
        return { ...mapRow(rows[0], SESSION), showroom };
      },
      MONEY_OPTIONS,
    );
  }

  async closeSession(
    tenantId: string,
    id: string,
    dto: { closingBalance: number; notes?: string },
    cashierId: string,
  ) {
    const closing = moneyToString(roundMoney(String(dto.closingBalance)));
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const found = await tx.query(
          `SELECT ${cols('s', SESSION)} FROM "PosSession" s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 ` +
            `AND s."cashierId" = $3 AND s.status::text = 'open' ` +
            `LIMIT 1 FOR UPDATE OF s`,
          [tenantId, id, cashierId],
        );
        if (!found[0]) {
          throw new NotFoundException('Active session not found');
        }
        const session = mapRow(found[0], SESSION);
        const sums = await tx.query(
          `SELECT COALESCE(SUM(o.total), 0)::text AS total ` +
            `FROM "Order" o WHERE o.tenant_id = $1 ` +
            `AND o."posSessionId" = $2 ` +
            `AND o."paymentStatus"::text = 'PAID'`,
          [tenantId, id],
        );
        const expected = moneyToString(
          roundMoney(
            addMoney(
              money(String(session.openingBalance)),
              money(sums[0].total as string),
            ),
          ),
        );
        const rows = await tx.query(
          `UPDATE "PosSession" AS s SET ` +
            `status = 'closed'::"PosSessionStatus", ` +
            `"closingBalance" = $3::numeric, ` +
            `"expectedBalance" = $4::numeric, ` +
            `notes = CASE WHEN $5 THEN $6 ELSE s.notes END, ` +
            `"closedAt" = ${NOW_UTC}, "updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 ` +
            `AND s.status::text = 'open' ` +
            `RETURNING ${cols('s', SESSION)}`,
          [
            tenantId,
            id,
            closing,
            expected,
            dto.notes !== undefined,
            dto.notes ?? null,
          ],
        );
        if (!rows[0]) {
          throw new NotFoundException('Active session not found');
        }
        return mapRow(rows[0], SESSION);
      },
      MONEY_OPTIONS,
    );
  }

  /**
   * Packet34-A 'pos.transfer-request' (flag OFF, fail-to-Prisma;
   * registry + env companions coordinator-owned): whole
   * initiateTransfer op in ONE withTenant tx — product type/name,
   * variant physical row, source availability aggregate (same
   * sums as StockService.checkPhysicalAvailability), pending
   * REQUESTED/APPROVING headers+items dedupe, header+items
   * create. REQUESTED only: no stock movement, no money. Error
   * messages/order byte-identical to the Prisma twin; validation
   * of every source still precedes any insert, and now also
   * rolls back atomically. Pinned hardening: tenant_id = $1 on
   * every statement (Prisma relied on RLS alone); pending-header
   * order pinned createdAt,id (Prisma unspecified; first-match
   * reuse only). No secret column selected.
   */
  async initiateTransfer(
    tenantId: string,
    dto: {
      items: Array<{
        productId: string;
        variantId?: string;
        sourceWarehouseId: string;
        quantity: number;
      }>;
      orderId?: string;
      notes?: string;
    },
    cashierId: string,
    showroomId: string,
  ) {
    if (!dto.items?.length) {
      throw new BadRequestException(
        'Transfer request requires at least one item',
      );
    }
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        type Item = (typeof dto.items)[number];
        const bySource = new Map<string, Item[]>();
        const productTypes = new Map<string, { type: string; name: string }>();
        for (const item of dto.items) {
          if (item.sourceWarehouseId === showroomId) {
            throw new BadRequestException(
              'Source location must differ from the current showroom',
            );
          }
          if (!productTypes.has(item.productId)) {
            const rows = await tx.query(
              `SELECT type, name FROM "Product" ` +
                `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
              [tenantId, item.productId],
            );
            productTypes.set(
              item.productId,
              rows[0]
                ? { type: rows[0].type as string, name: rows[0].name as string }
                : { type: '', name: item.productId },
            );
          }
          if (
            productTypes.get(item.productId)!.type === 'variable' &&
            !item.variantId
          ) {
            throw new BadRequestException(
              `"${productTypes.get(item.productId)!.name}" is a variable product — choose the variant to transfer`,
            );
          }
          if (item.variantId) {
            const rows = await tx.query(
              `SELECT quantity, "reservedQuantity" FROM "PhysicalInventory" ` +
                `WHERE tenant_id = $1 AND "productId" = $2 ` +
                `AND "variantId" = $3 AND "warehouseId" = $4 ` +
                `AND quantity > 0 ORDER BY id ASC LIMIT 1`,
              [tenantId, item.productId, item.variantId, item.sourceWarehouseId],
            );
            const variantAvailable = Math.max(
              0,
              ((rows[0]?.quantity as number) ?? 0) -
                ((rows[0]?.reservedQuantity as number) ?? 0),
            );
            if (variantAvailable < item.quantity) {
              throw new BadRequestException(
                `Insufficient stock for this variant at the source location. Available: ${variantAvailable}, needed: ${item.quantity}.`,
              );
            }
          }
          const list = bySource.get(item.sourceWarehouseId) ?? [];
          list.push(item);
          bySource.set(item.sourceWarehouseId, list);
        }

        for (const [sourceWarehouseId, items] of bySource) {
          for (const item of items) {
            const agg = await tx.query(
              `SELECT COUNT(*)::int AS count, ` +
                `COALESCE(SUM(quantity), 0)::int AS quantity, ` +
                `COALESCE(SUM("reservedQuantity"), 0)::int AS reserved ` +
                `FROM "PhysicalInventory" WHERE tenant_id = $1 ` +
                `AND "productId" = $2 AND "warehouseId" = $3 ` +
                `AND ($4::text IS NULL OR "variantId" = $4)`,
              [tenantId, item.productId, sourceWarehouseId, item.variantId ?? null],
            );
            const availableStock =
              (agg[0].count as number) === 0
                ? 0
                : (agg[0].quantity as number) - (agg[0].reserved as number);
            if (availableStock < item.quantity) {
              const rows = await tx.query(
                `SELECT name FROM "Product" ` +
                  `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
                [tenantId, item.productId],
              );
              throw new BadRequestException(
                `"${(rows[0]?.name as string) ?? item.productId}" has only ${Math.max(availableStock, 0)} available at that location (requested ${item.quantity})`,
              );
            }
          }
        }

        const pendingHeaders = bySource.size
          ? await tx.query(
              `SELECT h.id, h."sourceWarehouseId" AS "sourceWarehouseId", ` +
                `h.status, COALESCE(jsonb_agg(jsonb_build_object(` +
                `'productId', i."productId", 'variantId', i."variantId", ` +
                `'quantity', i.quantity) ORDER BY i.id) ` +
                `FILTER (WHERE i.id IS NOT NULL), '[]'::jsonb) AS items ` +
                `FROM "StockTransfer" h LEFT JOIN "StockTransferItem" i ` +
                `ON i."transferId" = h.id AND i.tenant_id = $1 ` +
                `WHERE h.tenant_id = $1 AND h."destWarehouseId" = $2 ` +
                `AND h.status IN ('REQUESTED', 'APPROVING') ` +
                `AND h."requestedBy" = $3 ` +
                `AND h."sourceWarehouseId" = ANY($4::text[]) ` +
                `GROUP BY h.id, h."sourceWarehouseId", h.status, h."createdAt" ` +
                `ORDER BY h."createdAt" ASC, h.id ASC`,
              [tenantId, showroomId, cashierId, [...bySource.keys()]],
            )
          : [];

        const newBySource = new Map<string, Item[]>();
        const reused: Array<{ headerId: string; status: string; item: Item }> = [];
        for (const [sourceWarehouseId, items] of bySource) {
          const fresh: Item[] = [];
          for (const item of items) {
            const match = pendingHeaders.find(
              (h) =>
                h.sourceWarehouseId === sourceWarehouseId &&
                (h.items as Array<Record<string, unknown>>).some(
                  (it) =>
                    it.productId === item.productId &&
                    ((it.variantId as string | null) ?? null) ===
                      (item.variantId ?? null) &&
                    it.quantity === item.quantity,
                ),
            );
            if (match) {
              reused.push({
                headerId: match.id as string,
                status: match.status as string,
                item,
              });
            } else {
              fresh.push(item);
            }
          }
          if (fresh.length) newBySource.set(sourceWarehouseId, fresh);
        }

        const transfers: Array<{
          id: string;
          productId: string;
          variantId?: string;
          quantity: number;
          sourceWarehouseId: string;
          status: string;
        }> = [];
        let group = 0;
        for (const [sourceWarehouseId, items] of newBySource) {
          group += 1;
          const idempotencyKey = `POS_TRF_${cashierId}_${Date.now()}_${group}_${Math.random().toString(36).slice(2, 8)}`;
          const labels: string[] = [];
          for (const item of items) {
            const rows = await tx.query(
              `SELECT name FROM "Product" ` +
                `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
              [tenantId, item.productId],
            );
            labels.push(
              `${item.quantity}x ${(rows[0]?.name as string) ?? item.productId}`,
            );
          }
          const header = await tx.query(
            `INSERT INTO "StockTransfer" AS h (tenant_id, id, ` +
              `"idempotencyKey", "sourceWarehouseId", "destWarehouseId", ` +
              `status, notes, "performedBy", "requestedBy", "orderId") ` +
              `VALUES ($1, gen_random_uuid()::text, $2, $3, $4, 'REQUESTED', ` +
              `$5, $6, $6, $7) RETURNING h.id AS id`,
            [
              tenantId,
              idempotencyKey,
              sourceWarehouseId,
              showroomId,
              dto.notes
                ? `${dto.notes} — ${labels.join(', ')}`
                : `Transfer requested from POS — ${labels.join(', ')}`,
              cashierId,
              dto.orderId || null,
            ],
          );
          const transferId = header[0].id as string;
          for (const item of items) {
            await tx.query(
              `INSERT INTO "StockTransferItem" AS i (tenant_id, id, ` +
                `"transferId", "productId", "variantId", quantity) ` +
                `VALUES ($1, gen_random_uuid()::text, $2, $3, $4, $5) ` +
                `RETURNING i.id AS id`,
              [tenantId, transferId, item.productId, item.variantId ?? null, item.quantity],
            );
            transfers.push({
              id: transferId,
              productId: item.productId,
              variantId: item.variantId,
              quantity: item.quantity,
              sourceWarehouseId,
              status: 'REQUESTED',
            });
          }
        }
        for (const reuse of reused) {
          transfers.push({
            id: reuse.headerId,
            productId: reuse.item.productId,
            variantId: reuse.item.variantId,
            quantity: reuse.item.quantity,
            sourceWarehouseId: reuse.item.sourceWarehouseId,
            status: reuse.status,
          });
        }
        return { transfers, count: transfers.length };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Packet40-D 'pos.customer-lookup-create' (flag OFF,
   * fail-to-Prisma): the two userProfile sites behind POS
   * findCustomerByPhone + quickCreateCustomer, each its own
   * short withTenant tx exactly as Prisma issued them
   * untransacted (lookup, then insert only when absent — the
   * member-exclusion HTTP call stays outside any tx in the
   * service). Explicit tenant_id = $1 (Prisma relied on RLS
   * alone); candidate order pinned id (Prisma unspecified;
   * consumer picks first non-member). Insert mirrors Prisma
   * defaults: emailVerified false, moduleAccess [], status
   * active, betterAuthUserId NULL; unique (tenant,username) /
   * (tenant,email) violations surface as errors on both paths
   * (no catch in service/controller). No secret column read
   * or written; profile carries no password/role.
   */
  async customerCandidatesByPhone(
    tenantId: string,
    phone: string,
  ): Promise<
    Array<{
      id: string;
      firstName: string;
      lastName: string;
      phoneNumber: string;
      betterAuthUserId: string | null;
    }>
  > {
    return this.database.withTenant(
      tenantId,
      async (tx) =>
        tx.query(
          `SELECT id, "firstName", "lastName", "phoneNumber", ` +
            `"betterAuthUserId" FROM "User" ` +
            `WHERE tenant_id = $1 AND "phoneNumber" = $2 ORDER BY id`,
          [tenantId, phone],
        ),
      READ_OPTIONS,
    ) as Promise<
      Array<{
        id: string;
        firstName: string;
        lastName: string;
        phoneNumber: string;
        betterAuthUserId: string | null;
      }>
    >;
  }

  async quickCreateCustomerProfile(
    tenantId: string,
    input: {
      firstName: string;
      username: string;
      email: string;
      phoneNumber: string;
    },
  ): Promise<{
    id: string;
    firstName: string;
    lastName: string;
    phoneNumber: string;
  }> {
    const rows = await this.database.withTenant(
      tenantId,
      async (tx) =>
        tx.query(
          `INSERT INTO "User" (tenant_id, id, "firstName", "lastName", ` +
            `username, email, "phoneNumber", "emailVerified", ` +
            `"moduleAccess", status, "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, '', $4, $5, $6, false, ` +
            `ARRAY[]::text[], 'active'::"UserStatus", ` +
            `${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING id, "firstName", "lastName", "phoneNumber"`,
          [
            tenantId,
            randomUUID(),
            input.firstName,
            input.username,
            input.email,
            input.phoneNumber,
          ],
        ),
      WRITE_OPTIONS,
    );
    return rows[0] as {
      id: string;
      firstName: string;
      lastName: string;
      phoneNumber: string;
    };
  }
}

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

// Packet23-C proposed granular keys (flag OFF until coordinator
// registers them + env companions; ClosureKey cast goes away
// then). No shared registry/env edit in this batch (P6 concurrent).
const POS_SESSION_OPEN_KEY = 'pos.session-open' as ClosureKey;
const POS_SESSION_CLOSE_KEY = 'pos.session-close' as ClosureKey;

function selectPosMoney(
  key: ClosureKey,
  flags: ClosureFlagsService | undefined,
  repository: PosDrizzleRepository | undefined,
): { repository: PosDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(key, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired ` +
        'into PosModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export function selectPosSessionOpen(
  flags: ClosureFlagsService | undefined,
  repository: PosDrizzleRepository | undefined,
) {
  return selectPosMoney(POS_SESSION_OPEN_KEY, flags, repository);
}

export function selectPosSessionClose(
  flags: ClosureFlagsService | undefined,
  repository: PosDrizzleRepository | undefined,
) {
  return selectPosMoney(POS_SESSION_CLOSE_KEY, flags, repository);
}

// Packet34-A proposed key (flag OFF until coordinator registers
// it + env companions; ClosureKey cast goes away then).
// Context-less callers stay Prisma (packet32-E pattern).
export function selectPosTransferRequest(
  flags: ClosureFlagsService | undefined,
  repository: PosDrizzleRepository | undefined,
): { repository: PosDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled('pos.transfer-request' as ClosureKey, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "pos.transfer-request" is enabled but DatabaseService ' +
        'is not wired into PosModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}

// Packet40-D 'pos.customer-lookup-create' selection; context-less
// callers stay Prisma (packet32-E pattern).
export function selectPosCustomerLookupCreate(
  flags: ClosureFlagsService | undefined,
  repository: PosDrizzleRepository | undefined,
): { repository: PosDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled('pos.customer-lookup-create', tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "pos.customer-lookup-create" is enabled but ' +
        'DatabaseService is not wired into PosModule; refusing to ' +
        'silently fall back to Prisma',
    );
  }
  return { repository, tenantId };
}
