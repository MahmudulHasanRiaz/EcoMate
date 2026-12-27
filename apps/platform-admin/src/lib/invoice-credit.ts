/**
 * Invoice balance + credit-note bounds (Lane D, cycle-next §4):
 * over-credit must be rejected before the request, a fully credited
 * invoice must not read "Paid ৳0", and balance never renders -0.
 */
export interface InvoiceAmounts {
  total: string | number;
  paidAmount?: number | null;
  creditAmount?: number | null;
  remaining?: number | null;
}

const num = (v: string | number | null | undefined): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** Balance still owed: server `remaining` wins, else total−paid−credit. */
export function invoiceBalance(inv: InvoiceAmounts): number {
  const raw =
    inv.remaining != null
      ? num(inv.remaining)
      : num(inv.total) - num(inv.paidAmount) - num(inv.creditAmount);
  // Clamp over-payment/over-credit and normalize -0 → 0.
  return raw > 0 ? Math.round(raw * 100) / 100 : 0;
}

/** Error string, or '' when the credit may be issued. */
export function validateCreditAmount(amountRaw: string, balance: number): string {
  const amount = Number(amountRaw);
  if (amountRaw.trim() === '' || !Number.isFinite(amount) || amount <= 0) {
    return 'Enter a credit amount greater than zero.';
  }
  if (balance <= 0) return 'This invoice has no balance left to credit.';
  if (amount > balance) {
    return `Credit cannot exceed the invoice balance (${balance.toFixed(2)}).`;
  }
  return '';
}

/** Display state when credits (not payments) settled the invoice. */
export function invoiceSettledLabel(inv: InvoiceAmounts & { status?: string }): string | null {
  if (invoiceBalance(inv) > 0) return null;
  if (num(inv.creditAmount) > 0 && num(inv.paidAmount) === 0) return 'Credited';
  if (num(inv.creditAmount) > 0) return 'Paid + credited';
  return null;
}

/**
 * Over-credit excess: credit issued beyond the invoice total
 * (INV-2612-0003: total ৳2, credit ৳6). Balance clamps to 0, so
 * without this the extra ৳4 was invisible (cycle-11).
 */
export function creditExcess(inv: InvoiceAmounts): number {
  const excess = num(inv.creditAmount) + num(inv.paidAmount) - num(inv.total);
  return excess > 0 ? Math.round(excess * 100) / 100 : 0;
}
