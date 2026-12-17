import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  addMoney,
  divMoney,
  money,
  moneyToString,
  mulMoney,
  roundMoney,
  subMoney,
  type MoneyValue,
} from '../common/finance/money';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { deriveRecognition } from '../orders/recognition-dates';
import { restoreForOrderInTx } from '../stock/cancel-return-stock-drizzle.repository';
import {
  operateManagedInTx,
  releaseAllocatedInTx,
  type StockTx,
} from '../stock/stock-write-drizzle.repository';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Packet29-C — rtn OWNING closures, dual-path flag OFF,
 * fail-to-Prisma. Two granular keys (never a coarse
 * 'rtn.writes'; registry/env companions land in coordinator
 * integration, defaults off):
 *  - 'rtn.create': RtnService.createFromPartialOrder whole
 *    $transaction (fresh re-read + open-RTN race check, RTN
 *    order/items/combo snapshots, original line reduction +
 *    full-line hold release, totals/status/timeline +
 *    recognition refresh) in ONE withTenant money tx.
 *  - 'rtn.finalize-full-return': finalizeDispatchReturn
 *    FULL-return no-damage branch whole tx (dispatch claim,
 *    heal step, packet28-A restoreForOrderInTx leaf, order
 *    Returned + timeline) in ONE withTenant money tx.
 * RtnService keeps ALL pre-tx logic shared (validation,
 * eligibility, damage-map gates) and post-commit legs
 * (events, analytics/cache invalidation); selection happens
 * only at the $transaction boundary, flag OFF = Prisma path
 * byte-identical. No leg splits pools.
 *
 * REFUSED (stay Prisma even flag-ON, selection never picks
 * them): partial finalize (restoreForReturnOrder has no SQL
 * leaf — claim-aware managed/physical/costing restore,
 * ~500 transitive lines) and any damage finalize
 * (persistDispatchDamage + restoreForReturnItems cumulative
 * settlement, no SQL leaf). Converting those stock legs
 * alone would split exactly-once from the owning tx; they
 * need their own leaf packet first.
 *
 * Exactly-once: create locks the ORIGINAL order FOR UPDATE
 * (tenant-predicated) — parallel creators serialise, loser
 * re-reads non-Partial / open RTN and 409s; partial unique
 * index Order_returnOfOrderId_open_key remains backstop
 * (23505 -> P2002-shaped, service translates to same 409).
 * Finalize claims dispatch by conditional UPDATE
 * (status = expected) — one winner, loser reports raced/
 * already_returned with zero mutation; restore leaf claims
 * flags/reservations conditionally under the order lock.
 *
 * Money exact (DEC-13): prices/charges read ::text, DTO
 * numbers via String(n) with non-finite rejection,
 * bignumber arithmetic unrounded, roundMoney HALF_UP 2dp
 * ONCE per persisted Decimal(10,2). Shared pre-tx float
 * validation gates are unchanged on both paths (pinned);
 * persisted totals are recomputed exact from fresh in-tx
 * rows. Prisma quirks preserved: remaining-items recalc
 * ignores addonAmount; heal finalize writes the Return
 * Pending timeline entry twice; timeline note amounts use
 * Number(exact) interpolation like Prisma.
 *
 * SQL-first: parameterized pure SQL, tenant_id = $1 on every
 * statement/join + withTenant tx-local GUC/RLS. Client
 * UUIDs, DB-clock timestamps, @updatedAt bumped. Errors
 * surface; no silent Prisma fallback.
 */

const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
const logger = new Logger('RtnOwningDrizzleRepository');

export const RTN_CREATE_KEY = 'rtn.create' as ClosureKey;
export const RTN_FINALIZE_FULL_KEY = 'rtn.finalize-full-return' as ClosureKey;

type Row = Record<string, unknown>;

function select(
  flags: ClosureFlagsService | undefined,
  repository: RtnOwningDrizzleRepository | undefined,
  key: ClosureKey,
): { repository: RtnOwningDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(key, tenantId)) return null;
  if (!repository) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not ` +
        'wired into RtnModule; refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export const selectRtnCreate = (
  flags: ClosureFlagsService | undefined,
  repository: RtnOwningDrizzleRepository | undefined,
) => select(flags, repository, RTN_CREATE_KEY);

export const selectRtnFinalizeFull = (
  flags: ClosureFlagsService | undefined,
  repository: RtnOwningDrizzleRepository | undefined,
) => select(flags, repository, RTN_FINALIZE_FULL_KEY);

function exactNum(n: number): MoneyValue {
  if (!Number.isFinite(n)) {
    throw new BadRequestException('Money amount must be a finite number.');
  }
  return money(String(n));
}
const persist = (v: MoneyValue): string => moneyToString(roundMoney(v));

function codedError(code: string, message: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

export interface RtnCreateContext {
  originalOrderId: string;
  rtnDisplayId: string;
  lines: { orderItemId: string; quantity: number }[];
  adjustShipping: number | null;
  adjustDiscount: number | null;
  adjustDiscountType: string | null;
  deliverImmediately: boolean;
  reason?: string;
  actorEmail: string;
  nowIso: string;
}

export interface RtnFinalizeFullContext {
  dispatchId: string;
  expectedDispatchStatus: string;
  orderId: string;
  orderStatusName: string;
  consignmentId: string | null;
  actorEmail: string;
}

export type RtnFinalizeFullOutcome =
  | { raced: true; dispatchStatus: string; orderStatus: string }
  | {
      raced: false;
      rtnDisplayId: null;
      rtnStatus: null;
      orderStatus: 'Returned';
      restoredItems: {
        productId: string;
        variantId: string | null;
        quantity: number;
      }[];
    };

export class RtnOwningDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async write<T>(
    tenantId: string,
    fn: (tx: StockTx) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.database.withTenant(tenantId, fn, MONEY_OPTIONS);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === '23505')
        throw codedError('P2002', 'Unique constraint failed (Rtn)');
      if (code === '23503')
        throw codedError('P2003', 'Foreign key constraint failed (Rtn)');
      throw err;
    }
  }

  /** createFromPartialOrder whole tx. Returns {id, displayId}. */
  async createFromPartial(
    tenantId: string,
    ctx: RtnCreateContext,
  ): Promise<{ id: string; displayId: string }> {
    return this.write(tenantId, async (tx) => {
      const locked = await tx.query(
        `SELECT o.id AS id, o."displayId" AS "displayId",
                o."trashedAt" AS "trashedAt",
                o."shippingCharge"::text AS "shippingCharge",
                o.discount::text AS discount,
                o."discountType" AS "discountType",
                o."customerEmail" AS "customerEmail",
                o."customerPhone" AS "customerPhone",
                o."customerFirstName" AS "customerFirstName",
                o."customerLastName" AS "customerLastName",
                o."customerCity" AS "customerCity",
                o."customerState" AS "customerState",
                o."customerZip" AS "customerZip",
                o."customerCountry" AS "customerCountry",
                o."guestName" AS "guestName",
                o."guestPhone" AS "guestPhone",
                o."shippingAddress" AS "shippingAddress",
                s.name AS "statusName"
         FROM "Order" o
         JOIN "OrderStatus" s ON s.id = o."statusId" AND s.tenant_id = $1
         WHERE o.tenant_id = $1 AND o.id = $2 FOR UPDATE OF o`,
        [tenantId, ctx.originalOrderId],
      );
      const original = locked[0];
      if (!original || original.trashedAt)
        throw new NotFoundException('Order not found');
      if (original.statusName !== 'Partial') {
        throw new ConflictException(
          'This order is no longer Partial — it may already have been resolved.',
        );
      }
      const race = await tx.query(
        `SELECT o.id AS id, o."displayId" AS "displayId" FROM "Order" o
         WHERE o.tenant_id = $1 AND o."returnOfOrderId" = $2
           AND o."returnedAt" IS NULL
         ORDER BY o."createdAt" DESC, o.id DESC LIMIT 1`,
        [tenantId, ctx.originalOrderId],
      );
      if (race[0]) {
        throw new ConflictException(
          `An open Return Order already exists for this order (${race[0].displayId}).`,
        );
      }
      const statusRows = await tx.query(
        `SELECT id, name FROM "OrderStatus"
         WHERE tenant_id = $1 AND name = ANY($2::text[])`,
        [tenantId, ['Return Pending', 'Delivered']],
      );
      const returnPending = statusRows.find((r) => r.name === 'Return Pending');
      const delivered = statusRows.find((r) => r.name === 'Delivered');
      if (!returnPending || !delivered) {
        throw new Error('Order status configuration is incomplete');
      }

      const itemRows = await tx.query(
        `SELECT i.id AS id, i."productId" AS "productId",
                i."variantId" AS "variantId", i."comboId" AS "comboId",
                i."comboSelection" AS "comboSelection",
                i.quantity AS quantity, i.price::text AS price,
                i."sourceWarehouseId" AS "sourceWarehouseId",
                i."managedStockReserved" AS "managedStockReserved",
                i."managedStockDeducted" AS "managedStockDeducted",
                p."availabilityMode"::text AS "availabilityMode",
                p."manageStock" AS "manageStock", p.name AS "productName"
         FROM "OrderItem" i
         LEFT JOIN "Product" p ON p.id = i."productId" AND p.tenant_id = $1
         WHERE i.tenant_id = $1 AND i."orderId" = $2
         ORDER BY i."createdAt" ASC, i.id ASC`,
        [tenantId, ctx.originalOrderId],
      );
      const lineByItem = new Map(ctx.lines.map((l) => [l.orderItemId, l]));
      for (const line of ctx.lines) {
        const item = itemRows.find((i) => i.id === line.orderItemId);
        if (!item) {
          throw new BadRequestException(
            'Every returned item must belong to the original order.',
          );
        }
        if (line.quantity > Number(item.quantity)) {
          throw new BadRequestException(
            `Return quantity cannot exceed the current order quantity for "${(item.productName as string) ?? 'item'}" (available: ${item.quantity}).`,
          );
        }
      }

      // Exact money from fresh rows (DEC-13).
      const adjShipping =
        ctx.adjustShipping === null
          ? money(original.shippingCharge as string)
          : exactNum(ctx.adjustShipping);
      const adjDiscount =
        ctx.adjustDiscount === null
          ? money(original.discount as string)
          : exactNum(ctx.adjustDiscount);
      const adjDiscountType =
        ctx.adjustDiscountType ??
        (original.discountType as string | null) ??
        'flat';
      let rtnSubtotal = money('0');
      let remainingSubtotal = money('0');
      for (const item of itemRows) {
        const price = money(item.price as string);
        const returned = lineByItem.get(item.id as string)?.quantity ?? 0;
        rtnSubtotal = addMoney(rtnSubtotal, mulMoney(price, String(returned)));
        const remainingQty = Number(item.quantity) - returned;
        if (remainingQty > 0) {
          remainingSubtotal = addMoney(
            remainingSubtotal,
            mulMoney(price, String(remainingQty)),
          );
        }
      }
      const effectiveDiscount =
        adjDiscountType === 'percentage'
          ? divMoney(mulMoney(remainingSubtotal, adjDiscount), '100')
          : adjDiscount;
      const remainingTotalRaw = subMoney(
        addMoney(remainingSubtotal, adjShipping),
        effectiveDiscount,
      );
      const remainingTotal = remainingTotalRaw.isGreaterThan(0)
        ? remainingTotalRaw
        : money('0');

      const rtnId = randomUUID();
      const now = ctx.nowIso;
      await tx.query(
        `INSERT INTO "Order" (
           tenant_id, id, "displayId", kind, "returnOfOrderId", "statusId",
           source, subtotal, "shippingCharge", discount, "discountType",
           total, "customerEmail", "customerPhone", "customerFirstName",
           "customerLastName", "customerCity", "customerState",
           "customerZip", "customerCountry", "guestName", "guestPhone",
           "shippingAddress", "billingAddress", "officeNotes", timeline,
           "ingestFlags", "createdAt", "updatedAt")
         VALUES ($1,$2,$3,'RETURN'::"OrderKind",$4,$5,
           'MANUAL'::"OrderSource",$6::numeric,0,0,'flat',$6::numeric,
           $7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,'{}'::jsonb,
           $18,$19::jsonb,'{}'::text[],${NOW_UTC},${NOW_UTC})`,
        [
          tenantId,
          rtnId,
          ctx.rtnDisplayId,
          ctx.originalOrderId,
          returnPending.id,
          persist(rtnSubtotal),
          original.customerEmail ?? null,
          original.customerPhone ?? null,
          original.customerFirstName ?? null,
          original.customerLastName ?? null,
          original.customerCity ?? null,
          original.customerState ?? null,
          original.customerZip ?? null,
          original.customerCountry ?? null,
          original.guestName ?? null,
          original.guestPhone ?? null,
          JSON.stringify(original.shippingAddress ?? null),
          ctx.reason ?? null,
          JSON.stringify([
            {
              status: 'Return Pending',
              oldStatus: null,
              timestamp: now,
              note: `Return Order created from ${original.displayId} (partial return).`,
              performedBy: ctx.actorEmail,
              ...(ctx.reason ? { reason: ctx.reason } : {}),
            },
          ]),
        ],
      );

      for (const line of ctx.lines) {
        const item = itemRows.find((i) => i.id === line.orderItemId)!;
        const rtnItemId = randomUUID();
        await tx.query(
          `INSERT INTO "OrderItem" (
             tenant_id, id, "orderId", "productId", "variantId", "comboId",
             "comboSelection", quantity, price, "sourceWarehouseId",
             "sourceOrderItemId", "managedStockReserved",
             "managedStockDeducted", "createdAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::numeric,$10,$11,
             false,false,${NOW_UTC})`,
          [
            tenantId,
            rtnItemId,
            rtnId,
            item.productId ?? null,
            item.variantId ?? null,
            item.comboId ?? null,
            item.comboSelection == null
              ? null
              : JSON.stringify(item.comboSelection),
            line.quantity,
            persist(money(item.price as string)),
            item.sourceWarehouseId ?? null,
            item.id,
          ],
        );
        if (item.comboId) {
          const snaps = await tx.query(
            `SELECT s."comboItemId" AS "comboItemId",
                    s."productId" AS "productId",
                    s."variantId" AS "variantId",
                    s."unitQuantity" AS "unitQuantity"
             FROM "OrderItemComboComponent" s
             WHERE s.tenant_id = $1 AND s."orderItemId" = $2
             ORDER BY s."createdAt" ASC, s.id ASC`,
            [tenantId, item.id],
          );
          for (const snap of snaps) {
            await tx.query(
              `INSERT INTO "OrderItemComboComponent" (
                 tenant_id, id, "orderItemId", "comboItemId", "productId",
                 "variantId", "unitQuantity", "totalQuantity",
                 "managedStockReserved", "managedStockDeducted",
                 "createdAt", "updatedAt")
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,false,false,
                 ${NOW_UTC},${NOW_UTC})`,
              [
                tenantId,
                randomUUID(),
                rtnItemId,
                snap.comboItemId,
                snap.productId,
                snap.variantId ?? null,
                snap.unitQuantity,
                Number(snap.unitQuantity) * line.quantity,
              ],
            );
          }
        }
      }

      const cycleRows = await tx.query(
        `SELECT c.id AS id FROM "OrderStockCycle" c
         WHERE c.tenant_id = $1 AND c."orderId" = $2 AND c.status = 'ACTIVE'
         ORDER BY c."createdAt" ASC, c.id ASC LIMIT 1`,
        [tenantId, ctx.originalOrderId],
      );
      const cycleId = (cycleRows[0]?.id as string | undefined) ?? null;

      for (const item of itemRows) {
        const line = lineByItem.get(item.id as string);
        if (!line) continue;
        const newQty = Number(item.quantity) - line.quantity;
        if (newQty <= 0) {
          await this.releaseHolds(
            tx,
            tenantId,
            cycleId,
            item,
            ctx.rtnDisplayId,
          );
          // Combo snapshots cascade via FK (Prisma delete parity).
          await tx.query(
            `DELETE FROM "OrderItem" WHERE tenant_id = $1 AND id = $2`,
            [tenantId, item.id],
          );
          continue;
        }
        await tx.query(
          `UPDATE "OrderItem" SET quantity = $3
           WHERE tenant_id = $1 AND id = $2`,
          [tenantId, item.id, newQty],
        );
        if (item.comboId) {
          await tx.query(
            `UPDATE "OrderItemComboComponent" s
             SET "totalQuantity" = s."unitQuantity" * $3,
                 "updatedAt" = ${NOW_UTC}
             WHERE s.tenant_id = $1 AND s."orderItemId" = $2`,
            [tenantId, item.id, newQty],
          );
        }
      }

      // Original totals / financial diff / status / timeline.
      const origShipping = money(original.shippingCharge as string);
      const origDiscount = money(original.discount as string);
      const origDiscountType =
        (original.discountType as string | null) || 'flat';
      const sets: string[] = [
        `subtotal = $3::numeric`,
        `total = $4::numeric`,
        `"updatedAt" = ${NOW_UTC}`,
      ];
      const bind: unknown[] = [
        tenantId,
        ctx.originalOrderId,
        persist(remainingSubtotal),
        persist(remainingTotal),
      ];
      const addSet = (col: string, value: unknown, cast = '') => {
        bind.push(value);
        sets.push(`"${col}" = $${bind.length}${cast}`);
      };
      if (!adjShipping.isEqualTo(origShipping))
        addSet('shippingCharge', persist(adjShipping), '::numeric');
      if (!adjDiscount.isEqualTo(origDiscount))
        addSet('discount', persist(adjDiscount), '::numeric');
      if (adjDiscountType !== origDiscountType)
        addSet('discountType', adjDiscountType);
      if (ctx.deliverImmediately) addSet('statusId', delivered.id);
      await tx.query(
        `UPDATE "Order" SET ${sets.join(', ')}
         WHERE tenant_id = $1 AND id = $2`,
        bind,
      );

      const entries: Row[] = [];
      if (!adjShipping.isEqualTo(origShipping)) {
        entries.push({
          type: 'shipping',
          visibility: 'public',
          timestamp: now,
          oldValue: Number(origShipping),
          newValue: Number(adjShipping),
          note: `Shipping adjusted on split: ৳${Number(origShipping)} → ৳${Number(adjShipping)}`,
          performedBy: ctx.actorEmail,
        });
      }
      if (
        !adjDiscount.isEqualTo(origDiscount) ||
        adjDiscountType !== origDiscountType
      ) {
        entries.push({
          type: 'discount',
          visibility: 'public',
          timestamp: now,
          oldValue: Number(origDiscount),
          newValue: Number(adjDiscount),
          discountType: adjDiscountType,
          note: `Discount adjusted on split: ৳${Number(origDiscount)} (${origDiscountType}) → ৳${Number(adjDiscount)} (${adjDiscountType})`,
          performedBy: ctx.actorEmail,
        });
      }
      entries.push(
        ctx.deliverImmediately
          ? {
              status: 'Delivered',
              oldStatus: 'Partial',
              timestamp: now,
              note: `Return Order ${ctx.rtnDisplayId} created — returned quantities removed and the remaining items marked delivered.`,
              performedBy: ctx.actorEmail,
            }
          : {
              status: 'Partial',
              oldStatus: 'Partial',
              timestamp: now,
              note: `Return Order ${ctx.rtnDisplayId} created — returned quantities removed. Remaining items stay Partial and will be resolved by the courier.`,
              performedBy: ctx.actorEmail,
            },
      );
      if (ctx.reason) {
        entries.push({
          type: 'return-reason',
          visibility: 'private',
          timestamp: now,
          note: `Return reason: ${ctx.reason}`,
          performedBy: ctx.actorEmail,
        });
      }
      await this.appendTimeline(tx, tenantId, ctx.originalOrderId, entries);
      return { id: rtnId, displayId: ctx.rtnDisplayId };
    });
  }

  /** finalizeDispatchReturn FULL no-damage whole tx. */
  async finalizeFullReturn(
    tenantId: string,
    ctx: RtnFinalizeFullContext,
  ): Promise<RtnFinalizeFullOutcome> {
    return this.write(tenantId, async (tx) => {
      const claim = await tx.query(
        `UPDATE "Dispatch" SET status = 'RETURNED'::"DispatchStatus",
           "deliveredAt" = NULL, "updatedAt" = ${NOW_UTC}
         WHERE tenant_id = $1 AND id = $2
           AND status::text = $3
         RETURNING id`,
        [tenantId, ctx.dispatchId, ctx.expectedDispatchStatus],
      );
      if (claim.length === 0) {
        const cur = await tx.query(
          `SELECT d.status::text AS status FROM "Dispatch" d
           WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
          [tenantId, ctx.dispatchId],
        );
        const ord = await tx.query(
          `SELECT s.name AS name FROM "Order" o
           JOIN "OrderStatus" s ON s.id = o."statusId" AND s.tenant_id = $1
           WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
          [tenantId, ctx.orderId],
        );
        return {
          raced: true as const,
          dispatchStatus: (cur[0]?.status as string) ?? 'RETURNED',
          orderStatus: (ord[0]?.name as string) ?? 'Unknown',
        };
      }

      const now = new Date().toISOString();
      const statusRows = await tx.query(
        `SELECT id, name FROM "OrderStatus"
         WHERE tenant_id = $1 AND name = ANY($2::text[])`,
        [tenantId, ['Returned', 'Return Pending']],
      );
      const returned = statusRows.find((r) => r.name === 'Returned');
      if (!returned)
        throw new Error('Order status configuration is incomplete');

      let fromStatus = ctx.orderStatusName;
      if (ctx.orderStatusName !== 'Return Pending') {
        const returnPending = statusRows.find(
          (r) => r.name === 'Return Pending',
        );
        if (!returnPending)
          throw new Error('Order status configuration is incomplete');
        await tx.query(
          `UPDATE "Order" SET "statusId" = $3, "updatedAt" = ${NOW_UTC}
           WHERE tenant_id = $1 AND id = $2`,
          [tenantId, ctx.orderId, returnPending.id],
        );
        await this.appendTimeline(tx, tenantId, ctx.orderId, [
          {
            status: 'Return Pending',
            oldStatus: ctx.orderStatusName,
            timestamp: now,
            note: `Return initiated via dispatch ${ctx.consignmentId}.`,
            performedBy: ctx.actorEmail,
          },
        ]);
        fromStatus = 'Return Pending';
      }

      const itemRows = await tx.query(
        `SELECT i."productId" AS "productId", i."variantId" AS "variantId",
                i.quantity AS quantity
         FROM "OrderItem" i
         WHERE i.tenant_id = $1 AND i."orderId" = $2
         ORDER BY i."createdAt" ASC, i.id ASC`,
        [tenantId, ctx.orderId],
      );

      await restoreForOrderInTx(tx, tenantId, {
        orderId: ctx.orderId,
        referencePrefix: 'return',
        performedBy: ctx.actorEmail,
      });

      await tx.query(
        `UPDATE "Order" SET "statusId" = $3, "updatedAt" = ${NOW_UTC}
         WHERE tenant_id = $1 AND id = $2`,
        [tenantId, ctx.orderId, returned.id],
      );
      await this.appendTimeline(tx, tenantId, ctx.orderId, [
        {
          status: 'Return Pending',
          oldStatus: ctx.orderStatusName,
          timestamp: now,
          note: `Return initiated via dispatch ${ctx.consignmentId}.`,
          performedBy: ctx.actorEmail,
        },
        {
          status: 'Returned',
          oldStatus: fromStatus,
          timestamp: now,
          note: `Return confirmed via dispatch ${ctx.consignmentId}; stock restored.`,
          performedBy: ctx.actorEmail,
        },
      ]);

      return {
        raced: false as const,
        rtnDisplayId: null,
        rtnStatus: null,
        orderStatus: 'Returned' as const,
        restoredItems: itemRows.map((i) => ({
          productId: (i.productId as string | null) ?? '',
          variantId: (i.variantId as string | null) ?? null,
          quantity: Number(i.quantity),
        })),
      };
    });
  }

  /** appendOrderTimeline SQL twin + recognition refresh on Delivered. */
  private async appendTimeline(
    tx: StockTx,
    tenantId: string,
    orderId: string,
    entries: Row[],
  ): Promise<void> {
    if (entries.length === 0) return;
    await tx.query(
      `UPDATE "Order"
       SET timeline = COALESCE(timeline, '[]'::jsonb) || $3::jsonb,
           "updatedAt" = ${NOW_UTC}
       WHERE tenant_id = $1 AND id = $2`,
      [tenantId, orderId, JSON.stringify(entries)],
    );
    if (!entries.some((e) => e.status === 'Delivered')) return;
    const rows = await tx.query(
      `SELECT o.timeline AS timeline,
              (o."firstDeliveredAt" AT TIME ZONE 'UTC') AS "firstDeliveredAt",
              (o."revenueDate" AT TIME ZONE 'UTC') AS "revenueDate",
              o."revenueDateSource" AS "revenueDateSource",
              (SELECT (max(d."deliveredAt") AT TIME ZONE 'UTC')
               FROM "Dispatch" d
               WHERE d.tenant_id = $1 AND d."orderId" = o.id)
                AS "dispatchDeliveredAt"
       FROM "Order" o WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
      [tenantId, orderId],
    );
    if (!rows[0]) return;
    const derived = deriveRecognition(
      rows[0].timeline,
      (rows[0].dispatchDeliveredAt as Date | null) ?? null,
    );
    const same = (a: Date | null, b: unknown): boolean => {
      const bb =
        b === null || b === undefined
          ? null
          : b instanceof Date
            ? b
            : new Date(b as string);
      return (
        (a === null && bb === null) ||
        (a !== null && bb !== null && a.getTime() === bb.getTime())
      );
    };
    if (
      same(derived.firstDeliveredAt, rows[0].firstDeliveredAt) &&
      same(derived.revenueDate, rows[0].revenueDate) &&
      derived.revenueDateSource ===
        ((rows[0].revenueDateSource as string | null) ?? null)
    ) {
      return;
    }
    const wall = (d: Date | null) =>
      d ? d.toISOString().replace('Z', '') : null;
    await tx.query(
      `UPDATE "Order" SET "firstDeliveredAt" = $3::timestamp,
         "revenueDate" = $4::timestamp, "revenueDateSource" = $5,
         "updatedAt" = ${NOW_UTC}
       WHERE tenant_id = $1 AND id = $2`,
      [
        tenantId,
        orderId,
        wall(derived.firstDeliveredAt),
        wall(derived.revenueDate),
        derived.revenueDateSource,
      ],
    );
  }

  /** releaseHoldsForRemovedLine SQL twin (full-line return). */
  private async releaseHolds(
    tx: StockTx,
    tenantId: string,
    cycleId: string | null,
    item: Row,
    rtnDisplayId: string,
  ): Promise<void> {
    const reference = `Return Order: ${rtnDisplayId}`;
    if (item.comboId) {
      const snaps = await tx.query(
        `SELECT s.id AS id, s."productId" AS "productId",
                s."variantId" AS "variantId",
                s."totalQuantity" AS "totalQuantity",
                s."managedStockReserved" AS "managedStockReserved",
                s."managedStockDeducted" AS "managedStockDeducted",
                p."availabilityMode"::text AS "availabilityMode",
                p."manageStock" AS "manageStock"
         FROM "OrderItemComboComponent" s
         LEFT JOIN "Product" p ON p.id = s."productId" AND p.tenant_id = $1
         WHERE s.tenant_id = $1 AND s."orderItemId" = $2
         ORDER BY s."createdAt" ASC, s.id ASC`,
        [tenantId, item.id],
      );
      for (const snap of snaps) {
        if (snap.managedStockReserved && !snap.managedStockDeducted) {
          await this.releaseManaged(
            tx,
            tenantId,
            snap,
            Number(snap.totalQuantity),
            reference,
          );
        }
        if (cycleId) {
          await releaseAllocatedInTx(tx, tenantId, {
            cycleId,
            comboComponentId: snap.id as string,
          });
        }
      }
      return;
    }
    if (
      item.managedStockReserved &&
      !item.managedStockDeducted &&
      item.productId
    ) {
      await this.releaseManaged(
        tx,
        tenantId,
        item,
        Number(item.quantity),
        reference,
      );
    }
    if (cycleId) {
      await releaseAllocatedInTx(tx, tenantId, {
        cycleId,
        orderItemId: item.id as string,
      });
    }
  }

  private async releaseManaged(
    tx: StockTx,
    tenantId: string,
    row: Row,
    quantity: number,
    reference: string,
  ): Promise<void> {
    if (row.availabilityMode !== 'MANAGED_STOCK' || !row.manageStock) return;
    try {
      await operateManagedInTx(tx, tenantId, 'release', {
        productId: row.productId as string,
        variantId: (row.variantId as string | null) ?? undefined,
        quantity,
        reference,
        performedBy: 'system',
        ledgerType: 'RELEASE',
        referenceType: 'ORDER',
      });
    } catch (e) {
      // Counter already 0 (legacy/drift) must never block RTN —
      // but a failed statement aborts the PG tx (25P02), unlike
      // Prisma where the catch could continue. Only swallow
      // application-level guard errors; rethrow DB errors.
      const code = (e as { code?: string })?.code;
      if (code && /^[0-9A-Z]{5}$/.test(code)) throw e;
      logger.warn(
        `RTN removed-line hold release skipped (${row.productId}): ${(e as Error).message}`,
      );
    }
  }
}
