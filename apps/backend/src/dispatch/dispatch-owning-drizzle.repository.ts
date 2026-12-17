import {
  BadRequestException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  deriveRecognition,
  recognitionPatchFromTimeline,
} from '../orders/recognition-dates';
import { transitionActorTypeFor } from '../orders/order-status-transition.writer';
import { restoreForOrderInTx } from '../stock/cancel-return-stock-drizzle.repository';
import { isInventoryManagementEnabledInTx } from '../stock/stock-read-drizzle';
import {
  fulfillAllocatedInTx,
  operateManagedInTx,
  operatePhysicalInTx,
  type StockTx,
} from '../stock/stock-write-drizzle.repository';
import { DISPATCH_COLUMNS, mapDispatchRow } from './dispatch-drizzle.repository';
import { impliesPickup } from './dispatch-timestamps';
import type { CreateDispatchDto } from './dto/create-dispatch.dto';

/**
 * Packet30-B — dispatch OWNING closures, dual-path flag OFF,
 * fail-to-Prisma. Two granular keys (never coarse
 * 'dispatch.writes'; registry/env/compose/portainer companions
 * land in coordinator integration, defaults off — unknown keys
 * fail to Prisma until registered):
 *  - 'dispatch.create': DispatchService.create whole sequence
 *    (duplicate-consignment check, exact collectable, dispatch
 *    insert / duplicate-flag insert + CourierDispatchLog,
 *    order consignment link, manual shipping-cost capture) in
 *    ONE withTenant money tx. Prisma ran these as separate
 *    autocommitted statements; flag-ON they commit or roll
 *    back together (hardening, asserted in golden).
 *  - 'dispatch.update-status': DispatchService.updateStatus
 *    whole sequence (transition validation, conditional status
 *    claim + event stamps, HANDED_OVER strict / IN_TRANSIT
 *    recheck stock deduction, order-status sync incl. Cancelled
 *    restore leaf + Return-Pending hold leaf, DELIVERED/
 *    RETURNED recognition refresh) in ONE withTenant money
 *    tx. Prisma split this across three transactions
 *    (claim+deduct, sync, recognition); flag-ON is atomic.
 *    Post-commit intents stay post-commit exactly as Prisma:
 *    lifecycle event, referral conversion, analytics/cache
 *    invalidation (service executes them after commit; they
 *    were never inside a Prisma tx either).
 *
 * Stock legs compose EXISTING exported in-tx leaves only
 * (operateManagedInTx 'deduct' = StockService.deduct twin,
 * fulfillAllocatedInTx = fulfillPhysicalReservation twin,
 * restoreForOrderInTx packet28-A, operateManaged/Physical
 * 'reserve' for the RETURN_HOLD re-reserve) — the
 * order-stock-deduct / holdReservation orchestration
 * (router decision, cycle/item/combo reads, strict errors,
 * cost-snapshot capture) is mirrored here because its owning
 * closure is this one; no stock module file is edited.
 *
 * Exactly-once: create takes a tx advisory lock on
 * (tenant, courier, consignmentId) so parallel creates
 * serialise — the loser re-reads the winner and takes the
 * duplicate-flag branch, whose insert then hits the real
 * UNIQUE (tenant_id, courier, consignmentId) exactly as the
 * Prisma duplicate branch does today (23505 surfaces, whole
 * tx rolls back: no log/link/shipping-cost side effects).
 * updateStatus claims by conditional UPDATE (status =
 * pre-read status) — one winner; the loser returns the
 * current row unclaimed, byte-identical to Prisma. The order
 * row is locked FOR UPDATE for the sync (Prisma read it
 * unlocked and overwrote timeline — hardening).
 *
 * Money exact (DEC-13): collectable computed in SQL numeric
 * (total / PAID payments / partialAmount, GREATEST 0) instead
 * of the float getCollectableAmount helper — same branches,
 * no Number() arithmetic; shippingCost DTO number bound via
 * String(n)::numeric with non-finite rejection; costSnapshot
 * = exact SUM(unitCost*qty)/SUM(qty) numeric. courierAmount /
 * order.total pass through ::text -> Prisma.Decimal.
 * No courier credential/secret column is ever selected.
 *
 * SQL-first: parameterized pure SQL on tx.query, tenant_id =
 * $1 on every statement/join + withTenant tx-local GUC/RLS.
 * TIMESTAMP(3) via timestamptz AT TIME ZONE 'UTC' app-clock
 * binds; "updatedAt" bumps to DB clock (@updatedAt twin).
 * Errors surface; no silent Prisma fallback.
 */

const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
const logger = new Logger('DispatchOwningDrizzleRepository');

type Row = Record<string, any>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

function codedError(code: string, message: string): Error {
  const e = new Error(message) as Error & { code: string };
  e.code = code;
  return e;
}

function selectOwning(
  key: 'dispatch.create' | 'dispatch.update-status',
  flags: ClosureFlagsService | undefined,
  repository: DispatchOwningDrizzleRepository | undefined,
): { repository: DispatchOwningDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(key as ClosureKey, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired ` +
        'into DispatchModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export function selectDispatchCreate(
  flags: ClosureFlagsService | undefined,
  repository: DispatchOwningDrizzleRepository | undefined,
) {
  return selectOwning('dispatch.create', flags, repository);
}

export function selectDispatchUpdateStatus(
  flags: ClosureFlagsService | undefined,
  repository: DispatchOwningDrizzleRepository | undefined,
) {
  return selectOwning('dispatch.update-status', flags, repository);
}

const ORDER_COLS_CREATE =
  `o.id AS "order__id", o."displayId" AS "order__displayId", ` +
  `o.total::text AS "order__total", o."guestName" AS "order__guestName", ` +
  `o."guestPhone" AS "order__guestPhone"`;

function mapCreatedRow(row: Row): Row {
  return {
    ...mapDispatchRow(row),
    order:
      row['order__id'] == null
        ? null
        : {
            id: row['order__id'],
            displayId: row['order__displayId'],
            total:
              row['order__total'] == null
                ? null
                : new Prisma.Decimal(row['order__total'] as string),
            guestName: row['order__guestName'],
            guestPhone: row['order__guestPhone'],
          },
  };
}

export interface DispatchSyncIntent {
  orderId: string;
  fromStatus: string;
  targetName: string;
}

export interface DispatchUpdateStatusResult {
  claimed: boolean;
  dispatch: Row | null;
  sync: DispatchSyncIntent | null;
}

// Mirror of DispatchService.syncOrderStatus map (manual sync
// advances orders exactly like a missed courier webhook).
const SYNC_DISPATCH_TO_ORDER: Record<string, string> = {
  HANDED_OVER: 'Shipping',
  PICKED_UP: 'Shipping',
  IN_TRANSIT: 'Shipping',
  HOLD: 'Shipping',
  ASSIGNED_TO_RIDER: 'Shipping',
  ASSIGNED_TO_HUB: 'Shipping',
  DELIVERED: 'Delivered',
  PARTIAL: 'Partial',
  RETURN_PENDING: 'Return Pending',
  RETURNED: 'Return Pending',
  CANCELLED: 'Cancelled',
};
const ORDER_FLOW = [
  'Pending', 'Payment Pending', 'Payment Verifying', 'Hold',
  'Confirmed', 'Packed', 'Packing Hold', 'Shipping', 'Delivered',
  'Partial', 'Return Pending', 'Returned', 'Damaged', 'Cancelled',
];
const AUTOMATED_ACTOR_IDS = new Set([
  'system', 'webhook', 'courier_webhook', 'reconcile',
]);
const isAutomatedActorId = (actor?: string | null): boolean =>
  !actor || AUTOMATED_ACTOR_IDS.has(actor);

/** StockRouterService.resolve(mode, 'deduct', im) pure mirror. */
function deductDecision(
  mode: string | null | undefined,
  imEnabled: boolean,
): { ms: boolean; pi: boolean } {
  if (!mode || mode === 'ALWAYS_IN_STOCK' || mode === 'ALWAYS_OUT_OF_STOCK') {
    return { ms: false, pi: false };
  }
  if (!imEnabled) {
    return mode === 'INVENTORY_CONTROLLED'
      ? { ms: false, pi: false }
      : { ms: true, pi: false };
  }
  if (mode === 'INVENTORY_CONTROLLED') return { ms: false, pi: true };
  if (mode === 'MANAGED_STOCK') return { ms: true, pi: true };
  return { ms: true, pi: false };
}

export class DispatchOwningDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /**
   * create twin. `dto` is already identifier-normalised by the
   * service (shared pre-tx logic); `hasCourierManager` mirrors
   * resolveDispatchCourierAmount returning undefined when the
   * helper is unwired (courierAmount stays NULL, never 0).
   */
  async createDispatch(
    tenantId: string,
    dto: CreateDispatchDto,
    hasCourierManager: boolean,
  ): Promise<Row> {
    if (
      dto.shippingCost !== undefined &&
      dto.shippingCost !== null &&
      !Number.isFinite(dto.shippingCost)
    ) {
      throw new BadRequestException('shippingCost must be a finite number');
    }
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        let existing: Row | undefined;
        if (dto.consignmentId) {
          await tx.query(
            `SELECT pg_advisory_xact_lock(hashtextextended($2, 0)) AS locked WHERE $1::uuid IS NOT NULL`,
            [
              tenantId,
              `dispatch-create:${tenantId}:${dto.courier}:${dto.consignmentId}`,
            ],
          );
          const rows = await tx.query(
            `SELECT d.id, d."consignmentId", d.status::text AS status ` +
              `FROM "Dispatch" d WHERE d.tenant_id = $1 ` +
              `AND d.courier = $2::"CourierService" AND d."consignmentId" = $3 ` +
              `ORDER BY d."createdAt" ASC, d.id ASC LIMIT 1`,
            [tenantId, dto.courier, dto.consignmentId],
          );
          existing = rows[0];
        }
        const duplicate = Boolean(existing && existing.status !== 'CANCELLED');

        // Exact collectable (getCollectableAmount branches, SQL
        // numeric). Missing order -> no row -> NULL (omit),
        // exactly like the helper returning undefined; the
        // order-existence check below then fails the insert
        // leg like the Prisma FK (P2003-shaped).
        let courierAmount: string | null = null;
        if (hasCourierManager) {
          const rows = await tx.query(
            `SELECT (CASE
               WHEN o."paymentStatus"::text = 'PAID'
                 OR o."paymentOptionType"::text = 'FULL_PAYMENT'
                 THEN 0::numeric
               WHEN paid.sum > 0 THEN GREATEST(0::numeric, o.total - paid.sum)
               WHEN o."paymentOptionType"::text = 'PARTIAL_PAYMENT'
                 AND o."partialAmount" IS NOT NULL
                 AND o."partialAmount" <> 0
                 THEN GREATEST(0::numeric, o.total - o."partialAmount")
               ELSE o.total END)::text AS amount
             FROM "Order" o
             LEFT JOIN LATERAL (
               SELECT COALESCE(SUM(p.amount), 0)::numeric AS sum
               FROM "Payment" p
               WHERE p.tenant_id = $1 AND p."orderId" = o.id
                 AND p.status::text = 'PAID'
             ) paid ON true
             WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
            [tenantId, dto.orderId],
          );
          courierAmount = (rows[0]?.amount as string | undefined) ?? null;
        }

        const orderRows = await tx.query(
          `SELECT o.id FROM "Order" o WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
          [tenantId, dto.orderId],
        );
        if (!orderRows.length) {
          throw codedError(
            'P2003',
            'Foreign key constraint violated (Dispatch_orderId_fkey)',
          );
        }

        const id = randomUUID();
        const nowIso = new Date().toISOString();
        await tx.query(
          `INSERT INTO "Dispatch"
             (tenant_id, id, "orderId", courier, "consignmentId",
              "trackingCode", "productMapping", notes, "flaggedAt",
              "courierAmount", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4::"CourierService", $5, $6,
                   $7::jsonb, $8,
                   ${duplicate ? `($9::timestamptz AT TIME ZONE 'UTC')` : 'NULL'},
                   ${courierAmount !== null ? `$${duplicate ? 10 : 9}::numeric` : 'NULL'},
                   ($${(duplicate ? 10 : 9) + (courierAmount !== null ? 1 : 0)}::timestamptz AT TIME ZONE 'UTC'),
                   ($${(duplicate ? 10 : 9) + (courierAmount !== null ? 1 : 0)}::timestamptz AT TIME ZONE 'UTC'))`,
          [
            tenantId,
            id,
            dto.orderId,
            dto.courier,
            dto.consignmentId ?? null,
            dto.trackingCode ?? null,
            JSON.stringify(dto.productMapping || []),
            dto.notes ?? null,
            ...(duplicate ? [nowIso] : []),
            ...(courierAmount !== null ? [courierAmount] : []),
            nowIso,
          ],
        );

        if (duplicate && existing) {
          await tx.query(
            `INSERT INTO "CourierDispatchLog"
               (tenant_id, id, "orderId", courier, status, message,
                "consignmentId", "requestPayload", "createdAt")
             VALUES ($1, $2, $3, $4, 'DUPLICATION_FLAGGED', $5, $6,
                     $7::jsonb, ($8::timestamptz AT TIME ZONE 'UTC'))`,
            [
              tenantId,
              randomUUID(),
              dto.orderId,
              dto.courier,
              `Duplicate dispatch flagged. Existing: ${existing.id} (${existing.consignmentId}), New: ${id} (${dto.consignmentId}). Previous status: ${existing.status}`,
              dto.consignmentId,
              JSON.stringify(dto),
              nowIso,
            ],
          );
        }

        await this.linkOrderToConsignment(tx, tenantId, dto);
        await this.maybeRecordShippingCost(tx, tenantId, dto);

        if (duplicate) {
          return {
            duplicate: true,
            id,
            message: 'Duplicate dispatch flagged for review',
            flagged: true,
          };
        }
        const rows = await tx.query(
          `SELECT ${DISPATCH_COLUMNS}, ${ORDER_COLS_CREATE} ` +
            `FROM "Dispatch" d LEFT JOIN "Order" o ` +
            `ON o.id = d."orderId" AND o.tenant_id = $1 ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return mapCreatedRow(rows[0]);
      },
      MONEY_OPTIONS,
    );
  }

  /** linkOrderToConsignment twin (conditional updates verbatim). */
  private async linkOrderToConsignment(
    tx: Tx,
    tenantId: string,
    dto: CreateDispatchDto,
  ): Promise<void> {
    if (!dto.consignmentId) {
      await tx.query(
        `UPDATE "Order" AS o SET "courierService" = $3::"CourierService",
                "updatedAt" = ${NOW_UTC}
         WHERE o.tenant_id = $1 AND o.id = $2
           AND o."courierConsignmentId" IS NULL
           AND o."courierService" IS NULL
         RETURNING o.id AS id`,
        [tenantId, dto.orderId, dto.courier],
      );
      return;
    }
    // courierTrackingCode: Prisma `dto.trackingCode || undefined`
    // leaves the column untouched when falsy.
    const params: unknown[] = [
      tenantId, dto.orderId, dto.courier, dto.consignmentId,
    ];
    let trackingSet = '';
    if (dto.trackingCode) {
      params.push(dto.trackingCode);
      trackingSet = `, "courierTrackingCode" = $${params.length}`;
    }
    await tx.query(
      `UPDATE "Order" AS o
       SET "courierService" = $3::"CourierService",
           "courierConsignmentId" = $4${trackingSet},
           "updatedAt" = ${NOW_UTC}
       WHERE o.tenant_id = $1 AND o.id = $2
         AND (o."courierConsignmentId" IS NULL
              OR o."courierConsignmentId" = $4)
       RETURNING o.id AS id`,
      params,
    );
  }

  /** maybeRecordShippingCost twin (one conditional update). */
  private async maybeRecordShippingCost(
    tx: Tx,
    tenantId: string,
    dto: CreateDispatchDto,
  ): Promise<void> {
    if (dto.shippingCost === undefined || dto.shippingCost === null) return;
    await tx.query(
      `UPDATE "Order" AS o
       SET "shippingCost" = $3::numeric,
           "shippingCostSource" = 'manual',
           "updatedAt" = ${NOW_UTC}
       WHERE o.tenant_id = $1 AND o.id = $2
         AND (o."shippingCost" IS NULL
              OR o."shippingCostSource" = 'courier_default')
       RETURNING o.id AS id`,
      [tenantId, dto.orderId, String(dto.shippingCost)],
    );
  }

  /**
   * updateStatus twin. `transitions` is the service's
   * DISPATCH_TRANSITIONS map (single source, passed in).
   * Returns the dispatch row plus the post-commit sync intent
   * (lifecycle/referral) for the service to execute after
   * commit, exactly where Prisma executed them.
   */
  async updateDispatchStatus(
    tenantId: string,
    id: string,
    status: string,
    performedBy: string | undefined,
    transitions: Record<string, string[]>,
  ): Promise<DispatchUpdateStatusResult> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const cur = await tx.query(
          `SELECT d.status::text AS status, d."orderId", ` +
            `d.courier::text AS courier, ` +
            `(d."pickedUpAt" AT TIME ZONE 'UTC') AS "pickedUpAt", ` +
            `(d."deliveredAt" AT TIME ZONE 'UTC') AS "deliveredAt" ` +
            `FROM "Dispatch" d WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (!cur.length) throw new NotFoundException('Dispatch not found');
        const current = cur[0];
        if (!current.orderId) {
          throw new BadRequestException(
            'This dispatch is not assigned to an order yet — assign it before changing its status.',
          );
        }
        const allowed = transitions[current.status as string] || [];
        if (!allowed.includes(status)) {
          throw new BadRequestException(
            `Cannot transition from "${current.status}" to "${status}". Allowed: ${allowed.join(', ') || 'none'}`,
          );
        }

        // Event stamps (first-write-wins, RETURNED retracts) —
        // same derivation as the Prisma path, app-clock binds.
        const nowIso = new Date().toISOString();
        const params: unknown[] = [tenantId, id, current.status, status];
        const sets: string[] = [`status = $4::"DispatchStatus"`];
        const stamp = (col: string) => {
          params.push(nowIso);
          sets.push(
            `"${col}" = ($${params.length}::timestamptz AT TIME ZONE 'UTC')`,
          );
        };
        if (status === 'HANDED_OVER') stamp('handedOverAt');
        if (status === 'DELIVERED' && !current.deliveredAt) {
          stamp('deliveredAt');
        }
        if (status === 'RETURNED') sets.push(`"deliveredAt" = NULL`);
        if (impliesPickup(status) && !current.pickedUpAt) {
          stamp('pickedUpAt');
        }
        const claimed = await tx.query(
          `UPDATE "Dispatch" AS d SET ${sets.join(', ')}, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE d.tenant_id = $1 AND d.id = $2 ` +
            `AND d.status = $3::"DispatchStatus" ` +
            `RETURNING ${DISPATCH_COLUMNS}`,
          params,
        );
        if (!claimed.length) {
          // Lost the claim race: return current row unclaimed
          // (Prisma findOne shape incl. order + panel flag is
          // added by the service, same as its findOne).
          const rows = await tx.query(
            `SELECT ${DISPATCH_COLUMNS}, ${ORDER_COLS_CREATE}, ` +
              `o."courierStatus" AS "order__courierStatus" ` +
              `FROM "Dispatch" d LEFT JOIN "Order" o ` +
              `ON o.id = d."orderId" AND o.tenant_id = $1 ` +
              `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
            [tenantId, id],
          );
          if (!rows.length) throw new NotFoundException('Dispatch not found');
          const dispatch = mapCreatedRow(rows[0]);
          (dispatch.order as Row).courierStatus =
            rows[0]['order__courierStatus'];
          return { claimed: false, dispatch, sync: null };
        }
        const dispatch = mapDispatchRow(claimed[0]) as unknown as Row;
        const orderId = dispatch.orderId as string;

        if (status === 'HANDED_OVER') {
          await this.deductForOrderInTx(tx, tenantId, {
            orderId,
            reference: `Dispatch DEDUCT: ${dispatch.consignmentId}`,
            performedBy,
            strict: true,
          });
        } else if (status === 'IN_TRANSIT') {
          await this.deductForOrderInTx(tx, tenantId, {
            orderId,
            reference: `In Transit DEDUCT RECHECK: ${dispatch.consignmentId}`,
            performedBy,
            strict: false,
          });
        }

        const sync = await this.syncOrderStatusInTx(
          tx, tenantId, orderId, status, performedBy,
        );
        if (status === 'DELIVERED' || status === 'RETURNED') {
          await this.refreshRecognitionInTx(tx, tenantId, orderId);
        }
        return { claimed: true, dispatch, sync };
      },
      MONEY_OPTIONS,
    );
  }

  /**
   * OrderStockDeductService.deductForOrder mirror (owning
   * closure leg): router decision per line, managed deduct
   * via operateManagedInTx, physical fulfill via
   * fulfillAllocatedInTx, strict Bangla errors verbatim,
   * standalone cost-snapshot capture exact-numeric.
   */
  private async deductForOrderInTx(
    tx: Tx,
    tenantId: string,
    params: {
      orderId: string;
      reference: string;
      performedBy?: string;
      strict: boolean;
    },
  ): Promise<void> {
    const imEnabled = await isInventoryManagementEnabledInTx(tx as never, tenantId);
    const cycleRows = await tx.query(
      `SELECT c.id FROM "OrderStockCycle" c WHERE c.tenant_id = $1 ` +
        `AND c."orderId" = $2 AND c.status = 'ACTIVE' ` +
        `ORDER BY c."createdAt" ASC, c.id ASC LIMIT 1`,
      [tenantId, params.orderId],
    );
    const cycleId = (cycleRows[0]?.id as string | undefined) ?? null;
    const items = await tx.query(
      `SELECT oi.id, oi."orderId", oi."productId", oi."variantId", ` +
        `oi."comboId", oi.quantity, oi."isManual", ` +
        `oi."managedStockDeducted", ` +
        `p."availabilityMode"::text AS "availabilityMode", p.name ` +
        `FROM "OrderItem" oi LEFT JOIN "Product" p ` +
        `ON p.id = oi."productId" AND p.tenant_id = $1 ` +
        `WHERE oi.tenant_id = $1 AND oi."orderId" = $2 ` +
        `ORDER BY oi."createdAt" ASC, oi.id ASC`,
      [tenantId, params.orderId],
    );
    for (const oi of items) {
      if (oi.isManual || (!oi.productId && !oi.comboId)) continue;
      if (oi.comboId) {
        await this.deductComboItemInTx(tx, tenantId, oi, cycleId, imEnabled, params);
      } else {
        await this.deductStandaloneItemInTx(tx, tenantId, oi, cycleId, imEnabled, params);
      }
    }
  }

  private async deductManagedInTx(
    tx: Tx,
    tenantId: string,
    productId: string,
    variantId: string | null,
    quantity: number,
    reference: string,
    performedBy: string | undefined,
    skipCostingLotDeduct: boolean,
  ): Promise<void> {
    await operateManagedInTx(tx as StockTx, tenantId, 'deduct', {
      ...(variantId ? { variantId } : { productId }),
      quantity,
      reference,
      performedBy: performedBy || 'system',
      skipCostingLotDeduct,
    });
  }

  private async deductComboItemInTx(
    tx: Tx,
    tenantId: string,
    oi: Row,
    cycleId: string | null,
    imEnabled: boolean,
    params: { reference: string; performedBy?: string; strict: boolean },
  ): Promise<void> {
    const snapshots = await tx.query(
      `SELECT s.id, s."productId", s."variantId", s."totalQuantity", ` +
        `s."managedStockDeducted", ` +
        `p."availabilityMode"::text AS "availabilityMode", p.name ` +
        `FROM "OrderItemComboComponent" s LEFT JOIN "Product" p ` +
        `ON p.id = s."productId" AND p.tenant_id = $1 ` +
        `WHERE s.tenant_id = $1 AND s."orderItemId" = $2 ` +
        `ORDER BY s."createdAt" ASC, s.id ASC`,
      [tenantId, oi.id],
    );
    for (const snap of snapshots) {
      const decision = deductDecision(snap.availabilityMode, imEnabled);
      if (decision.ms && !snap.managedStockDeducted) {
        await this.deductManagedInTx(
          tx, tenantId, snap.productId, snap.variantId ?? null,
          Number(snap.totalQuantity), params.reference,
          params.performedBy, decision.pi,
        );
        await tx.query(
          `UPDATE "OrderItemComboComponent" AS s ` +
            `SET "managedStockDeducted" = true, "updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING s.id AS id`,
          [tenantId, snap.id],
        );
      }
      if (decision.pi && cycleId) {
        const res = await tx.query(
          `SELECT r.id, r.status FROM "ComboComponentPhysicalReservation" r ` +
            `WHERE r.tenant_id = $1 AND r."componentId" = $2 ` +
            `AND r."cycleId" = $3 LIMIT 1`,
          [tenantId, snap.id, cycleId],
        );
        const reservation = res[0];
        if (reservation?.status === 'CONSUMED') continue;
        if (reservation?.status === 'ACTIVE') {
          await fulfillAllocatedInTx(tx as StockTx, tenantId, {
            cycleId,
            comboComponentId: snap.id as string,
            quantity: Number(snap.totalQuantity),
            reference: params.reference,
            performedBy: params.performedBy || 'system',
          });
        } else if (!reservation) {
          if (params.strict) {
            const hasPhysical = await tx.query(
              `SELECT pi.id FROM "PhysicalInventory" pi ` +
                `WHERE pi.tenant_id = $1 AND pi."productId" = $2 ` +
                `AND pi."variantId" IS NOT DISTINCT FROM $3 LIMIT 1`,
              [tenantId, snap.productId, snap.variantId ?? null],
            );
            if (!hasPhysical.length) {
              throw new BadRequestException(
                `"${snap.name}" এর Physical Inventory-তে কোনো Stock রেকর্ড নেই।`,
              );
            }
            throw new BadRequestException(
              `"${snap.name}" এর Combo Component Physical Reservation পাওয়া যায়নি — Delivery Deduction ঠিক করা যাবে না।`,
            );
          }
          logger.warn(
            `Strict-flag off: combo component ${snap.id} has no ACTIVE physical reservation; skipped physical fulfill.`,
          );
        } else {
          logger.warn(
            `Combo component ${snap.id} physical reservation has status "${reservation.status}"; skipped physical fulfill (matches prior behavior).`,
          );
        }
      }
    }
  }

  private async deductStandaloneItemInTx(
    tx: Tx,
    tenantId: string,
    oi: Row,
    cycleId: string | null,
    imEnabled: boolean,
    params: { reference: string; performedBy?: string; strict: boolean },
  ): Promise<void> {
    if (!oi.productId || oi.availabilityMode === null) return;
    const decision = deductDecision(oi.availabilityMode, imEnabled);
    if (decision.ms && !oi.managedStockDeducted) {
      await this.deductManagedInTx(
        tx, tenantId, oi.productId, oi.variantId ?? null,
        Number(oi.quantity), params.reference,
        params.performedBy, decision.pi,
      );
      await tx.query(
        `UPDATE "OrderItem" AS oi SET "managedStockDeducted" = true ` +
          `WHERE oi.tenant_id = $1 AND oi.id = $2 RETURNING oi.id AS id`,
        [tenantId, oi.id],
      );
    }
    if (decision.pi && cycleId) {
      const res = await tx.query(
        `SELECT r.id, r.status FROM "PhysicalReservation" r ` +
          `WHERE r.tenant_id = $1 AND r."orderItemId" = $2 ` +
          `AND r."cycleId" = $3 LIMIT 1`,
        [tenantId, oi.id, cycleId],
      );
      const reservation = res[0];
      if (reservation?.status === 'CONSUMED') return;
      if (reservation?.status === 'ACTIVE') {
        await fulfillAllocatedInTx(tx as StockTx, tenantId, {
          cycleId,
          orderItemId: oi.id as string,
          quantity: Number(oi.quantity),
          reference: params.reference,
          performedBy: params.performedBy || 'system',
        });
        // Exact cost snapshot: SUM(unitCost*qty)/SUM(qty) in
        // numeric (Prisma float reduce pinned divergence).
        await tx.query(
          `UPDATE "OrderItem" AS oi
           SET "costSnapshot" = agg.avg, "costType" = 'actual'
           FROM (
             SELECT (SUM(c."unitCost" * c.quantity)
                     / NULLIF(SUM(c.quantity), 0)) AS avg,
                    COUNT(*) AS n
             FROM "CostingLotConsumption" c
             WHERE c.tenant_id = $1 AND c.type::text = 'FULFILLMENT'
               AND c."referenceType" = 'ORDER_ITEM'
               AND c."referenceId" = $2 AND c."cycleId" = $3
           ) agg
           WHERE oi.tenant_id = $1 AND oi.id = $2 AND agg.n > 0
           RETURNING oi.id AS id`,
          [tenantId, oi.id, cycleId],
        );
      } else if (params.strict) {
        const hasPhysical = await tx.query(
          `SELECT pi.id FROM "PhysicalInventory" pi ` +
            `WHERE pi.tenant_id = $1 AND pi."productId" = $2 ` +
            `AND pi."variantId" IS NOT DISTINCT FROM $3 LIMIT 1`,
          [tenantId, oi.productId, oi.variantId ?? null],
        );
        if (!hasPhysical.length) {
          throw new BadRequestException(
            `"${oi.name}" এর Physical Inventory-তে কোনো Stock রেকর্ড নেই। ` +
              `Inventory Management চালু থাকলে Physical Stock ছাড়া Deduction করা যাবে না।`,
          );
        }
        throw new BadRequestException(
          `"${oi.name}" এর Physical Reservation পাওয়া যায়নি — Delivery Deduction ঠিক করা যাবে না।`,
        );
      } else {
        logger.warn(
          `Strict-flag off: orderItem ${oi.id} has no ACTIVE physical reservation; skipped physical fulfill.`,
        );
      }
    }
  }

  /**
   * syncOrderStatus twin (in-tx). Returns the post-commit
   * intent when the order actually advanced, else null —
   * every Prisma guard (trashed, flow index, Partial
   * automation lock, open-Return Delivered block, missing
   * target status) reproduced on the locked order row.
   */
  private async syncOrderStatusInTx(
    tx: Tx,
    tenantId: string,
    orderId: string,
    dispatchStatus: string,
    performedBy?: string,
  ): Promise<DispatchSyncIntent | null> {
    const targetName = SYNC_DISPATCH_TO_ORDER[dispatchStatus];
    if (!targetName) return null;
    const rows = await tx.query(
      `SELECT o.id, o."statusId", o.timeline, ` +
        `(o."trashedAt" AT TIME ZONE 'UTC') AS "trashedAt", ` +
        `os.name AS "statusName" FROM "Order" o ` +
        `LEFT JOIN "OrderStatus" os ON os.id = o."statusId" ` +
        `AND os.tenant_id = $1 ` +
        `WHERE o.tenant_id = $1 AND o.id = $2 FOR UPDATE OF o`,
      [tenantId, orderId],
    );
    const order = rows[0];
    if (!order || order.trashedAt) return null;
    const fromStatus = order.statusName as string | null;
    const curIdx = ORDER_FLOW.indexOf(fromStatus ?? '');
    const tgtIdx = ORDER_FLOW.indexOf(targetName);
    if (curIdx < 0 || tgtIdx < 0 || curIdx >= tgtIdx) return null;
    if (fromStatus === 'Partial' && isAutomatedActorId(performedBy)) {
      return null;
    }
    if (targetName === 'Delivered' && isAutomatedActorId(performedBy)) {
      const open = await tx.query(
        `SELECT r.id FROM "Return" r WHERE r.tenant_id = $1 ` +
          `AND r."orderId" = $2 AND r.status::text <> 'CLOSED' LIMIT 1`,
        [tenantId, orderId],
      );
      if (open.length) return null;
    }
    const targetRows = await tx.query(
      `SELECT os.id FROM "OrderStatus" os WHERE os.tenant_id = $1 ` +
        `AND os.name = $2 ORDER BY os."createdAt" ASC, os.id ASC LIMIT 1`,
      [tenantId, targetName],
    );
    if (!targetRows.length) return null;
    const targetStatusId = targetRows[0].id as string;
    const timeline = [
      ...((order.timeline as unknown[]) || []),
      {
        status: targetName,
        oldStatus: fromStatus,
        timestamp: new Date().toISOString(),
        note: `Sync from dispatch (${dispatchStatus})`,
        performedBy: 'system',
      },
    ];
    await tx.query(
      `SELECT set_config('app.transition_actor_user_id', $1, true) AS a,
              set_config('app.transition_actor_type', $2, true) AS b,
              set_config('app.transition_note', $3, true) AS c,
              set_config('app.transition_source', $4, true) AS d,
              set_config('app.transition_idempotency_key', $5, true) AS e`,
      [
        performedBy ?? '',
        transitionActorTypeFor(performedBy),
        `Sync from dispatch (${dispatchStatus})`,
        'dispatch.syncOrderStatus',
        '',
      ],
    );
    const patch = recognitionPatchFromTimeline(timeline);
    const bind: unknown[] = [
      tenantId, orderId, targetStatusId, JSON.stringify(timeline),
    ];
    let extra = '';
    const addPatch = (col: string, value: unknown, cast = '') => {
      bind.push(value);
      extra += `, "${col}" = $${bind.length}${cast}`;
    };
    if (patch.firstDeliveredAt !== undefined) {
      addPatch(
        'firstDeliveredAt',
        patch.firstDeliveredAt?.toISOString().replace('Z', '') ?? null,
        '::timestamp',
      );
    }
    if (patch.revenueDate !== undefined) {
      addPatch(
        'revenueDate',
        patch.revenueDate?.toISOString().replace('Z', '') ?? null,
        '::timestamp',
      );
    }
    if (patch.revenueDateSource !== undefined) {
      addPatch('revenueDateSource', patch.revenueDateSource);
    }
    await tx.query(
      `UPDATE "Order" AS o SET "statusId" = $3, timeline = $4::jsonb${extra}, ` +
        `"updatedAt" = ${NOW_UTC} ` +
        `WHERE o.tenant_id = $1 AND o.id = $2 RETURNING o.id AS id`,
      bind,
    );
    if (targetName === 'Cancelled') {
      await restoreForOrderInTx(tx as never, tenantId, {
        orderId,
        referencePrefix: 'cancel',
        performedBy,
      });
    }
    if (targetName === 'Return Pending') {
      await this.holdReservationInTx(tx, tenantId, orderId);
    }
    return { orderId, fromStatus: fromStatus as string, targetName };
  }

  /**
   * holdReservationForReturnPending mirror (owning leg):
   * RETURN_HOLD ledger gate, deducted+reserved lines only,
   * per-leg failures swallowed via SAVEPOINT (Prisma ran each
   * operate in its own tx and logged-and-continued).
   */
  private async holdReservationInTx(
    tx: Tx,
    tenantId: string,
    orderId: string,
  ): Promise<void> {
    const already = await tx.query(
      `SELECT l.id FROM "ManagedStockLedger" l WHERE l.tenant_id = $1 ` +
        `AND l."referenceId" = $2 AND l.type::text = 'RETURN_HOLD' LIMIT 1`,
      [tenantId, orderId],
    );
    if (already.length) return;
    const orderRows = await tx.query(
      `SELECT o."displayId" FROM "Order" o WHERE o.tenant_id = $1 ` +
        `AND o.id = $2 LIMIT 1`,
      [tenantId, orderId],
    );
    if (!orderRows.length) return;
    const reference = `Return Hold: ${orderRows[0].displayId || orderId}`;
    const cycleRows = await tx.query(
      `SELECT c.id FROM "OrderStockCycle" c WHERE c.tenant_id = $1 ` +
        `AND c."orderId" = $2 AND c.status = 'ACTIVE' ` +
        `ORDER BY c."createdAt" ASC, c.id ASC LIMIT 1`,
      [tenantId, orderId],
    );
    const cycleId = (cycleRows[0]?.id as string | undefined) ?? null;
    const items = await tx.query(
      `SELECT oi.id, oi."productId", oi."variantId", oi."comboId", ` +
        `oi.quantity, oi."managedStockReserved", ` +
        `oi."managedStockDeducted", ` +
        `p."availabilityMode"::text AS "availabilityMode", ` +
        `p."warehouseId" FROM "OrderItem" oi ` +
        `LEFT JOIN "Product" p ON p.id = oi."productId" ` +
        `AND p.tenant_id = $1 ` +
        `WHERE oi.tenant_id = $1 AND oi."orderId" = $2 ` +
        `ORDER BY oi."createdAt" ASC, oi.id ASC`,
      [tenantId, orderId],
    );
    let leg = 0;
    const isolated = async (fn: () => Promise<void>, label: string) => {
      leg += 1;
      const name = `dispatch_hold_${leg}`;
      await tx.query(`SAVEPOINT ${name}`);
      try {
        await fn();
        await tx.query(`RELEASE SAVEPOINT ${name}`);
      } catch (e) {
        await tx.query(`ROLLBACK TO SAVEPOINT ${name}`);
        await tx.query(`RELEASE SAVEPOINT ${name}`);
        logger.error(
          `holdReservation: ${label} failed: ${(e as Error).message}`,
        );
      }
    };
    const holdLine = async (line: {
      productId: string;
      variantId: string | null;
      quantity: number;
      availabilityMode: string | null;
      warehouseId: string | null;
      itemId?: string;
      comboComponentId?: string;
    }) => {
      await isolated(
        () =>
          operateManagedInTx(tx as StockTx, tenantId, 'reserve', {
            productId: line.productId,
            variantId: line.variantId ?? undefined,
            quantity: line.quantity,
            reference,
            ledgerType: 'RETURN_HOLD',
            referenceType: 'ORDER',
            referenceId: orderId,
            performedBy: 'system',
          }).then(() => undefined),
        `managed re-reserve for product ${line.productId}`,
      );
      if (!line.warehouseId || !cycleId) return;
      if (
        line.availabilityMode !== 'PHYSICAL' &&
        line.availabilityMode !== 'MANAGED_STOCK'
      ) {
        return;
      }
      const resTable = line.comboComponentId
        ? 'ComboComponentPhysicalReservation'
        : 'PhysicalReservation';
      const resKey = line.comboComponentId ? 'componentId' : 'orderItemId';
      const exists = await tx.query(
        `SELECT r.id FROM "${resTable}" r WHERE r.tenant_id = $1 ` +
          `AND r."${resKey}" = $2 AND r."cycleId" = $3 LIMIT 1`,
        [tenantId, line.comboComponentId ?? line.itemId, cycleId],
      );
      if (!exists.length) return;
      await isolated(
        () =>
          operatePhysicalInTx(tx as StockTx, tenantId, 'reserve', {
            productId: line.productId,
            variantId: line.variantId ?? undefined,
            warehouseId: line.warehouseId as string,
            quantity: line.quantity,
            reference,
            ledgerType: 'RETURN_HOLD',
            performedBy: 'system',
          }).then(() => undefined),
        `physical re-reserve for product ${line.productId}`,
      );
    };
    for (const item of items) {
      if (item.comboId) {
        const snapshots = await tx.query(
          `SELECT s.id, s."productId", s."variantId", s."totalQuantity", ` +
            `s."managedStockReserved", s."managedStockDeducted", ` +
            `p."availabilityMode"::text AS "availabilityMode", ` +
            `p."warehouseId" FROM "OrderItemComboComponent" s ` +
            `LEFT JOIN "Product" p ON p.id = s."productId" ` +
            `AND p.tenant_id = $1 ` +
            `WHERE s.tenant_id = $1 AND s."orderItemId" = $2 ` +
            `ORDER BY s."createdAt" ASC, s.id ASC`,
          [tenantId, item.id],
        );
        for (const snap of snapshots) {
          if (!snap.managedStockDeducted || !snap.managedStockReserved) {
            continue;
          }
          await holdLine({
            productId: snap.productId,
            variantId: snap.variantId ?? null,
            quantity: Number(snap.totalQuantity),
            availabilityMode: snap.availabilityMode,
            warehouseId: snap.warehouseId,
            comboComponentId: snap.id as string,
          });
        }
        continue;
      }
      if (!item.productId) continue;
      if (!item.managedStockDeducted || !item.managedStockReserved) continue;
      await holdLine({
        productId: item.productId,
        variantId: item.variantId ?? null,
        quantity: Number(item.quantity),
        availabilityMode: item.availabilityMode,
        warehouseId: item.warehouseId,
        itemId: item.id as string,
      });
    }
  }

  /** refreshOrderRecognition twin (skip write when unchanged). */
  private async refreshRecognitionInTx(
    tx: Tx,
    tenantId: string,
    orderId: string,
  ): Promise<void> {
    const rows = await tx.query(
      `SELECT o.timeline, ` +
        `(o."firstDeliveredAt" AT TIME ZONE 'UTC') AS "firstDeliveredAt", ` +
        `(o."revenueDate" AT TIME ZONE 'UTC') AS "revenueDate", ` +
        `o."revenueDateSource", ` +
        `(SELECT (MAX(d."deliveredAt") AT TIME ZONE 'UTC') ` +
        ` FROM "Dispatch" d WHERE d.tenant_id = $1 ` +
        ` AND d."orderId" = o.id) AS "maxDeliveredAt" ` +
        `FROM "Order" o WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
      [tenantId, orderId],
    );
    const order = rows[0];
    if (!order) return;
    const derived = deriveRecognition(
      order.timeline,
      order.maxDeliveredAt ? new Date(order.maxDeliveredAt as string) : null,
    );
    const same = (a: Date | null, b: unknown): boolean => {
      const bd = b ? new Date(b as string) : null;
      return (
        (a === null && bd === null) ||
        (a !== null && bd !== null && a.getTime() === bd.getTime())
      );
    };
    if (
      same(derived.firstDeliveredAt, order.firstDeliveredAt) &&
      same(derived.revenueDate, order.revenueDate) &&
      derived.revenueDateSource === (order.revenueDateSource ?? null)
    ) {
      return;
    }
    await tx.query(
      `UPDATE "Order" AS o SET "firstDeliveredAt" = $3::timestamp, ` +
        `"revenueDate" = $4::timestamp, "revenueDateSource" = $5, ` +
        `"updatedAt" = ${NOW_UTC} ` +
        `WHERE o.tenant_id = $1 AND o.id = $2 RETURNING o.id AS id`,
      [
        tenantId,
        orderId,
        derived.firstDeliveredAt?.toISOString().replace('Z', '') ?? null,
        derived.revenueDate?.toISOString().replace('Z', '') ?? null,
        derived.revenueDateSource,
      ],
    );
  }
}
