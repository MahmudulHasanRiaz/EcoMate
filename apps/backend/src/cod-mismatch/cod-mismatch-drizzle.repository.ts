import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  divMoney,
  money,
  moneyToString,
  mulMoney,
  roundMoney,
  type MoneyValue,
} from '../common/finance/money';

/**
 * Drizzle path for cod-mismatch (packet16-H reads;
 * packet18-B writes, dual-path flag-off, categories pattern).
 * Reads ('cod-mismatch.reads'): listForOrder. Writes
 * ('cod-mismatch.writes', 4 sites): resolve only — existence
 * pre-read (orderId branch) + alert UPDATE + Order.timeline
 * read-modify-write, folded into ONE read-write withTenant tx
 * (Prisma legs were separate; folding removes the
 * resolved-but-no-timeline / timeline-P2025-after-resolve
 * partial states — a missing/other-tenant Order now rolls
 * the resolve back with coded P2025). Money columns are
 * never written here: courierAmount/systemDue pass through
 * RETURNING ::text -> Prisma.Decimal exact, no arithmetic.
 * Packet28 'cod-mismatch.recompute' (flag OFF): recompute
 * whole-method in ONE read-write withTenant tx (order row
 * FOR UPDATE serialises recomputes; Prisma legs were separate
 * statements — duplicate-open-alert / lost-timeline races
 * close). Money is EXACT bignumber (DEC-13): DB decimals
 * ::text, deriveOrderDue + receivedReturnValue replicated
 * with Money arithmetic (addon spread via divMoney), due
 * rounded ONCE HALF_UP 2dp at the persist/compare boundary.
 * Documented divergences from the float Prisma path:
 * sub-poisha due differences no longer raise/refresh an
 * alert (stored systemDue is Decimal(10,2) either way), and
 * timeline amounts print exact 2dp-trimmed text. Approval-
 * pending/exceptional dispatch skip + NULL courierAmount
 * skip preserved verbatim.
 * Missing/other-tenant alert on update -> coded P2025, raw
 * as Prisma surfaced it (no service catch).
 *
 * Shape pinned to Prisma's full-row findMany (no select):
 * tenantId, id, orderId, courier, consignmentId,
 * courierAmount, systemDue, status, resolvedBy, resolvedAt,
 * createdAt, updatedAt. Decimal(10,2) pinned ::text ->
 * Prisma.Decimal exact, never float; TIMESTAMP(3) AT TIME
 * ZONE 'UTC' to reproduce Prisma's wall-time-as-UTC reading.
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1):
 * $1 tenant id with explicit tenant_id = $1 defence in depth
 * on top of withTenant RLS. Ordering mirrors Prisma
 * (createdAt DESC) with id ASC tiebreaker only inside
 * Prisma-unspecified ties.
 *
 * Failure contract: errors surface; no silent Prisma
 * fallback. Selection lives in CodMismatchService via
 * ClosureFlagsService ('cod-mismatch.reads'); this repository
 * is flag-agnostic.
 */

export interface CodMismatchAlertRow {
  tenantId: string;
  id: string;
  orderId: string;
  courier: string;
  consignmentId: string;
  courierAmount: Prisma.Decimal;
  systemDue: Prisma.Decimal;
  status: string;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

type Row = Record<string, unknown>;

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const ALERT_COLS =
  `tenant_id AS "tenantId", id, "orderId", courier, ` +
  `"consignmentId", "courierAmount"::text AS "courierAmount", ` +
  `"systemDue"::text AS "systemDue", status, "resolvedBy", ` +
  `("resolvedAt" AT TIME ZONE 'UTC') AS "resolvedAt", ` +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

function mapAlert(row: Row): CodMismatchAlertRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    orderId: row.orderId as string,
    courier: row.courier as string,
    consignmentId: row.consignmentId as string,
    courierAmount: dec(row.courierAmount),
    systemDue: dec(row.systemDue),
    status: row.status as string,
    resolvedBy: row.resolvedBy as string | null,
    resolvedAt: date(row.resolvedAt),
    createdAt: date(row.createdAt) as Date,
    updatedAt: date(row.updatedAt) as Date,
  };
}

function codedError(code: string, message: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

const dec = (v: unknown) => new Prisma.Decimal(v as string);
const date = (v: unknown) =>
  v === null || v === undefined
    ? null
    : v instanceof Date
      ? v
      : new Date(v as string);

export class CodMismatchDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** All alerts for an order (open+resolved+cleared), newest first. */
  async listForOrder(
    tenantId: string,
    orderId: string,
  ): Promise<CodMismatchAlertRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${ALERT_COLS} FROM "CodMismatchAlert" ` +
            `WHERE tenant_id = $1 AND "orderId" = $2 ` +
            `ORDER BY "createdAt" DESC, id ASC`,
          [tenantId, orderId],
        );
        return rows.map(mapAlert);
      },
      READ_OPTIONS,
    );
  }

  /**
   * resolve leg: existence (orderId branch, service NotFound
   * parity) -> alert UPDATE ... RETURNING (0 rows -> P2025)
   * -> Order.timeline append (FOR UPDATE row lock; Prisma
   * read-modify-write had none — same result, no lost append
   * under concurrency) + Order.updatedAt bump (@updatedAt
   * parity), one tx. resolvedAt/timeline/updatedAt share the
   * one JS instant Prisma's two new Date() calls approximated.
   */
  async resolve(
    tenantId: string,
    alertId: string,
    userId: string,
    orderId?: string,
  ): Promise<CodMismatchAlertRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        if (orderId) {
          const existing = await tx.query(
            `SELECT id FROM "CodMismatchAlert" ` +
              `WHERE tenant_id = $1 AND id = $2 AND "orderId" = $3 LIMIT 1`,
            [tenantId, alertId, orderId],
          );
          if (existing.length === 0) {
            throw new NotFoundException(
              `COD alert ${alertId} not found for order ${orderId}`,
            );
          }
        }
        const now = new Date();
        const nowIso = now.toISOString();
        const rows = await tx.query(
          `UPDATE "CodMismatchAlert" SET status = $3, ` +
            `"resolvedBy" = $4, ` +
            `"resolvedAt" = ($5::timestamptz AT TIME ZONE 'UTC'), ` +
            `"updatedAt" = ($5::timestamptz AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND id = $2 ` +
            `RETURNING ${ALERT_COLS}`,
          [tenantId, alertId, 'resolved', userId, nowIso],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to update not found (CodMismatchAlert)',
          );
        }
        const alert = mapAlert(rows[0]);
        const orders = await tx.query(
          `SELECT timeline FROM "Order" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1 FOR UPDATE`,
          [tenantId, alert.orderId],
        );
        if (orders.length === 0) {
          throw codedError('P2025', 'Record to update not found (Order)');
        }
        const arr = Array.isArray(orders[0].timeline)
          ? [...(orders[0].timeline as unknown[])]
          : [];
        arr.push({
          event:
            `COD mismatch resolved by ${userId} ` + `(${alert.consignmentId})`,
          at: nowIso,
        });
        const updated = await tx.query(
          `UPDATE "Order" SET timeline = $3::jsonb, ` +
            `"updatedAt" = ($4::timestamptz AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
          [tenantId, alert.orderId, JSON.stringify(arr), nowIso],
        );
        if (updated.length === 0) {
          throw codedError('P2025', 'Record to update not found (Order)');
        }
        return alert;
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * recompute leg (packet28): order+payments+dispatches+items+
   * received returns -> exact due -> alert create/update/clear
   * + timeline appends, ONE tx. Missing/other-tenant order
   * returns [] (Prisma findFirst parity).
   */
  async recompute(
    tenantId: string,
    orderId: string,
  ): Promise<CodMismatchAlertRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const orders = await tx.query(
          `SELECT o.total::text AS total, ` +
            `o."paymentStatus"::text AS "paymentStatus", o.timeline, ` +
            `s.name AS "statusName" FROM "Order" o ` +
            `LEFT JOIN "OrderStatus" s ON s.tenant_id = o.tenant_id ` +
            `AND s.id = o."statusId" ` +
            `WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1 FOR UPDATE OF o`,
          [tenantId, orderId],
        );
        if (!orders[0]) return [];
        const order = orders[0];
        const [payments, dispatches, items, returns] = await Promise.all([
          tx.query(
            `SELECT amount::text AS amount, status::text AS status, ` +
              `"gatewayCode", "appliedCreditAmount"::text AS credit ` +
              `FROM "Payment" WHERE tenant_id = $1 AND "orderId" = $2 ` +
              `ORDER BY id ASC`,
            [tenantId, orderId],
          ),
          tx.query(
            `SELECT courier::text AS courier, "consignmentId", ` +
              `status::text AS status, "courierStatus", ` +
              `"courierAmount"::text AS "courierAmount" ` +
              `FROM "Dispatch" WHERE tenant_id = $1 AND "orderId" = $2 ` +
              `ORDER BY id ASC`,
            [tenantId, orderId],
          ),
          tx.query(
            `SELECT "productId", "variantId", price::text AS price, ` +
              `quantity, "addonAmount"::text AS "addonAmount" ` +
              `FROM "OrderItem" WHERE tenant_id = $1 AND "orderId" = $2 ` +
              `ORDER BY id ASC`,
            [tenantId, orderId],
          ),
          tx.query(
            `SELECT id, status::text AS status, ` +
              `("receivedAt" AT TIME ZONE 'UTC') AS "receivedAt", items ` +
              `FROM "Return" WHERE tenant_id = $1 AND "orderId" = $2 ` +
              `AND status::text = ANY($3) ORDER BY id ASC`,
            [tenantId, orderId, ['RECEIVED', 'RESTOCKED', 'CLOSED']],
          ),
        ]);
        const systemDue = exactOrderDue(order, payments, items, returns);
        const live = dispatches.filter(
          (d) =>
            d.status !== 'CANCELLED' &&
            !isUnsettledCourierStatus(d.courierStatus as string | null),
        );
        const nowIso = new Date().toISOString();
        const timeline = Array.isArray(order.timeline)
          ? [...(order.timeline as unknown[])]
          : [];
        let timelineDirty = false;
        const out: CodMismatchAlertRow[] = [];
        for (const d of live) {
          if (d.courierAmount === null || d.courierAmount === undefined)
            continue;
          const courierAmount = money(d.courierAmount as string);
          if (!courierAmount.eq(systemDue)) {
            const existing = await tx.query(
              `SELECT ${ALERT_COLS} FROM "CodMismatchAlert" ` +
                `WHERE tenant_id = $1 AND "orderId" = $2 ` +
                `AND "consignmentId" IS NOT DISTINCT FROM $3 ` +
                `AND status = 'open' ORDER BY "createdAt" ASC, id ASC LIMIT 1`,
              [tenantId, orderId, d.consignmentId ?? null],
            );
            const amountsChanged =
              !existing[0] ||
              !money(existing[0].courierAmount as string).eq(courierAmount) ||
              !money(existing[0].systemDue as string).eq(systemDue);
            const rows = existing[0]
              ? await tx.query(
                  `UPDATE "CodMismatchAlert" SET ` +
                    `"courierAmount" = $3::numeric, ` +
                    `"systemDue" = $4::numeric, ` +
                    `"updatedAt" = ($5::timestamptz AT TIME ZONE 'UTC') ` +
                    `WHERE tenant_id = $1 AND id = $2 ` +
                    `RETURNING ${ALERT_COLS}`,
                  [
                    tenantId,
                    existing[0].id,
                    moneyToString(courierAmount),
                    moneyToString(systemDue),
                    nowIso,
                  ],
                )
              : await tx.query(
                  `INSERT INTO "CodMismatchAlert" (tenant_id, id, ` +
                    `"orderId", courier, "consignmentId", ` +
                    `"courierAmount", "systemDue", status, ` +
                    `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, ` +
                    `$5, $6::numeric, $7::numeric, 'open', ` +
                    `($8::timestamptz AT TIME ZONE 'UTC'), ` +
                    `($8::timestamptz AT TIME ZONE 'UTC')) ` +
                    `RETURNING ${ALERT_COLS}`,
                  [
                    tenantId,
                    randomUUID(),
                    orderId,
                    String(d.courier),
                    d.consignmentId ?? null,
                    moneyToString(courierAmount),
                    moneyToString(systemDue),
                    nowIso,
                  ],
                );
            out.push(mapAlert(rows[0]));
            if (amountsChanged) {
              timeline.push({
                event:
                  `COD mismatch raised: courier ৳${fmtMoney(courierAmount)} ` +
                  `vs due ৳${fmtMoney(systemDue)} (${d.consignmentId})`,
                at: nowIso,
              });
              timelineDirty = true;
            }
          }
        }
        const open = await tx.query(
          `SELECT id, "consignmentId" FROM "CodMismatchAlert" ` +
            `WHERE tenant_id = $1 AND "orderId" = $2 AND status = 'open' ` +
            `ORDER BY "createdAt" ASC, id ASC`,
          [tenantId, orderId],
        );
        for (const a of open) {
          const stillMismatched = live.some(
            (d) =>
              d.consignmentId === a.consignmentId &&
              d.courierAmount !== null &&
              d.courierAmount !== undefined &&
              !money(d.courierAmount as string).eq(systemDue),
          );
          if (!stillMismatched) {
            await tx.query(
              `UPDATE "CodMismatchAlert" SET status = 'cleared', ` +
                `"updatedAt" = ($3::timestamptz AT TIME ZONE 'UTC') ` +
                `WHERE tenant_id = $1 AND id = $2`,
              [tenantId, a.id, nowIso],
            );
          }
        }
        if (timelineDirty) {
          await tx.query(
            `UPDATE "Order" SET timeline = $3::jsonb, ` +
              `"updatedAt" = ($4::timestamptz AT TIME ZONE 'UTC') ` +
              `WHERE tenant_id = $1 AND id = $2`,
            [tenantId, orderId, JSON.stringify(timeline), nowIso],
          );
        }
        return out;
      },
      WRITE_OPTIONS,
    );
  }
}

/** Exact-money twin of deriveOrderDue + receivedReturnValue
 * (common/finance): same branch semantics, Money arithmetic,
 * rounded once HALF_UP 2dp at the persist boundary. */
function exactOrderDue(
  order: Row,
  payments: Row[],
  items: Row[],
  returns: Row[],
): MoneyValue {
  let paid = money('0');
  let credit = money('0');
  let hasQualifyingPaidRow = false;
  for (const p of payments) {
    if (String(p.status) !== 'PAID') continue;
    if (p.gatewayCode === 'courier_settlement') continue;
    hasQualifyingPaidRow = true;
    paid = paid.plus(money(p.amount as string));
    if (p.credit !== null && p.credit !== undefined)
      credit = credit.plus(money(p.credit as string));
  }
  const received = exactReceivedReturnValue(items, returns);
  const rowLessPaid =
    String(order.paymentStatus ?? '') === 'PAID' && !hasQualifyingPaidRow;
  if (order.statusName === 'Cancelled' || rowLessPaid) return money('0.00');
  const due = money(order.total as string)
    .minus(paid)
    .minus(credit)
    .minus(received);
  return roundMoney(due.isNegative() ? money('0') : due);
}

function exactReceivedReturnValue(items: Row[], returns: Row[]): MoneyValue {
  const remaining = items.map((i) => Math.max(0, Number(i.quantity) || 0));
  const ordered = returns
    .map((r) => ({
      r,
      at: r.receivedAt ? new Date(r.receivedAt as string) : null,
    }))
    .sort((a, b) => {
      if (!a.at && !b.at) return 0;
      if (!a.at) return -1;
      if (!b.at) return 1;
      return a.at.getTime() - b.at.getTime();
    });
  let value = money('0');
  for (const { r } of ordered) {
    const lines = Array.isArray(r.items) ? r.items : [];
    for (const raw of lines) {
      if (!raw || typeof raw !== 'object') continue;
      const line = raw as Record<string, unknown>;
      const productId =
        typeof line.productId === 'string' ? line.productId : null;
      const variantId =
        typeof line.variantId === 'string' ? line.variantId : null;
      const qty = Number(line.quantity);
      if (productId === null || !Number.isFinite(qty) || qty <= 0) continue;
      const candidates = items
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => item.productId === productId);
      if (candidates.length === 0) continue;
      let index: number;
      if (variantId !== null) {
        index =
          candidates.find(({ item }) => item.variantId === variantId)?.index ??
          -1;
      } else {
        const simple = candidates.find(({ item }) => !item.variantId);
        index = simple
          ? simple.index
          : candidates.length === 1
            ? candidates[0].index
            : -1;
      }
      if (index < 0) continue;
      const take = Math.min(qty, remaining[index]);
      if (take <= 0) continue;
      remaining[index] -= take;
      const orderLine = items[index];
      value = value.plus(mulMoney(orderLine.price as string, String(take)));
      const lineQty = Number(orderLine.quantity) || 0;
      if (lineQty > 0 && orderLine.addonAmount != null) {
        const perUnit = divMoney(
          orderLine.addonAmount as string,
          String(lineQty),
        );
        value = value.plus(perUnit.times(String(take)));
      }
    }
  }
  return value;
}

/** JS-number-shaped exact text (100.50 -> "100.5", 100.00 -> "100"). */
function fmtMoney(v: MoneyValue): string {
  const s = moneyToString(roundMoney(v));
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

/** Task-10 unsettled guard, verbatim from the service copy. */
function isUnsettledCourierStatus(status: string | null | undefined): boolean {
  const s = String(status ?? '')
    .trim()
    .toLowerCase();
  if (!s) return false;
  if (s === 'exceptional') return true;
  return s.endsWith('_approval_pending');
}

/** Packet28 selection: 'cod-mismatch.recompute' (flag OFF). */
export function selectCodMismatchRecompute(
  flags: ClosureFlagsService | undefined,
  repository: CodMismatchDrizzleRepository | undefined,
): { repository: CodMismatchDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('cod-mismatch.recompute' as ClosureKey, tenantId))
    return null;
  if (!repository) {
    throw new Error(
      'Closure "cod-mismatch.recompute" is enabled but ' +
        'DatabaseService is not wired into CodMismatchModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}
