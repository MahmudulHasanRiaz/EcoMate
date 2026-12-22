# Worker runtime — wave 4 lane C (2026-12-22)

Decision applied: deliberate vendoring of bullmq-official 1.5.4
(`rust/vendor/bullmq-official-1.5.4/`, `[patch.crates-io]`, 4 pins
relaxed, Lua/wire untouched — BULLMQ-SPIKE.md). Bump = re-vendor +
re-run spike scenarios. `cargo deny` on vendored tree still owed
at integration.

## Implemented

- `crates/ecomate-worker/src/runtime/` — `WorkerRuntime::start`
  claims ONLY queues with a wired processor seam; per-queue
  concurrency + limiter from registry (tracking 25, email 20,
  store-stock-sync 10 + 30/1000ms); `consuming()` true only while
  workers actually run; graceful drain via `worker.close(25s)`
  per DrainPolicy, stalled requeue covers the rest.
- Processors (payload validation + Node error semantics, IO
  behind seams): email (missing tenantId exact Unrecoverable
  message, reference = job id for relay idempotency), tracking
  DispatchJob {tenantId, snapshotId, outboxId, attemptCount},
  store-stock-sync (fanOut sweep job fails retryable — not lost,
  stays Node's until sweep ported).
- Worker bin: health `consuming`/`claimedQueues` from live
  runtime; email relay seam (Node sendViaRelay contract,
  reason→Unrecoverable mapping) claimed ONLY with
  `WORKER_RUST_EMAIL=relay` + PLATFORM_API_URL +
  INTERNAL_SERVICE_SECRET. No seams = health-only,
  consuming=false. SIGTERM drains runtime after HTTP shutdown.

## Proof (real Redis 7.0.15 + Node bullmq 6.9.0 producer)

- email job completed, returnvalue {sent, by:rust, reference}
  round-tripped; missing-tenant job failed attemptsMade=1 with
  exact Node failedReason; tracking + stock-sync completed.
- Runtime ready consuming=true claimed=[tracking,email,
  store-stock-sync]; drain logged on close.
- Bin smoke: no seams → consuming=false claimed=[]; relay
  opt-in → consuming=true claimed=[email], SIGTERM drained.
- Gates: fmt exit 0; clippy -p ecomate-worker -p worker
  --all-targets -D warnings exit 0; test -p ecomate-worker
  10 passed (6 registry/policy + 4 runtime).

## Gaps (honest)

- Email config resolve NOT ported (BYO SMTP, disabled flag,
  balance pre-check): relay claim is opt-in only, SAAS-mode
  tenants; BYO tenants must stay on Node email processor until
  SmtpSettingsService port lands.
- Tracking dispatcher + stock-sync service IO not ported
  (seams only; bin does not claim those queues yet).
- Remaining 18 queues unclaimed; tenant fairness cap, CPU pool,
  DLQ alerting, scheduler leader runtime: not in this lane.
- Redis Cluster/Valkey/TLS/password via REDIS_URL untested;
  concurrency under load unmeasured; main's exact bullmq patch
  re-verify owed if ≠ 6.9.0.
