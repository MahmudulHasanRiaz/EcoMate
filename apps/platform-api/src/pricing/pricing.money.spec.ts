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
describe('pricingMoneyEnabled (SQL-only: platformDb presence)', () => {
  it('is off without platformDb, on with it (closure flags removed)', () => {
    expect(pricingMoneyEnabled({}, PRICING_MONEY_CLOSURE)).toBe(false);
    expect(
      pricingMoneyEnabled({ platformDb: {} as never }, PRICING_MONEY_CLOSURE),
    ).toBe(true);
    expect(
      pricingMoneyEnabled(
        { platformDb: {} as never },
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
