# EcoMate Full Rust Backend — Engineering / Implementation Plan

Date: 2026-12-22 (Asia/Dhaka). Boss decision final, all recommendations accepted.
Status: PLAN — implementation starts on branch `feat/rust-backend` from main
(head verified 2026-12-22: `69d487c`). Production stays Node/NestJS on main
until parity cutover gates pass. No fixed deadline; max smart speed, gates intact.

## 0. Decisions (locked, do not re-ask)

1. ALL backend in Rust: tenant-api, saas-api (platform/console), auth,
   worker/jobs, WebSocket/realtime (Unified Inbox). Frontend unchanged
   (admin/storefront/landing/POS/Flutter); API contract identical, cutover invisible.
2. Go DROPPED entirely. One Rust backend, no polyglot end state.
   (Supersedes standalone Rust+Go, napi analytics, Go webhook/realtime plans.)
3. Branch `feat/rust-backend` from main. Main keeps production + small fixes.
   Merge/cutover only at full parity. Rust branch must never break main.
4. No deadline. Parallel sub-agent batches + automation; never serial human pace,
   never sacrifice correctness/parity for a date.
5. Performance first-class, measured: DB/query/index, pool budget, Redis
   cache + pub/sub, per-data-type caching, hot-path allocation. Numbers, not claims.
6. Cutover gates: per-module golden parity vs Node (same input → same output,
   money/poisha exact, tenant isolation/RLS), staging full tenant journey on
   Rust, load-test numbers better than Node baseline. Rollback = previous Node
   image digest (build-once) stays ready.
7. Boss accepted all recommendations 2026-12-22: cutover service-by-service
   (worker → tenant-api → saas-api → auth last, separate night); performance
   gate p95 ≥30% better + RAM ≥40% lower than Node or no production cutover;
   Postgres 16→18 upgrade separate, after Rust; EcoMate-Web out of scope;
   small Node fixes/features continue with parity-log porting, big features
   Rust-first where possible; staging parallel Rust stack first, then replace;
   Node+Go code deleted after 2-week production soak; money exact, float
   divergences reported not replicated; production cutover night low-traffic
   window with Boss awake; load breakpoint on separate host, cost decision then.

## 1. Stack (latest verified Dec 2026)

- Rust 1.100.1 stable (2026-11-27), edition 2024. 1.101 expected 2026-12-24 —
  pin toolchain (`rust-toolchain.toml`), bump deliberately, beta CI job optional.
- tokio 1.54.x (1.55.0 seen 2026-12-20 — pin exact in Cargo.lock, verify at
  scaffold), axum 0.8.9 (0.9 unreleased; 0.x reality → pin + upgrade budget),
  tower/tower-http 0.7.x, hyper 1.x.
- sqlx 0.9.1 (floor; 0.9.0 had abandoned-transaction-on-cancel bug; 0.9.1 does
  not send CancelRequest → DB-side `statement_timeout` mandatory). MSRV 1.94.
  Compile-time checked queries with `.sqlx/` offline cache committed for CI.
- rust_decimal 1.43 (money) + integer poisha (i128) where Node used exact
  bignumber.js; rounding once; divergences pinned/reported, never silent.
- serde/serde_json (preserve Node JSON shapes exactly: field order where
  clients/golden tests care, null vs absent, number formatting for money).
- redis crate (fred or redis-rs — decide at scaffold by pub/sub + cluster
  needs; current Valkey/Redis in stack stays), deadpool/bb8 only if sqlx pool
  insufficient (prefer sqlx pool, one pool per DB role).
- tracing + tracing-subscriber (JSON logs), metrics (Prometheus exporter,
  same metric names where dashboards exist), opentelemetry optional phase 2.
- reqwest (rustls) outbound; lettre for SMTP; image/fast_image_resize only
  after benchmark vs sharp/libvips; calamine ≥0.39 + csv 1.4 for import/settlement.
- Allocator: default glibc first; mimalloc/jemalloc A/B on real workload with
  RSS measured (2026 benchmarks: 7–16% wall-time gain possible, RSS can grow).
  panic=unwind (one bad request must not kill multi-tenant process).
  Release profile: thin LTO first, fat LTO+codegen-units=1 measured (2–8%
  gain, ~3x build) — build-once pipeline can afford it if numbers justify.

## 2. Crate / workspace architecture

One Cargo workspace in repo: `rust/` (branch only until cutover).

```
rust/
  Cargo.toml            # workspace, pinned deps, profiles, lints (deny unwrap in prod paths)
  rust-toolchain.toml
  crates/
    ecomate-core/       # money, ids, time (Asia/Dhaka rules), errors, pagination, validation
    ecomate-db/         # pools, with_tenant/with_platform/with_system tx helpers, RLS context
    ecomate-cache/      # Redis cache + pub/sub, invalidation, rate-limit primitives
    ecomate-auth/       # Better Auth-compatible sessions/OTP/TOTP/OAuth (see §6)
    ecomate-domain/     # pure business logic per module (no IO) — golden-testable
    ecomate-api/        # axum routers: tenant-api surface (contract-identical)
    ecomate-platform/   # axum routers: saas-api/console surface
    ecomate-realtime/   # WebSocket gateway, topics, presence, inbox fanout
    ecomate-worker/     # jobs/queues/schedulers (see §8)
    ecomate-integrations/ # courier, gateways, Meta/WhatsApp, SMS, SMTP, stores sync
  bins/
    tenant-api/  saas-api/  auth/  worker/   # thin mains, same images/env contract
  parity/               # golden harness, fixtures, diff runner (see §11)
```

Rules: domain logic pure + unit/golden tested without DB; IO at edges;
no module reaches across another module's tables except via its service API
(mirror Node module boundaries so parity mapping stays 1:1); shared SQL is
truth — reuse Drizzle DDL `.sql`, no schema fork, expand-contract only.

### HARD RULE — architecture better than NestJS (Boss, 2026-12-22)

Code and folder architecture must be MORE organized than the NestJS
codebase, never weaker in any dimension. NOT NestJS format mimicry
(Boss clarified 2026-12-22): organize the way that is best for Rust —
idiomatic Rust structure, maximally organized, maintenance easy at any
scale. NestJS is the quality bar to beat, not the template to copy.
Concretely, every module follows the same shape, enforced in review +
lints where possible:

```
crates/ecomate-domain/src/<module>/   # pure logic, no IO, no framework
  mod.rs        # public API only, re-exports; internals private
  model.rs      # types/entities/value objects (money, ids, states)
  rules.rs      # business rules / state machines
  errors.rs     # typed module errors
  tests.rs      # fixture/golden tests beside the logic
crates/ecomate-api/src/<module>/      # HTTP interface layer only
  mod.rs        # router() — route table in one readable place
  handlers.rs   # thin: extract -> call service -> map response
  dto.rs        # request/response shapes, validation
  repo.rs       # SQL for this module only, parameterized, EXPLAIN-checked
```

- Dependency direction one-way: api -> domain -> core; domain never
  imports api/db/cache; cycles are a build error by crate structure.
- One responsibility per file; god files forbidden (split before ~600
  lines); no `utils.rs` dumping ground — name the concept or don't add it.
- Public surface minimal: `pub(crate)` default, `pub` only at mod.rs
  re-export; every public item documented (`missing_docs` warn -> deny
  per crate as it matures).
- Feature/bounded-context modules in idiomatic Rust style (mod.rs as the
  module's public face, private internals, types making invalid states
  unrepresentable, exhaustive enums over stringly-typed states, traits
  only where a real seam exists — no Java/Nest-style interface-per-class).
  Parity traceability lives in route tables + PARITY-LOG mapping to Node
  modules, not in copying Node's folder shape. Parity is behavior,
  not mess replication.
- Tests co-located per module + golden corpus per route; a module
  without tests is not done, however small.
- No dead code, no commented-out code, no TODO without owner+batch;
  clippy `-D warnings`, fmt, deny unwrap/panic in prod paths.
- Cross-module calls only via the other module's public service API;
  shared concepts graduate to ecomate-core only when truly shared by 3+
  modules, with a named owner.

Binaries mirror today's services 1:1 (tenant-api, saas-api, auth, worker)
so Portainer stack, Caddy routes, env, healthchecks change only by image.
Realtime runs inside tenant-api binary (as today) unless load numbers force
a separate replica set — same binary, role flag by env.

## 3. Module inventory → parity checklist

Source of truth for inventory: Node backend on main (living spec) +
`SAAS.md`/`docs/saas/*`. First batch extracts machine-readable inventory
(every route, guard, queue, cron, WS event, env var) from main — checklist
below is the module map; tick = golden parity + isolation + load spot-check.

Tenant backend modules (from audit inventory, verify against main):
access-presets, accounting, accounts, activity-logs, addresses, analytics,
attendance-devices, attributes, auth, auth-settings, backup, billing,
block-settings, blocked-entries, brands, business-analytics, cache,
cache-purge, campaigns, categories, channel-entities, checkout-leads,
cms-pages, cod-mismatch, combos, commissions, coupons, courier,
courier-manager, courier-settlement, customer-credit, customers,
customization, dashboard, delivery-areas, departments, designations,
discounts, dispatch, dispatch-cancel, email, employees, entitlements,
exchange, expense-categories, expenses, external-stores, feature-flags,
feed, financial-periods, gateways, health, hr*, images, import, inbox,
inventory, job-*, landing-pages, marketing, media, notifications,
observability, opening-balances, order-sms, orders, packing, payments,
payroll, permissions, pos, pos-analytics, products, provisioning,
purchases, queue, reconciliation, referrals, refunds, returns, rtn,
sales-channel, scanner, search, security*, settings, shipment, shipping,
size-charts, smtp-settings, stock, storage, store-locations, stores,
suppliers, system-settings, tags, tasks, tenancy, tenant-backup,
tenant-domains, tenant-subscription, tracking, upload, users, warehouses.
Plus: platform/saas-api modules (console, billing, leads, domains, add-ons),
auth service, worker queues (21 queues today), migration feature
(Single↔Multi — port as-is, do not redesign during Rust move).

Parity tick per module requires ALL: routes+status+body golden diff 0,
error-shape diff 0, permission/guard matrix diff 0, money exact,
tenant-isolation probe (cross-tenant read/write denied), audit-log rows
equivalent, side-effects (queue jobs, WS events, cache invalidations)
equivalent, p95 not worse than Node on same fixture.

## 4. Database / pool / RLS design

- Three DBs stay: `ecomate` (tenant, FORCE RLS), `ecomate_platform`,
  `ecomate_auth`. Same schema, same migrations (`.sql` DDL is truth;
  Rust runs no competing migration system — sqlx migrate only if it can
  adopt existing files/checksums safely, else existing migrator stays).
- One shared pool per DB per process. `with_tenant(tx)` sets tx-local
  `set_config('app.tenant_id', …, true)` exactly as Node `withTenant`;
  platform/system variants mirror `withPlatform`/`withSystemLookup`.
  No session-level tenant state ever (pool-safe, PgBouncer-transaction-safe).
- Pool budget: total across tenant-api+saas-api+auth+worker(+Node during
  coexistence/shadow) ≤ ceiling 240 of max_connections 300 (DEC-11);
  PgBouncer transaction mode in front when replica count grows;
  prepared statements: sqlx cache sized, PgBouncer `max_prepared_statements`.
- Every query parameterized pure SQL on hot paths; compile-time checked
  where static, dynamic builder only where Node was dynamic (filters/sort —
  allowlisted columns, never string-interpolated user input).
- `statement_timeout`, `lock_timeout`, idle-in-transaction timeout set
  per role; slow-query log threshold; `pg_stat_statements` review per module.
- Index/query optimization during port: EXPLAIN (ANALYZE, BUFFERS) on every
  hot query vs Node version; N+1 eliminated by json_agg/LATERAL joins as in
  Drizzle closures; keyset pagination where Node used offset on big tables
  only if contract allows (else keep offset, index it).
- Timestamps: UTC in DB, Asia/Dhaka presentation rules identical to Node;
  raw-pg 6h shift trap (auth spike) — sqlx timestamptz handling golden-tested.
- Money columns NUMERIC ↔ rust_decimal mapping verified per column type;
  float money residue in Node (332 Number() sites census) — port to exact,
  pin poisha divergence in golden report, never replicate float error silently.

## 5. Redis cache / pub-sub design

- Cache per data type, explicit table in code: tenant resolution/domain →
  tenant (short TTL + pub/sub invalidate), entitlements/plan/features,
  settings, catalog/storefront reads (stale-while-revalidate where Boss
  approved), rate limits, OTP/session hot data if Node did, presence.
- Invalidation: write-through delete + pub/sub broadcast; NO SCAN-based
  invalidation (audit finding) — key namespaces per tenant, versioned keys
  (`t:{tenant}:v{n}:…`) so invalidation is O(1) version bump.
- Pub/sub channels mirror WS topics + cache invalidation + worker signals;
  at-least-once assumption, idempotent handlers, DB remains truth.
- Stampede protection: single-flight per key (in-process + Redis lock with
  TTL), negative caching short, jittered TTLs.
- Cache is never correctness: Redis down → degraded-but-correct DB path,
  proven by chaos test per cached surface.

## 6. Auth compatibility (riskiest module — explicit design)

Better Auth central service semantics preserved: same DB (`ecomate_auth`),
same cookie names/attributes, same session token format/validation, OTP
(phone 6-digit/15min/5 attempts, +880 rules, anti-enumeration, SMS-burn
gating), email-code, TOTP 2FA + recovery codes, OAuth (central redirect
`auth.em.commercians.com`, platform config, per-tenant later), password
hashing algorithm/params compatible with existing hashes (verify Node
hashes in Rust; rehash-on-login only if algorithm changes — it won't),
legacy-auth-removed state (no JWT/refresh dual-acceptance; password-reset
token rules as-is), session-expired banner semantics (only truly expired),
lockout/rate-limit rules incl. stale-link auto-heal lessons from EcoMate-Web.
Proof: golden auth suite against staging auth DB copy — login (password,
email-code, phone OTP), TOTP enrol/verify, OAuth callback fixture, session
validate/revoke, cross-surface (console/admin/POS/Flutter) token acceptance.
Cutover for auth is LAST and separately gated; until then Rust services
validate sessions against the same auth DB exactly as Node does.

## 7. WebSocket / realtime design

- INVENTORY FINDING (2026-12-22): clients speak **Socket.IO wire protocol**
  (2 gateways: `/tenant`, `/inbox` at `/api/socket.io`, websocket-only,
  Redis adapter; 8 subscribe events, 5 inbox emits). "Frontend unchanged"
  therefore requires a Socket.IO/Engine.IO compatibility layer in Rust
  DECISION (2026-12-22, Boss asked, Muse recommendation): **socketioxide**
  (v0.19.1, 2026-12-05; actively maintained, Tower/Axum-native, protocol v5
  default, Redis adapter crate exists) on Axum+Tokio. Not Node socket.io
  (would leave a Node remainder — violates full-Rust), not raw
  fastwebsockets alone (fastest frame layer, v0.10.0, but no Socket.IO
  semantics — rooms/acks/namespaces/reconnect would be hand-built and
  clients would need changing). fastwebsockets remains the fallback frame
  layer under a hand-rolled Engine.IO codec only if socketioxide fails the
  Batch 3 parity spike (real admin/Flutter clients, ack/room/presence/
  resume cases) or load numbers. Pin exact version; 0.x upgrade budget.
- Native WS (axum/tokio-tungstenite) underneath, WebSocket-first, no SSE except niche.
  Same paths, same auth handshake, same event names/payloads as Node gateway
  (admin, packing, inbox, dashboard topics) — Flutter/admin unchanged.
- Per-connection: bounded send queue + backpressure (slow consumer dropped/
  resync, never blocks fanout), heartbeat ping/pong, presence in Redis,
  topic subscription authorized per tenant+permission at subscribe time.
- Cross-replica fanout via Redis pub/sub; ordering per conversation/topic
  preserved; reconnect = snapshot + delta (inbox), no missed-message gap.
- Unified Inbox channels (Messenger/Instagram/WhatsApp/TikTok/Website):
  webhook intake → persist-first → ack fast → worker processes; outbound
  claim semantics (no double-send) via DB claim exactly as Node D6;
  recipient-side proof standard unchanged.

## 8. Worker / job design

- Same queue names/payloads during coexistence (Redis-backed; if Node used
  BullMQ semantics, Rust worker must consume/produce compatibly or queues
  cut over atomically per queue — decide per queue in inventory, never
  silently fork payloads).
- Per-queue concurrency tuned (audit: inbox-send concurrency 1 bottleneck —
  raise with claim safety), tenant fairness (one tenant's batch cannot starve
  others), bounded CPU pool for parse/calc (spawn_blocking + semaphore,
  never CPU work on async workers), deadlines + cancellation tokens.
- Idempotency keys on every externally-visible job (SMS/email/courier/Meta
  sends, settlement, import); retry with backoff + DLQ + alert; cron/
  scheduler single-leader via Redis/DB lock; graceful shutdown drains.
- Backup/restore: online pg_dump MVCC semantics preserved (backup never
  blocks writes; only restore blocks), migration feature jobs included.

## 9. Errors, observability, config/env parity

- Error contract identical: status codes, error body shape, codes/messages
  (Bangla/English surfaces unchanged), validation error format.
  Internal: typed error enum per module, `Result` everywhere, no unwrap in
  prod paths (lint), panic only on invariant break.
- Structured JSON logs (same fields: tenant, request-id, module), metrics
  (RED per route, pool, queue depth, WS connections), health/readiness
  endpoints identical paths; tracing spans per request/job.
- Env parity: same env var names, same defaults, fail-closed on missing
  required secrets (DEFAULT_TENANT_ID lesson), build-once env-only —
  one image per binary, same digest staging→production, no baked env.
- Secrets only via Portainer env/secrets; never in image/git/logs.

## 10. Docker / CI

- Multi-stage Dockerfile per binary (shared builder stage): digest-pinned
  rust image, cargo-chef or sccache layer caching, `.sqlx` offline cache,
  final image distroless/alpine-static, non-root, healthcheck.
  Target: image tens of MB vs Node hundreds; measure and report.
- GitHub Actions on `feat/rust-backend`: fmt, clippy -D warnings, unit +
  golden tests, sqlx offline check, cargo audit/deny, build images,
  push ghcr.io SHA-tagged. CI discipline: one build verdict → full error
  list → fix all → ONE push → wait. Never push into a running build.
  Branch builds must not trigger production deploy workflows.
- BUILD ECONOMICS (Boss, 2026-12-22): rustc is slow — measured locally
  cold `cargo check` 2m40s for the scaffold alone; cold CI + release +
  Docker will be far longer than Node builds. Therefore: (1) pushes are
  BIG-SCOPE batch completions only, never small frequent pushes;
  (2) full local gate (fmt/clippy/test) before every push so CI is a
  verdict, not a debugger; (3) CI caching mandatory — Swatinem/rust-cache
  + sccache, cargo-chef Docker layers, mold/lld linker, thin LTO in dev,
  fat LTO only release images; (4) while a CI build runs, parallel lanes
  keep preparing the NEXT batch locally — waiting is never idle;
  (5) work NEVER stops until the journey ends, Boss offline or not
  (only DEC-25-class danger pauses that part).
- Admin gates unchanged when frontend touched (typecheck+build, never bare
  tsc --noEmit) — ideally frontend untouched.

## 11. Golden-test / parity harness

- Fixture DB seed (synthetic tenants incl. money/stock/inbox edge cases)
  runnable against Node and Rust identically.
- Harness sends same request corpus to Node (reference) and Rust, diffs
  status/body/headers/side-effects (DB rows, queue jobs, WS events, audit),
  normalizing only ids/timestamps/tokens. Corpus grows per module; every
  Node bugfix on main during port adds a corpus case (branch rebases main
  regularly — small fixes on main must land in Rust too, tracked in
  `PARITY-LOG.md`).
- Shadow mode on staging: Rust receives mirrored read traffic, diffs logged,
  zero user impact; writes shadow only on synthetic tenant.
- Isolation suite: cross-tenant probes for every module (read/write/WS/queue).
- Money suite: poisha-exact golden incl. rounding boundaries, COD settlement,
  courier economics, payroll, commissions, reconciliation.

## 12. Load-test plan vs Node baseline

- Baseline first: Node staging numbers (k6 or equivalent) — tenant journey
  mix (storefront read, admin list, order create, inbox webhook burst,
  WS fanout, import parse), p50/p95/p99, RPS, CPU/RAM per service, DB
  connections, error rate. Production never load-tested; heavy breakpoint
  on separate host, staging smoke with caps/abort (Boss rules 2026-12-14).
- Rust must beat baseline on p95 + resource use at same correctness;
  report table per scenario, no cherry-picking. Capacity model: peak ≤
  50–60% of breakpoint.

## 13. Execution batches (max smart speed)

- Batch 0 (now): inventory extraction (routes/queues/WS/env/guards) +
  auth deep design + workspace scaffold/CI/Docker + parity harness skeleton.
  Parallel sub-agents, one coordinator, pushes batched by coordinator only.
- Batch 1: foundation (core/db/cache/errors/config/observability) + health
  + tenant resolution + entitlements + read-only catalog/settings modules.
- Batch 2: commerce core (products/orders/customers/stock/payments/courier).
- Batch 3: inbox/channels/realtime + worker queues.
- Batch 4: money-heavy (accounting/payroll/commissions/settlement/
  reconciliation/analytics) with poisha golden.
- Batch 5: platform/saas-api + provisioning/billing + migration feature.
- Batch 6: auth service (last, separate gate) + full staging journey +
  load test + cutover rehearsal.
Each batch: parallel module agents (disjoint crates/files), coordinator
integrates, one push per CI verdict, parity ticks reported done vs remaining.
Main-branch fixes during port: weekly (or per-fix if critical) rebase +
parity-log entry; conflict owner = coordinator.

## 14. Cutover + rollback

1. Staging: Rust images replace Node services one binary at a time
   (worker → tenant-api → saas-api → auth last), full tenant journey +
   shadow diff 0 + load numbers green.
2. Production: same digests promoted (build-once), low-traffic window,
   Node images kept warm/ready; DB schema expand-contract only, so rollback
   is image swap, no data migration back.
3. Rollback trigger: error rate / p95 / money-diff / isolation alarm →
   immediate Node digest restore, incident note, fix on branch.
4. Post-cutover: Node backend code removed only after soak period Boss sets;
   Go/napi remnants deleted in same cleanup (already dark).

## 15. Risks (named, with mitigation)

- Auth compatibility (hash/session/OAuth edge) → §6, last + separate gate.
- Contract drift (JSON shape, error text, WS payload) → golden corpus from
  real Node responses, frontend unchanged as tripwire.
- Main moves during port → rebase cadence + parity log; freeze only at cutover.
- axum/sqlx 0.x breaking changes → exact pins, upgrade as its own batch.
- Queue payload incompatibility → per-queue decision, atomic cutover.
- Money float residue → exact port + pinned divergence report to Boss.
- Tenant isolation regression → RLS identical + isolation suite per module,
  DEC-25-class danger pauses that part only.
- Performance claim without numbers → baseline-first, §12 gates.
- CI build loop recurrence → one-verdict-one-push, coordinator-only pushes.
- Secrets/config drift staging vs prod → env parity checklist, fail-closed boot.

## 16. Progress reporting

Done vs remaining per batch/module tick, distinguish
prepared / pushed / deployed-staging / live-verified. Never "done" without
golden + isolation proof. `PARITY-LOG.md` in `~/workspace/ecomate-rust-backend/`
mirrors ticks; repo copy lands with scaffold.
