import { describe, expect, it } from 'vitest';
import { invoiceBalance, invoiceSettledLabel, validateCreditAmount } from './invoice-credit';

describe('invoiceBalance', () => {
  it('subtracts payments AND credits (was total−paid only)', () => {
    expect(invoiceBalance({ total: 1000, paidAmount: 400, creditAmount: 600 })).toBe(0);
    expect(invoiceBalance({ total: '1000', paidAmount: 400, creditAmount: 100 })).toBe(500);
  });
  it('clamps over-credit and -0 to 0', () => {
    expect(invoiceBalance({ total: 100, paidAmount: 0, creditAmount: 150 })).toBe(0);
    expect(Object.is(invoiceBalance({ total: 100, paidAmount: 100 }), -0)).toBe(false);
    expect(invoiceBalance({ total: 100, remaining: -5 })).toBe(0);
  });
  it('server remaining wins; garbage amounts are 0', () => {
    expect(invoiceBalance({ total: 100, paidAmount: 90, remaining: 42 })).toBe(42);
    expect(invoiceBalance({ total: 'x' })).toBe(0);
  });
});

describe('validateCreditAmount (over-credit bound)', () => {
  it('rejects credit above balance, allows exact balance', () => {
    expect(validateCreditAmount('500.01', 500)).toContain('cannot exceed');
    expect(validateCreditAmount('500', 500)).toBe('');
  });
  it('rejects zero/negative/empty/NaN and zero-balance invoices', () => {
    for (const v of ['0', '-10', '', '  ', 'abc', '1e999']) {
      expect(validateCreditAmount(v, 500)).not.toBe('');
    }
    expect(validateCreditAmount('10', 0)).toContain('no balance');
  });
});

describe('invoiceSettledLabel', () => {
  it('full credit reads Credited, not Paid ৳0', () => {
    expect(invoiceSettledLabel({ total: 500, paidAmount: 0, creditAmount: 500 })).toBe('Credited');
    expect(invoiceSettledLabel({ total: 500, paidAmount: 200, creditAmount: 300 })).toBe('Paid + credited');
    expect(invoiceSettledLabel({ total: 500, paidAmount: 500 })).toBeNull();
    expect(invoiceSettledLabel({ total: 500, creditAmount: 100 })).toBeNull();
  });
});

import { creditExcess } from './invoice-credit';
describe('creditExcess (over-credit display, cycle-11)', () => {
  it('surfaces credit beyond the total', () => {
    expect(creditExcess({ total: 2, paidAmount: 0, creditAmount: 6 })).toBe(4);
    expect(creditExcess({ total: 100, paidAmount: 60, creditAmount: 60 })).toBe(20);
  });
  it('zero when settled exactly or still owing', () => {
    expect(creditExcess({ total: 100, creditAmount: 100 })).toBe(0);
    expect(creditExcess({ total: 100, creditAmount: 40 })).toBe(0);
  });
});
