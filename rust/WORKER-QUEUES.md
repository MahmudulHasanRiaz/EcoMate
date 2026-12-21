# Worker queues — BullMQ compatibility decision (Batch 3 lane B)

Node evidence: main `69d487c`, `inventory/queues.csv` (22 names,
21 processors), `queue.module.ts`, processors read directly.

## Node facts

- BullMQ **v6** (Job Scheduler API: `upsertJobScheduler`, repeat
  removed; backup cron `pattern + tz Asia/Dhaka`, scheduler ids
  `backup-schedule-{sha256(cron\0scope)[..20]}`,
  `backup-lifecycle-recovery` every 60s; run jobIds
  `repeat:{scheduler}:{ts}`).
- No custom prefix → default `bull:{queue}:*` key layout.
  Connection from REDIS_URL/HOST/PORT/PASSWORD (same env contract
  as cache). No queues in saas-api/auth.
- Defaults: attempts 3, exponential backoff 2000ms,
  removeOnComplete 100, removeOnFail 1000.
- Concurrency/limiters: tracking 25, email 20, store-stock-sync
  10 (30/1000ms), product-sync/order-ingest/order-push 5
  (20/1000ms), import-images 5, product-import/reconcile/
  tenant-backup 2 (reconcile 5/1000ms), maintenance 1 (2/1000ms),
  rest default 1 incl. inbox-send (known bottleneck).
- Per-job overrides: backup jobId `backup-{id}` attempts 3;
  restore `restore-{id}-{uuid}` attempts 1; legacy-migrate
  attempts 100 fixed 60s. Email idempotency = relay consume
  keyed on BullMQ job id. UnrecoverableError = skip attempts.
- Processors only in tenant-worker (WORKER_MODE); schedulers
  (44 setInterval sites, zero @Cron) stay on api processes,
  gated by `schedulersEnabled()`.

## Decision: BullMQ wire compatibility, NOT atomic per-queue cutover

Cutover order is worker first (Boss decision 2026-12-22), while
producers live in Node tenant-api. Atomic per-queue cutover
would require producer+consumer to flip together per queue —
impossible while tenant-api is still Node. Therefore the Rust
worker must consume Node-produced BullMQ jobs: same Redis key
layout, same Lua state transitions (wait/active/delayed/
completed/failed, locks, stalled check, limiter, job
schedulers, events stream).

Implementation route, in preference order:

1. **`bullmq-official` crate** (official BullMQ Rust client,
   crates.io 1.5.4 at check time; same Lua scripts as Node,
   tokio-native, concurrency/limiter/stalled/lock-renewal).
   SPIKE GATE before adoption: prove against a real Redis +
   Node BullMQ v6 producer — consume, retry/backoff,
   Unrecoverable equivalent, limiter, job scheduler upsert
   (backup cron), delayed jobs, stalled requeue, queue events.
   The official client was benchmarked vs Node v5.80; v6
   scheduler parity is UNVERIFIED — that is the spike's job.
2. `bullmq-rs` 2.3.0 (community, typed payloads, v5 wire
   compat, bidirectional Node CI) — fallback if official
   fails the v6 gate; carries script-chase maintenance risk.
3. Hand-porting Lua scripts — last resort only; the protocol
   surface (23+ scripts) is exactly what the clients exist for.

Either way EcoMate code depends only on `crates/ecomate-worker`
registry/envelope/policy types; the client sits behind that
seam, exact-pinned, bump = own batch.

## Implemented this lane

- `queues/registry.rs` — all 22 queues, concurrency, limiters,
  processor presence, Node default options.
- `queues/policy.rs` — backoff maths, restore/legacy overrides,
  retry classification, graceful-drain policy (25s deadline,
  stalled requeue covers long jobs; at-least-once semantics).
- `queues/envelope.rs` — typed Email/InboxSend/Backup payloads
  (Node field names, unknown fields preserved), generic
  tenant envelope; Tracking/StockSync aliased until their
  inline payload fields are extracted.
- `queues/leader.rs` — scheduler leader-lock design for the 44
  interval sites: Redis `SET NX PX` + compare-renew/release,
  TTL 2x tick clamped [5s,60s], fail-closed on Redis error.
- 6 unit tests (registry parity, backoff, envelope, lock, drain).

## Remaining / unknowns

- bullmq-official v6 spike (above) — blocks worker runtime.
- DispatchJob + store-sync inline payload field extraction;
  remaining payload types (63 in inventory) per module port.
- Tenant fairness: Node has none (email comment admits it);
  Rust adds per-tenant in-flight cap at claim time — design
  when the runtime lands, measured, not guessed.
- Per-site scheduler inventory: tick period + current
  multi-replica safety for each of the 44 sites (env-driven
  periods not captured in inventory).
- tracking-dlq: registered, no processor, producer unknown.
- DLQ alerting: queue-watcher exists in Node; Rust metrics
  parity (failed-count increase) with observability batch.
- CPU pool (spawn_blocking + semaphore) for import/media —
  with those processors' ports.
