# EcoMate Load Test Plan — monitoring first, staging synthetic, no production load

Date: 2026-12-14. Status: plan only. **No production load test. No load run yet.**

## 0. Hard rules

1. **Monitoring before load.** No k6 run above smoke (1 VU) until §2 checklist is green. A load test without server-side metrics only proves the client got slow — it cannot name the bottleneck (DB, Redis, Nest event loop, Caddy, disk, network).
2. **Staging only, synthetic tenants only.** Never load `zammam.faah.net`, Panjabi Club, or any real tenant; never production hosts. Synthetic tenants on staging (`*.staging.faah.net`), seeded data, fake phones/emails, payment/SMS/courier/Meta calls stubbed or disabled so no real message, charge, or webhook leaves the system.
3. **Same-VPS caution.** Staging and production share one VPS (separate stacks). A staging load test can starve production. Therefore: run in a low-traffic window, cap CPU/memory for staging services during the test if possible, watch production health live, and abort on the §6 triggers. Prefer a separate load-test host/VM for stress/breakpoint/soak; until then, staging tests stay at or below the "expected peak" tier.
4. **Load generator off-box.** k6 runs from a different machine than the VPS (Mac/CI runner/cloud), never on the VPS itself, and generator CPU/network is monitored so the generator is never the bottleneck.
5. **One variable at a time.** Baseline first, change one thing, re-run the same scenario, compare p95/p99/error rate. Record git SHA, image tags, stack env (non-secret), data volume, and k6 version with every run.

## 1. Tool: Grafana k6 (latest learned 2026-12-14)

- Current major: **k6 v2** (v2.4.0, 2026-11-12; v1.x maintenance only). Pin exact version in CI (official `grafana/setup-k6-action`) and record `k6 version` per run. v2 removed deprecated commands/flags (`k6 login` → `k6 cloud login`, `--no-summary` → `--summary-mode=disabled`, `externally-controlled` executor) — do not copy old tutorials blindly.
- **Open model for honest load:** `constant-arrival-rate` / `ramping-arrival-rate` executors start iterations at the target rate even when the server slows; closed VU executors (`constant-vus`, `ramping-vus`) hide slowdowns because VUs wait. Use arrival-rate for API/order/webhook rates; VU executors only for session-shaped admin browsing.
- **Thresholds are the pass/fail gate:** `options.thresholds` per scenario tag, e.g. `'http_req_duration{scenario:checkout}': ['p(95)<800','p(99)<2000']`, `'http_req_failed{...}': ['rate<0.001']`, `checks: ['rate>0.999']`, `dropped_iterations: ['count<1']`. Any failed threshold → exit code **99** → CI fails. `check()` alone never fails a run; pair every check with a threshold.
- **Scenarios in one file**, business-named, parallel with `startTime` offsets; v2.3+ `--scenario` runs a subset without editing the script. Built-in web dashboard: `k6 run --out web-dashboard`. Export summary JSON + raw metrics (JSON/CSV or Prometheus remote-write if/when Grafana lands) and archive with the run record.
- Test types: smoke → average load → stress (ramp past peak) → spike → soak (hours, leak/queue drift) → breakpoint (find the ceiling, staging/isolated host only).

## 2. Monitoring first — gate checklist (all must be green before >smoke)

Server-side, time-synced, retained at least for the test window + 7 days:

- [ ] Host: CPU (per-core), RAM, swap, disk IOPS/latency/free, network in/out, load average.
- [ ] Docker/Portainer: per-service CPU/RAM, restart count, task state for tenant-api, saas-api, tenant-worker, auth, go-api, postgres, redis, caddy, storefront, admin.
- [ ] Postgres: active/idle connections vs pool limit, slow queries (`pg_stat_statements`), lock waits, cache hit ratio, WAL/checkpoint, table/index bloat on orders/products, RLS query plans for hot paths.
- [ ] Redis: memory, evictions, hit rate, queue depths (BullMQ: waiting/active/failed/delayed), pub/sub lag.
- [ ] App: request rate/latency p50/p95/p99 by route + tenant, error rate by status, event-loop lag + heap (Node), Go goroutines/GC, worker job duration/failures, webhook intake→processed lag.
- [ ] Edge/Caddy: request rate, upstream latency, TLS handshake errors, 502/503 counts.
- [ ] Business correctness probes during load: order count created == accepted, stock never negative, no duplicate orders from retries, inbox messages stored once, billing/credit deducted once.
- [ ] Alerting + a human watching production health during every staging run (same VPS), with authority to abort.
- [ ] Log aggregation searchable by tenant/request id; log volume itself must not fill disk during soak.

Known gap today: monitoring/Sentry/uptime + backup drill are still open production-readiness items. Closing the minimum above (host + Postgres + Redis + per-route latency/errors + queue depth) is Phase 0 of this plan, before any meaningful load number is trusted.

## 3. Capacity model (planning math — assumptions labelled, verify with real data)

Boss scale target: **lakh-lakh orders/day** (hundreds of thousands). Model in orders/day → peak order-creation rate → request rates. Assumptions to replace with measured values once monitoring exists:

- Peak factor: peak hour ≈ 8–12% of daily orders; peak minute ≈ 2× peak-hour average. Use 10% and 2× until real traffic says otherwise.
- Funnel: ~50–200 storefront page/API views per order; ~5–15 API calls per checkout; admin/inbox/POS traffic adds ~20–40% on top of storefront API load; webhooks (courier/Meta/store) ≈ 3–10 events per order lifecycle.

| Orders/day | Avg orders/s | Peak orders/s (model) | Storefront req/s at peak (×100 views, ~3 API/view)* | Webhook events/s peak (×5) |
|---:|---:|---:|---:|---:|
| 10,000 | 0.12 | ~0.6 | ~180 | ~3 |
| 100,000 | 1.16 | ~6 | ~1,800 | ~30 |
| 300,000 | 3.5 | ~17 | ~5,100 | ~85 |
| 1,000,000 | 11.6 | ~58 | ~17,400 | ~290 |

\*Deliberately rough: the point is the shape — reads dominate, writes (orders/stock/billing) are the correctness-critical minority, webhooks are bursty. Replace multipliers with measured funnel data from the first real tenants; re-derive tiers before buying hardware.

Capacity questions each tier must answer with evidence, not vibes:
- At what req/s does tenant-api p95 cross 500 ms? Which route first? DB-bound, CPU-bound, or pool-bound?
- Postgres: connections needed = app replicas × pool size; lock contention on stock reservation at peak order rate; index-only vs seq scans on order list/search with 1M+ rows/tenant.
- Redis/BullMQ: worker throughput vs webhook/order job arrival rate; backlog drain time after a 10× spike.
- Tenancy skew: one hot tenant (50% of load) vs many small tenants — RLS/tenant-resolution cache behaviour, noisy-neighbour isolation.
- Headroom rule: provision so expected peak ≤ 50–60% of measured breakpoint; alert at 70%.

## 4. Synthetic staging data

- Tenants: 1 hot tenant (large catalogue 10k–50k products, 100k+ historical orders), 20 medium, 100 small/empty — mirrors real skew and tests tenant resolution + RLS at volume. Empty-tenant first-load is its own scenario (ready = instant).
- Users: owner/admin/staff/POS/inbox agents per tenant with synthetic credentials in the test harness only.
- Catalogue/orders/customers generated with realistic Bangla/English text lengths, image counts (media served from staging storage, not production), price/stock distributions incl. low-stock contention SKUs.
- External systems stubbed: payment gateways (manual/bKash proof flow only), SMS/email (capture sink), courier APIs (mock server with latency/error injection), Meta/WhatsApp/TikTok webhooks (signed synthetic payloads to staging webhook endpoints), Woo/Shopify bridge payloads.
- Reset/reseed script is idempotent and timed; every run starts from a known snapshot so results are comparable. Test data is tagged and purgeable; nothing synthetic ever lands in production.

## 5. Scenarios (k6, arrival-rate unless noted)

1. **Smoke:** 1 VU, every critical journey once — storefront home/category/product/search/cart/checkout(COD), admin login/dashboard/order list, inbox list, POS sale, webhook intake. Gate for every deploy.
2. **Storefront browse (read-heavy):** home/category/PDP/search at tier rates; thresholds p95 < 400 ms API, error < 0.1%. Cache-warm and cache-cold variants.
3. **Checkout/order creation (write-critical):** COD + manual-payment orders at peak orders/s ×1, ×2, ×5; stock contention on hot SKUs; duplicate-submit/retry idempotency checks; p95 < 800 ms, zero oversell, zero duplicate orders.
4. **Admin operations (closed VU):** dashboard, order list/filter/search, order status transitions, dispatch, product edit — 10/50/200 concurrent staff across tenants; p95 < 500 ms list, < 800 ms writes.
5. **Unified Inbox:** synthetic Messenger/WhatsApp/TikTok/website webhook bursts (spike 10× for 5 min), agent reply sends (stubbed provider), conversation list/thread reads; intake ack p95 < 200 ms, processed lag p95 < 5 s, zero lost/duplicated messages.
6. **External store ingest:** Woo/Shopify order webhooks + bridge tracking events at tier rates; dedupe on replay.
7. **Signup/provisioning:** concurrent tenant signups (captcha bypassed only on staging test tenant flow), ready-probe time, first admin/storefront hit latency — ready must mean instant.
8. **Auth:** login + email-code + session validation under load; rate-limit behaviour verified, no lockout of legitimate synthetic users at expected rate.
9. **Soak:** expected-peak mix for 4–8 h (isolated host preferred): memory/queue/connection drift, log growth, job failure accumulation.
10. **Spike/breakpoint (isolated host only):** ramp until thresholds break; record breakpoint req/s, first failing route, first saturated resource; verify graceful degradation (429/queue, no data corruption) and recovery time.

Each scenario file carries its thresholds in code; a run without thresholds is exploratory only and never quoted as a capacity result.

## 6. Safety / abort triggers (staging on shared VPS)

Abort immediately and record why if any of: production p95 or error rate visibly degrades; host CPU > 85% sustained 2 min or swap in use; Postgres connections > 80% of limit or lock waits pile up; disk free < 15%; staging error rate > 5% outside the intended breakpoint test; any synthetic traffic reaches a real external system (SMS/email/Meta/courier/payment). After abort: verify production health, then analyse — never just re-run bigger.

## 7. Execution order

1. Phase 0 — monitoring minimum (§2) + dashboards + alerts. 
2. Phase 1 — synthetic seed + stub harness + smoke scenario in CI (staging, 1 VU) on every deploy.
3. Phase 2 — baseline average-load at current expected peak (first-tenants scale), publish p95/p99/error + resource graphs; fix top bottleneck; repeat.
4. Phase 3 — tier tests 10k → 100k orders/day model on staging within §6 caps; capacity model updated with measured multipliers.
5. Phase 4 — isolated load host for stress/spike/soak/breakpoint toward 300k–1M/day model; scaling decisions (replicas, pool sizes, read cache, Go webhook path, worker count) made from breakpoint evidence.
6. Ongoing — nightly smoke + weekly average-load on staging; threshold regression fails the build; capacity review whenever tenant/order volume doubles.

## 8. Reporting template per run

Date/time (Asia/Dhaka), git SHA + image tags, k6 version, scenario + tier, data snapshot id, generator host, duration; results: req/s, p50/p95/p99 per scenario, error/check rates, dropped iterations; server: peak CPU/RAM per service, Postgres connections/slow queries/locks, Redis queues, worker lag; correctness probe results; production impact (must be none); verdict vs thresholds; next bottleneck + fix owner. Numbers without this context are not reported as capacity.
