/**
 * The ONE derived order-due formula.
 *
 * due = total − Σ(PAID customer payments) − applied customer credit
 *       − received return value
 *
 * Courier-settlement gateway rows are settlement bookkeeping, not customer
 * money, so they are never subtracted here (including in the COD-mismatch
 * alert's expected collectable). Received return value comes from
 * `receivedReturnValue()` over received Return rows (D1: totals unchanged).
 *
 * Row-less PAID: an order whose paymentStatus is PAID but which carries
 * no qualifying PAID customer payment row (e.g. an imported/channel
 * order marked paid without a Payment row ever being written) has due
 * 0 — the status is the record that the money was received, and showing
 * the full total as collectable would double-collect. When a qualifying
 * PAID row DOES exist the row formula stands unchanged, so a partial
 * row can never be masked by the status alone.
 */

export const COURIER_SETTLEMENT_GATEWAY = 'courier_settlement';

const PAID_STATUSES = new Set(['PAID']);

export interface DuePayment {
  amount: number | string;
  status: string;
  gatewayCode?: string | null;
  appliedCreditAmount?: number | string | null;
}

export interface OrderDueResult {
  paid: number;
  credit: number;
  receivedReturnValue: number;
  due: number;
}

function money(value: number | string | null | undefined): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export function deriveOrderDue(input: {
  total: number | string;
  payments?: DuePayment[] | null;
  receivedReturnValue?: number | string | null;
  cancelled?: boolean;
  /** Order.paymentStatus — PAID with no qualifying PAID row means due 0. */
  paymentStatus?: string | null;
}): OrderDueResult {
  const rows = Array.isArray(input.payments) ? input.payments : [];
  let paid = 0;
  let credit = 0;
  let hasQualifyingPaidRow = false;

  for (const p of rows) {
    if (!PAID_STATUSES.has(String(p.status))) continue;
    if (p.gatewayCode === COURIER_SETTLEMENT_GATEWAY) continue;
    hasQualifyingPaidRow = true;
    paid += money(p.amount);
    credit += money(p.appliedCreditAmount);
  }

  const returns = money(input.receivedReturnValue);
  const rowLessPaid =
    String(input.paymentStatus ?? '') === 'PAID' && !hasQualifyingPaidRow;
  const due =
    input.cancelled || rowLessPaid
      ? 0
      : Math.max(0, money(input.total) - paid - credit - returns);

  return { paid, credit, receivedReturnValue: returns, due };
}
