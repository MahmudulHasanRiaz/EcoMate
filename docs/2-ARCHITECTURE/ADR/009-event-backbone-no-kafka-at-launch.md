# ADR-009 — Event backbone: no Kafka at launch; Postgres outbox/ledger is the source of truth

- **Status:** Accepted (launch decision; revisit only on the triggers below)
- **Date:** 2026-12-10
- **Audited at:** staging `67f0151` (ADR index 001–008 in
  `docs/2-ARCHITECTURE/ADR/`; no `docs/adr/` directory exists — this ADR
  follows the repo convention). Related: ADR-007 (shared-schema
  multi-tenancy), ADR-008 (API style purpose-fit),
  `docs/2-ARCHITECTURE/POLYGLOT_ARCHITECTURE.md`,
  `docs/2-ARCHITECTURE/EVENT_FLOWS.md`.

## Decision

**No Kafka (and no Redpanda/Pulsar/NATS JetStream) at launch.** The event
backbone is:

| Role | Mechanism | Durability |
|---|---|---|
| Event source of truth | **Postgres transactional outbox + domain ledgers** (e.g. `ManagedStockLedger`, tracking outbox) written in the same transaction as the state change | Durable, atomic with business data, replayable by query |
| Async work / job execution | **BullMQ on Redis** (queues, retries, backoff, delayed jobs, DLQ handling) | Redis persistence; jobs are re-derivable from outbox/DB state |
| Realtime fan-out | **Redis pub/sub** (+ Socket.IO Redis adapter, Go realtime mirror) | Ephemeral by design — realtime only, never a record |
| High-volume webhook intake | **Go ingestor** (`go-api`: verify, dedupe, persist, enqueue — fast 2xx) | Persists to Postgres before ack semantics require it |
| Heavy compute | **Rust N-API addons** in-process (analytics/media/courier-parse) | No network hop; reads DB/ledger, writes results back |

Kafka is a *future transport upgrade* behind the outbox relay, adopted
only when a trigger below fires. Producers never talk to Kafka directly —
not now, not after migration (see Migration path).

## Why: the lakh-orders/day math

Design target: **1 lakh = 100,000 orders/day** across all tenants.
(10 lakh/day is shown as the stress column — 10× the launch target.)

### Orders per second

| Measure | 1 lakh/day | 10 lakh/day |
|---|---|---|
| 24 h average (100,000 / 86,400 s) | **1.16 orders/s** | 11.6 orders/s |
| Business-hours average (80% of orders in 12 h) | 1.85 orders/s | 18.5 orders/s |
| Peak hour (15% of the day in one hour) | 4.2 orders/s | 42 orders/s |
| Campaign/flash burst (10× peak-hour rate, minutes) | ~42 orders/s | ~420 orders/s |

Even the burst case is tens of orders per second, not thousands. Order
*creation* is never the throughput problem; event multiplication is what
must be sized.

### Event multiplication per order

One order's lifetime emits far more than one event. Typical EcoMate
multiplication (order lifecycle in `EVENT_FLOWS.md`):

| Source | Events per order (lifetime) |
|---|---|
| Order state transitions (created → confirmed → dispatched → delivered/returned/cancelled) | 4–6 |
| Stock ledger lines (deduction/release/return, per line item) | 2–6 |
| Courier status webhooks (pickup → hub scans → out-for-delivery → delivered/RTO) | 5–10 |
| Payment / COD collection / refund | 1–3 |
| Notifications (SMS, email, push, WhatsApp template) | 3–6 |
| Marketing tracking outbox (Meta/TikTok/GA4 server events) | 2–4 |
| Store sync push (Woo/Shopify status/stock), analytics rollup, audit/activity log | 3–6 |
| **Total** | **~20–40 events/order lifetime** |

Use **30 events/order** as the planning factor. Note the lifetime spread:
courier and payment events arrive over 2–5 days, so same-day pressure is
lower than the lifetime factor suggests; 30 is deliberately conservative.

### Resulting event rate

| Measure | 1 lakh orders/day (×30 = 3M events/day) | 10 lakh/day (30M events/day) |
|---|---|---|
| 24 h average | **~35 events/s** | ~350 events/s |
| Peak hour (15% of day) | ~125 events/s | ~1,250 events/s |
| Burst (10× peak-hour, minutes) | ~1,250 events/s | ~12,500 events/s |

### What the current stack does with that

- **Postgres outbox insert** is one indexed row insert inside a
  transaction that is already happening. At 35 events/s average /
  125 events/s peak-hour this is noise; a single Postgres comfortably
  sustains tens of thousands of simple inserts/s. Even the 10-lakh burst
  (~12.5k events/s for minutes) is an insert-rate Postgres can absorb,
  and the outbox relay drains the backlog after the burst — that is
  exactly what a queue-shaped table is for.
- **Relay** polls/claims with `FOR UPDATE SKIP LOCKED` in batches
  (e.g. 500 rows), publishes to BullMQ/pub-sub, marks dispatched. One
  relay worker at batch 500 with a 100 ms poll ceiling is ~5,000
  events/s; relays scale horizontally by claiming disjoint batches.
- **BullMQ/Redis** handles tens of thousands of jobs/s on one Redis;
  job execution (SMS send, courier API call, sync push) is I/O-bound and
  rate-limited by providers long before Redis is.
- **Storage:** 3M events/day × ~1 KB envelope+payload ≈ 3 GB/day raw.
  Dispatched outbox rows are pruned/archived on a retention window
  (hot table stays small); ledgers (stock, payments) are permanent but
  narrow and indexed. At 10 lakh/day, partition the outbox by month and
  archive to object storage — still a Postgres problem, not a Kafka one.

**Conclusion of the math:** at 1 lakh orders/day we run at ~2% of what
the outbox+BullMQ path handles, and at 10 lakh/day we are still inside
it. Kafka's headline capability — millions of messages/s — solves a
problem EcoMate does not have at launch and will not have at 10× launch
volume.

## Why a single-broker Kafka would be strictly worse now

1. **No HA.** One broker = one disk = one failure domain. Broker or disk
   loss means event loss or a full event-path outage. Real Kafka HA
   needs ≥3 brokers with replication factor 3 and a KRaft quorum on
   *separate hosts*; three brokers on the same VPS is fake HA (same host,
   same disk subsystem, same power) at 3× the resource cost.
2. **It does not remove the outbox.** Atomicity between "order row
   updated" and "event published" cannot span Postgres + Kafka without
   distributed transactions. The correct pattern is still: write outbox
   in the DB transaction, relay publishes. Kafka would be a *second*
   system downstream of the outbox, adding transport we don't need yet.
3. **Ops tax with no offsetting win:** broker JVM/Redpanda tuning,
   partition count decisions that are painful to change, consumer-group
   rebalancing, schema registry, retention/compaction policy, upgrades,
   disk-full failure modes, monitoring/alerting, and on-call knowledge —
   for a team whose bottleneck is product surface, not event throughput.
4. **Ordering/dedupe don't get simpler.** Kafka gives per-partition
   ordering and at-least-once delivery; consumers still need idempotency
   keys and dedupe. The outbox already gives us a monotonic, queryable,
   tenant-scoped record with the same semantics and SQL debuggability
   ("show me every event for order X" is a `WHERE`, not a consumer).
5. **Replay already exists.** Replaying from the outbox/ledger tables
   (by tenant, aggregate, time range, event type) covers the realistic
   replay cases (buggy consumer, new projection backfill, tracking
   re-send). Kafka replay only wins when replay is frequent, huge, and
   served to many independent consumers — a trigger below, not launch.

## What Kafka actually buys (and when it earns its keep)

Adopt Kafka/Redpanda when **any** trigger fires and is sustained
(measured, not projected):

1. **Sustained >2,000 events/s** average over business hours (not a
   minutes-long burst) — i.e. roughly >50 lakh orders/day at the ×30
   factor, or a new event class (clickstream, IoT, per-message inbox
   firehose) that changes the multiplication factor itself.
2. **>3 independent replay consumers** — separate systems (not jobs in
   the same codebase) that each need their own offset, pace, and replay
   of the same stream (e.g. external data warehouse, ML feature
   pipeline, partner event feed, separate analytics service).
3. **Retention/replay requirement** the DB can't serve economically —
   e.g. contractual multi-month raw-event retention with frequent
   full-stream replays, where log storage beats table+archive.
4. **Multi-region** — a second region/AZ deployment needing event
   replication (MirrorMaker/Redpanda shadowing) or region-local
   consumption; single-VPS Postgres is the wrong tool there.

Until then, adding Kafka is cost and failure surface bought with
capability we cannot use.

## Migration path (when a trigger fires)

The outbox-first design makes this a relay change, not a rewrite:

1. **Envelope first (now, pre-Kafka).** Every outbox event carries a
   versioned envelope; producers write it today so nothing changes later:
   ```json
   {
     "event_id": "uuid (idempotency key)",
     "event_type": "order.confirmed",
     "schema_version": 1,
     "tenant_id": "…",
     "aggregate_type": "order",
     "aggregate_id": "…",
     "occurred_at": "RFC3339",
     "recorded_at": "RFC3339",
     "actor": {"type": "user|system|webhook", "id": "…"},
     "correlation_id": "uuid",
     "causation_id": "uuid|null",
     "traceparent": "W3C trace context",
     "payload": { }
   }
   ```
   Schema rules: additive changes only within a version; breaking change
   = new `schema_version`; consumers must ignore unknown fields.
2. **Relay dual-publish.** The outbox relay gains a Kafka/Redpanda
   producer alongside BullMQ: topic per domain
   (`ecomate.orders.v1`, `ecomate.stock.v1`, `ecomate.courier.v1`,
   `ecomate.inbox.v1`, `ecomate.tracking.v1`, …), **partition key =
   `tenant_id`** (per-tenant ordering; hot-tenant mitigation if ever
   needed: key suffix sharding `tenant_id#n` for that tenant only, with
   per-aggregate ordering preserved by `aggregate_id` checks in the
   consumer). Outbox row is marked dispatched only after broker ack.
3. **DLQ topic per domain** (`ecomate.orders.dlq.v1`): poison events
   land there with error metadata after bounded consumer retries;
   replay from DLQ or from outbox, never by hand-editing offsets.
4. **Idempotent consumers.** Every consumer dedupes on `event_id`
   (processed-events table with unique constraint, or natural-key
   upsert) — at-least-once is assumed before and after Kafka, so this
   discipline is built now, not during migration.
5. **Shadow, then cut over per domain.** New consumer groups read Kafka
   in shadow, outputs compared against BullMQ path; cut over one domain
   at a time; BullMQ remains the job-execution layer (Kafka transports
   events, BullMQ still runs delayed/retried *jobs* — they are different
   tools).
6. **Producers unchanged.** Domain code keeps writing outbox rows in its
   transaction. No producer imports a Kafka client, ever. If Kafka is
   later removed, only the relay changes back.
7. **Outbox remains source of truth** even post-migration: Kafka
   retention is bounded (days–weeks); the ledger/outbox archive is the
   permanent record and the replay source of last resort.

## Observability roadmap (tracing/OTEL)

Event backbone correctness needs end-to-end traceability more than it
needs throughput. Phased, no big-bang:

- **Phase 0 (now):** `correlation_id` + `causation_id` on every envelope;
  structured JSON logs carry `tenant_id`, `event_id`, `correlation_id`;
  outbox lag metric (oldest undispatched row age) + relay throughput +
  DLQ depth alerted. This alone answers "where is order X's event?"
- **Phase 1:** W3C `traceparent` propagated HTTP → outbox envelope →
  BullMQ job → Go ingestor → outbound provider calls. OpenTelemetry SDK
  in NestJS (auto-instrumentation for HTTP/pg/Redis) and Go; Rust addon
  receives trace context as an argument (in-process, no exporter).
- **Phase 2:** OTEL Collector as a sidecar/stack service; traces to a
  self-hosted backend (Tempo/Jaeger-class) with head sampling
  (100% errors, sampled success); RED metrics per service/queue;
  exemplars linking metrics → traces. Sampling and retention sized to
  the event math above (35–350 events/s is cheap to trace).
- **Phase 3 (only if multi-host/region):** tail-based sampling in the
  collector, cross-region trace federation. Not before a trigger in the
  Kafka list fires — same discipline.

## Service-identity / mTLS roadmap

Today internal services run on a private Docker network with shared
service tokens (`internal-*` routes, ADR-008). That is acceptable
single-host; it does not scale to multi-host. Phased:

- **Phase 0 (now):** private network only, per-service tokens (not one
  shared token), token rotation runbook, no internal port published.
- **Phase 1:** TLS everywhere internal with a private CA
  (step-ca/smallstep-class): Postgres `sslmode=verify-full`, Redis TLS,
  service HTTP over HTTPS with server-cert verification. Kills passive
  sniffing and most MITM inside the network.
- **Phase 2:** **mTLS with per-service client certificates**
  (identity = service name in SAN, e.g. `tenant-api`, `go-api`,
  `saas-api`, `auth`); authorization by cert identity replaces/augments
  bearer tokens on `internal-*` routes; short-lived certs (≤24 h) with
  automated rotation; SPIFFE-style naming so a future mesh can adopt the
  identities unchanged.
- **Phase 3 (multi-host/region only):** service mesh or SPIRE-managed
  identities, policy-as-code for service-to-service calls. Explicitly
  not before the deployment topology needs it — a mesh on one VPS is
  the same fake-HA mistake as single-broker Kafka.

## Consequences

- Launch infra stays: Postgres + Redis + Go ingestor + Rust addons.
  One less stateful system to back up, upgrade, and be paged for.
- Every producer must write events through the outbox envelope (no
  direct BullMQ-only domain events that bypass the record); BullMQ jobs
  that are pure work items (not domain events) may still be enqueued
  directly but must be re-derivable/idempotent.
- Redis pub/sub must never carry anything that needs durability —
  realtime notifications only; the durable copy is the outbox/DB row,
  and clients reconcile from REST on reconnect.
- The triggers above are the *only* approved reasons to introduce
  Kafka/Redpanda; "industry standard" / résumé-driven adoption is
  explicitly rejected. Revisit this ADR when a trigger is measured.
