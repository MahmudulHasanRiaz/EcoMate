// EcoMate tenant-journey load mix (PLAN §12). Same script, same seed
// tenant, same caps against Node staging (baseline) and Rust shadow —
// only BASE_URL changes. Production is NEVER a target.
//
// Guards (all must pass, checked before any request):
//   * BASE_URL host is loopback or carries a `staging` DNS label;
//     known production suffixes (em.commercians.com, ecomate.bd,
//     faah.net) without a staging label are refused. TENANT_HOST is
//     checked independently the same way (or must be a synthetic
//     parity-seed/load-seed tenant) — a staging-looking value in one
//     field never legitimises a production value in the other.
//   * CONFIRM_TARGET must exactly repeat the BASE_URL host[:port],
//     so the operator types the target twice, deliberately.
//   * Writes additionally need CONFIRM_WRITES=synthetic-tenant and a
//     synthetic seed tenant host. Non-loopback targets must be https
//     (staff cookie never travels over plain http).
//   * Caps: MAX_VUS default/hard-max 25 (values above are refused,
//     not clamped), fixed 1m+3m+1m stages, per-VU iteration/wall-clock
//     ceiling, error-rate abort. K6_VUS/K6_DURATION/K6_ITERATIONS/
//     K6_STAGES env overrides are refused; do not pass k6 CLI
//     --vus/--duration/--iterations/--stage either (CLI flags are not
//     visible to the script, so that part is operator discipline).
//     Breakpoint runs belong on a separate host (PLAN §0.7), not here.
//
//   k6 run -e BASE_URL=http://127.0.0.1:4000 -e CONFIRM_TARGET=127.0.0.1:4000 \
//          -e TENANT_HOST=parity-seed.<staging> -e STAFF_COOKIE='...' \
//          load/tenant-journey.k6.js            # Node baseline
//   k6 run -e BASE_URL=http://127.0.0.1:14000 -e CONFIRM_TARGET=127.0.0.1:14000 \
//          -e TENANT_HOST=parity-seed.<staging> -e STAFF_COOKIE='...' \
//          load/tenant-journey.k6.js            # Rust shadow
//   writes (synthetic tenant only): add
//          -e INCLUDE_WRITES=1 -e CONFIRM_WRITES=synthetic-tenant

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate } from 'k6/metrics';

// GUARD-BEGIN (pure __ENV logic; extracted and unit-tested as-is)
function refuse(msg) {
  throw new Error('REFUSING load run: ' + msg);
}
if (__ENV.K6_VUS || __ENV.K6_DURATION || __ENV.K6_ITERATIONS || __ENV.K6_STAGES) {
  refuse('K6_VUS/K6_DURATION/K6_ITERATIONS/K6_STAGES overrides bypass the caps; unset them');
}
if (__ENV.VUS || __ENV.DURATION || __ENV.ITERATIONS) {
  refuse('use MAX_VUS (hard max 25); duration/iterations are fixed by the script');
}

const BASE_RAW = __ENV.BASE_URL || '';
const TENANT_HOST = (__ENV.TENANT_HOST || '').toLowerCase();
const STAFF_COOKIE = __ENV.STAFF_COOKIE || '';
const PRODUCT_ID = __ENV.PRODUCT_ID || '00000000-0000-4000-8000-000000000111';
// Slug of a live, active product on the target tenant. Default is the
// Features Test Store fixture verified 200 on 2026-12-26; the old
// hardcoded 'parity-product' 404s there and would abort the run.
const PRODUCT_SLUG = __ENV.PRODUCT_SLUG || 'stock-proof-cooldown';
if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(PRODUCT_SLUG)) {
  refuse('PRODUCT_SLUG must be a plain slug, got: ' + PRODUCT_SLUG);
}
const INCLUDE_WRITES = __ENV.INCLUDE_WRITES === '1';

if (!BASE_RAW || !TENANT_HOST) refuse('BASE_URL and TENANT_HOST are required (no defaults)');

// Strict parse: scheme://host[:port] only — no credentials (the
// localhost@production trick), no path/query/fragment (a /staging
// path on a production host must not pass), no trailing junk.
const baseMatch = /^(https?):\/\/([^\/@?#\s]+)\/?$/.exec(BASE_RAW);
if (!baseMatch) {
  refuse('BASE_URL must be exactly scheme://host[:port], got: ' + BASE_RAW);
}
const SCHEME = baseMatch[1];
const AUTHORITY = baseMatch[2].toLowerCase();
const HOST = AUTHORITY.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
if (!/^(\[[0-9a-f:]+\]|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)$/.test(AUTHORITY.replace(/:\d+$/, ''))) {
  refuse('BASE_URL host is not a plain hostname/IP: ' + AUTHORITY);
}
const BASE = SCHEME + '://' + AUTHORITY;

const PROD_SUFFIX = /(^|\.)(em\.commercians\.com|ecomate\.bd|faah\.net)$/;
function isLoopback(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}
function hasStagingLabel(host) {
  return host.split('.').indexOf('staging') !== -1;
}

if (PROD_SUFFIX.test(HOST) && !hasStagingLabel(HOST)) {
  refuse('BASE_URL is a production host: ' + HOST);
}
if (!isLoopback(HOST) && !hasStagingLabel(HOST)) {
  refuse('BASE_URL host is neither loopback nor a staging host: ' + HOST);
}
if (!isLoopback(HOST) && SCHEME !== 'https') {
  refuse('non-loopback staging target must use https (staff cookie): ' + BASE);
}
if ((__ENV.CONFIRM_TARGET || '').toLowerCase() !== AUTHORITY) {
  refuse('set -e CONFIRM_TARGET=' + AUTHORITY + ' to confirm this exact staging target');
}

if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(TENANT_HOST)) {
  refuse('TENANT_HOST must be a plain hostname (no port/path/@): ' + TENANT_HOST);
}
const TENANT_LABELS = TENANT_HOST.split('.');
const TENANT_SYNTHETIC =
  TENANT_LABELS[0] === 'parity-seed' || TENANT_LABELS[0] === 'load-seed';
if (PROD_SUFFIX.test(TENANT_HOST) && !hasStagingLabel(TENANT_HOST)) {
  refuse('TENANT_HOST is a production tenant host: ' + TENANT_HOST);
}
if (!hasStagingLabel(TENANT_HOST) && !TENANT_SYNTHETIC) {
  refuse('TENANT_HOST must be a staging host or synthetic seed tenant: ' + TENANT_HOST);
}
if (INCLUDE_WRITES && !TENANT_SYNTHETIC) {
  refuse('INCLUDE_WRITES only on a synthetic parity-seed/load-seed tenant, not: ' + TENANT_HOST);
}
if (INCLUDE_WRITES && __ENV.CONFIRM_WRITES !== 'synthetic-tenant') {
  refuse('writes need -e CONFIRM_WRITES=synthetic-tenant as a second explicit opt-in');
}

const MAX_VUS = __ENV.MAX_VUS === undefined ? 25 : Number(__ENV.MAX_VUS);
if (!Number.isInteger(MAX_VUS) || MAX_VUS < 1 || MAX_VUS > 25) {
  refuse('MAX_VUS must be an integer 1..25 (staging cap), got: ' + __ENV.MAX_VUS);
}
const RAMP_VUS = Math.min(10, MAX_VUS);
// GUARD-END

export function setup() {
  console.log(
    'load target BASE=' + BASE + ' TENANT_HOST=' + TENANT_HOST +
    ' maxVUs=' + MAX_VUS + ' writes=' + INCLUDE_WRITES + ' (staging guard passed)'
  );
}

const journey = new Trend('journey_duration', true);
const errors = new Rate('journey_errors');

export const options = {
  discardResponseBodies: true,
  scenarios: {
    journey: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m', target: RAMP_VUS },
        { duration: '3m', target: MAX_VUS },   // staging smoke cap (hard max 25)
        { duration: '1m', target: 0 },
      ],
      gracefulRampDown: '15s',
    },
  },
  thresholds: {
    // Abort early rather than hurt shared staging (caps rule).
    journey_errors: [{ threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '30s' }],
    http_req_failed: [{ threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '30s' }],
    // Reporting thresholds only — the gate is Rust vs Node table
    // (p95 >=30% better, RAM >=40% lower), not an absolute number here.
    'http_req_duration{scenario:journey}': ['p(50)<500', 'p(95)<1500', 'p(99)<3000'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const pub = { headers: { Host: TENANT_HOST, 'Content-Type': 'application/json' }, timeout: '10s' };
const staff = {
  headers: { Host: TENANT_HOST, 'Content-Type': 'application/json', Cookie: STAFF_COOKIE },
  timeout: '10s',
};

function record(res, okStatus) {
  const ok = check(res, { 'status ok': (r) => okStatus.includes(r.status) });
  journey.add(res.timings.duration);
  errors.add(!ok);
  return ok;
}

let vuIterations = 0;
const vuStartedAt = Date.now();

export default function () {
  // Per-VU ceiling (5m stages + grace): idle out instead of
  // generating load beyond the capped profile.
  if (++vuIterations > 360 || Date.now() - vuStartedAt > 6 * 60 * 1000) {
    sleep(60);
    return;
  }
  // 1. Storefront read (public, stripped) — hottest read path.
  record(http.get(`${BASE}/api/products?perPage=20`, pub), [200]);
  // 2. Product detail by slug.
  record(http.get(`${BASE}/api/products/slug/${encodeURIComponent(PRODUCT_SLUG)}`, pub), [200]);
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
