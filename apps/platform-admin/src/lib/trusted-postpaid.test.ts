import { describe, expect, it } from 'vitest';
import {
  canWriteTrustedPostpaid,
  depositAmountError,
  normalizeTrustedPostpaidEnableResult,
  normalizeTrustedPostpaidStatus,
  trustedPostpaidEnableNotice,
  type TrustedPostpaidStatus,
} from './trusted-postpaid';

const STATUS: TrustedPostpaidStatus = {
  enabled: true,
  depositHeld: 900,
  peakMonthly: 1200,
  requiredDeposit: 1500,
  unpaidDepositDue: 600,
  currency: 'BDT',
  reason: 'Long-standing tenant',
  grantedAt: '2026-12-01T00:00:00.000Z',
};

describe('canWriteTrustedPostpaid', () => {
  it('allows only SUPERADMIN and BILLING', () => {
    expect(canWriteTrustedPostpaid('SUPERADMIN')).toBe(true);
    expect(canWriteTrustedPostpaid('BILLING')).toBe(true);
    expect(canWriteTrustedPostpaid('SUPPORT')).toBe(false);
    expect(canWriteTrustedPostpaid('VIEWER')).toBe(false);
    expect(canWriteTrustedPostpaid(null)).toBe(false);
    expect(canWriteTrustedPostpaid(undefined)).toBe(false);
  });
});

describe('normalizeTrustedPostpaidStatus', () => {
  it('reads the flat GET status shape', () => {
    expect(normalizeTrustedPostpaidStatus(STATUS)).toEqual(STATUS);
  });

  it('reads a nested { status } envelope', () => {
    expect(normalizeTrustedPostpaidStatus({ status: STATUS })).toEqual(
      STATUS,
    );
  });

  it('coerces money strings and blanks reason/grantedAt to null', () => {
    expect(
      normalizeTrustedPostpaidStatus({
        enabled: false,
        depositHeld: '0',
        peakMonthly: null,
        requiredDeposit: undefined,
        unpaidDepositDue: '250.5',
        currency: 'BDT',
        reason: '  ',
        grantedAt: null,
      }),
    ).toEqual({
      enabled: false,
      depositHeld: 0,
      peakMonthly: 0,
      requiredDeposit: 0,
      unpaidDepositDue: 250.5,
      currency: 'BDT',
      reason: null,
      grantedAt: null,
    });
  });

  it('returns null for unrecognisable payloads', () => {
    expect(normalizeTrustedPostpaidStatus(null)).toBeNull();
    expect(normalizeTrustedPostpaidStatus({ ok: true })).toBeNull();
    expect(normalizeTrustedPostpaidStatus('enabled')).toBeNull();
  });
});

describe('normalizeTrustedPostpaidEnableResult', () => {
  it('reads flat status fields plus the deposit invoice', () => {
    expect(
      normalizeTrustedPostpaidEnableResult({
        ...STATUS,
        invoice: {
          id: 'inv-1',
          number: 'INV-1001',
          total: 1500,
          status: 'OPEN',
        },
      }),
    ).toEqual({
      status: STATUS,
      invoice: {
        id: 'inv-1',
        number: 'INV-1001',
        total: 1500,
        status: 'OPEN',
      },
    });
  });

  it('keeps a null invoice null', () => {
    expect(
      normalizeTrustedPostpaidEnableResult({ ...STATUS, invoice: null }),
    ).toEqual({ status: STATUS, invoice: null });
  });
});

describe('depositAmountError', () => {
  it('rejects empty, non-numeric and non-positive amounts', () => {
    expect(depositAmountError('', null)).toMatch(/greater than 0/);
    expect(depositAmountError('abc', null)).toMatch(/greater than 0/);
    expect(depositAmountError('0', null)).toMatch(/greater than 0/);
    expect(depositAmountError('-500', null)).toMatch(/greater than 0/);
  });

  it('accepts a positive initial deposit when off', () => {
    expect(
      depositAmountError('1500', { ...STATUS, enabled: false }),
    ).toBeNull();
  });

  it('requires a raise to exceed the current required deposit', () => {
    expect(depositAmountError('1500', STATUS)).toMatch(/above/);
    expect(depositAmountError('1200', STATUS)).toMatch(/above/);
    expect(depositAmountError('2000', STATUS)).toBeNull();
  });
});

describe('trustedPostpaidEnableNotice', () => {
  it('names the deposit invoice when one was created', () => {
    expect(
      trustedPostpaidEnableNotice(
        { id: 'inv-1', number: 'INV-1001', total: 1500, status: 'OPEN' },
        false,
      ),
    ).toBe(
      'Deposit invoice INV-1001 created — tenant pays it to activate held deposit.',
    );
  });

  it('falls back to a plain confirmation without an invoice', () => {
    expect(trustedPostpaidEnableNotice(null, false)).toBe(
      'Trusted postpaid enabled.',
    );
    expect(trustedPostpaidEnableNotice(null, true)).toBe(
      'Required deposit updated.',
    );
  });
});
