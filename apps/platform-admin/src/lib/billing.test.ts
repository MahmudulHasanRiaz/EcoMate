import { describe, expect, it } from 'vitest';
import {
  canDeleteDraftInvoice, canRecordPayment, canVoidInvoice, couponValueError,
  creditNoteError, invoiceBalance, invoiceDisplayStatus, isSyntheticPlan,
  normalizeJobs, plainActionError,
} from './billing';

describe('invoice state', () => {
  it('balance never negative', () => {
    expect(invoiceBalance({ status: 'PAID', total: 2, paidAmount: 0, creditAmount: 6, remaining: -4 })).toBe(0);
    expect(invoiceBalance({ status: 'OPEN', total: 100, paidAmount: 30, creditAmount: 10 })).toBe(60);
  });
  it('fully credited reads CREDITED not PAID', () => {
    expect(invoiceDisplayStatus({ status: 'PAID', total: 1, paidAmount: 0, creditAmount: 1 })).toBe('CREDITED');
    expect(invoiceDisplayStatus({ status: 'PAID', total: 1, paidAmount: 1, creditAmount: 0 })).toBe('PAID');
  });
  it('void/delete/record gates', () => {
    expect(canVoidInvoice({ status: 'OPEN', total: 1 })).toBe(true);
    expect(canVoidInvoice({ status: 'PAID', total: 1 })).toBe(false);
    expect(canDeleteDraftInvoice({ status: 'DRAFT', total: 1 })).toBe(true);
    expect(canRecordPayment({ status: 'OPEN', total: 10, paidAmount: 10 })).toBe(false);
  });
  it('over-credit rejected client-side', () => {
    const inv = { status: 'OPEN', total: 2, paidAmount: 0, creditAmount: 1 };
    expect(creditNoteError(inv, '5', 'oops')).toMatch(/cannot exceed/);
    expect(creditNoteError(inv, '1', 'oops')).toBeNull();
    expect(creditNoteError(inv, '-1', 'oops')).toMatch(/greater than zero/);
  });
  it('coupon percent bound', () => {
    expect(couponValueError('PERCENT', '150')).toMatch(/100%/);
    expect(couponValueError('PERCENT', '100')).toBeNull();
    expect(couponValueError('FIXED', '150')).toBeNull();
  });
});

describe('jobs guard', () => {
  it('object jobs + missing counts never crash', () => {
    const { jobs, history } = normalizeJobs({ jobs: { 'usage-refresh': { lastResult: null } }, history: [{ job: 'x', counts: null }] });
    expect(jobs[0].name).toBe('usage-refresh');
    expect(jobs[0].counts).toEqual({});
    expect(history[0].counts).toEqual({});
  });
  it('null payload', () => {
    expect(normalizeJobs(null)).toEqual({ jobs: [], history: [] });
    expect(normalizeJobs({ jobs: 'nope' }).jobs).toEqual([]);
  });
});

describe('plain errors + synthetic plans', () => {
  it('jargon hidden', () => {
    expect(plainActionError(new Error('Tenant create with ownerPassword (synchronous provisioning leg) is not yet ported to Rust'), 'Could not create tenant. Try again.')).toBe('Could not create tenant. Try again.');
    expect(plainActionError(new Error('404'), 'Impersonation is not available right now.')).toMatch(/not available/);
    expect(plainActionError(new Error('Slug taken'), 'x')).toBe('Slug taken');
  });
  it('synthetic hidden', () => {
    expect(isSyntheticPlan({ name: 'Canary Test', slug: 'canary' })).toBe(true);
    expect(isSyntheticPlan({ name: 'Growth', slug: 'growth', isActive: false })).toBe(true);
    expect(isSyntheticPlan({ name: 'Growth', slug: 'growth', isActive: true })).toBe(false);
  });
});
