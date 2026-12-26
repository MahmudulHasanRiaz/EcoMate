import { describe, expect, it } from 'vitest';
import {
  BLOCKING_AREAS,
  effectSummary,
  meteredBill,
  meteringExampleLine,
  parsePricingDocument,
  pricingSummary,
  previewWithAddOns,
  SELECTABLE_BLOCKING_AREAS,
  traceSourceLabel,
} from './pricing';
import type { PricingDocument } from '../types';

describe('meteredBill', () => {
  it('floors at the minimum and charges usage above it (৳10/৳500 example)', () => {
    expect(meteredBill(30, 10, 500)).toBe(500);
    expect(meteredBill(50, 10, 500)).toBe(500);
    expect(meteredBill(120, 10, 500)).toBe(1200);
  });

  it('respects included units and a missing minimum', () => {
    expect(meteredBill(60, 10, null, 50)).toBe(100);
    expect(meteredBill(40, 10, null, 50)).toBe(0);
  });
});

describe('meteringExampleLine', () => {
  it('renders the 30/50/120 example line', () => {
    expect(meteringExampleLine(10, 500)).toContain('30 orders →');
    expect(meteringExampleLine(10, 500)).toContain('120 orders →');
  });
});

describe('pricingSummary', () => {
  it('renders the doc example line', () => {
    const doc: PricingDocument = {
      pricingVersion: 1,
      baseFee: { amount: 2000, currency: 'BDT' },
      billingCycle: 'MONTHLY',
      metering: {
        metric: 'orders_per_month',
        included: 0,
        ratePerUnit: 10,
        minimumMonthly: 500,
      },
    };
    const summary = pricingSummary(doc, {
      price: 2000,
      currency: 'BDT',
      interval: 'MONTHLY',
    });
    expect(summary).toContain('/mo');
    expect(summary).toContain('/order');
    expect(summary).toContain('min');
  });

  it('falls back to the flat price for a legacy version', () => {
    const summary = pricingSummary(null, {
      price: 1500,
      currency: 'BDT',
      interval: 'YEARLY',
    });
    expect(summary).toContain('/yr');
  });

  it('shows free months and the 7-day suffix', () => {
    const doc: PricingDocument = {
      pricingVersion: 1,
      baseFee: { amount: 500, currency: 'BDT' },
      billingCycle: 'WEEKLY_7D',
      freeMonths: 2,
    };
    const summary = pricingSummary(doc, {
      price: 500,
      currency: 'BDT',
      interval: 'CUSTOM',
      intervalDays: 7,
    });
    expect(summary).toContain('/7d');
    expect(summary).toContain('2 free months');
  });
});

describe('traceSourceLabel', () => {
  it('labels plan, override, purchase and add-on sources', () => {
    expect(traceSourceLabel('plan')).toBe('Plan');
    expect(traceSourceLabel('override')).toBe('Per-client override');
    expect(traceSourceLabel('purchase:lifetime-pro')).toContain('lifetime-pro');
    expect(traceSourceLabel('addon:Inbox')).toContain('Inbox');
  });
});

describe('effectSummary', () => {
  it('summarises all four effect types', () => {
    expect(effectSummary({ type: 'setup' })).toContain('setup');
    expect(
      effectSummary({ type: 'limit_increase', limits: { products: 200 } }),
    ).toContain('products +200');
    expect(effectSummary({ type: 'rate_tier', perOrderRate: 1.5 })).toContain(
      '1.50',
    );
    expect(
      effectSummary({ type: 'feature_unlock', features: ['admin_analytics'] }),
    ).toContain('admin_analytics');
  });
});

describe('parsePricingDocument', () => {
  it('returns null for junk and keeps known fields', () => {
    expect(parsePricingDocument(null)).toBeNull();
    expect(parsePricingDocument('junk')).toBeNull();
    const doc = parsePricingDocument({
      pricingVersion: 1,
      baseFee: { amount: 100, currency: 'BDT' },
      metering: {
        metric: 'orders_per_month',
        included: 0,
        ratePerUnit: 10,
        minimumMonthly: null,
      },
    });
    expect(doc?.baseFee?.amount).toBe(100);
    expect(doc?.metering?.ratePerUnit).toBe(10);
  });
});

describe('R-4 selectable blocking areas', () => {
  it('never offers orders or storefront_checkout as blocked areas', () => {
    expect(SELECTABLE_BLOCKING_AREAS).not.toContain('orders');
    expect(SELECTABLE_BLOCKING_AREAS).not.toContain('storefront_checkout');
    expect(SELECTABLE_BLOCKING_AREAS).toEqual([
      'pos',
      'products',
      'admin_writes',
    ]);
  });

  it('keeps the full set for display of stored values', () => {
    expect(BLOCKING_AREAS).toContain('orders');
    expect(BLOCKING_AREAS).toContain('storefront_checkout');
  });
});

describe('previewWithAddOns (audit: preview listed only Custom Domain)', () => {
  const preview = {
    bill: {
      lines: [
        { description: 'Base fee', quantity: 1, unitPrice: 2000 },
        { description: 'Custom Domain add-on', quantity: 1, unitPrice: 300 },
      ],
      total: 2300,
    },
    addOns: [{ name: 'Custom Domain' }],
  };
  const row = (name: string, price: number, extra: object = {}) => ({
    startedAt: '2026-12-01T00:00:00Z',
    addOn: { name, price, interval: 'MONTHLY' },
    ...extra,
  });

  it('appends every active billed add-on the backend omitted', () => {
    const result = previewWithAddOns(preview, [
      row('Custom Domain', 300),
      row('SMS Pack', 500),
      row('HR Suite', 12000, { addOn: { name: 'HR Suite', price: 12000, interval: 'YEARLY' } }),
    ]);
    expect(result.extraLines).toEqual([
      { description: 'SMS Pack add-on', amount: 500 },
      { description: 'HR Suite add-on', amount: 1000 },
    ]);
    expect(result.total).toBe(3800);
  });

  it('excludes trial-unconfirmed, scheduled, ended and one-time rows; override price wins', () => {
    const result = previewWithAddOns(preview, [
      row('Trial Thing', 900, { trialGranted: true, confirmedAt: null }),
      row('Future Thing', 900, { state: 'SCHEDULED' }),
      row('Old Thing', 900, { endedAt: '2026-12-01T00:00:00Z' }),
      row('Setup Thing', 900, { addOn: { name: 'Setup Thing', price: 900, interval: 'ONE_TIME' } }),
      row('Discounted', 900, { priceOverride: 250 }),
    ], new Date('2026-12-26T00:00:00Z').getTime());
    expect(result.extraLines).toEqual([
      { description: 'Discounted add-on', amount: 250 },
    ]);
    expect(result.total).toBe(2550);
  });
});
