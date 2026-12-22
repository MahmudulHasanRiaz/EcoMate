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

## Wave 7 lane B (2026-12-22) — remaining processors + scheduler leader

Name mapping (Node evidence main `69d487c`, inventory 22 queues):
no `order-events` / `courier-booking` / `analytics-rollup` queue
exists; implemented the real queues: inbox-send, order-sms,
courier-settlement-import, import, backup, tenant-backup, media,
marketing, security-events, security-aggregate, metering.
Store sync queues (product-sync, order-ingest, order-push,
reconcile, maintenance, product-import, product-import-images)
+ tracking-dlq (no processor) remain unclaimed.

- `runtime/processors_more.rs` — payload validation + Node error
  semantics, IO behind seams (InboxSender with last-attempt
  markFailed, OrderSmsSender, CourierSettlementImporter,
  BackupRunner with exact dispatch order incl. silent noop,
  TenantBackupRunner, MediaProcessor incl. `recover` sweep,
  MarketingSyncer sweep/tenant/account, SecurityEventRecorder,
  SecurityAggregator, StorageGauge name-gated). `import` fails
  Unrecoverable `import_not_implemented: ...` exactly as Node;
  claiming it is opt-in (`WORKER_RUST_IMPORT=fail-loud`).
- `JobContext {id, name, attempts_made, max_attempts}` now flows
  from BullMQ job into dispatch (name-based routing + attempts).
- `runtime/scheduler.rs` — leader runtime: Redis `SET NX PX`
  acquire, compare-renew/release Lua, fail-closed, renew-while-
  running, no tick overlap; interval schedulers run only on the
  holder. Repeatable registration parity (`node_repeatables`):
  storage-gauge cron `5 0 * * *` Asia/Dhaka, media recover
  every 300s attempts 1, backup-lifecycle-recovery every 60s —
  idempotent upsert, same ids Node uses; bin opt-in
  `WORKER_RUST_SCHEDULERS=register`. Dynamic
  `backup-schedule-{sha256}` + marketing env interval stay
  module-owned.
- Typed envelopes added for all wave-7 payloads.

Gaps (honest): seam IO bodies (channels send, SMS relay settling,
settlement commit, backup pipelines, media derivatives, marketing
sync, security record/aggregate, gauge) not ported — bin claims
none of the new queues yet except opt-in import; interval
scheduler work closures not wired in bin (no fake ticks); leader
lock + repeatable upsert not yet proven against real Redis in
this lane (unit/clippy only); tenant fairness, CPU pool, DLQ
alerting still open.

## Wave 16 lane B — seam IO bodies (2026-12-22)

- Cipher (`ecomate-integrations::seams::cipher`): real body.
  Node parity format AES-256-GCM `ivHex:tagHex:cipherHex`
  (16-byte IV), key `APP_ENCRYPTION_KEY` -> `LICENSE_ENCRYPTION_KEY`
  64-hex, fail-closed; golden vector from real Node crypto pinned
  in tests. XChaCha20-Poly1305 decrypt + prefixed encrypt also
  implemented but NEVER written to Node columns (Node could not
  read it during coexistence). Wired in tenant-api bin for
  stores/courier/marketing/settings; absent key = seams None,
  honest 501 stays. Secret never logged/Debug.
- BullMQ producer: inbox-send already wired (wave 5); store sync
  added — Node queues/jobs/payloads/jobIds (`store-product-sync/
  store-sync`, `store-stock-sync/stock-store-sweep`,
  `sync-all`), SyncRun RUNNING/MANUAL row inserted first in bin
  adapter. Gap: sync-all per-store child fan-out + initiatedById
  (seam signature carries neither), entitlement enqueue gate.
- Media storage (`seams::storage` + api `TenantMediaStorage`):
  local atomic put/delete/rename (uploads/, MEDIA_LOCAL_PATH
  override) + S3-compatible SigV4 path-style region-auto
  put/delete/copy-rename; per-tenant config from SystemSetting
  storage_* (Node getConfig, unknown provider -> local,
  incomplete S3 -> Node error). Media delete/bulk/rename now
  wired in bin. Gaps: s3_storage entitlement fallback, upload
  handlers/derivatives still 501 (put body ready), no live
  R2/MinIO proof.
- Relay (`seams::relay::PlatformRelay`): email
  /internal/saas-smtp/send + tenant SMS /internal/tenant-sms/send
  (x-platform-service-token, 15s) + SaaS SMS /internal/saas-sms/send
  (Bearer, 5s); non-2xx/malformed = transient same-reference.
  Worker email seam now delegates to it (opt-in unchanged).
  Order-SMS queue NOT claimed: log load/settling/feature gate
  body still unported — relay body ready behind it.
- No live provider/Redis/DB calls in this lane; parity tick 0.

## Wave 17 lane B — store-sync processors + order-SMS body

- `runtime/processors_store.rs`: dispatch for all 8 store queues
  (product/stock/order-ingest/order-push/product-import/-images/
  reconcile/maintenance), Node store-flags kill switches exact
  (only 'false' disables; product-import fail-closed 'true'),
  fan-out tick intercept (stock-audit/order-reconcile-tick/
  retention-purge/webhook-health-tick), unknown/missing-id
  ignored shapes. Provider IO behind `StoreSyncer` seam — bin
  does NOT claim store queues yet (sync engine bodies unported:
  product push, stock sweep, ingest, reconcile, import pages).
- `runtime/order_sms_body.rs`: SmsGatewayCircuitBreaker exact
  port, wake jitter, relay reference derivation, relay decision
  table. Worker bin `RelayOrderSms` body: log load, settled
  no-op, transition proof, 24h expiry, circuit gate, relay send,
  honest settling (sent/duplicate/refunded-defer/no-refund-fail/
  permanent refusal), attempt cap 200. Opt-in
  WORKER_RUST_ORDER_SMS=relay. Gaps: entitlement feature gate,
  Node DelayedError (Retryable+backoff instead), no live proof.

## Wave 18 lane A — store sync engine bodies
- `runtime/store_sync_engine.rs`: StoreSyncEngine behind
  StoreSyncer — product push (single + sweep assignments-first
  cap 500, EMPTY_SWEEP SKIPPED item verbatim + SUCCESS finish),
  product-delete via provider seam, stock sweep/change,
  sync-all fan-out (external stores only, child SyncRun +
  enqueue seam, excludedNativeCount), finish counts/status
  (SUCCESS/PARTIAL/FAILED, total formula) + SyncRunItem rows
  exact Node shapes. Provider IO behind StoreProvider seam,
  credentials via StoreCipher decrypt seam (never logged);
  absent provider/cipher/enqueue = Retryable BEFORE any
  finish/item write — run never fake-completed.
- Bin does NOT claim store queues yet: Shopify/Woo provider
  adapter + cipher wiring + enqueue adapter owed (opt-in env
  gate pattern like WORKER_RUST_ORDER_SMS).
- Named gaps: order-ingest/order-push/reconcile/import/
  maintenance bodies Retryable not-ported; rule-matched sweep
  products (distribution rules) not ported — assignments only;
  per-store serialization + circuit breaker + attempt/issue
  retry ladder not ported; SyncRunItem/SyncRun column shapes
  from Node service, verify DDL at golden. Parity tick 0.

## Wave 28 lane A — processor bodies (2026-12-23)

Bodies wired default-on in WORKER_MODE=worker (WORKER_RUST_*=off
opts out): inbox-send (Meta/WA/IG Graph send, TikTok named
Unrecoverable), tracking (outbox claim, Meta CAPI/GA4/TikTok,
SENT/PENDING-reschedule/DEAD settle, audit rows; google_ads
skipped named), media (image crate small/large WebP + blur,
recover sweep; AVIF named gap), marketing (api wave-26 sync
engine ported; sweep via platform pool), courier-settlement-
import (api commit pipeline ported; URL or ObjectStorage key
bytes; already-imported = success; IMPORTING claim release),
security-events (insert, dedup ON CONFLICT DO NOTHING),
security-aggregate (48h hourly + 30d daily rebuild per tenant),
metering (storage gauge per ACTIVE tenant, yesterday Dhaka),
backup (reconcile orphan recovery real; archive pipeline legs
Unrecoverable named — layout not in evidence, never fake),
tenant-backup (row verify + named Unrecoverable).
Store: provider adapter (Woo/Shopify push, Woo stock, Shopify
stock + delete named Err), creds from latest StoreCredential,
externalId mapping join+persist; claim split product+stock
only — other 6 store queues unclaimed (no retry-burn).
Schedulers register repeatables only for claimed queues.
Relay base normalized to /api prefix (platform routes).
Sweep queues need PLATFORM_DATABASE_URL for tenant enumeration.
