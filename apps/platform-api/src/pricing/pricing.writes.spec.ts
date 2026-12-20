import {
  PRICING_CONFIG_WRITES_CLOSURE,
  PRICING_WRITES_CLOSURE,
  decimalText,
  pricingWritesEnabled,
  runPricingWrite,
} from './pricing.writes.drizzle';

/**
 * pricing.writes / pricing-config.writes unit proof (P5-C):
 * exact-money rounding-once, flag fail-to-Prisma pre-registration,
 * operator-identity fail-closed. Real-DB shape/audit proof is
 * pricing-writes.golden.spec.ts (embedded PG).
 */
describe('decimalText (bignumber rounding-once, HALF_UP)', () => {
  it('rounds once at the column scale', () => {
    expect(decimalText(2.005, 2)).toBe('2.01');
    expect(decimalText(2.004, 2)).toBe('2.00');
    expect(decimalText(1.23455, 4)).toBe('1.2346');
    expect(decimalText(0.1234565, 6)).toBe('0.123457');
    expect(decimalText(499, 2)).toBe('499.00');
    expect(decimalText(0, 4)).toBe('0.0000');
    // No float drift: 0.1 + 0.2 class inputs arrive as their
    // shortest decimal text, never binary-expanded.
    expect(decimalText(0.30000000000000004, 2)).toBe('0.30');
  });

  it('rejects non-finite input', () => {
    expect(() => decimalText(Number.NaN, 2)).toThrow(
      'Amount must be a finite number',
    );
    expect(() => decimalText(Number.POSITIVE_INFINITY, 2)).toThrow(
      'Amount must be a finite number',
    );
  });
});

describe('pricingWritesEnabled (fail-to-Prisma)', () => {
  const flags = (known: string[], enabled: boolean) =>
    ({
      snapshot: () => known.map((key) => ({ key })),
      isEnabled: () => enabled,
    }) as never;

  it('is off without deps, before registration, and when flag off', () => {
    expect(pricingWritesEnabled({}, PRICING_WRITES_CLOSURE)).toBe(false);
    expect(
      pricingWritesEnabled(
        { platformDb: {} as never, closureFlags: flags([], true) },
        PRICING_WRITES_CLOSURE,
      ),
    ).toBe(false);
    expect(
      pricingWritesEnabled(
        {
          platformDb: {} as never,
          closureFlags: flags([PRICING_WRITES_CLOSURE], false),
        },
        PRICING_WRITES_CLOSURE,
      ),
    ).toBe(false);
    // The two closures gate independently.
    expect(
      pricingWritesEnabled(
        {
          platformDb: {} as never,
          closureFlags: flags([PRICING_WRITES_CLOSURE], true),
        },
        PRICING_CONFIG_WRITES_CLOSURE,
      ),
    ).toBe(false);
  });

  it('is on only when registered and enabled', () => {
    expect(
      pricingWritesEnabled(
        {
          platformDb: {} as never,
          closureFlags: flags([PRICING_CONFIG_WRITES_CLOSURE], true),
        },
        PRICING_CONFIG_WRITES_CLOSURE,
      ),
    ).toBe(true);
  });
});

describe('runPricingWrite identity', () => {
  it('fails closed without an operator actor with role', () => {
    const deps = { platformDb: {} as never, closureFlags: {} as never };
    const audit = { action: 'x', entity: 'Y', entityId: null };
    expect(() =>
      runPricingWrite(deps, 'pricing.write', undefined, audit, async () => 1),
    ).toThrow('Operator identity with role is required for this write');
    expect(() =>
      runPricingWrite(
        deps,
        'pricing.write',
        { id: 'op-1', role: '' },
        audit,
        async () => 1,
      ),
    ).toThrow('Operator identity with role is required for this write');
  });
});
