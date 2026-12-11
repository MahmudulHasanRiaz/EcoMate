import { REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { ReferralsController } from '../referrals.controller';

describe('ReferralsController', () => {
  // One feature = one flag: every referral route (admin, customer, public)
  // is gated by the single storefront-group add-on flag.
  const gatedMethods = [
    'findAll',
    'getSettings',
    'updateSettings',
    'getMyReferral',
    'validateCode',
    'claimReferral',
    'findOne',
    'setActive',
    'findLeads',
    'convertLead',
  ];

  it.each(gatedMethods)('adds RequiresFeature(storefront_referral) on %s', (method) => {
    const meta = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      ReferralsController.prototype[method],
    );
    expect(meta).toBe('storefront_referral');
  });
});
