import { describe, expect, it } from 'vitest';
import {
  formatCount,
  formatCountLabel,
  formatDate,
  formatMoney,
  formatPercent,
  formatStatus,
  humanizeKey,
  planLabel,
  planNameLabel,
  setFormatLocale,
  statusTone,
} from './format';

describe('format', () => {
  it('humanizes statuses', () => {
    expect(formatStatus('PAST_DUE')).toBe('Past Due');
    expect(formatStatus('TRIAL')).toBe('Trial');
  });

  it('maps status tones (one semantic system, all five tones)', () => {
    // Positive → indigo accent.
    expect(statusTone('ACTIVE')).toBe('accent');
    expect(statusTone('PAID')).toBe('accent');
    expect(statusTone('APPROVED')).toBe('accent');
    expect(statusTone('APPLIED')).toBe('accent');
    expect(statusTone('WON')).toBe('accent');
    expect(statusTone('VERIFIED')).toBe('accent');
    expect(statusTone('USED')).toBe('accent');
    expect(statusTone('OK')).toBe('accent');
    expect(statusTone('ENABLED')).toBe('accent');
    expect(statusTone('SUCCEEDED')).toBe('accent');
    // In progress / live-but-temporary → info.
    expect(statusTone('PROVISIONING')).toBe('info');
    expect(statusTone('RUNNING')).toBe('info');
    expect(statusTone('TRIAL')).toBe('info');
    expect(statusTone('CONTACTED')).toBe('info');
    expect(statusTone('QUALIFIED')).toBe('info');
    expect(statusTone('DEMO_SCHEDULED')).toBe('info');
    // Needs attention soon → amber. The StackMate failure was one grey
    // pill for Unpaid / Partially paid / Awaiting — these three must
    // never share a tone with each other or with Paid.
    expect(statusTone('PENDING')).toBe('warning');
    expect(statusTone('PENDING_VERIFICATION')).toBe('warning');
    expect(statusTone('OPEN')).toBe('warning');
    expect(statusTone('EXPIRING_SOON')).toBe('warning');
    expect(statusTone('PARTIALLY_PAID')).toBe('warning');
    expect(statusTone('AWAITING_PAYMENT')).toBe('warning');
    // External-store bindings (Phase 9): disconnected is degraded
    // (reconnect reuses the binding); blocked must not resolve.
    expect(statusTone('DISCONNECTED')).toBe('warning');
    expect(statusTone('BLOCKED')).toBe('danger');
    // Bad / terminal → red.
    expect(statusTone('PAST_DUE')).toBe('danger');
    expect(statusTone('SUSPENDED')).toBe('danger');
    expect(statusTone('CANCELLED')).toBe('danger');
    expect(statusTone('EXPIRED')).toBe('danger');
    expect(statusTone('FAILED')).toBe('danger');
    expect(statusTone('ERROR')).toBe('danger');
    expect(statusTone('REJECTED')).toBe('danger');
    expect(statusTone('UNCOLLECTIBLE')).toBe('danger');
    expect(statusTone('UNPAID')).toBe('danger');
    expect(statusTone('UNREACHABLE')).toBe('danger');
    // Inert / unknown → neutral grey.
    expect(statusTone('DRAFT')).toBe('neutral');
    expect(statusTone('VOID')).toBe('neutral');
    expect(statusTone('DISABLED')).toBe('neutral');
    expect(statusTone('INACTIVE')).toBe('neutral');
    expect(statusTone('NEW')).toBe('neutral');
    expect(statusTone('LOST')).toBe('neutral');
    expect(statusTone('DELETED')).toBe('neutral');
    expect(statusTone('CLOSED')).toBe('neutral');
    expect(statusTone('NEVER')).toBe('neutral');
    expect(statusTone('UNKNOWN')).toBe('neutral');
  });

  it('formats dates safely', () => {
    expect(formatDate(null)).toBe('—');
    expect(formatDate('not-a-date')).toBe('—');
    expect(formatDate('2026-01-15T00:00:00.000Z')).toContain('2026');
  });

  it('formats money and plan labels', () => {
    expect(formatMoney('1500', 'BDT')).toBe('৳ 1,500');
    expect(formatMoney(0, 'BDT')).toBe('৳ 0');
    expect(formatMoney('1500', 'BDT')).not.toContain('BDT');
    expect(formatMoney('1500', 'BDT')).not.toContain('.00');
    expect(formatMoney('1500.50', 'BDT')).toContain('1,500.50');
    expect(formatMoney(null)).toContain('0');
    expect(planLabel({ version: 2, interval: 'MONTHLY' })).toBe(
      'v2 · Monthly',
    );
    expect(planLabel(null)).toBe('No plan');
    expect(planNameLabel('Trial', { version: 1, interval: 'MONTHLY' })).toBe(
      'Trial · v1 · Monthly',
    );
    expect(planNameLabel(null, { version: 1, interval: 'MONTHLY' })).toBe(
      'v1 · Monthly',
    );
    expect(planNameLabel('  ', null)).toBe('No plan');
  });
});

describe('locale-aware formatting (audit 2026-12-27)', () => {
  it('never renders negative zero money/counts', () => {
    expect(formatMoney(-0, 'BDT')).toBe('৳ 0');
    expect(formatMoney('-0.001', 'BDT')).toBe('৳ 0');
    expect(formatMoney(-500, 'BDT')).toBe('-৳ 500');
    expect(formatCount(-0)).toBe('0');
  });
  it('Bangla: Bengali digits everywhere, one system', () => {
    expect(formatCount(150000, 'bn')).toBe('১,৫০,০০০');
    expect(formatMoney(1500, 'BDT', 'bn')).toBe('৳ ১,৫০০');
    expect(formatMoney(-0, 'BDT', 'bn')).toBe('৳ ০');
    expect(formatPercent(55, 'bn')).toBe('৫৫%');
    expect(formatDate('2026-01-15T00:00:00.000Z', 'bn')).toContain('২০২৬');
    expect(formatDate('2026-01-15T00:00:00.000Z', 'bn')).not.toMatch(/[0-9]/);
    expect(planLabel({ version: 2, interval: 'MONTHLY' }, 'bn')).toBe('v২ · মাসিক');
    expect(planLabel(null, 'bn')).toBe('প্ল্যান নেই');
  });
  it('module locale drives defaults and resets', () => {
    setFormatLocale('bn');
    expect(formatCount(42)).toBe('৪২');
    setFormatLocale('en');
    expect(formatCount(42)).toBe('42');
  });
  it('count labels always separate count and unit', () => {
    expect(formatCountLabel(0, 'emails')).toBe('0 emails');
    expect(formatCountLabel(0, 'SMS')).toBe('0 SMS');
  });
  it('humanizes machine keys, keeps acronyms', () => {
    expect(humanizeKey('sms_balance')).toBe('SMS balance');
    expect(humanizeKey('pastDue')).toBe('Past due');
    expect(humanizeKey('PARTIALLY_PAID')).toBe('Partially paid');
    expect(formatStatus('partially_paid')).toBe('Partially Paid');
  });
});
