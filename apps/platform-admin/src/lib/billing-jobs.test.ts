import { describe, expect, it } from 'vitest';
import {
  canRunBillingJobs,
  jobConfirmPhrase,
  jobCountsLabel,
  jobLabel,
  jobScheduleLabel,
  normalizeJobRunResult,
  paymentMethodTypeLabel,
  recordedByLabel,
} from './billing-jobs';

describe('billing jobs gate + labels (cycle-11)', () => {
  it('only SUPERADMIN can run jobs', () => {
    expect(canRunBillingJobs('SUPERADMIN')).toBe(true);
    for (const role of ['BILLING', 'SUPPORT', 'READONLY', '', null, undefined]) {
      expect(canRunBillingJobs(role)).toBe(false);
    }
  });

  it('typed phrase is the job slug, RUN ALL for all', () => {
    expect(jobConfirmPhrase('tenant-purge')).toBe('tenant-purge');
    expect(jobConfirmPhrase(null)).toBe('RUN ALL');
  });

  it('humanises job slugs and schedules', () => {
    expect(jobLabel('tenant-purge')).toBe('Tenant purge');
    expect(jobLabel('some-new-job')).toBe('Some new job');
    expect(jobScheduleLabel(3_600_000)).toBe('Every 1 h');
    expect(jobScheduleLabel(900_000)).toBe('Every 15 min');
    expect(jobScheduleLabel(null)).toBeNull();
    expect(jobScheduleLabel(0)).toBeNull();
  });

  it('normalises Rust and legacy run results', () => {
    const rust = normalizeJobRunResult({
      name: 'billing-jobs',
      result: { overdueInvoices: 3, pastDueTenants: 1, mutated: false, note: 'check leg only' },
    });
    expect(rust.counts).toEqual({ overdueInvoices: 3, pastDueTenants: 1 });
    expect(rust.note).toBe('check leg only');
    const legacy = normalizeJobRunResult({ counts: { sent: 2 }, errors: ['x'] });
    expect(legacy.counts).toEqual({ sent: 2 });
    expect(legacy.errors).toEqual(['x']);
    expect(normalizeJobRunResult(null).counts).toEqual({});
    expect(jobCountsLabel({ overdueInvoices: 3 })).toContain('3');
  });

  it('never renders a raw UUID / enum', () => {
    expect(recordedByLabel('123e4567-e89b-12d3-a456-426614174000')).not.toContain(
      '426614174000',
    );
    expect(recordedByLabel('')).toBe('System');
    expect(recordedByLabel('system')).toBe('System');
    expect(paymentMethodTypeLabel('BKASH')).toBe('bKash');
    expect(paymentMethodTypeLabel('SSLCOMMERZ')).toBe('SSLCommerz');
  });
});
