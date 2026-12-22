// EcoMate tenant-journey load mix (PLAN §12). Same script, same seed
// tenant, same caps against Node staging (baseline) and Rust shadow —
// only BASE_URL changes. Production is NEVER a target: the guard below
// refuses non-staging hosts, and writes need an explicit opt-in.
//
//   k6 run -e BASE_URL=http://127.0.0.1:4000  -e TENANT_HOST=parity-seed.<staging> \
//          -e STAFF_COOKIE='...' load/tenant-journey.k6.js            # Node baseline
//   k6 run -e BASE_URL=http://127.0.0.1:14000 -e TENANT_HOST=parity-seed.<staging> \
//          -e STAFF_COOKIE='...' load/tenant-journey.k6.js            # Rust shadow
//   add -e INCLUDE_WRITES=1 for guest order-create (synthetic tenant only)
//
// Caps/abort (Boss staging rule): ramp is capped, error-rate abort is
// on, breakpoint runs belong on a separate host (PLAN §0.7), not here.

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate } from 'k6/metrics';

const BASE = __ENV.BASE_URL || '';
const TENANT_HOST = __ENV.TENANT_HOST || '';
const STAFF_COOKIE = __ENV.STAFF_COOKIE || '';
const PRODUCT_ID = __ENV.PRODUCT_ID || '00000000-0000-4000-8000-000000000111';
const INCLUDE_WRITES = __ENV.INCLUDE_WRITES === '1';

if (!BASE || !TENANT_HOST) throw new Error('BASE_URL and TENANT_HOST required');
if (!/staging|127\.0\.0\.1|localhost/.test(BASE + TENANT_HOST)) {
  throw new Error('refusing non-staging target: ' + BASE + ' / ' + TENANT_HOST);
}

const journey = new Trend('journey_duration', true);
const errors = new Rate('journey_errors');

export const options = {
  scenarios: {
    journey: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m', target: 10 },
        { duration: '3m', target: 25 },   // staging smoke cap
        { duration: '1m', target: 0 },
      ],
      gracefulRampDown: '15s',
    },
  },
  thresholds: {
    // Abort early rather than hurt shared staging (caps rule).
    journey_errors: [{ threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '30s' }],
    http_req_failed: ['rate<0.05'],
    // Reporting thresholds only — the gate is Rust vs Node table
    // (p95 >=30% better, RAM >=40% lower), not an absolute number here.
    'http_req_duration{scenario:journey}': ['p(50)<500', 'p(95)<1500', 'p(99)<3000'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const pub = { headers: { Host: TENANT_HOST, 'Content-Type': 'application/json' } };
const staff = {
  headers: { Host: TENANT_HOST, 'Content-Type': 'application/json', Cookie: STAFF_COOKIE },
};

function record(res, okStatus) {
  const ok = check(res, { 'status ok': (r) => okStatus.includes(r.status) });
  journey.add(res.timings.duration);
  errors.add(!ok);
  return ok;
}

export default function () {
  // 1. Storefront read (public, stripped) — hottest read path.
  record(http.get(`${BASE}/api/products?perPage=20`, pub), [200]);
  // 2. Product detail by slug.
  record(http.get(`${BASE}/api/products/slug/parity-product`, pub), [200]);
  // 3. Admin orders list (staff session).
  if (STAFF_COOKIE) record(http.get(`${BASE}/api/orders?perPage=20`, staff), [200]);
  // 4. Inbox conversations list (staff).
  if (STAFF_COOKIE) record(http.get(`${BASE}/api/inbox/conversations?perPage=20`, staff), [200]);
  // 5. Dashboard stats (staff, aggregation-heavy).
  if (STAFF_COOKIE) record(http.get(`${BASE}/api/dashboard/stats`, staff), [200]);
  // 6. Guest COD order create — WRITE, synthetic tenant only, opt-in.
  if (INCLUDE_WRITES) {
    const body = JSON.stringify({
      customer: { name: 'Load Seed', phone: '+8801700000000' },
      items: [{ productId: PRODUCT_ID, quantity: 1 }],
      paymentMethod: 'COD',
    });
    record(http.post(`${BASE}/api/orders`, body, pub), [200, 201]);
  }
  sleep(1);
}

export function handleSummary(data) {
  const m = data.metrics.http_req_duration.values;
  const line =
    `p50=${m.med.toFixed(1)}ms p95=${m['p(95)'].toFixed(1)}ms ` +
    `p99=${m['p(99)'].toFixed(1)}ms rps=${data.metrics.http_reqs.values.rate.toFixed(1)} ` +
    `err=${(data.metrics.http_req_failed.values.rate * 100).toFixed(2)}%`;
  return {
    stdout: `\nBASE=${BASE} writes=${INCLUDE_WRITES}\n${line}\n` +
      'Record beside: container RAM/CPU (docker stats), DB connections, image digest.\n',
    'load-summary.json': JSON.stringify({ base: BASE, writes: INCLUDE_WRITES, metrics: data.metrics }, null, 2),
  };
}
