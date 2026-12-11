import {
  CEILING_HARD_FLOOR_BDT,
  CEILING_SOFT_FLOOR_BDT,
  checkFinancialCeiling,
  computeFinancialCeilings,
} from './ceilings';

describe('computeFinancialCeilings', () => {
  it('floors bind below the multiples (run rate ৳1,000 → soft ৳2,000, hard ৳10,000)', () => {
    expect(computeFinancialCeilings(1000)).toEqual({
      runRateBdt: 1000,
      softBdt: 2000,
      hardBdt: 10000,
    });
  });

  it('multiples bind above the floors (run rate ৳5,000 → soft ৳5,000, hard ৳15,000)', () => {
    expect(computeFinancialCeilings(5000)).toEqual({
      runRateBdt: 5000,
      softBdt: 5000,
      hardBdt: 15000,
    });
  });

  it('zero run rate still yields the floors', () => {
    expect(computeFinancialCeilings(0)).toEqual({
      runRateBdt: 0,
      softBdt: CEILING_SOFT_FLOOR_BDT,
      hardBdt: CEILING_HARD_FLOOR_BDT,
    });
  });

  it('throws on a negative or non-finite run rate', () => {
    expect(() => computeFinancialCeilings(-1)).toThrow();
    expect(() => computeFinancialCeilings(Number.NaN)).toThrow();
    expect(() => computeFinancialCeilings(Infinity)).toThrow();
  });
});

describe('checkFinancialCeiling', () => {
  const ceilings = computeFinancialCeilings(5000); // soft 5000, hard 15000

  it('ok below the soft ceiling', () => {
    expect(checkFinancialCeiling(4999, ceilings)).toBe('ok');
  });

  it('soft at the soft ceiling, hard at the hard ceiling', () => {
    expect(checkFinancialCeiling(5000, ceilings)).toBe('soft');
    expect(checkFinancialCeiling(14999, ceilings)).toBe('soft');
    expect(checkFinancialCeiling(15000, ceilings)).toBe('hard');
  });

  it('throws on a negative accrued amount', () => {
    expect(() => checkFinancialCeiling(-5, ceilings)).toThrow();
  });
});
