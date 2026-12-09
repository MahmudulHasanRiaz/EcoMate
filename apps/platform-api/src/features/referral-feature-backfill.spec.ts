import {
  classifyReferralBackfill,
  type ReferralSource,
  type ReferralTenant,
} from './referral-feature-backfill';

const tenant = (
  slug: string,
  effectiveFeatures: string[],
  status = 'ACTIVE',
): ReferralTenant => ({ id: `id-${slug}`, slug, status, effectiveFeatures });

const planSource = (tenantIds: string[]): ReferralSource => ({
  kind: 'planVersion',
  id: 'pv-1',
  label: 'plan Growth v1',
  features: ['storefront', 'admin_referrals'],
  tenantIds,
});

describe('classifyReferralBackfill', () => {
  it('marks admin_referrals + storefront tenants as grant candidates and rewrites their source', () => {
    const report = classifyReferralBackfill(
      [tenant('a', ['storefront', 'admin_referrals'])],
      [planSource(['id-a'])],
    );
    expect(report.summary).toMatchObject({
      grant_candidate: 1,
      sourcesToRewrite: 1,
      sourceConflicts: 0,
    });
    expect(report.sources[0].nextFeatures).toEqual([
      'storefront',
      'storefront_referral',
    ]);
  });

  it('conflicts (never grants) when the tenant lacks storefront, and blocks the shared source', () => {
    const report = classifyReferralBackfill(
      [
        tenant('a', ['storefront', 'admin_referrals']),
        tenant('b', ['admin_referrals']),
      ],
      [planSource(['id-a', 'id-b'])],
    );
    expect(report.summary).toMatchObject({
      grant_candidate: 1,
      conflict_no_storefront: 1,
      sourcesToRewrite: 0,
      sourceConflicts: 1,
    });
    expect(report.sources[0].action).toBe('conflict');
    expect(report.sources[0].detail).toContain('b');
  });

  it('treats holders of the consolidated key as ok and dedupes the rewrite', () => {
    const report = classifyReferralBackfill(
      [tenant('a', ['storefront', 'admin_referrals', 'storefront_referral'])],
      [
        {
          kind: 'addOn',
          id: 'ao-1',
          label: 'add-on legacy',
          features: ['admin_referrals', 'storefront_referral'],
          tenantIds: ['id-a'],
        },
      ],
    );
    expect(report.summary.ok).toBe(1);
    expect(report.sources[0].nextFeatures).toEqual(['storefront_referral']);
  });

  it('skips closed tenants and cleans up orphan sources', () => {
    const report = classifyReferralBackfill(
      [tenant('gone', ['admin_referrals'], 'DELETED')],
      [planSource(['id-gone']), { ...planSource([]), id: 'pv-2' }],
    );
    expect(report.summary).toMatchObject({
      skipped_closed: 1,
      sourcesToRewrite: 2,
      sourceConflicts: 0,
    });
  });

  it('ignores sources without the legacy key', () => {
    const report = classifyReferralBackfill(
      [tenant('a', ['storefront', 'storefront_referral'])],
      [{ ...planSource(['id-a']), features: ['storefront_referral'] }],
    );
    expect(report.sources).toHaveLength(0);
    expect(report.summary.ok).toBe(1);
  });
});
