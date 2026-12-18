import {
  PRICING_CONFIG_MONEY_CLOSURE,
  PRICING_MONEY_CLOSURE,
  pricingMoneyEnabled,
  runPricingMoney,
} from './pricing.money.drizzle';

/**
 * pricing.money / pricing-config.money unit proof (P6-C):
 * flag fail-to-Prisma pre-registration, operator-identity
 * fail-closed. Real-DB conditional-guard/audit proof is
 * pricing-money.golden.spec.ts (embedded PG).
 */
describe('pricingMoneyEnabled (fail-to-Prisma)', () => {
  const flags = (known: string[], enabled: boolean) =>
    ({
      snapshot: () => known.map((key) => ({ key })),
      isEnabled: () => enabled,
    }) as never;

  it('is off without deps, before registration, and when flag off', () => {
    expect(pricingMoneyEnabled({}, PRICING_MONEY_CLOSURE)).toBe(false);
    expect(
      pricingMoneyEnabled(
        { platformDb: {} as never, closureFlags: flags([], true) },
        PRICING_MONEY_CLOSURE,
      ),
    ).toBe(false);
    expect(
      pricingMoneyEnabled(
        {
          platformDb: {} as never,
          closureFlags: flags([PRICING_MONEY_CLOSURE], false),
        },
        PRICING_MONEY_CLOSURE,
      ),
    ).toBe(false);
    // The two money closures gate independently.
    expect(
      pricingMoneyEnabled(
        {
          platformDb: {} as never,
          closureFlags: flags([PRICING_MONEY_CLOSURE], true),
        },
        PRICING_CONFIG_MONEY_CLOSURE,
      ),
    ).toBe(false);
  });

  it('is on only when registered and enabled', () => {
    expect(
      pricingMoneyEnabled(
        {
          platformDb: {} as never,
          closureFlags: flags([PRICING_CONFIG_MONEY_CLOSURE], true),
        },
        PRICING_CONFIG_MONEY_CLOSURE,
      ),
    ).toBe(true);
  });
});

describe('runPricingMoney identity', () => {
  it('fails closed without an operator actor with role', () => {
    const deps = { platformDb: {} as never, closureFlags: {} as never };
    const audit = { action: 'x', entity: 'Y', entityId: null };
    expect(() =>
      runPricingMoney(deps, 'pricing.money', undefined, audit, async () => 1),
    ).toThrow('Operator identity with role is required for this write');
    expect(() =>
      runPricingMoney(
        deps,
        'pricing.money',
        { id: 'op-1', role: '' },
        audit,
        async () => 1,
      ),
    ).toThrow('Operator identity with role is required for this write');
  });
});
