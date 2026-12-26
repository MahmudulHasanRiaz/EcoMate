/**
 * Integer-paisa money for the POS terminal.
 *
 * Taka amounts cross the API as decimal numbers (2dp), but every
 * client-side computation — cart subtotal, discount, split-payment
 * reconciliation — runs in integer paisa so a sale can never drift by
 * a floating-point fraction (0.1 + 0.2 class) between what the cashier
 * sees, what the splits add up to, and what is sent. Conversion back
 * to taka happens once, at the payload/display edge.
 */

/** Decimal taka (number or typed string) → integer paisa, half-up. */
export function toPaisa(value: number | string): number {
  const raw = typeof value === 'number' ? value.toFixed(10) : value.trim();
  const match = /^(-?)(\d*)(?:\.(\d*))?$/.exec(raw);
  if (!match || (match[2] === '' && !match[3])) return NaN;
  const sign = match[1] === '-' ? -1 : 1;
  const whole = match[2] === '' ? 0 : parseInt(match[2], 10);
  const frac = (match[3] ?? '').padEnd(3, '0');
  let paisa = whole * 100 + parseInt(frac.slice(0, 2), 10);
  // Half-up on the third decimal (typed amounts beyond paisa).
  if (frac[2] >= '5') paisa += 1;
  return sign * paisa;
}

/** Integer paisa → decimal taka number for the API payload. */
export function fromPaisa(paisa: number): number {
  return Math.round(paisa) / 100;
}

/** Parse a cashier-typed amount; null when empty/invalid/negative. */
export function parseMoneyInput(value: string): number | null {
  if (!value.trim()) return null;
  const paisa = toPaisa(value);
  if (!Number.isFinite(paisa) || paisa < 0) return null;
  return paisa;
}

/** Percentage discount in paisa: percent may carry 2 decimals. */
export function percentDiscountPaisa(subtotalPaisa: number, percent: number): number {
  // Basis points keep the multiplication in integers.
  const basisPoints = Math.round(percent * 100);
  return Math.round((subtotalPaisa * basisPoints) / 10_000);
}

export function formatTaka(paisa: number): string {
  // -0 paisa (a fully-refunded/zeroed drawer) must read 0.00, never -0.00.
  const safe = Number.isFinite(paisa) && paisa !== 0 ? paisa : 0;
  return fromPaisa(safe).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** Taka amount for display: NaN/-0 collapse to 0 — never "৳-0". */
export function formatTakaAmount(amount: number): string {
  const safe = Number.isFinite(amount) && amount !== 0 ? amount : 0;
  return `৳${safe.toLocaleString('en-BD', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}
