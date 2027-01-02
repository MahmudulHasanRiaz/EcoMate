import { describe, it, expect } from 'vitest';
import { availableGateways, buildLeadPayload } from '@/lib/landing-checkout';

const signals = {
  attribution: { utmSource: 'facebook', fbclid: 'abc' },
  device: { deviceType: 'mobile' },
  ctxId: 'ctx-1',
  fbp: 'fbp-1',
};

describe('buildLeadPayload — incomplete-order capture', () => {
  it('captures name/phone/items with attribution, session and device', () => {
    const payload = buildLeadPayload(
      {
        name: 'Rahim',
        phone: '01712-345678',
        address: 'House 1',
        district: 'Dhaka',
        items: [{ id: 'p1', name: 'Widget', price: 500, quantity: 2 }],
      },
      signals,
      'fp-1',
    );
    expect(payload).toMatchObject({
      phone: '+8801712345678',
      name: 'Rahim',
      fingerprint: 'fp-1',
      ctxId: 'ctx-1',
      fbp: 'fbp-1',
      attribution: { utmSource: 'facebook' },
      device: { deviceType: 'mobile' },
      items: [{ id: 'p1', quantity: 2 }],
    });
  });

  it('omits a partial/invalid phone instead of losing the whole lead', () => {
    const payload = buildLeadPayload(
      { name: 'Rahim', phone: '01712' },
      signals,
      'fp-1',
    );
    expect(payload).not.toBeNull();
    expect(payload).not.toHaveProperty('phone');
  });

  it('returns null when nothing worth capturing yet', () => {
    expect(buildLeadPayload({ phone: '017' }, signals, 'fp-1')).toBeNull();
    expect(buildLeadPayload({}, signals, 'fp-1')).toBeNull();
  });
});

describe('availableGateways — tenant payment config', () => {
  const gateways = [
    { code: 'cash', name: 'COD', paymentOptionType: 'CASH_ON_DELIVERY', enabled: true },
    { code: 'bkash', name: 'bKash', paymentOptionType: 'FULL_PAYMENT', enabled: false },
    { code: 'sslcommerz', name: 'SSL', paymentOptionType: 'FULL_PAYMENT', enabled: true },
  ];

  it('offers only enabled gateways whose payment option is enabled', () => {
    expect(
      availableGateways(gateways, { CASH_ON_DELIVERY: true, FULL_PAYMENT: true })
        .map((g) => g.code),
    ).toEqual(['cash', 'sslcommerz']);
    expect(
      availableGateways(gateways, { CASH_ON_DELIVERY: false, FULL_PAYMENT: true })
        .map((g) => g.code),
    ).toEqual(['sslcommerz']);
  });
});

import {
  buildLandingFunnelData,
  landingCheckoutSignature,
} from '@/lib/landing-checkout';

describe('landing funnel payloads — InitiateCheckout/Purchase parity', () => {
  const lines = [
    { productId: 'p1', productName: 'Gur 1kg', quantity: 2, price: 500 },
    { productId: 'p2', productName: 'Gur 500g', quantity: 0, price: 300 },
  ];

  it('builds value/contents from active lines only', () => {
    const data = buildLandingFunnelData(lines, 'BDT');
    expect(data).toMatchObject({
      value: 1000,
      currency: 'BDT',
      content_type: 'product',
      content_ids: ['p1'],
      content_name: 'Gur 1kg',
      num_items: 2,
      contents: [{ id: 'p1', quantity: 2, item_price: 500 }],
    });
  });

  it('signature is material: quantity change changes it, zero lines do not', () => {
    expect(landingCheckoutSignature(lines)).toBe(
      landingCheckoutSignature([lines[0]]),
    );
    expect(
      landingCheckoutSignature([{ ...lines[0], quantity: 3 }]),
    ).not.toBe(landingCheckoutSignature(lines));
    expect(landingCheckoutSignature([lines[1]])).toBe('');
  });
});
