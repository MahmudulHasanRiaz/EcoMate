import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type {
  ClosureFlagsService,
  ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { extractScanIdentifier } from '../scanner/scanner-resolver';
import type { DispatchQueryDto } from './dto/dispatch-query.dto';

/**
 * Drizzle read path for dispatch (packet14-E, dual-path flag-off,
 * packing/suppliers pattern). READ-ONLY cluster ONLY — 9 Prisma
 * sites: findAll (count + rows + status facet + courier facet),
 * findOne (1), findFlagged (1), getMetrics (2 groupBy + count).
 * resolveFlagged inherits the flipped findOne read (never atomic
 * with its write).
 *
 * NEW closure 'dispatch.reads': NOT yet registered in
 * closure-flags.registry.ts / env companions — coordinator MUST
 * register it (+ env companions) in the same packet integration
 * (change-completeness rule) before this code ships: unknown keys
 * throw in non-production and fail to Prisma in production, so
 * this path cannot activate unregistered.
 *
 * EXCLUSIONS — stay on Prisma: every write and write-closure read
 * (create/updateStatus/syncStatusFromCourier/assignToOrder/remove/
 * resolveFlagged write, stock deduction, courier credential
 * resolution, settlement), getCancelPreview (triggers courier sync
 * writes + payment/refund money aggregates), dispatch-cancel
 * evaluateOrder/prepare (eligibility feeding irreversible courier
 * cancel), resolveDispatchCourierAmount (collectable money helper).
 * credentialSetId is returned as the plain FK scalar Prisma already
 * returns in these payloads; no credential/secret column is ever
 * selected (CourierCredentials/CourierCredentialSet never joined).
 * courierAmount / order.total are exact Decimal passthrough
 * (::text -> Prisma.Decimal, suppliers precedent) — no money
 * computation on this path.
 *
 * SQL-first: parameterized pure SQL on tx.query, tenant_id = $1
 * explicit on every query/join plus withTenant RLS GUC. Order
 * include is a LEFT JOIN with tenant predicate (unmatched dispatch
 * orderId NULL -> order null, exact Prisma shape). Search mirrors
 * buildWhere OR branches (consignment/tracking/order displayId/
 * guestPhone/customer phone) with ILIKE + escaped % _ \.
 * TIMESTAMP(3) via AT TIME ZONE 'UTC', enums ::text out and
 * ::"Enum" cast in (invalid courier/status fails the request on
 * both paths). Deliberate stabilisations where Prisma left order
 * unspecified: id tiebreaker on createdAt/flaggedAt sorts.
 * Failure contract: errors surface; flag-off is the rollback.
 */

type Row = Record<string, any>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
function codedError(code: string, message: string): Error {
  const e = new Error(message) as Error & { code: string }; e.code = code; return e;
}
/**
 * Packet18-E writes ('dispatch.writes', flag OFF, coordinator
 * registers + env): resolveFlagged only (2 sites: delete /
 * update flaggedAt+notes, pre-check folded in, one tx).
 * PINNED Prisma test-pinned: create (courierAmount collectable
 * money helper + duplicate-flag unique), updateStatus /
 * syncStatusFromCourier (stock decrement, courier external
 * calls, exactly-once claim), assignToOrder/remove (timeline +
 * recognition-date derivation tx helpers), cancel paths
 * (courier external). No secret column selected/written.
 */
export function selectDispatchWrites(
  flags: ClosureFlagsService | undefined,
  repository: DispatchDrizzleRepository | undefined,
): { repository: DispatchDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('dispatch.writes' as ClosureKey, tenantId)) return null;
  if (!repository) throw new Error('Closure "dispatch.writes" is enabled but DatabaseService is not wired into DispatchModule; refusing to silently fall back to Prisma');
  return { repository, tenantId: requireTenantId() };
}

/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
export function escapeDispatchLike(value: string): string {
  return value.replace(/[%_\\]/g, (c) => `\\${c}`);
}

export function selectDispatchReads(
  flags: ClosureFlagsService | undefined,
  repository: DispatchDrizzleRepository | undefined,
): { repository: DispatchDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('dispatch.reads' as ClosureKey, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "dispatch.reads" is enabled but DatabaseService is not wired ' +
        'into DispatchModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

function dateOrNull(v: unknown): Date | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v : new Date(v as string);
}

function decimalOrNull(v: unknown): Prisma.Decimal | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Prisma.Decimal) return v;
  if (typeof v !== 'string') {
    throw new Error(
      `Expected DECIMAL wire value as string, got ${typeof v}; ` +
        'refusing to map money through a non-string value',
    );
  }
  return new Prisma.Decimal(v);
}

/** Dispatch scalars in Prisma model order. */
export const DISPATCH_COLUMNS = [
  'd.tenant_id AS "tenantId"',
  'd.id',
  'd."orderId"',
  'd.courier::text AS courier',
  'd."courierInvoiceRef"',
  'd."consignmentId"',
  'd."trackingCode"',
  'd."trackingUrl"',
  'd.status::text AS status',
  'd."courierStatus"',
  `(d."courierStatusAt" AT TIME ZONE 'UTC') AS "courierStatusAt"`,
  'd."courierAmount"::text AS "courierAmount"',
  'd."courierCancelRef"',
  `(d."courierCancelAt" AT TIME ZONE 'UTC') AS "courierCancelAt"`,
  'd."courierCancelResponse"',
  'd."courierCancelMode"::text AS "courierCancelMode"',
  `(d."panelCancelConfirmedAt" AT TIME ZONE 'UTC') AS "panelCancelConfirmedAt"`,
  'd."panelCancelConfirmedBy"',
  'd."credentialSetId"',
  'd."courierStoreShopId"',
  `(d."lastSyncedAt" AT TIME ZONE 'UTC') AS "lastSyncedAt"`,
  `(d."handedOverAt" AT TIME ZONE 'UTC') AS "handedOverAt"`,
  `(d."pickedUpAt" AT TIME ZONE 'UTC') AS "pickedUpAt"`,
  `(d."deliveredAt" AT TIME ZONE 'UTC') AS "deliveredAt"`,
  'd."productMapping"',
  'd.notes',
  `(d."flaggedAt" AT TIME ZONE 'UTC') AS "flaggedAt"`,
  `(d."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(d."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const ORDER_JOIN =
  `LEFT JOIN "Order" o ON o.id = d."orderId" AND o.tenant_id = $1`;
const ORDER_COLS =
  `o.id AS "order__id", o."displayId" AS "order__displayId", ` +
  `o.total::text AS "order__total", o."guestName" AS "order__guestName", ` +
  `o."guestPhone" AS "order__guestPhone", ` +
  `o."courierStatus" AS "order__courierStatus"`;

export interface DispatchRow {
  tenantId: string; id: string; orderId: string | null;
  courier: string; courierInvoiceRef: string | null;
  consignmentId: string | null; trackingCode: string | null;
  trackingUrl: string | null; status: string;
  courierStatus: string | null; courierStatusAt: Date | null;
  courierAmount: Prisma.Decimal | null;
  courierCancelRef: string | null; courierCancelAt: Date | null;
  courierCancelResponse: unknown; courierCancelMode: string | null;
  panelCancelConfirmedAt: Date | null;
  panelCancelConfirmedBy: string | null;
  credentialSetId: string | null; courierStoreShopId: string | null;
  lastSyncedAt: Date | null; handedOverAt: Date | null;
  pickedUpAt: Date | null; deliveredAt: Date | null;
  productMapping: unknown; notes: string | null;
  flaggedAt: Date | null; createdAt: Date | null; updatedAt: Date | null;
}

/** Map one raw row to the exact Prisma Dispatch scalar shape. */
export function mapDispatchRow(row: Row): DispatchRow {
  return {
    tenantId: row.tenantId,
    id: row.id,
    orderId: row.orderId,
    courier: row.courier,
    courierInvoiceRef: row.courierInvoiceRef,
    consignmentId: row.consignmentId,
    trackingCode: row.trackingCode,
    trackingUrl: row.trackingUrl,
    status: row.status,
    courierStatus: row.courierStatus,
    courierStatusAt: dateOrNull(row.courierStatusAt),
    courierAmount: decimalOrNull(row.courierAmount),
    courierCancelRef: row.courierCancelRef,
    courierCancelAt: dateOrNull(row.courierCancelAt),
    courierCancelResponse: row.courierCancelResponse ?? null,
    courierCancelMode: row.courierCancelMode ?? null,
    panelCancelConfirmedAt: dateOrNull(row.panelCancelConfirmedAt),
    panelCancelConfirmedBy: row.panelCancelConfirmedBy,
    credentialSetId: row.credentialSetId,
    courierStoreShopId: row.courierStoreShopId,
    lastSyncedAt: dateOrNull(row.lastSyncedAt),
    handedOverAt: dateOrNull(row.handedOverAt),
    pickedUpAt: dateOrNull(row.pickedUpAt),
    deliveredAt: dateOrNull(row.deliveredAt),
    productMapping: row.productMapping ?? null,
    notes: row.notes,
    flaggedAt: dateOrNull(row.flaggedAt),
    createdAt: dateOrNull(row.createdAt),
    updatedAt: dateOrNull(row.updatedAt),
  };
}

function mapOrderInclude(row: Row, withId: boolean): Row | null {
  if (row['order__id'] == null && row['order__displayId'] == null) {
    // findFlagged select has no order.id; displayId is NOT NULL on
    // Order, so both null means no joined order row.
    if (!withId && row['order__displayId'] == null) return null;
    if (withId) return null;
  }
  const total = decimalOrNull(row['order__total']);
  if (!withId) {
    return {
      displayId: row['order__displayId'],
      total,
      guestName: row['order__guestName'],
      guestPhone: row['order__guestPhone'],
    };
  }
  return {
    id: row['order__id'],
    displayId: row['order__displayId'],
    total,
    guestName: row['order__guestName'],
    guestPhone: row['order__guestPhone'],
    courierStatus: row['order__courierStatus'],
  };
}

/**
 * SQL mirror of DispatchService.buildWhere. `facet` drops the
 * status/courier filters (facet counts exclude their own filter,
 * exactly as the Prisma path deletes them from facetWhere).
 * Returns condition SQL (without tenant predicate) + params after $1.
 */
export function buildDispatchWhere(
  query: DispatchQueryDto,
  facet: boolean,
): { sql: string; params: unknown[]; needsCustomerJoin: boolean } {
  const params: unknown[] = [];
  const conds: string[] = [];
  const push = (v: unknown) => {
    params.push(v);
    return `$${params.length + 1}`;
  };
  // buildWhere order: orderId set first, unmatched overwrites it.
  if (query.unmatched === 'true') {
    conds.push('d."orderId" IS NULL');
  } else if (query.orderId) {
    conds.push(`d."orderId" = ${push(query.orderId)}`);
  }
  if (!facet && query.courier) {
    conds.push(`d.courier = ${push(query.courier)}::"CourierService"`);
  }
  if (!facet && query.status) {
    conds.push(`d.status = ${push(query.status)}::"DispatchStatus"`);
  }
  let needsCustomerJoin = false;
  if (query.search) {
    const term = extractScanIdentifier(query.search);
    const p = push(`%${escapeDispatchLike(term)}%`);
    needsCustomerJoin = true;
    conds.push(
      `(d."consignmentId" ILIKE ${p} ESCAPE '\\' ` +
        `OR d."trackingCode" ILIKE ${p} ESCAPE '\\' ` +
        `OR o."displayId" ILIKE ${p} ESCAPE '\\' ` +
        `OR o."guestPhone" ILIKE ${p} ESCAPE '\\' ` +
        `OR cp.phone ILIKE ${p} ESCAPE '\\')`,
    );
  }
  if (query.startDate) {
    const d = new Date(query.startDate);
    if (Number.isNaN(d.getTime())) {
      throw new Error(`Invalid startDate: ${query.startDate}`);
    }
    conds.push(
      `d."createdAt" >= (${push(d.toISOString())}::timestamptz AT TIME ZONE 'UTC')`,
    );
  }
  if (query.endDate) {
    const d = new Date(query.endDate);
    if (Number.isNaN(d.getTime())) {
      throw new Error(`Invalid endDate: ${query.endDate}`);
    }
    conds.push(
      `d."createdAt" <= (${push(d.toISOString())}::timestamptz AT TIME ZONE 'UTC')`,
    );
  }
  return {
    sql: conds.length ? ` AND ${conds.join(' AND ')}` : '',
    params,
    needsCustomerJoin,
  };
}

const CUSTOMER_JOIN =
  `LEFT JOIN "CustomerProfile" cp ON cp.id = o."customerId" ` +
  `AND cp.tenant_id = $1`;

export class DispatchDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /** findAll: count + page rows + facets, one read-only tx. */
  async findAll(tenantId: string, query: DispatchQueryDto, page: number, perPage: number) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const where = buildDispatchWhere(query, false);
        const facet = buildDispatchWhere(query, true);
        const joins = (w: typeof where) =>
          `${ORDER_JOIN}${w.needsCustomerJoin ? ` ${CUSTOMER_JOIN}` : ''}`;
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Dispatch" d ${joins(where)} ` +
            `WHERE d.tenant_id = $1${where.sql}`,
          [tenantId, ...where.params],
        );
        const rows = await tx.query(
          `SELECT ${DISPATCH_COLUMNS}, ${ORDER_COLS} FROM "Dispatch" d ` +
            `${joins(where)} WHERE d.tenant_id = $1${where.sql} ` +
            `ORDER BY d."createdAt" DESC, d.id DESC ` +
            `LIMIT $${where.params.length + 2} OFFSET $${where.params.length + 3}`,
          [tenantId, ...where.params, perPage, (page - 1) * perPage],
        );
        const statusGroups = await tx.query(
          `SELECT d.status::text AS status, count(*)::text AS n ` +
            `FROM "Dispatch" d ${joins(facet)} ` +
            `WHERE d.tenant_id = $1${facet.sql} GROUP BY d.status`,
          [tenantId, ...facet.params],
        );
        const courierGroups = await tx.query(
          `SELECT d.courier::text AS courier, count(*)::text AS n ` +
            `FROM "Dispatch" d ${joins(facet)} ` +
            `WHERE d.tenant_id = $1${facet.sql} GROUP BY d.courier`,
          [tenantId, ...facet.params],
        );
        return {
          rows: rows.map((row) => ({
            ...mapDispatchRow(row),
            order: mapOrderInclude(row, true),
          })),
          total: Number(countRows[0]?.total ?? 0),
          facets: {
            status: Object.fromEntries(
              statusGroups.map((g) => [g.status, Number(g.n)]),
            ),
            courier: Object.fromEntries(
              courierGroups.map((g) => [g.courier, Number(g.n)]),
            ),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /** findOne: dispatch + order select, or null (identical 404). */
  async findOne(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${DISPATCH_COLUMNS}, ${ORDER_COLS} FROM "Dispatch" d ` +
            `${ORDER_JOIN} WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (!rows[0]) return null;
        return {
          ...mapDispatchRow(rows[0]),
          order: mapOrderInclude(rows[0], true),
        };
      },
      READ_OPTIONS,
    );
  }

  /** findFlagged: flaggedAt NOT NULL, flaggedAt desc, order select
   *  without id/courierStatus (exact Prisma select). */
  async findFlagged(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${DISPATCH_COLUMNS}, ` +
            `o."displayId" AS "order__displayId", ` +
            `o.total::text AS "order__total", ` +
            `o."guestName" AS "order__guestName", ` +
            `o."guestPhone" AS "order__guestPhone" ` +
            `FROM "Dispatch" d ${ORDER_JOIN} ` +
            `WHERE d.tenant_id = $1 AND d."flaggedAt" IS NOT NULL ` +
            `ORDER BY d."flaggedAt" DESC, d.id DESC`,
          [tenantId],
        );
        return rows.map((row) => ({
          ...mapDispatchRow(row),
          order: mapOrderInclude(row, false),
        }));
      },
      READ_OPTIONS,
    );
  }

  /** getMetrics: byCourier/byStatus groupBy + count, same where. */
  async getMetrics(tenantId: string, query: DispatchQueryDto) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const where = buildDispatchWhere(query, false);
        const joins = `${ORDER_JOIN}${where.needsCustomerJoin ? ` ${CUSTOMER_JOIN}` : ''}`;
        const byCourier = await tx.query(
          `SELECT d.courier::text AS courier, count(*)::text AS n ` +
            `FROM "Dispatch" d ${joins} ` +
            `WHERE d.tenant_id = $1${where.sql} GROUP BY d.courier`,
          [tenantId, ...where.params],
        );
        const byStatus = await tx.query(
          `SELECT d.status::text AS status, count(*)::text AS n ` +
            `FROM "Dispatch" d ${joins} ` +
            `WHERE d.tenant_id = $1${where.sql} GROUP BY d.status`,
          [tenantId, ...where.params],
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "Dispatch" d ${joins} ` +
            `WHERE d.tenant_id = $1${where.sql}`,
          [tenantId, ...where.params],
        );
        return {
          total: Number(countRows[0]?.total ?? 0),
          byCourier: byCourier.map((g) => ({
            courier: g.courier as string,
            count: Number(g.n),
          })),
          byStatus: byStatus.map((g) => ({
            status: g.status as string,
            count: Number(g.n),
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  async resolveFlagged(tenantId: string, id: string, action: 'accept' | 'accessories' | 'cancel'): Promise<Row | { message: string }> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT d.notes, (d."flaggedAt" AT TIME ZONE 'UTC') AS "flaggedAt" FROM "Dispatch" d ` +
          `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (!rows.length) throw new NotFoundException('Dispatch not found');
      if (!rows[0].flaggedAt) throw new BadRequestException('Dispatch is not flagged');
      if (action === 'cancel') {
        const del = await tx.query(
          `DELETE FROM "Dispatch" AS d WHERE d.tenant_id = $1 AND d.id = $2 RETURNING d.id`,
          [tenantId, id],
        );
        if (!del.length) throw codedError('P2025', 'Record to delete not found (Dispatch)');
        return { message: 'Duplicate dispatch cancelled' };
      }
      const notes = rows[0].notes as string | null;
      const tag = `[${action === 'accessories' ? 'Accessories' : 'Accepted'}]`;
      const out = await tx.query(
        `UPDATE "Dispatch" AS d SET "flaggedAt" = NULL, notes = $3, "updatedAt" = ${NOW_UTC} ` +
          `WHERE d.tenant_id = $1 AND d.id = $2 RETURNING ${DISPATCH_COLUMNS}`,
        [tenantId, id, notes ? `${notes}\n${tag}` : tag],
      );
      if (!out.length) throw codedError('P2025', 'Record to update not found (Dispatch)');
      return mapDispatchRow(out[0]) as unknown as Row;
    }, WRITE_OPTIONS);
  }
}
