import {
  classifyStorefrontRequest,
  SWU_ENUMERATION_MIN_PER_PAGE,
} from './storefront-meter.classify';

const SSR = {
  method: 'GET',
  isInternal: true,
  userAgent: 'node',
} as const;

const BROWSER = {
  method: 'GET',
  isInternal: false,
  userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/120.0',
} as const;

describe('classifyStorefrontRequest', () => {
  it('classifies SSR list/detail fetches as heavy misses', () => {
    for (const path of [
      '/products',
      '/products/slug/cool-shoe',
      '/combos',
      '/combos/abc',
    ]) {
      expect(classifyStorefrontRequest({ ...SSR, path })).toEqual({
        field: 'missHeavy',
      });
    }
    // Cards fetch: same path, ids in the query (stripped by the caller).
    expect(
      classifyStorefrontRequest({
        ...SSR,
        path: '/products',
        query: { ids: 'a,b' },
      }),
    ).toEqual({ field: 'missHeavy' });
  });

  it('classifies SSR metadata fetches as medium misses', () => {
    for (const path of [
      '/categories',
      '/categories/menu',
      '/brands',
      '/tags/facets',
      '/system-settings/storefront',
      '/store-locations',
      '/cms-pages/footer',
      '/landing-pages/sale',
      '/delivery-areas/districts',
      '/gateways',
    ]) {
      expect(classifyStorefrontRequest({ ...SSR, path })).toEqual({
        field: 'missMedium',
      });
    }
  });

  it('classifies SSR single-query fetches as light misses', () => {
    for (const path of [
      '/reviews/product/cool-shoe',
      '/size-charts/by-product/cool-shoe',
    ]) {
      expect(classifyStorefrontRequest({ ...SSR, path })).toEqual({
        field: 'missLight',
      });
    }
  });

  it('counts sitemap/feed list fetches as enumeration, not as a miss', () => {
    expect(
      classifyStorefrontRequest({
        ...SSR,
        path: '/products',
        query: { perPage: '500' },
      }),
    ).toEqual({ field: 'enumUnits', units: 5 });
    expect(
      classifyStorefrontRequest({
        ...SSR,
        path: '/combos',
        query: { perPage: '1000' },
      }),
    ).toEqual({ field: 'enumUnits', units: 10 });
    // Below the threshold it stays a heavy miss.
    expect(
      classifyStorefrontRequest({
        ...SSR,
        path: '/products',
        query: { perPage: '12' },
      }),
    ).toEqual({ field: 'missHeavy' });
    expect(SWU_ENUMERATION_MIN_PER_PAGE).toBe(100);
  });

  it('counts browser reads on storefront endpoints as API calls', () => {
    for (const path of [
      '/products',
      '/products/slug/cool-shoe',
      '/reviews/product/cool-shoe',
      '/orders/public/display/ORD-1',
    ]) {
      expect(classifyStorefrontRequest({ ...BROWSER, path })).toEqual({
        field: 'apiCalls',
      });
    }
  });

  it('counts a rewritten browser call as an API call, not a miss', () => {
    // The storefront proxy adds x-internal-secret to rewritten browser
    // calls (dev/standalone) — the browser UA is what betrays the origin.
    expect(
      classifyStorefrontRequest({
        method: 'GET',
        path: '/products',
        isInternal: true,
        userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0',
      }),
    ).toEqual({ field: 'apiCalls' });
  });

  it('counts an SSR order-tracking fetch as a light miss', () => {
    expect(
      classifyStorefrontRequest({
        ...SSR,
        path: '/orders/public/display/ORD-1',
      }),
    ).toEqual({ field: 'missLight' });
  });

  it('ignores non-GET requests (mutations are U1 / writes, never SWU)', () => {
    expect(
      classifyStorefrontRequest({ ...SSR, method: 'POST', path: '/orders' }),
    ).toEqual({ field: null });
    expect(
      classifyStorefrontRequest({ ...SSR, method: 'POST', path: '/reviews' }),
    ).toEqual({ field: null });
  });

  it('ignores staff/admin/POS calls (Bearer) even on storefront paths', () => {
    expect(
      classifyStorefrontRequest({
        ...BROWSER,
        path: '/products',
        hasAuthorization: true,
      }),
    ).toEqual({ field: null });
    expect(
      classifyStorefrontRequest({
        ...SSR,
        path: '/products',
        hasAuthorization: true,
      }),
    ).toEqual({ field: null });
  });

  it('ignores unauthenticated direct calls with no browser UA', () => {
    expect(
      classifyStorefrontRequest({
        method: 'GET',
        path: '/products',
        isInternal: false,
      }),
    ).toEqual({ field: null });
  });

  it('ignores account-area and checkout-path reads', () => {
    for (const path of [
      '/orders/my',
      '/addresses',
      '/auth/me',
      '/users/settings',
      '/coupons/validate',
    ]) {
      expect(classifyStorefrontRequest({ ...BROWSER, path })).toEqual({
        field: null,
      });
      expect(classifyStorefrontRequest({ ...SSR, path })).toEqual({
        field: null,
      });
    }
  });

  it('ignores unknown paths', () => {
    expect(classifyStorefrontRequest({ ...SSR, path: '/nope' })).toEqual({
      field: null,
    });
    expect(classifyStorefrontRequest({ ...BROWSER, path: '/metrics' })).toEqual({
      field: null,
    });
  });
});
