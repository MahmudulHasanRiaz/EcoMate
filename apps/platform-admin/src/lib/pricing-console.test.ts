import { describe, expect, it } from 'vitest';
import {
  checkBaseFeeAgainstFloor,
  checkRateAgainstFloor,
  isRateSettable,
  nextMonthBoundary,
  rateChangeNotice,
  toDhakaDateInput,
} from './pricing-console';

describe('isRateSettable (registered-meter guard)', () => {
  it('allows a rate for every registered meter', () => {
    for (const meter of [
      'orders_per_month',
      'swu',
      'tracked_events',
      'emails_sent',
      'storage_gb_months',
      'sync_operations',
    ]) {
      expect(isRateSettable(meter)).toBe(true);
    }
  });

  it('rejects an unknown meter', () => {
    expect(isRateSettable('nope')).toBe(false);
  });
});

describe('nextMonthBoundary (E2 default effective date)', () => {
  it('is the 1st of next month in Dhaka time', () => {
    // 2026-12-01 12:00 Dhaka = 2026-12-01T06:00Z.
    expect(toDhakaDateInput(nextMonthBoundary(new Date('2026-12-01T06:00:00Z')))).toBe('2027-01-01');
    // 2026-12-31 23:00 Dhaka → 2027-01-01.
    expect(toDhakaDateInput(nextMonthBoundary(new Date('2026-12-31T17:00:00Z')))).toBe('2027-01-01');
    // 2027-01-15 → 2027-02-01.
    expect(toDhakaDateInput(nextMonthBoundary(new Date('2027-01-15T06:00:00Z')))).toBe('2027-02-01');
  });
});

describe('rateChangeNotice (E2 30-day + month-boundary rule)', () => {
  it('passes a month boundary with 30+ days notice', () => {
    const notice = rateChangeNotice('2027-02-01T00:00:00+06:00', new Date('2026-12-01T06:00:00Z'));
    expect(notice.ok).toBe(true);
    expect(notice.isMonthBoundary).toBe(true);
    expect(notice.text).toMatch(/new purchases and top-ups only/);
    expect(notice.text).toMatch(/already-paid quota stays at the old rate/);
  });

  it('fails a mid-month date and short notice', () => {
    const notice = rateChangeNotice('2026-12-15T00:00:00+06:00', new Date('2026-12-01T06:00:00Z'));
    expect(notice.ok).toBe(false);
    expect(notice.text).toMatch(/30 days' notice/);
  });
});

describe('checkRateAgainstFloor (live margin preview)', () => {
  it('fails a rate below unitCost ÷ (1−margin) × (1+buffer)', () => {
    // unitCost 2, margin 30%, buffer 10% → floor ≈ 3.14.
    const fail = checkRateAgainstFloor(1, 2, 30, 10);
    expect(fail.result).toBe('FAIL');
    expect(fail.floorBdt).toBeCloseTo(3.14, 2);
    const pass = checkRateAgainstFloor(5, 2, 30, 10);
    expect(pass.result).toBe('PASS');
    expect(pass.headroomBdt).toBeCloseTo(1.86, 2);
  });
});

describe('checkBaseFeeAgainstFloor', () => {
  it('fails a fee that does not cover its included units', () => {
    const fail = checkBaseFeeAgainstFloor(100, 100, 2, 30, 10);
    expect(fail.result).toBe('FAIL');
    expect(fail.floorBdt).toBeCloseTo(314.29, 1);
    expect(checkBaseFeeAgainstFloor(500, 100, 2, 30, 10).result).toBe('PASS');
  });
});
