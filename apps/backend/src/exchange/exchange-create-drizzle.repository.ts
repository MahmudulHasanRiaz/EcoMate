import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import {
  addMoney,
  money,
  moneyToString,
  roundMoney,
  subMoney,
  type MoneyValue,
} from '../common/finance/money';
import { normalizeInvoiceForCompare } from '../courier-manager/courier-settle-guard';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { createReturnInTx } from '../returns/returns-drizzle.repository';
import {
  reserveLineInTx,
  verifyStockForOrderInTx,
  type ResolveStockDecision,
} from '../stock/reserve-line-drizzle';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Packet28-B — exchange.createFromOrder OWNING closure, dual-path
 * flag OFF ('exchange.create', granular key; never a coarse
 * 'exchange.writes'). The whole settlement tx runs in ONE
 * withTenant money tx; ExchangeService keeps ALL pre-tx logic
 * shared on both paths (original load + status gate, returning-leg
 * resolution, product availability gate, recalculate pricing,
 * displayId mint — its own 'exchange.display-id' counter tx,
 * recorded-paid dialog gate) and ALL post-commit legs (events,
 * analytics invalidation, findById return read). Selection happens
 * only at the $transaction boundary; flag OFF = Prisma path
 * byte-identical. Packet24-E refused this closure for missing SQL
 * leaves; packet28-B lands them: reserveLineInTx +
 * verifyStockForOrderInTx (stock/reserve-line-drizzle, extracted
 * from the packet26-D orders-create twin) and createReturnInTx
 * (returns leaf extract) JOIN this tx — no leg splits pools.
 *
 * Exactly-once: the ORIGINAL order row is locked FOR UPDATE
 * (tenant-predicated) for the whole tx, exactly as Prisma; parallel
 * exchanges serialise and the loser re-reads sibling credit/refund
 * sums AFTER the winner commits, so paid credit is consumed at
 * most once. Money (DEC-13): DB sums ::text exact, DTO numbers via
 * String(n) with non-finite rejection, settlement arithmetic in
 * bignumber unrounded, roundMoney HALF_UP 2dp ONCE per persisted
 * Decimal(10,2) field and for the shortfall/unused-credit split
 * (Prisma float round2 — 1.005-class divergence pinned). The
 * settlement return shape stays numbers (Number(exact)) exactly as
 * the Prisma path returns. Thresholds (> 0.005) compare exact.
 *
 * Pinned divergences vs the Prisma tx: tenant_id = $1 on every
 * statement (Prisma relied on RLS + id-only filters); client UUIDs
 * for order/items/payment/refund (item<->line mapping exact,
 * fixing the findFirst-by-product duplicate-line ambiguity);
 * DB-clock createdAt/updatedAt; largest-PAID source lookup is
 * ORDER BY amount DESC, id ASC (Prisma tie order unspecified) and
 * fails loud instead of catch->null (a missing payment table is a
 * deploy bug); 23505/23503 map to P2002/P2003-shaped errors so the
 * service displayId-conflict translation keeps working. Timeline
 * appends use jsonb || on the live row (appendOrderTimeline
 * semantics; entries never carry status='Delivered', so no
 * recognition refresh — same as Prisma path here).
 *
 * SQL-first (DEC-1): parameterized pure SQL on tx.query. Errors
 * surface; no silent Prisma fallback.
 */

const MONEY_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'money',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

const EXCHANGE_CREATE_KEY = 'exchange.create' as ClosureKey;

export function selectExchangeCreate(
  flags: ClosureFlagsService | undefined,
  repository: ExchangeCreateDrizzleRepository | undefined,
): { repository: ExchangeCreateDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(EXCHANGE_CREATE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "exchange.create" is enabled but DatabaseService is not ' +
        'wired into ExchangeModule; refusing to silently fall back ' +
        'to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

export interface ExchangeCreateContext {
  original: {
    id: string;
    displayId: string;
    statusName: string;
    customerId: string | null;
    customerEmail: string | null;
    customerPhone: string | null;
    customerFirstName: string | null;
    customerLastName: string | null;
    customerCity: string | null;
    customerState: string | null;
    customerZip: string | null;
    customerCountry: string | null;
    guestName: string | null;
    guestPhone: string | null;
    shippingAddress: unknown;
  };
  mode: 'FULL' | 'PARTIAL';
  displayId: string;
  items: { productId: string; variantId?: string | null; quantity: number; price: number }[];
  shipping: number;
  discount: number;
  discountType: string;
  subtotal: number;
  total: number;
  paymentOptionType: string;
  customerNotes: string | null;
  officeNotes: string | null;
  actor: { userId: string; email: string };
  nowIso: string;
  paidConfirmed: number | null;
  paidAdjustmentReason: string | null;
  returningItems: unknown[];
  returnReason: string | null;
  resolveStockDecision: ResolveStockDecision;
}

export interface ExchangeCreateOutcome {
  exchangeId: string;
  exchangeDisplayId: string;
  settlement: {
    originalPaid: number;
    recordedPaid: number;
    paidConfirmed: number | null;
    paidAdjustmentReason: string | null;
    availableCredit: number;
    exchangeTotal: number;
    creditApplied: number;
    delta: number;
    status: 'SETTLED_DUE' | 'SETTLED_EXACT' | 'SETTLED_REFUND';
    refundId: string | null;
  };
  returnRecord: Record<string, unknown>;
}

const exactNum = (n: number): MoneyValue => {
  if (!Number.isFinite(n))
    throw new BadRequestException(`Non-finite amount: ${String(n)}`);
  return money(String(n));
};
const persist = (v: MoneyValue): string => moneyToString(roundMoney(v));
const asNumber = (v: MoneyValue): number => Number(v.toString());
const ZERO = money('0');
const EPS = money('0.005');

function codedError(code: string, message: string): Error {
  return new Prisma.PrismaClientKnownRequestError(message, {
    code,
    clientVersion: 'packet28b',
  });
}

export class ExchangeCreateDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async createExchange(
    tenantId: string,
    ctx: ExchangeCreateContext,
  ): Promise<ExchangeCreateOutcome> {
    try {
      return await this.database.withTenant(
        tenantId,
        (tx) => this.createInTx(tx, tenantId, ctx),
        MONEY_OPTIONS,
      );
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === '23505')
        throw codedError('P2002', 'Unique constraint failed (Exchange.create)');
      if (code === '23503')
        throw codedError('P2003', 'Foreign key constraint failed (Exchange.create)');
      throw err;
    }
  }

  private async createInTx(
    tx: { query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> },
    tenantId: string,
    ctx: ExchangeCreateContext,
  ): Promise<ExchangeCreateOutcome> {
    const { original, actor } = ctx;
    // Money-integrity atomic guard: lock the ORIGINAL order row.
    const locked = await tx.query(
      `SELECT o.id FROM "Order" o
       WHERE o.tenant_id = $1 AND o.id = $2 FOR UPDATE`,
      [tenantId, original.id],
    );
    if (!locked[0]) throw new BadRequestException('Order not found');

    const freshRows = await tx.query(
      `SELECT sum(amount)::text AS total FROM "Payment"
       WHERE tenant_id = $1 AND "orderId" = $2 AND status::text = 'PAID'`,
      [tenantId, original.id],
    );
    const freshRecordedPaid = money((freshRows[0]?.total as string) ?? '0');
    const paidConfirmed =
      ctx.paidConfirmed === null ? null : exactNum(ctx.paidConfirmed);
    if (
      paidConfirmed !== null &&
      paidConfirmed.minus(freshRecordedPaid).abs().isGreaterThan(EPS) &&
      !ctx.paidAdjustmentReason
    ) {
      throw new BadRequestException(
        `paidConfirmed (${ctx.paidConfirmed}) differs from recorded payments (${asNumber(freshRecordedPaid)}) — ` +
          `provide paidAdjustmentReason explaining the difference.`,
      );
    }
    const effectivePaid = paidConfirmed ?? freshRecordedPaid;

    const statusRows = await tx.query(
      `SELECT id, name FROM "OrderStatus"
       WHERE tenant_id = $1 AND name = ANY($2::text[])`,
      [tenantId, ['Confirmed', 'Return Pending']],
    );
    const confirmed = statusRows.find((r) => r.name === 'Confirmed');
    const returnPending = statusRows.find((r) => r.name === 'Return Pending');
    if (!confirmed || !returnPending) {
      throw new Error('Order status configuration is incomplete');
    }

    const exchangeId = randomUUID();
    const subtotal = exactNum(ctx.subtotal);
    const total = exactNum(ctx.total);
    await tx.query(
      `INSERT INTO "Order" (
         tenant_id, id, "displayId", kind, "exchangeOfOrderId",
         "exchangeScope", "statusId", source, subtotal,
         "shippingCharge", discount, "discountType", total,
         "paymentOptionType", "paymentStatus", "customerId",
         "customerEmail", "customerPhone", "customerFirstName",
         "customerLastName", "customerCity", "customerState",
         "customerZip", "customerCountry", "guestName", "guestPhone",
         "shippingAddress", "billingAddress", "paymentProof",
         "ingestFlags", "customerNotes", "officeNotes", timeline,
         "createdAt", "updatedAt")
       VALUES ($1,$2,$3,'EXCHANGE'::"OrderKind",$4,$5,$6,
         'MANUAL'::"OrderSource",$7::numeric,$8::numeric,$9::numeric,
         $10,$11::numeric,$12::"PaymentOptionType",
         'UNPAID'::"PaymentStatus",$13,$14,$15,$16,$17,$18,$19,$20,
         $21,$22,$23,$24::jsonb,'{}'::jsonb,'{}'::jsonb,'{}'::text[],
         $25,$26,$27::jsonb,${NOW_UTC},${NOW_UTC})`,
      [
        tenantId,
        exchangeId,
        ctx.displayId,
        original.id,
        ctx.mode,
        confirmed.id,
        persist(subtotal),
        persist(exactNum(ctx.shipping)),
        persist(exactNum(ctx.discount)),
        ctx.discountType,
        persist(total),
        ctx.paymentOptionType,
        original.customerId,
        original.customerEmail,
        original.customerPhone,
        original.customerFirstName,
        original.customerLastName,
        original.customerCity,
        original.customerState,
        original.customerZip,
        original.customerCountry,
        original.guestName,
        original.guestPhone,
        JSON.stringify(original.shippingAddress ?? null),
        ctx.customerNotes,
        ctx.officeNotes,
        JSON.stringify([
          {
            status: 'Confirmed',
            oldStatus: null,
            timestamp: ctx.nowIso,
            note: `Exchange Order created from ${original.displayId}.`,
            performedBy: actor.email,
          },
        ]),
      ],
    );

    const itemIds: string[] = [];
    for (const line of ctx.items) {
      const itemId = randomUUID();
      itemIds.push(itemId);
      await tx.query(
        `INSERT INTO "OrderItem" (
           tenant_id, id, "orderId", "productId", "variantId", quantity,
           price, "managedStockReserved", "managedStockDeducted",
           "createdAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7::numeric,false,false,${NOW_UTC})`,
        [
          tenantId,
          itemId,
          exchangeId,
          line.productId,
          line.variantId ?? null,
          line.quantity,
          persist(exactNum(line.price)),
        ],
      );
    }

    // Reserve stock exactly like a normal new order (§6).
    for (let i = 0; i < ctx.items.length; i++) {
      const line = ctx.items[i];
      await reserveLineInTx(tx, tenantId, ctx.resolveStockDecision, {
        productId: line.productId,
        variantId: line.variantId ?? null,
        quantity: line.quantity,
        reference: ctx.displayId,
        orderId: exchangeId,
        orderItemId: itemIds[i],
        performedBy: actor.email,
      });
    }

    // Confirm-time allocation parity (created directly Confirmed).
    await verifyStockForOrderInTx(
      tx,
      tenantId,
      ctx.resolveStockDecision,
      exchangeId,
    );

    await this.linkUnmatchedDispatches(tx, tenantId, original, exchangeId);

    // ── Settlement (§4), exact bignumber ────────────────────────
    const priorRows = await tx.query(
      `SELECT sum("exchangedCreditAmount")::text AS total FROM "Order"
       WHERE tenant_id = $1 AND "exchangeOfOrderId" = $2
         AND "exchangedCreditAmount" IS NOT NULL`,
      [tenantId, original.id],
    );
    const priorCredit = money((priorRows[0]?.total as string) ?? '0');
    const refundRows = await tx.query(
      `SELECT sum(amount)::text AS total FROM "Refund"
       WHERE tenant_id = $1 AND "orderId" = $2
         AND "exchangeOrderId" IS NOT NULL
         AND status = ANY($3::text[])`,
      [tenantId, original.id, ['pending', 'approved', 'completed']],
    );
    const priorRefunded = money((refundRows[0]?.total as string) ?? '0');

    const availableRaw = subMoney(
      subMoney(effectivePaid, priorCredit),
      priorRefunded,
    );
    const available = availableRaw.isGreaterThan(ZERO) ? availableRaw : ZERO;
    const creditApplied = available.isLessThan(total) ? available : total;

    if (
      !ctx.paidAdjustmentReason &&
      addMoney(addMoney(priorCredit, priorRefunded), creditApplied).isGreaterThan(
        addMoney(freshRecordedPaid, EPS),
      )
    ) {
      throw new BadRequestException(
        `Exchange credit (${asNumber(creditApplied)}) exceeds recorded payments (${asNumber(freshRecordedPaid)}) — ` +
          `provide paidAdjustmentReason explaining the difference.`,
      );
    }

    const shortfall = roundMoney(subMoney(total, creditApplied));
    const unusedCredit = roundMoney(subMoney(available, creditApplied));
    let status: ExchangeCreateOutcome['settlement']['status'];
    let delta = ZERO;
    if (shortfall.isGreaterThan(EPS)) {
      status = 'SETTLED_DUE';
      delta = shortfall;
    } else if (unusedCredit.isGreaterThan(EPS)) {
      status = 'SETTLED_REFUND';
      delta = unusedCredit;
    } else {
      status = 'SETTLED_EXACT';
    }

    const largestPaidId = async (): Promise<string | null> => {
      const rows = await tx.query(
        `SELECT id FROM "Payment"
         WHERE tenant_id = $1 AND "orderId" = $2 AND status::text = 'PAID'
         ORDER BY amount DESC, id ASC LIMIT 1`,
        [tenantId, original.id],
      );
      return (rows[0]?.id as string) ?? null;
    };

    let refundId: string | null = null;
    if (status === 'SETTLED_REFUND') {
      refundId = randomUUID();
      await tx.query(
        `INSERT INTO "Refund" (
           tenant_id, id, "orderId", amount, reason, status,
           "exchangeOrderId", "sourcePaymentId", notes,
           "createdAt", "updatedAt")
         VALUES ($1,$2,$3,$4::numeric,$5,'pending',$6,$7,$8,
           ${NOW_UTC},${NOW_UTC})`,
        [
          tenantId,
          refundId,
          original.id,
          persist(unusedCredit),
          `Exchange ${exchangeId} unused credit refund`,
          exchangeId,
          await largestPaidId(),
          `Settlement refund for exchange against ${original.displayId}.`,
        ],
      );
    }

    await tx.query(
      `UPDATE "Order" SET "exchangedCreditAmount" = $3::numeric,
         "settlementStatus" = $4, "settlementDelta" = $5::numeric,
         "settlementSettledAt" = $6::timestamp, "updatedAt" = ${NOW_UTC}
       WHERE tenant_id = $1 AND id = $2`,
      [
        tenantId,
        exchangeId,
        persist(creditApplied),
        status,
        persist(delta),
        status === 'SETTLED_EXACT' ? ctx.nowIso : null,
      ],
    );
    await tx.query(
      `UPDATE "Order" SET timeline =
         COALESCE(timeline, '[]'::jsonb) || $3::jsonb,
         "updatedAt" = ${NOW_UTC}
       WHERE tenant_id = $1 AND id = $2`,
      [
        tenantId,
        exchangeId,
        JSON.stringify([
          {
            type: 'settlement',
            visibility: 'private',
            timestamp: ctx.nowIso,
            note:
              `Settlement vs ${original.displayId}: paid ৳${asNumber(effectivePaid)} ` +
              `(recorded ৳${asNumber(freshRecordedPaid)}` +
              (paidConfirmed !== null
                ? `, confirmed ৳${ctx.paidConfirmed}${ctx.paidAdjustmentReason ? ` — ${ctx.paidAdjustmentReason}` : ''}`
                : '') +
              `), credit available ৳${asNumber(available)}, ` +
              `applied ৳${asNumber(creditApplied)}, exchange total ৳${ctx.total}, ` +
              (status === 'SETTLED_DUE'
                ? `collect ৳${asNumber(delta).toFixed(2)}.`
                : status === 'SETTLED_REFUND'
                  ? `refund ৳${asNumber(delta).toFixed(2)} of unused credit.`
                  : 'fully settled, nothing to collect or refund.'),
            performedBy: actor.email,
          },
        ]),
      ],
    );

    // Transfer-linked payment row (hardening 4).
    if (creditApplied.isGreaterThan(ZERO)) {
      await tx.query(
        `INSERT INTO "Payment" (
           tenant_id, id, "orderId", "gatewayCode", account, amount,
           "appliedCreditAmount", status, "sourceOrderId",
           "sourcePaymentId", "recordedBy", "submittedBy",
           "verifiedBy", "verifiedAt", "recordedAt", notes, "createdAt")
         VALUES ($1,$2,$3,'exchange_transfer','exchange_transfer',
           $4::numeric,NULL,'PAID'::"PaymentStatus",$5,$6,$7,$7,$8,
           $9::timestamp,$9::timestamp,$10,${NOW_UTC})`,
        [
          tenantId,
          randomUUID(),
          exchangeId,
          persist(creditApplied),
          original.id,
          await largestPaidId(),
          `staff:${actor.userId}`,
          actor.userId,
          ctx.nowIso,
          `Credit transferred from ${original.displayId} ` +
            `(recorded paid ${asNumber(freshRecordedPaid)}` +
            (paidConfirmed !== null ? `, confirmed ${ctx.paidConfirmed}` : '') +
            `, applied ${asNumber(creditApplied)})` +
            (ctx.paidAdjustmentReason ? ` — ${ctx.paidAdjustmentReason}` : ''),
        ],
      );
    }

    // Return(EXCHANGE) leg — same tx, never a phantom Order.
    const returnOutcome = await createReturnInTx(tx, tenantId, {
      orderId: original.id,
      type: 'EXCHANGE',
      source: 'EXCHANGE',
      items: ctx.returningItems,
      reason: ctx.returnReason ?? `Exchange ${ctx.displayId} return leg`,
      exchangeOrderId: exchangeId,
      performedBy: actor.email,
    });

    // Original → Return Pending (§5).
    await tx.query(
      `UPDATE "Order" SET "statusId" = $3, "updatedAt" = ${NOW_UTC}
       WHERE tenant_id = $1 AND id = $2`,
      [tenantId, original.id, returnPending.id],
    );
    await tx.query(
      `UPDATE "Order" SET timeline =
         COALESCE(timeline, '[]'::jsonb) || $3::jsonb,
         "updatedAt" = ${NOW_UTC}
       WHERE tenant_id = $1 AND id = $2`,
      [
        tenantId,
        original.id,
        JSON.stringify([
          {
            status: 'Return Pending',
            oldStatus: original.statusName,
            timestamp: ctx.nowIso,
            note: `Exchange Order ${ctx.displayId} created — original goods are being returned. Stock restores on return receipt.`,
            performedBy: actor.email,
          },
        ]),
      ],
    );

    return {
      exchangeId,
      exchangeDisplayId: ctx.displayId,
      settlement: {
        originalPaid: asNumber(effectivePaid),
        recordedPaid: asNumber(freshRecordedPaid),
        paidConfirmed: ctx.paidConfirmed,
        paidAdjustmentReason: ctx.paidAdjustmentReason,
        availableCredit: asNumber(available),
        exchangeTotal: ctx.total,
        creditApplied: asNumber(creditApplied),
        delta: asNumber(delta),
        status,
        refundId,
      },
      returnRecord: returnOutcome.ret,
    };
  }

  /** linkUnmatchedDispatches twin (owner design, 2026-11-01). */
  private async linkUnmatchedDispatches(
    tx: { query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> },
    tenantId: string,
    original: { id: string; displayId: string },
    exchangeOrderId: string,
  ): Promise<void> {
    const unmatched = await tx.query(
      `SELECT id, courier::text AS courier, "courierInvoiceRef"
       FROM "Dispatch"
       WHERE tenant_id = $1 AND "orderId" IS NULL
         AND "courierInvoiceRef" IS NOT NULL
       ORDER BY "createdAt" ASC, id ASC`,
      [tenantId],
    );
    if (unmatched.length === 0) return;
    const target = normalizeInvoiceForCompare(original.displayId);
    const attachedCouriers = new Set<string>();
    for (const row of unmatched) {
      const courier = row.courier as string;
      if (attachedCouriers.has(courier)) continue;
      if (
        !row.courierInvoiceRef ||
        normalizeInvoiceForCompare(row.courierInvoiceRef as string) !== target
      ) {
        continue;
      }
      const ownRows = await tx.query(
        `SELECT count(*)::int AS n FROM "Dispatch"
         WHERE tenant_id = $1 AND "orderId" = $2
           AND courier::text = $3 AND "consignmentId" IS NOT NULL`,
        [tenantId, original.id, courier],
      );
      if (Number(ownRows[0]?.n ?? 0) === 0) continue;
      await tx.query(
        `UPDATE "Dispatch" SET "orderId" = $3, "updatedAt" = ${NOW_UTC}
         WHERE tenant_id = $1 AND id = $2 AND "orderId" IS NULL`,
        [tenantId, row.id, exchangeOrderId],
      );
      attachedCouriers.add(courier);
    }
  }
}
