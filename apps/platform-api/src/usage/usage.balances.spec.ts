import {
  USAGE_BALANCES_CLOSURE,
  usageBalancesEnabled,
  usageValueText,
} from './usage.balances.drizzle';

/**
 * usage.balances unit proof (P6-C): exact Decimal(18,4) text,
 * negative/non-finite rejection (metering balance never goes
 * negative through this path), flag fail-to-Prisma. Real-DB
 * upsert/audit proof is pricing-money.golden.spec.ts.
 */
describe('usageValueText (bignumber rounding-once, HALF_UP 4dp)', () => {
  it('rounds once at the column scale', () => {
    expect(usageValueText(2.75)).toBe('2.7500');
    expect(usageValueText(1.23455)).toBe('1.2346');
    expect(usageValueText(1.23454)).toBe('1.2345');
    expect(usageValueText(0)).toBe('0.0000');
    expect(usageValueText(123456)).toBe('123456.0000');
  });

  it('rejects negative and non-finite values', () => {
    expect(() => usageValueText(-1)).toThrow(
      'Usage value must be a non-negative finite number',
    );
    expect(() => usageValueText(Number.NaN)).toThrow(
      'Usage value must be a non-negative finite number',
    );
    expect(() => usageValueText(Number.POSITIVE_INFINITY)).toThrow(
      'Usage value must be a non-negative finite number',
    );
  });
});

describe('usageBalancesEnabled (fail-to-Prisma)', () => {
  const flags = (known: string[], enabled: boolean) =>
    ({
      snapshot: () => known.map((key) => ({ key })),
      isEnabled: () => enabled,
    }) as never;

  it('is off without deps, before registration, and when flag off', () => {
    expect(usageBalancesEnabled({})).toBe(false);
    expect(
      usageBalancesEnabled({
        platformDb: {} as never,
        closureFlags: flags([], true),
      }),
    ).toBe(false);
    expect(
      usageBalancesEnabled({
        platformDb: {} as never,
        closureFlags: flags([USAGE_BALANCES_CLOSURE], false),
      }),
    ).toBe(false);
    // usage.writes registration does not enable balances.
    expect(
      usageBalancesEnabled({
        platformDb: {} as never,
        closureFlags: flags(['usage.writes'], true),
      }),
    ).toBe(false);
  });

  it('is on only when registered and enabled', () => {
    expect(
      usageBalancesEnabled({
        platformDb: {} as never,
        closureFlags: flags([USAGE_BALANCES_CLOSURE], true),
      }),
    ).toBe(true);
  });
});
