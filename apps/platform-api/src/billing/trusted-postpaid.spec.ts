import { computeTrustedMonthEnd } from './trusted-postpaid';

/**
 * Boss's worked example (2026-12-16): initial estimated deposit 900
 * paid upfront; bills 1200 → 800 → 1500. The deposit held always
 * equals the highest monthly bill so far.
 */
describe('computeTrustedMonthEnd — deposit held = highest monthly bill', () => {
  it('month bill 1200 with 900 held: pay 1200 + 300 top-up = 1500', () => {
    expect(
      computeTrustedMonthEnd({
        monthBill: 1200,
        depositHeld: 900,
        peakMonthly: 900,
        unpaidDepositDue: 0,
      }),
    ).toEqual({
      requiredDeposit: 1200,
      depositTopUpDue: 300,
      totalDue: 1500,
      newPeak: 1200,
    });
  });

  it('month bill 800 with 1200 held: pay 800 only, peak stays 1200', () => {
    expect(
      computeTrustedMonthEnd({
        monthBill: 800,
        depositHeld: 1200,
        peakMonthly: 1200,
        unpaidDepositDue: 0,
      }),
    ).toEqual({
      requiredDeposit: 1200,
      depositTopUpDue: 0,
      totalDue: 800,
      newPeak: 1200,
    });
  });

  it('month bill 1500 with 1200 held: pay 1500 + 300 top-up = 1800', () => {
    expect(
      computeTrustedMonthEnd({
        monthBill: 1500,
        depositHeld: 1200,
        peakMonthly: 1200,
        unpaidDepositDue: 0,
      }),
    ).toEqual({
      requiredDeposit: 1500,
      depositTopUpDue: 300,
      totalDue: 1800,
      newPeak: 1500,
    });
  });

  it('an unpaid top-up already invoiced is never charged twice', () => {
    // Last month's 300 top-up invoice is still OPEN (held still 900,
    // peak already 1200). This month bills 1000: required stays
    // 1200, already covered by 900 held + 300 unpaid → no new top-up.
    expect(
      computeTrustedMonthEnd({
        monthBill: 1000,
        depositHeld: 900,
        peakMonthly: 1200,
        unpaidDepositDue: 300,
      }),
    ).toEqual({
      requiredDeposit: 1200,
      depositTopUpDue: 0,
      totalDue: 1000,
      newPeak: 1200,
    });
    // A bigger bill tops up only the uncovered remainder.
    expect(
      computeTrustedMonthEnd({
        monthBill: 1400,
        depositHeld: 900,
        peakMonthly: 1200,
        unpaidDepositDue: 300,
      }).depositTopUpDue,
    ).toBe(200);
  });

  it('is poisha-safe and never negative', () => {
    const result = computeTrustedMonthEnd({
      monthBill: 100.005,
      depositHeld: 50.1,
      peakMonthly: 0,
      unpaidDepositDue: 0,
    });
    expect(result.requiredDeposit).toBe(100.01);
    expect(result.depositTopUpDue).toBe(49.91);
    expect(result.totalDue).toBe(149.92);
    expect(
      computeTrustedMonthEnd({
        monthBill: 0,
        depositHeld: 900,
        peakMonthly: 900,
        unpaidDepositDue: 0,
      }),
    ).toEqual({
      requiredDeposit: 900,
      depositTopUpDue: 0,
      totalDue: 0,
      newPeak: 900,
    });
  });
});
