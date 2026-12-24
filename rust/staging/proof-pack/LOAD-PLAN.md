# Load plan + Node baseline honesty note

## Baseline status: NOT CAPTURED
The replace plan required a Node baseline (k6 read set + RAM/CPU) BEFORE
replace. It was not captured: both staging attempts (2026-12-23 00:16
`/app/uploads` mount, 01:41 `/bin/sh` healthcheck) rolled the worker back
before any load run, and no baseline numbers exist in the docs. Do not
invent any. The gate (p95 ≥30% better, RAM ≥40% lower than Node) cannot
be judged until a baseline exists.

## Proposed rollback-window capture (~20 min, Boss-approved window)
Staging is currently rolled back to Node / will be again on any failure —
use that state, or schedule it:
1. Confirm staging on Node images (tenant/worker 1ac3a2d, saas b006c3e,
   auth 29b7628), seed tenant + staff cookie ready.
2. Run `load-read.k6.js` (below) against Node staging; save summary JSON.
3. Capture RAM/CPU per service during the run (method below).
4. Redeploy Rust digests, wait healthy, re-run identical script + capture.
5. Compare table: p50/p95/p99, rps, error %, RAM/service, DB connections.
   Same seed, same VU profile, same time-of-day conditions as far as possible.
If Boss declines the window: report Rust numbers alone, gate = UNJUDGED,
production cutover recommendation must say so.

## Script
`load-read.k6.js` in this pack (adapted from staging/load/
tenant-journey.k6.js): read-heavy mix — public product list, product by
slug, staff orders list, inbox list, dashboard stats. Writes OFF by
default (INCLUDE_WRITES=1 + CONFIRM_WRITES=synthetic-tenant, synthetic
seed tenant only). Ramp capped 10→25 VU (MAX_VUS hard max 25),
error-rate abort ≥5%. Never production: script refuses production/
non-staging BASE_URL and TENANT_HOST independently and requires
CONFIRM_TARGET to exactly repeat the BASE_URL host[:port]. Breakpoint testing belongs on a separate host
(Boss rule), not shared staging/VPS.

Run:
```bash
k6 run -e BASE_URL=https://<staging-tenant-base> \
       -e CONFIRM_TARGET=<staging-tenant-base-host> \
       -e TENANT_HOST=<staging-tenant-host> \
       -e STAFF_COOKIE='<staging staff cookie>' \
       load-read.k6.js
```

## RAM / p95 capture method
- p95: k6 summary (`http_req_duration` p(95), per-scenario) + saved
  `load-summary.json` from handleSummary. Record image digest + git SHA.
- RAM/CPU: on staging host during steady stage (25 VU):
  `docker stats --no-stream` per service, 3 samples 30s apart, median;
  or Portainer service stats screenshots with timestamps. Record
  tenant-api, saas-api, auth, worker separately + postgres/redis for context.
- DB: connection count before/during (`pg_stat_activity` count by app),
  pool wait/errors in service logs.
- Queue: BullMQ depth before/after if worker jobs included.
- Allocator (glibc vs mimalloc/jemalloc) and fat-LTO A/B: only after
  first Rust numbers; same script, one variable at a time.

## Gate table (fill, never pre-fill)
| Metric | Node baseline | Rust | Delta | Gate |
|---|---|---|---|---|
| p95 read mix | not captured | | | ≥30% better |
| RAM tenant-api | not captured | | | ≥40% lower |
| RAM saas/auth/worker | not captured | | | ≥40% lower |
| Error rate | | | | no worse |
| DB connections peak | | | | within pool budget |
