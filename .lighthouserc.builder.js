/**
 * Builder Lighthouse gate (S4, blocking when run): mobile
 * performance >= 80, accessibility >= 95, LCP <= 2.5s,
 * CLS <= 0.1, TBT <= 200ms, script <= 200 KB, stylesheet
 * <= 50 KB (storefront-builder-2026 research thresholds;
 * Shopify Theme Store floor is 60/90, BD devices are harsher).
 *
 * Run via perf-budgets workflow_dispatch mode `builder-staging`
 * against a staging website with a published builder document
 * (benchmark data), median of 3. A red run blocks template /
 * section publish. The existing .lighthouserc.js (perf >= 0.90
 * ratchet on the Classic staging home) is unchanged.
 */
const targetUrl = process.env.LHCI_URL || 'https://demo.ecomate.bd';

module.exports = {
  ci: {
    collect: {
      url: [targetUrl],
      numberOfRuns: 3,
      settings: {
        formFactor: 'mobile',
        chromeFlags: '--no-sandbox --disable-dev-shm-usage',
      },
    },
    assert: {
      assertions: {
        'categories:performance': ['error', { minScore: 0.8 }],
        'categories:accessibility': ['error', { minScore: 0.95 }],
        'largest-contentful-paint': ['error', { maxNumericValue: 2500 }],
        'cumulative-layout-shift': ['error', { maxNumericValue: 0.1 }],
        'total-blocking-time': ['error', { maxNumericValue: 200 }],
        'resource-summary:script:size': ['error', { maxNumericValue: 204800 }],
        'resource-summary:stylesheet:size': ['error', { maxNumericValue: 51200 }],
      },
    },
  },
};
