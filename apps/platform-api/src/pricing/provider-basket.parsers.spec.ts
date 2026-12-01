import {
  parseDigitalOceanSizes,
  parseHetznerPricing,
  parseVultrPlans,
} from './provider-basket.parsers';

// Fixture prices are EXAMPLE test data, not real provider prices.

describe('parseHetznerPricing', () => {
  const payload = {
    pricing: {
      server_types: [
        {
          server_type: { name: 'cx22' },
          prices: [
            {
              location: 'fsn1',
              price_hourly: { net: '0.006', gross: '0.007' },
              price_monthly: { net: '4.00', gross: '4.76' },
            },
          ],
        },
        {
          server_type: { name: 'cx32' },
          prices: [
            {
              location: 'fsn1',
              price_hourly: { net: '0.008', gross: '0.009' },
              price_monthly: { net: '5.50', gross: '6.55' },
            },
          ],
        },
      ],
    },
  };

  it('returns the NET monthly price (string) for the named server type', () => {
    expect(parseHetznerPricing(payload, 'cx22')).toBe(4);
    expect(parseHetznerPricing(payload, 'cx32')).toBe(5.5);
  });

  it('returns null for an unknown server type', () => {
    expect(parseHetznerPricing(payload, 'cx99')).toBeNull();
  });

  it('returns null for malformed payloads instead of throwing', () => {
    expect(parseHetznerPricing(null, 'cx22')).toBeNull();
    expect(parseHetznerPricing({}, 'cx22')).toBeNull();
    expect(parseHetznerPricing({ pricing: {} }, 'cx22')).toBeNull();
    expect(parseHetznerPricing({ pricing: { server_types: 'nope' } }, 'cx22')).toBeNull();
  });

  it('returns null for non-positive or non-numeric prices', () => {
    const bad = {
      pricing: {
        server_types: [
          {
            server_type: { name: 'cx22' },
            prices: [{ price_monthly: { net: 'free' } }],
          },
        ],
      },
    };
    expect(parseHetznerPricing(bad, 'cx22')).toBeNull();
  });
});

describe('parseDigitalOceanSizes', () => {
  const payload = {
    sizes: [
      { slug: 's-1vcpu-1gb', price_monthly: 5, price_hourly: 0.00744 },
      { slug: 's-2vcpu-4gb', price_monthly: 20, price_hourly: 0.03 },
    ],
    links: {},
    meta: { total: 2 },
  };

  it('returns price_monthly for the named slug', () => {
    expect(parseDigitalOceanSizes(payload, 's-1vcpu-1gb')).toBe(5);
    expect(parseDigitalOceanSizes(payload, 's-2vcpu-4gb')).toBe(20);
  });

  it('returns null for an unknown slug or malformed payload', () => {
    expect(parseDigitalOceanSizes(payload, 's-9vcpu-9gb')).toBeNull();
    expect(parseDigitalOceanSizes(null, 's-1vcpu-1gb')).toBeNull();
    expect(parseDigitalOceanSizes({ sizes: null }, 's-1vcpu-1gb')).toBeNull();
  });
});

describe('parseVultrPlans', () => {
  const payload = {
    plans: [
      { id: 'vc2-1c-1gb', type: 'vc2', price_per_month: 5, vcpu_count: 1 },
      { id: 'vc2-2c-4gb', type: 'vc2', price_per_month: 20, vcpu_count: 2 },
    ],
    meta: { total: 2, links: { next: '', previous: '' } },
  };

  it('returns price_per_month for the named plan id', () => {
    expect(parseVultrPlans(payload, 'vc2-1c-1gb')).toBe(5);
    expect(parseVultrPlans(payload, 'vc2-2c-4gb')).toBe(20);
  });

  it('returns null for an unknown plan id or malformed payload', () => {
    expect(parseVultrPlans(payload, 'vc2-9c-9gb')).toBeNull();
    expect(parseVultrPlans(null, 'vc2-1c-1gb')).toBeNull();
    expect(parseVultrPlans({ plans: 'nope' }, 'vc2-1c-1gb')).toBeNull();
  });
});
