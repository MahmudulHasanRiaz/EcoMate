/**
 * Trusted-tenant postpaid security deposit — pure calculation
 * (Boss 2026-12-16).
 *
 * A trusted tenant (console-enabled '*' postpaid grant; the tenant
 * can never self-enable) pays each month's usage at month end. On
 * top of that, a security deposit is HELD at all times equal to the
 * tenant's highest monthly bill so far:
 *
 *   - enable with an initial estimated deposit of 900, paid upfront
 *     (held = 900, peak = 900);
 *   - month bill 1200 → pay 1200 usage + 300 deposit top-up = 1500,
 *     held becomes 1200;
 *   - month bill 800 → pay 800 only (held already covers the peak);
 *   - month bill 1500 → pay 1500 + 300 top-up = 1800, held = 1500.
 *
 * The deposit is not revenue and not taxed: it is held and
 * refundable on closure after all dues are settled. An unpaid
 * top-up already invoiced (OPEN invoice) is never charged twice —
 * `unpaidDepositDue` counts toward covering the required deposit
 * until it is paid (then it moves into `depositHeld`).
 */

export interface TrustedMonthEndInput {
  /** This month's usage bill (pre-tax subtotal). */
  monthBill: number;
  /** Deposit actually paid and currently held. */
  depositHeld: number;
  /** Highest monthly bill seen so far (seeded by the initial deposit). */
  peakMonthly: number;
  /** Deposit amounts already invoiced on OPEN invoices, not yet paid/applied. */
  unpaidDepositDue: number;
}

export interface TrustedMonthEndResult {
  /** Deposit that must be held after this month: max(peak, monthBill). */
  requiredDeposit: number;
  /** Extra deposit to invoice now (0 when held + unpaid already covers). */
  depositTopUpDue: number;
  /** monthBill + depositTopUpDue (tax, if any, applies to usage only). */
  totalDue: number;
  /** Peak after this month — persist on the grant. */
  newPeak: number;
}

/** Poisha-safe rounding to 2dp (same rule as InvoiceService). */
export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function computeTrustedMonthEnd(
  input: TrustedMonthEndInput,
): TrustedMonthEndResult {
  const monthBill = round2(Math.max(0, input.monthBill));
  const depositHeld = round2(Math.max(0, input.depositHeld));
  const peakMonthly = round2(Math.max(0, input.peakMonthly));
  const unpaidDepositDue = round2(Math.max(0, input.unpaidDepositDue));

  const requiredDeposit = round2(Math.max(peakMonthly, monthBill));
  const depositTopUpDue = round2(
    Math.max(0, requiredDeposit - depositHeld - unpaidDepositDue),
  );
  return {
    requiredDeposit,
    depositTopUpDue,
    totalDue: round2(monthBill + depositTopUpDue),
    newPeak: requiredDeposit,
  };
}
