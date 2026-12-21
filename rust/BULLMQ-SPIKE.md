# BullMQ official client spike — wave 3 lane B (2026-12-22)

Gate from `landing/rust/WORKER-QUEUES.md`: prove `bullmq-official`
against real Redis + Node BullMQ v6 producer — consume,
retry/backoff, Unrecoverable, limiter, job scheduler (backup cron),
delayed, stalled requeue, queue events. v6 scheduler parity was the
unverified risk.

## Verdict: GO on wire compatibility, BLOCKED on crates.io adoption as-is

Wire behaviour: **all 8 scenarios pass** against Node BullMQ
**6.9.0** (latest v6) + real Redis **7.0.15**. Adoption blocker is
packaging, not protocol: `bullmq-official =1.5.4` exact-pins
**yanked `serde =1.0.229`** plus `tokio =1.54.1`, `redis =1.8.3`,
`tracing =0.1.44` — all conflicting with EcoMate workspace pins
(tokio =1.54.2, redis 1.8.5, serde 1.0.230, tracing 0.1.45), so
crates.io resolution **fails** (`cargo fetch` error, reproduced).
1.5.1–1.5.4 all carry the yanked exact pin; 1.5.0 used caret pins
but is older (redis ^1.7.1 era scripts unverified vs v6.9).

Spike therefore used a vendored copy
(`vendor/bullmq-official-1.5.4/`, `[patch.crates-io]`) with only
those four pins relaxed to workspace versions. Lua + Rust wire code
untouched. Coordinator decision needed before adoption, in order:
1. Upstream fix (ask Taskforce to republish with caret/non-yanked
   pins) — cleanest, timeline unknown.
2. Vendor deliberately (own the copy, bump = re-vendor + re-run
   this spike) — works today, supply-chain cost ours.
3. `bullmq-rs` fallback — not spiked; only if 1+2 rejected.

## Environment (honest)

- No redis-server/valkey installed; apt lock held by system.
  Extracted Ubuntu `redis-server 7.0.15` .deb from apt cache to
  /tmp, ran real server on 127.0.0.1:6399. Not fakeredis.
- Node v24.22.1, `bullmq@6.9.0` from npm. EcoMate main's exact v6
  patch version not re-verified in this lane (WORKER-QUEUES.md says
  v6); script-name parity below is vs 6.9.0.
- Rust: workspace copy `wave3-bullmq/rust`, example
  `crates/ecomate-worker/examples/bullmq_spike.rs`, Node side
  `node/producer.mjs`. No push.

## Script parity (static evidence)

All 64 Lua scripts in bullmq-official 1.5.4 have **identical
name+version** to Node bullmq 6.9.0 `dist/cjs/commands/`
(e.g. `addJobScheduler-11`, `moveToActive-11`,
`moveToFinished-14`, `updateJobScheduler-12`). Content differs
only by include inlining (Rust inlines `includes/*`, Node resolves
at load). Same protocol generation — not a v5-era client.

## Scenarios (all PASS, timestamps in session logs)

1. **Consume** — Node `queue.add('send-email', …, jobId
   spike-ok-1, attempts 3, exponential 2000, removeOnComplete
   100)` → Rust worker processed, Node saw `completed`,
   returnvalue `{ok:true, by:"rust"}` round-tripped.
2. **Retry/backoff** — fail-once job: Rust failed attempt 0,
   retry picked up **2077ms** later (exponential base 2000),
   completed, `attemptsMade=2` in Node.
3. **Unrecoverable** — Rust `Error::Unrecoverable` → Node job
   `failed` immediately, `attemptsMade=1` despite attempts=3,
   `failedReason="spike unrecoverable"` verbatim.
4. **Delayed** — Node `delay:3000` job consumed by Rust after
   delay, completed.
5. **Limiter** — Rust worker limiter max 2 / 1000ms, 6 Node jobs
   processed in exact 2-per-second batches (t, t+1005, t+2010).
6. **Job scheduler `every`** — Node `upsertJobScheduler(every:
   1000)` → Rust consumed 5 `repeat:{id}:{ts}` jobs;
   Rust `upsert_job_scheduler(every:1000)` → Node
   `getJobSchedulers()` read it back (key/name/every/iteration
   count), 6 completed.
7. **Job scheduler cron + tz (backup case)** — Node
   `pattern '0 0 3 * * *', tz 'Asia/Dhaka'` → Rust
   `get_job_schedulers` read identical pattern/tz/next;
   Rust upsert same pattern/tz → **identical next timestamp**
   (…973200000 = 03:00 Dhaka) and Node read it back. Cron
   computation agrees both directions.
8. **Stalled requeue** — worker A lock 1000ms + skip lock
   renewal, processor sleeps 6000ms; job requeued as stalled,
   worker B picked it up ~2.7s after A started, completed once,
   `attemptsMade=1`. At-least-once duplicate execution observed
   (expected BullMQ semantics; processors must stay idempotent).
9. **Queue events both directions** — Node `QueueEvents` saw
   added/active/delayed/completed/failed for Rust-processed
   jobs; Rust `QueueEvents` saw the same stream (incl. waiting/
   drained) for Node-produced jobs.

## Remaining / staging proof still owed

- EcoMate main's exact bullmq patch version: re-run producer
  pinned to it if it differs from 6.9.0 (script names may differ).
- Real queue payloads (email/inbox-send/backup envelopes) +
  concurrency 25/20/10 under load; limiter numbers above are
  correctness, not throughput.
- Redis Cluster / Valkey / TLS / password auth paths untested
  (crate enables cluster-async + rustls features; EcoMate env
  contract REDIS_URL/HOST/PORT/PASSWORD mapping not wired).
- Graceful drain mid-job, lock renewal long job (>30s),
  maxStalledCount exhaustion, deduplication, prioritized jobs,
  flow producer: not spiked.
- `cargo deny` on the vendored patch + new deps (chrono, croner,
  rmp-serde, async-trait…): licenses look permissive, not run.
- Worker runtime wiring behind `ecomate-worker` registry/envelope
  seam: next lane, after adoption decision above.

## Files

- `SPIKE-REPORT.md` (this file)
- `rust/crates/ecomate-worker/examples/bullmq_spike.rs`
- `rust/Cargo.toml` (workspace pin + spike `[patch.crates-io]`),
  `rust/crates/ecomate-worker/Cargo.toml` (+dep)
- `vendor/bullmq-official-1.5.4/` (4 pins relaxed, see above)
- `node/producer.mjs`, `node/package.json` (bullmq 6.9.0)
