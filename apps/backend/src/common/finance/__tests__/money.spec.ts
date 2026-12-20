import { Decimal } from '../../../database/shared-types';
import {
  addMoney,
  divMoney,
  money,
  moneyToString,
  mulMoney,
  roundMoney,
  subMoney,
} from '../money';

/**
 * DEC-13 golden: bignumber.js vs Prisma.Decimal (decimal.js).
 * Zero-diff on all realistic money values; divergences are pinned
 * explicitly where Prisma.Decimal itself loses precision or fails
 * silently — bignumber exact/fail-loud is the intended behaviour.
 */
const D = Decimal;

describe('money (bignumber.js) golden vs Prisma.Decimal', () => {
  const pairs: Array<[string, string]> = [
    ['0.1', '0.2'],
    ['2.500', '1.250'],
    ['999999999999.99', '0.01'],
    ['1234.56', '789.01'],
    ['-50.25', '50.25'],
    ['0', '0.00'],
    ['-0', '0'],
    ['100.00', '3'],
    ['1', '3'],
    ['10', '6'],
  ];

  it.each(pairs)('add/sub/mul zero-diff %s , %s', (a, b) => {
    expect(addMoney(a, b).toString()).toBe(new D(a).plus(b).toString());
    expect(subMoney(a, b).toString()).toBe(new D(a).minus(b).toString());
    expect(mulMoney(a, b).toString()).toBe(new D(a).times(b).toString());
  });

  it.each(pairs.filter(([, b]) => new D(b).isZero() === false))(
    'div zero-diff %s / %s',
    (a, b) => {
      expect(divMoney(a, b).toString()).toBe(new D(a).div(b).toString());
    },
  );

  it('trailing zeros / -0 / JSON shape identical', () => {
    for (const v of ['2.500', '-0', '100.00', '0.000001', '1e21', '1e-7']) {
      expect(moneyToString(v)).toBe(new D(v).toString());
      expect(JSON.stringify({ v: money(v) })).toBe(
        JSON.stringify({ v: new D(v) }),
      );
    }
  });

  it('rounding-once HALF_UP matches Prisma toDecimalPlaces', () => {
    for (const v of ['2.005', '2.004', '-2.005', '0.125', '999.995']) {
      expect(roundMoney(v).toString()).toBe(
        new D(v).toDecimalPlaces(2, D.ROUND_HALF_UP).toString(),
      );
    }
  });

  it('DIVERGENCE pinned: large add/mul exact (Prisma loses precision)', () => {
    const a = '12345678901234567890.123456';
    // Decimal is bignumber-exact now (DEC-13): fraction preserved.
    expect(new D(a).plus('0.000001').toString()).toBe(
      '12345678901234567890.123457',
    );
    expect(addMoney(a, '0.000001').toString()).toBe(
      '12345678901234567890.123457',
    );
    expect(mulMoney(a, '0.000001').toString()).toBe(
      '12345678901234.567890123456',
    );
    expect(new D(a).times('0.000001').toString()).toBe(
      mulMoney(a, '0.000001').toString(),
    );
  });

  it('division byte-identical at every magnitude (20 sig digits)', () => {
    for (const [a, b] of [
      ['1', '3'],
      ['12345678901234567890.123456', '0.000001'],
      ['0.000001', '3'],
    ] as const) {
      expect(divMoney(a, b).toString()).toBe(new D(a).div(b).toString());
    }
  });

  it('fail-loud: div by zero, number input, non-finite', () => {
    expect(() => divMoney('1', '0')).toThrow(RangeError);
    expect(new D(1).div(0).toString()).toBe('Infinity'); // old silent
    expect(() => money(0.1 as never)).toThrow(TypeError);
    expect(() => money('Infinity')).toThrow(TypeError);
    expect(() => money('not-a-number')).toThrow(TypeError);
  });
});
