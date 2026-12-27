import { describe, expect, it } from 'vitest';
import { deltaLabel, whatIfPlanOptions } from './pages/what-if';
import { tlsMatches } from './pages/domains';
import { isAddOnFormDirty, isAddOnFormValid } from './pages/add-ons';
import { normalizeLandingHealth } from './lib/lane-a-landing';
import { normalizeMetricsOverview } from './lib/metrics';
import { fuzzyIncludes, matchPaletteItems } from './lib/search';
import { settingsSectionMatches } from './pages/settings/settings-nav';
import { firstValidRateDate, rateChangeNotice } from './lib/pricing-console';
import type { AddOn, Plan } from './types';

describe('what-if plans from catalogue', () => {
  it('active plan current version is selectable without tenant rows', () => {
    const plans = [
      {
        id: 'p1', slug: 'growth', name: 'Growth', isActive: true, isPublic: true,
        isFree: false, sortOrder: 0,
        currentVersion: { id: 'v2', version: 2, price: 490, currency: 'BDT', interval: 'MONTHLY', trialDays: 0, features: [], limits: {} },
        versions: [],
      },
      {
        id: 'p2', slug: 'old', name: 'Old', isActive: false, isPublic: false,
        isFree: false, sortOrder: 1,
        currentVersion: { id: 'v9', version: 1, price: 1, currency: 'BDT', interval: 'MONTHLY', trialDays: 0, features: [], limits: {} },
        versions: [],
      },
    ] as unknown as Plan[];
    const options = whatIfPlanOptions(plans, null);
    expect(options).toEqual([
      { planVersionId: 'v2', label: 'Growth v2', currentBaseFee: 490 },
    ]);
  });
  it('delta labels sign and absence', () => {
    expect(deltaLabel(100, 150)).toContain('+');
    expect(deltaLabel(150, 100)).toContain('−');
    expect(deltaLabel(null, 100)).toBe('—');
  });
});

describe('totals are sums', () => {
  it('metrics subscription total sums status counts', () => {
    const overview = normalizeMetricsOverview({
      subscriptions: { total: 3, counts: { ACTIVE: 0, TRIAL: 0 } },
    });
    expect(overview.subscriptions.total).toBe(0);
    const two = normalizeMetricsOverview({
      subscriptions: { total: 99, counts: { ACTIVE: 2, TRIAL: 1 } },
    });
    expect(two.subscriptions.total).toBe(3);
  });
  it('landing health totals sum sections over zero totals block', () => {
    const health = normalizeLandingHealth({
      totals: { total: 0, published: 0, draft: 0, missingEn: 0, missingBn: 0 },
      sections: [
        { section: 'hero', total: 4, published: 3, draft: 1, missingEn: 0, missingBn: 1 },
        { section: 'faq', total: 2, published: 2, draft: 0, missingEn: 0, missingBn: 0 },
      ],
    });
    expect(health.totals).toEqual({
      total: 6, published: 5, draft: 1, missingEn: 0, missingBn: 1,
    });
  });
});

describe('search fuzzy + settings destinations', () => {
  it('⌘K smtp and typo find the SMTP settings section', () => {
    expect(matchPaletteItems('smtp').some((i) => i.link === '/settings/smtp')).toBe(true);
    expect(matchPaletteItems('stmp').some((i) => i.link === '/settings/smtp')).toBe(true);
    expect(matchPaletteItems('smtp email').some((i) => i.link === '/settings/smtp')).toBe(true);
  });
  it('settings search matches keywords and fuzzy', () => {
    const smtp = { id: 'smtp', label: 'Platform email (SMTP)', group: 'Email' };
    expect(settingsSectionMatches(smtp, 'mail')).toBe(true);
    expect(settingsSectionMatches(smtp, 'stmp')).toBe(true);
    expect(settingsSectionMatches(smtp, 'bkash')).toBe(false);
    expect(fuzzyIncludes('Platform email (SMTP)', 'stmp')).toBe(true);
  });
});

describe('domains TLS filter', () => {
  it('failed excludes not-issued; ready/pending map by tone', () => {
    expect(tlsMatches('FAILED', 'failed')).toBe(true);
    expect(tlsMatches(null, 'failed')).toBe(false);
    expect(tlsMatches(null, 'not-issued')).toBe(true);
    expect(tlsMatches('ACTIVE', 'ready')).toBe(true);
    expect(tlsMatches('PENDING', 'pending')).toBe(true);
    expect(tlsMatches('FAILED', '')).toBe(true);
  });
});

describe('rate-card date guard', () => {
  it('default date satisfies 30-day month-boundary rule', () => {
    const from = new Date('2026-12-27T01:00:00Z');
    expect(rateChangeNotice(firstValidRateDate(from), from).ok).toBe(true);
  });
});

describe('add-on create/edit gates', () => {
  const editing = {
    id: 'a1', slug: 'pos', name: 'POS', description: '', price: 149,
    currency: 'BDT', interval: 'MONTHLY', intervalDays: 30, features: [],
    limits: {}, isPublic: true, isActive: true, sortOrder: 0, metering: null,
    createdAt: '2026-01-01',
  } as unknown as AddOn;
  it('empty create form is invalid', () => {
    const empty = {
      slug: '', name: '', description: '', price: '', currency: 'BDT',
      interval: 'MONTHLY' as const, intervalDays: '30', features: [],
      limits: {}, limitsExtra: {}, isPublic: true, sortOrder: '',
      meteringEnabled: false, meteringIncluded: '0', meteringRate: '',
      meteringMinimum: '',
    };
    expect(isAddOnFormValid(empty, true)).toBe(false);
    expect(isAddOnFormValid({ ...empty, slug: 'pos-pro', name: 'POS Pro', price: '149' }, true)).toBe(true);
  });
  it('edit form dirty on change', () => {
    const base = {
      slug: 'pos', name: 'POS', description: '', price: '149', currency: 'BDT',
      interval: 'MONTHLY' as const, intervalDays: '30', features: [] as string[],
      limits: {} as Record<string, string>, limitsExtra: {}, isPublic: true,
      sortOrder: '0', meteringEnabled: false, meteringIncluded: '0',
      meteringRate: '', meteringMinimum: '',
    };
    // limits round-trip may add blank keys; name change must be dirty.
    expect(isAddOnFormDirty({ ...base, name: 'POS 2' }, editing)).toBe(true);
  });
});
