# EcoMate Polyglot Architecture

> **Status:** Accepted direction (2026-12-10)
> **Cross-reference:** ADR-007 (shared-schema multi-tenancy), ADR-008
> (API style purpose-fit), ADR-009 (event backbone — no Kafka at launch),
> `EVENT_FLOWS.md`, `ARCHITECTURE.md`.

EcoMate is deliberately polyglot, but each language has exactly one job.
A new language or runtime enters only via ADR, with a measured reason —
never because a component *could* be rewritten in it.

## Language roles

| Language / runtime | Owns | Why it wins there | Explicitly not for |
|---|---|---|---|
| **TypeScript — NestJS/Fastify** (`tenant-api`, `saas-api`, `auth`, `tenant-worker`) | All business logic, CRUD, entitlements, billing, order/stock/payment domains, BullMQ job handlers | One team, shared types with React admin/storefront/POS, Prisma/Postgres ecosystem, fastest correct change | CPU-bound hot loops; high-fan-in webhook firehose |
| **Go** (`go-api` ingestor/realtime) | Webhook intake (Meta/WhatsApp/Instagram/TikTok/courier/marketing), signature verify + dedupe + persist + enqueue, Socket.IO-compatible realtime fan-out | Cheap concurrency, tiny memory per connection, static binary, predictable latency under burst; stateless scale-out | Business rules — Go persists and forwards; domain decisions stay in TypeScript |
| **Rust — N-API addons** (in-process in Node) | Analytics/P&L compute, media signed-URL/crypto hot paths, courier payload parsing | Native speed with zero network/serialization hop; memory safety in the riskiest parsing code | Anything needing its own deployable/API — if it outgrows in-process, that is a new ADR (ADR-008: then gRPC/Connect candidate) |
| **TypeScript — React/Next.js** (tenant-admin, tenant-storefront, tenant-pos, saas-console-admin, saas-landing) | All web surfaces | Shared types/tokens with backend; Next.js SSR/BFF for storefront SEO+CDN | Business logic duplication — server is the source of truth |
| **Dart — Flutter** (packing today; all-in-one + single-module apps) | Native apps: Android/iOS/Windows/macOS/Web from one codebase | One codebase, offline-capable POS/packing, module gating per package | A second business-logic implementation — Flutter consumes the same REST contract |
| **C++ N-API addon** (license, ADR-005) | License verification stub | Historical; contained | New features — new native code is Rust |

## Event backbone (summary — ADR-009 is authoritative)

- **Postgres outbox + ledgers = event source of truth.** Domain events
  are written in the same transaction as the state change, in a
  versioned envelope (`event_id`, `event_type`, `schema_version`,
  `tenant_id`, `aggregate_*`, `correlation_id`, `causation_id`,
  `traceparent`, `payload`).
- **BullMQ/Redis = job execution** (retries, backoff, delayed jobs).
- **Redis pub/sub = realtime only** (ephemeral; clients reconcile from
  REST on reconnect).
- **Go ingestor** fronts external webhooks; **Rust** computes in-process.
- **No Kafka at launch.** At 1 lakh orders/day (~35 events/s average,
  ~125 events/s peak-hour at ×30 event multiplication) the outbox path
  runs at a few percent of capacity; even 10 lakh/day fits. Kafka/
  Redpanda is adopted only on ADR-009 triggers (sustained >2,000
  events/s, >3 independent replay consumers, retention/replay need,
  multi-region), via the outbox relay — producers unchanged.

## Cross-language contracts

1. **The envelope is the contract.** Go, TypeScript, and any future
   consumer agree on the ADR-009 envelope; schema changes are additive
   within a version, breaking changes bump `schema_version`.
2. **Shared tables, not RPC, between Go and Node.** Go writes intake/
   inbox tables and publishes Redis events; Node owns domain state.
   No gRPC between Go and Node without a measured bottleneck (ADR-008).
3. **Rust is a library, not a service.** N-API boundary is typed,
   versioned with the backend release, and must have a TypeScript
   fallback path behind a flag until parity is live-proven.
4. **Idempotency everywhere.** Webhooks dedupe on provider event id,
   orders on `idempotencyKey`, consumers on envelope `event_id`.
   At-least-once is assumed on every hop, in every language.
5. **Tenant context is explicit.** `tenant_id` travels in the envelope,
   the job payload, and the realtime room name — never inferred from
   ambient state across a language boundary. RLS/tenant scoping
   (ADR-007) is enforced in Postgres, not trusted to callers.

## Observability & service identity (roadmap — ADR-009)

- **Tracing:** correlation/causation IDs now → W3C `traceparent`
  propagated HTTP → outbox → BullMQ → Go → providers, OTEL SDKs in
  NestJS + Go (Rust receives context in-process) → OTEL Collector +
  self-hosted trace backend with error-biased sampling. Sized to the
  event math; no tail-sampling/mesh complexity before multi-host.
- **mTLS:** private Docker network + per-service tokens now → private-CA
  TLS for Postgres/Redis/HTTP → per-service client certificates
  (SPIFFE-style identities, ≤24 h, auto-rotated) authorizing
  `internal-*` routes → mesh/SPIRE only when deployment goes multi-host.

## Rules

1. One job per language (table above). Moving a component across
   languages needs an ADR with measurements, not preference.
2. No new stateful infrastructure (Kafka, mesh, second database engine)
   without a measured trigger recorded in an ADR.
3. Every cross-language hop is idempotent, tenant-scoped, and traceable
   via the envelope — or it does not ship.
4. Flags guard every polyglot slice until live parity is proven;
   fallback is the TypeScript path, never a half-working native path.
