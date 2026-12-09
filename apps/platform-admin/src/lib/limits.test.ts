import { describe, expect, it } from 'vitest';
import {
  emptyLimitValues,
  exampleLimitsForSlug,
  fillBlankStoreLimits,
  limitsToBody,
  splitLimits,
} from './limits';

describe('limits form helpers', () => {
  it('splits a stored object into inputs, preserving unknown keys', () => {
    const { values, extra } = splitLimits({
      products: 100,
      woocommerce_stores: 2,
      external_stores: 3,
      junk: 'not-a-number',
    });
    expect(values.products).toBe('100');
    expect(values.woocommerce_stores).toBe('2');
    expect(values.shopify_stores).toBe('');
    expect(values.storage_mb).toBe('');
    expect(extra).toEqual({ external_stores: 3 });
  });

  it('parses inputs back, blank = unlimited, and merges extras', () => {
    const parsed = limitsToBody(
      { ...emptyLimitValues(), products: '100', shopify_stores: '0' },
      { external_stores: 3 },
    );
    expect(parsed).toEqual({
      body: { products: 100, shopify_stores: 0, external_stores: 3 },
    });
  });

  it('rejects negative and fractional limits', () => {
    expect(
      limitsToBody({ ...emptyLimitValues(), products: '-1' }, {}),
    ).toEqual({
      error: 'Products must be a whole number of 0 or more (blank = unlimited).',
    });
    expect(
      limitsToBody({ ...emptyLimitValues(), products: '1.5' }, {}),
    ).toEqual({
      error: 'Products must be a whole number of 0 or more (blank = unlimited).',
    });
  });

  it('round-trips the warehouses limit through split -> body', () => {
    const stored = { warehouses: 2 };
    const { values, extra } = splitLimits(stored);
    expect(values.warehouses).toBe('2');
    expect(extra).toEqual({});
    expect(limitsToBody(values, extra)).toEqual({ body: stored });
    // Blank warehouses = unlimited (key omitted), grandfathering tenants
    // whose plan never set it.
    expect(limitsToBody(emptyLimitValues(), {})).toEqual({ body: {} });
  });

  it('round-trips split -> body without losing keys', () => {
    const stored = { products: 50, woocommerce_stores: 1, custom_stores: 0 };
    const { values, extra } = splitLimits(stored);
    expect(limitsToBody(values, extra)).toEqual({ body: stored });
  });

  it('returns the D2 example defaults by plan slug', () => {
    expect(exampleLimitsForSlug('starter')).toEqual({
      woocommerce_stores: 1,
      shopify_stores: 1,
      custom_stores: 1,
    });
    expect(exampleLimitsForSlug('Growth')).toEqual({
      woocommerce_stores: 2,
      shopify_stores: 2,
      custom_stores: 2,
    });
    expect(exampleLimitsForSlug('scale')).toEqual({
      woocommerce_stores: 3,
      shopify_stores: 3,
      custom_stores: 3,
    });
    expect(exampleLimitsForSlug('payg')).toEqual({
      woocommerce_stores: 0,
      shopify_stores: 0,
      custom_stores: 0,
    });
    expect(exampleLimitsForSlug('trial')).toEqual({
      woocommerce_stores: 0,
      shopify_stores: 0,
      custom_stores: 0,
    });
    expect(exampleLimitsForSlug('enterprise')).toBeNull();
  });

  it('fills only blank store limits from the examples', () => {
    const filled = fillBlankStoreLimits(
      { ...emptyLimitValues(), woocommerce_stores: '5' },
      { woocommerce_stores: 1, shopify_stores: 1, custom_stores: 1 },
    );
    expect(filled.woocommerce_stores).toBe('5');
    expect(filled.shopify_stores).toBe('1');
    expect(filled.custom_stores).toBe('1');
    expect(filled.products).toBe('');
  });
});
