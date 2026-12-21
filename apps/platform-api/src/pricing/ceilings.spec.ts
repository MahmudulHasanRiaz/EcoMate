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
      fixedTotalBdt: 0,
      softBdt: 2000,
      hardBdt: 10000,
    });
  });

  it('multiples bind above the floors (run rate ৳5,000 → soft ৳5,000, hard ৳15,000)', () => {
    expect(computeFinancialCeilings(5000)).toEqual({
      runRateBdt: 5000,
      fixedTotalBdt: 0,
      softBdt: 5000,
      hardBdt: 15000,
    });
  });

  it('zero run rate still yields the floors', () => {
    expect(computeFinancialCeilings(0)).toEqual({
      runRateBdt: 0,
      fixedTotalBdt: 0,
      softBdt: CEILING_SOFT_FLOOR_BDT,
      hardBdt: CEILING_HARD_FLOOR_BDT,
    });
  });

  it('fixed total above the floors: floors become headroom above it (zero usage never breaches)', () => {
    // Advanced + all add-ons fix ৳11,743; a ৳0-coupon last invoice
    // anchors the run rate at 0. Accrued at zero usage == fixed total
    // must be 'ok', not a permanent hard breach.
    const ceilings = computeFinancialCeilings(0, 11743);
    expect(ceilings).toEqual({
      runRateBdt: 0,
      fixedTotalBdt: 11743,
      softBdt: 13743,
      hardBdt: 21743,
    });
    expect(checkFinancialCeiling(11743, ceilings)).toBe('ok');
    expect(checkFinancialCeiling(13743, ceilings)).toBe('soft');
    expect(checkFinancialCeiling(21743, ceilings)).toBe('hard');
  });

  it('run-rate multiples still bind above the fixed-total headroom', () => {
    expect(computeFinancialCeilings(20000, 11743)).toEqual({
      runRateBdt: 20000,
      fixedTotalBdt: 11743,
      softBdt: 20000,
      hardBdt: 60000,
    });
  });

  it('throws on a negative or non-finite fixed total', () => {
    expect(() => computeFinancialCeilings(0, -1)).toThrow();
    expect(() => computeFinancialCeilings(0, Number.NaN)).toThrow();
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
