import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { showListChrome, LIST_CHROME_THRESHOLD } from './components/ui';
import { shareOfTotal } from './pages/overview';
import {
  isCouponValid,
  isCreateInvoiceValid,
  openInvoicesBadge,
  pendingProofsBadge,
} from './pages/billing';
import { isArchivedOrTestPlan, signupDefaultBlockReason } from './pages/plans';
import { isWhatIfValid } from './pages/what-if';
import type { Plan, PlanVersion } from './types';

const tokens = readFileSync(new URL('./styles/tokens.css', import.meta.url), 'utf8');
const styles = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

describe('radius tokens (4px max, dialogs 6px, pills 999px)', () => {
  it('caps the scale and names dialog/pill tokens', () => {
    expect(tokens).toContain('--em-radius-sm: 4px');
    expect(tokens).toContain('--em-radius-md: 4px');
    expect(tokens).toContain('--em-radius-lg: 4px');
    expect(tokens).toContain('--em-radius-dialog: 6px');
    expect(tokens).toContain('--em-radius-pill: 999px');
  });
  it('has no hardcoded 5-16px border-radius in styles.css', () => {
    const bad = [...styles.matchAll(/border-radius:\s*(\d+)px/g)]
      .map((m) => Number(m[1]))
      .filter((n) => n > 4 && n !== 999);
    expect(bad).toEqual([]);
  });
});

describe('billing badge semantics + form validity', () => {
  it('labels open/pending counts instead of a bare number', () => {
    expect(openInvoicesBadge(0)).toBe('0 open');
    expect(pendingProofsBadge(2)).toBe('2 pending');
  });
  it('create invoice needs tenant, description and positive amount', () => {
    expect(isCreateInvoiceValid({ tenantId: '', description: 'x', amount: '10' })).toBe(false);
    expect(isCreateInvoiceValid({ tenantId: 't', description: ' ', amount: '10' })).toBe(false);
    expect(isCreateInvoiceValid({ tenantId: 't', description: 'x', amount: '0' })).toBe(false);
    expect(isCreateInvoiceValid({ tenantId: 't', description: 'x', amount: '10' })).toBe(true);
  });
  it('coupon needs code and sane value/months/max', () => {
    const base = { code: 'SAVE10', type: 'PERCENT' as const, value: '10', duration: 'ONCE' as const, months: '1', max: '' };
    expect(isCouponValid(base)).toBe(true);
    expect(isCouponValid({ ...base, code: ' ' })).toBe(false);
    expect(isCouponValid({ ...base, value: '101' })).toBe(false);
    expect(isCouponValid({ ...base, duration: 'MONTHS', months: '0' })).toBe(false);
    expect(isCouponValid({ ...base, max: '0' })).toBe(false);
  });
});

function plan(over: Partial<Plan>): Plan {
  return {
    id: 'p1', slug: 'growth', name: 'Growth', isActive: true, isPublic: true,
    isFree: false, sortOrder: 0, versions: [], ...over,
  } as Plan;
}
function version(over: Partial<PlanVersion>): PlanVersion {
  return { id: 'v1', version: 1, price: 490, currency: 'BDT', interval: 'MONTHLY', trialDays: 0, features: [], limits: {}, ...over } as PlanVersion;
}

describe('plan guards', () => {
  it('inactive and marked ৳1 test plans leave the main list', () => {
    expect(isArchivedOrTestPlan(plan({ isActive: false }))).toBe(true);
    expect(isArchivedOrTestPlan(plan({ slug: 'test-plan', name: 'Test', currentVersion: version({ price: 1 }) }))).toBe(true);
    expect(isArchivedOrTestPlan(plan({ currentVersion: version({ price: 1 }) }))).toBe(false);
    expect(isArchivedOrTestPlan(plan({ slug: 'test-plan', currentVersion: version({ price: 490 }) }))).toBe(false);
  });
  it('inactive plan cannot be signup default', () => {
    expect(signupDefaultBlockReason(plan({ isActive: false }), version({}))).toContain('Activate');
    expect(signupDefaultBlockReason(plan({}), version({ archivedAt: '2026-01-01' }))).toContain('archived');
    expect(signupDefaultBlockReason(plan({}), version({}))).toBeNull();
  });
});

describe('what-if + overview + list chrome', () => {
  it('simulate needs a plan and one valid change', () => {
    const base = { planVersionId: 'v1', baseFee: '', rate: '', unitCost: '' };
    expect(isWhatIfValid(base)).toBe(false);
    expect(isWhatIfValid({ ...base, baseFee: '100' })).toBe(true);
    expect(isWhatIfValid({ ...base, baseFee: '-1' })).toBe(false);
    expect(isWhatIfValid({ ...base, planVersionId: '', rate: '1' })).toBe(false);
  });
  it('share bar uses the real total, null without denominator', () => {
    expect(shareOfTotal(1, 4)).toBe(25);
    expect(shareOfTotal(0, 0)).toBeNull();
    expect(shareOfTotal(9, 4)).toBe(100);
  });
  it('search chrome hides under threshold unless active', () => {
    expect(showListChrome(1)).toBe(false);
    expect(showListChrome(LIST_CHROME_THRESHOLD + 1)).toBe(true);
    expect(showListChrome(1, true)).toBe(true);
  });
});
