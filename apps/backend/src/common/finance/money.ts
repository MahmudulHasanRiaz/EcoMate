import BigNumber from 'bignumber.js';

/**
 * Money arithmetic — DEC-13 (Boss approved bignumber.js 2026-12-17).
 * PREP ONLY: no money path uses this yet; flip requires golden
 * zero-diff vs Prisma.Decimal (money.spec.ts) + money-batch gate.
 *
 * Why bignumber.js: add/sub/mul are always exact (precision loss only
 * in division). Prisma.Decimal (decimal.js, precision 20 significant
 * digits) silently rounds large add/mul — golden spec pins the exact
 * divergence cases; bignumber's exact result is the correct one.
 *
 * Rules:
 * - Money travels as exact decimal string end-to-end (pg numeric).
 * - JS `number` input is REJECTED (float already lost precision).
 * - Division: DECIMAL_PLACES=40 internal, result pinned to 20
 *   significant digits ROUND_HALF_UP — byte-identical to
 *   Prisma.Decimal division (decimal.js precision=20) at every
 *   magnitude, golden-proven. Rounding-once to money dp happens
 *   only at roundMoney() boundary.
 * - Rounding-once: intermediate results stay unrounded; roundMoney()
 *   is called once at the named boundary (persist/display), HALF_UP
 *   2dp unless a site documents otherwise.
 * - Division by zero / non-finite input THROWS (fail loud) — a
 *   deliberate divergence from Prisma.Decimal returning Infinity.
 */
export const Money = BigNumber.clone({
  DECIMAL_PLACES: 40, // internal; divMoney pins 20 sig digits (below)
  ROUNDING_MODE: BigNumber.ROUND_HALF_UP,
});

export type MoneyValue = InstanceType<typeof Money>;
export type MoneyInput = string | MoneyValue | { toString(): string };

export function money(input: MoneyInput): MoneyValue {
  if (typeof input === 'number') {
    throw new TypeError(
      'money(): JS number input rejected — pass exact decimal string',
    );
  }
  let value: MoneyValue;
  try {
    value = new Money(typeof input === 'string' ? input : input.toString());
  } catch {
    throw new TypeError(`money(): invalid input ${String(input)}`);
  }
  if (!value.isFinite()) {
    throw new TypeError(`money(): non-finite input ${String(input)}`);
  }
  return value;
}

export const addMoney = (a: MoneyInput, b: MoneyInput): MoneyValue =>
  money(a).plus(money(b));
export const subMoney = (a: MoneyInput, b: MoneyInput): MoneyValue =>
  money(a).minus(money(b));
export const mulMoney = (a: MoneyInput, b: MoneyInput): MoneyValue =>
  money(a).times(money(b));

export function divMoney(a: MoneyInput, b: MoneyInput): MoneyValue {
  const divisor = money(b);
  if (divisor.isZero()) throw new RangeError('divMoney(): division by zero');
  return money(a)
    .dividedBy(divisor)
    .precision(20, BigNumber.ROUND_HALF_UP);
}

/** Rounding-once boundary: HALF_UP, default 2dp (taka/poisha). */
export function roundMoney(
  input: MoneyInput,
  decimalPlaces = 2,
): MoneyValue {
  return money(input).decimalPlaces(
    decimalPlaces,
    BigNumber.ROUND_HALF_UP,
  );
}

/** Canonical persist/JSON string: same shape as Prisma.Decimal JSON. */
export const moneyToString = (input: MoneyInput): string =>
  money(input).toString();
