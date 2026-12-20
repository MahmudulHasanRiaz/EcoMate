import { Prisma } from '@prisma/client';
import {
  divMoney,
  moneyToString,
  mulMoney,
  roundMoney,
} from '../../common/finance/money';
import {
  calculateCommission,
  calculateCommissionMoney,
} from '../commission-math';
import { commissionsEngineDrizzle } from '../commission-engine-drizzle.repository';

/**
 * packet22-D: bignumber twin equivalence vs Prisma.Decimal +
 * pinned exact divergences + flag-off selector.
 */
describe('calculateCommissionMoney vs calculateCommission', () => {
  const cases: Array<{
    rule: Parameters<typeof calculateCommission>[0];
    order: { total: string; subtotal: string };
  }> = [
    // percent + cap
    {
      rule: {
        id: 'r',
        amountType: 'percent',
        amount: '5.00',
        valueBasis: 'order_total',
        minOrderAmount: null,
        capPerOrder: '40.00',
        minimumCount: null,
        thresholdPeriod: null,
      },
      order: { total: '1000.00', subtotal: '900.00' },
    },
    // percent subtotal, half-up boundary 2.675 -> 2.68
    {
      rule: {
        id: 'r',
        amountType: 'percent',
        amount: '5.00',
        valueBasis: 'subtotal',
        minOrderAmount: null,
        capPerOrder: null,
        minimumCount: null,
        thresholdPeriod: null,
      },
      order: { total: '60.00', subtotal: '53.50' },
    },
    // fixed below min gate
    {
      rule: {
        id: 'r',
        amountType: 'fixed',
        amount: '10.00',
        valueBasis: 'order_total',
        minOrderAmount: '500.00',
        capPerOrder: null,
        minimumCount: null,
        thresholdPeriod: null,
      },
      order: { total: '499.99', subtotal: '499.99' },
    },
    // rounds to zero -> null
    {
      rule: {
        id: 'r',
        amountType: 'percent',
        amount: '5.00',
        valueBasis: 'order_total',
        minOrderAmount: null,
        capPerOrder: null,
        minimumCount: null,
        thresholdPeriod: null,
      },
      order: { total: '0.08', subtotal: '0.08' },
    },
    // max Decimal(10,2) magnitudes
    {
      rule: {
        id: 'r',
        amountType: 'percent',
        amount: '99.99',
        valueBasis: 'order_total',
        minOrderAmount: null,
        capPerOrder: null,
        minimumCount: null,
        thresholdPeriod: null,
      },
      order: { total: '99999999.99', subtotal: '99999999.99' },
    },
    {
      rule: {
        id: 'r',
        amountType: 'percent',
        amount: '33.33',
        valueBasis: 'order_total',
        minOrderAmount: '0.01',
        capPerOrder: '99999999.99',
        minimumCount: null,
        thresholdPeriod: null,
      },
      order: { total: '99999999.99', subtotal: '1.00' },
    },
    // 0.01 boundary
    {
      rule: {
        id: 'r',
        amountType: 'fixed',
        amount: '0.01',
        valueBasis: 'order_total',
        minOrderAmount: null,
        capPerOrder: null,
        minimumCount: null,
        thresholdPeriod: null,
      },
      order: { total: '0.01', subtotal: '0.01' },
    },
  ];

  it.each(cases)('zero-diff %#', ({ rule, order }) => {
    const old = calculateCommission(rule, order);
    const fresh = calculateCommissionMoney(
      {
        amountType: rule.amountType,
        amount: String(rule.amount),
        valueBasis: rule.valueBasis,
        minOrderAmount:
          rule.minOrderAmount === null ? null : String(rule.minOrderAmount),
        capPerOrder:
          rule.capPerOrder === null ? null : String(rule.capPerOrder),
      },
      order,
    );
    if (old === null) {
      expect(fresh).toBeNull();
    } else {
      expect(fresh).toEqual({
        amount: old.amount.toString(),
        sourceAmount: old.sourceAmount.toString(),
        capApplied: old.capApplied,
      });
    }
  });

  it('pinned divergence: exact product vs Decimal 20-sig-digit mul', () => {
    // Reversal proportional path arithmetic: earning * ratio.
    // Exact product 50000000.004999... rounds DOWN to 50000000.00;
    // Prisma.Decimal rounds the product to 20 sig digits first
    // (50000000.005000000000) then HALF_UP to 50000000.01.
    const earning = '99999999.99';
    const ratio = '0.50000000010000000001';
    const old = new Prisma.Decimal(earning)
      .mul(new Prisma.Decimal(ratio))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
      .toString();
    const fresh = moneyToString(roundMoney(mulMoney(earning, ratio)));
    expect(old).toBe('50000000.01');
    expect(fresh).toBe('50000000');
  });

  it('divMoney ratio identical to Decimal division (20 sig digits)', () => {
    for (const [a, b] of [
      ['250.00', '1000.00'],
      ['1.00', '3.00'],
      ['99999999.99', '7.00'],
    ] as const) {
      expect(moneyToString(divMoney(a, b))).toBe(
        new Prisma.Decimal(a).div(new Prisma.Decimal(b)).toString(),
      );
    }
  });
});

describe('commissionsEngineDrizzle selector', () => {
  it('flag off / unwired flags + unwired database -> throws (no Prisma)', () => {
    expect(() => commissionsEngineDrizzle(undefined, undefined)).toThrow(
      'commissions.engine',
    );
    const flags = { isClosureEnabled: () => false } as never;
    expect(() => commissionsEngineDrizzle(undefined, flags)).toThrow(
      'commissions.engine',
    );
  });

  it('enabled but DatabaseService unwired -> throws, never silent Prisma', () => {
    const flags = { isClosureEnabled: () => true } as never;
    expect(() => commissionsEngineDrizzle(undefined, flags)).toThrow(
      'commissions.engine',
    );
  });
});
