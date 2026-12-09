# ADR-008 — API style is purpose-fit: REST, GraphQL, gRPC, realtime, events

- **Status:** Accepted (Boss rule, 2026-12-09)
- **Date:** 2026-12-09
- **Audited at:** staging `3859f62` (spot-verified per file via GitHub
  `ref=staging`; bulk counts from the local mirror, which is stale — treat
  counts as approximate, structural findings as verified where cited)

## Rule

Not REST everywhere, not GraphQL everywhere. Each surface uses the style
that fits its purpose: **GraphQL where best, REST where best, gRPC where
needed** — plus WebSocket/SSE for realtime and queues/events for async.
A new surface must justify its style against this matrix; changing an
existing surface's style is a breaking-client decision (Boss approval),
never a refactor.

## Current state (audit summary)

EcoMate today is REST + Socket.IO + BullMQ, with **no GraphQL and no gRPC
anywhere** (no `@nestjs/graphql`/Apollo, no `.proto`/grpc deps; code search
on the default branch returns zero gRPC/Swagger hits and GraphQL only as a
passing mention in an old audit doc). That is mostly *correct*, not a gap
to fill wholesale:

- `tenant-api` (NestJS/Fastify, ~138 controllers) and `saas-api`
  (platform-api, ~53 controllers) are resource/action REST under `/api`.
- `auth` is Better Auth's HTTP handler + internal REST routes — protocol
  dictated by the library/OAuth/OIDC, correctly not GraphQL/gRPC.
- Unified Inbox realtime is Socket.IO (`/api/socket.io`, Redis adapter,
  signed 60 s tickets, tenant rooms) in Node, mirrored by the Go
  `inbox-intake` service (webhook intake + Socket.IO-compatible realtime).
- Async work is BullMQ queues; store order ingest is idempotent
  (`Order.idempotencyKey` unique), webhooks are HMAC-verified per provider.
- Rust compute slices (analytics/media/courier-parse) are in-process
  `.node` addons — no network API at all, which is the right call.
- Clients: tenant-admin/POS (React + TanStack Query over REST),
  storefront (Next.js server fetch = de-facto BFF, only 3 route handlers:
  health/revalidate/csp-report), landing/console over saas-api REST,
  WordPress companion plugin over signed REST bridge, packing (Flutter)
  over REST.

## Decision matrix

| Surface | Style today | Verdict | Rationale / trigger to revisit |
|---|---|---|---|
| tenant-admin, console, POS, packing CRUD + actions | REST | **Keep REST** | First-party clients, resource-shaped, TanStack Query caching/dedup. GraphQL would add resolver/DataLoader/cost-control tax for no measured over-fetch problem. |
| Dashboard / analytics screens (15 dashboard endpoints; ~20 analytics hooks polling 60 s) | REST, many parallel GETs | **Keep REST; do not add GraphQL for this** | Parallel GETs give per-widget loading/error/cache granularity; one aggregate/GraphQL query couples failure + cache invalidation. Revisit only with measured waterfall pain; first step would be a REST BFF aggregate with partial-failure semantics, not federation. |
| Storefront (public, SEO, CDN) | REST via Next.js server (BFF) | **Keep REST + BFF** | Cacheable GETs, ISR/revalidate tags, ETag/Cache-Control on feed/images/landing content. GraphQL POSTs fight CDN caching. |
| Public/partner/WP-bridge API | Signed REST | **Keep REST; add OpenAPI contract (Boss decision, below)** | External integrators need the most boring, stable, documented style. WP plugin + Shopify/Woo bridges are REST-native. |
| Inbound webhooks (Meta/Shopify/Woo/courier/marketing) | REST POST + HMAC + queue | **Keep — this is the only correct style** | Providers dictate it. Requirements: raw-body signature verify, fast 2xx, dedupe on provider event id, async processing (already the pattern). |
| Outbound webhooks (future tenant-facing) | — | **REST, Standard Webhooks shape when built** | `webhook-id`/`webhook-timestamp`/`webhook-signature` (HMAC over `id.timestamp.body`), at-least-once, stable id = idempotency key, backoff+jitter, delivery log/replay. Never GraphQL/gRPC. |
| Unified Inbox realtime (chat, presence, typing, read) | Socket.IO + Redis adapter; Go mirror | **Keep WebSocket** | Bidirectional, room-based, presence — GraphQL subscriptions/gRPC streaming would be a downgrade for browsers. Go service must stay wire-compatible. |
| One-way live updates (notifications, job/import progress, security dashboard) | REST polling (5 s import runs; 60 s analytics) | **Polling acceptable now; SSE is the upgrade path (Boss decision)** | Polling is simple and TanStack-friendly at current scale. If poll load/freshness hurts, add SSE (`text/event-stream`) — not WebSocket (no client→server need), not GraphQL subscriptions. |
| Internal service-to-service (tenant-api ↔ saas-api ↔ auth; entitlements, registry, usage, domains, provisioning) | REST + shared service token, `internal-*` controllers | **Keep REST for now; gRPC only on measured need (Boss decision)** | Low call volume, same team/language, debuggable with curl. gRPC earns its keep at high RPS/streaming/strict deadlines/polyglot contracts — none proven yet. If adopted: Connect (Buf) so browsers/TS keep HTTP+JSON while services get proto contracts. |
| Go inbox-intake ↔ Node/Postgres/Redis | Direct DB + Redis events, HTTP intake | **Keep** | Shared tables + versioned events avoid an RPC hop entirely. Do not insert gRPC between Go and Node without a measured bottleneck. |
| Rust compute (analytics/media/courier) | In-process N-API | **Keep — no API** | Zero serialization/network. Only if it becomes a separate deployable does it need an internal contract (then gRPC/Connect candidate). |
| Auth (sessions, OAuth, OTP, TOTP) | Better Auth HTTP + internal REST | **Keep** | Standards-shaped (cookies, redirects, OIDC). Never GraphQL/gRPC at the browser edge. |
| File/media upload & download | Multipart REST + signed URLs | **Keep REST** | Streaming bodies, CDN, range requests. GraphQL uploads/gRPC are strictly worse here. |
| Bulk/import/export/sync actions (`bulk/*`, `sync`, `recalculate`, purge) | REST action POSTs + queues + poll status | **Keep** | RPC-shaped actions over REST are fine internally; long work must stay async (202 + status poll/SSE), never a held-open GraphQL mutation/gRPC stream. |
| Future Flutter apps (all modules, offline POS) | REST (packing today) | **Keep REST + versioned contract** | Offline sync needs explicit, cacheable, idempotent REST + delta endpoints. GraphQL offline caching is a known pain; gRPC needs a bridge. Decide API versioning before public/mobile scale (below). |
| Future public developer API / marketplace | — | **REST + OpenAPI 3.1 first; GraphQL only as an added BFF if partner query shapes diverge** | Federation is for many teams contributing one graph — EcoMate is one team; federation now would be pure overhead (router, registry, composition governance). A single GraphQL BFF is the ceiling until team count changes. |

## Clearly-wrong findings

None that are both clearly wrong **and** safely fixable without breaking
clients. Specifically rejected as unsafe/dead-end "fixes":

1. **GraphQL gateway/federation now** — no measured over/under-fetching
   problem, one team, breaks TanStack Query cache model, POSTs defeat
   storefront/CDN caching. Cost without benefit.
2. **gRPC internal mesh now** — internal REST volume is low; proto
   codegen, LB, and debugging tax across NestJS/Go/auth for unmeasured gain.
3. **Dashboard aggregate endpoint** — couples widget failure/cache;
   current parallel GETs are a feature, not a bug, until measured otherwise.
4. **Renaming/versioning existing routes** (`/api` unversioned except
   `v1/feeds`) — breaking for admin/storefront/WP/mobile clients already
   in the field; needs a versioning policy first (below).

## Boss decisions required before changing

1. **OpenAPI contract**: no Swagger/OpenAPI exists on tenant-api/saas-api
   despite WP/partner/mobile consumers. Recommend generating OpenAPI 3.1
   (internal-only route, not public) as the contract source for WP plugin,
   Flutter, and partner docs. Needs: new dependency + exposure decision.
2. **API versioning policy** before Flutter/public scale: URI `/v1` vs
   header versioning, deprecation window, and whether internal `internal-*`
   routes version separately. Existing unversioned `/api` stays as v1.
3. **SSE for one-way realtime** (notifications/import progress) vs staying
   on polling — decide when poll load or freshness complaints are measured;
   recommend SSE over extending Socket.IO beyond inbox.
4. **GraphQL BFF** — only if a future client (e.g. partner/marketplace or
   a highly composite mobile home) proves REST shapes diverge; single
   service, never federation, until multiple teams own subgraphs.
5. **gRPC/Connect internal** — only on measured internal-call latency/RPS
   or a polyglot service that cannot share TS types; first candidate
   would be a future standalone Rust/Go compute service, not auth/entitlements.
6. **Outbound tenant webhooks** product decision (event catalog, signing
   secret UX, delivery log UI) — wire format pre-decided above
   (Standard Webhooks) so implementation is not blocked on style.

## References (latest-practice check, 2026-12-09)

- BFF vs federation: federation solves many-teams-one-graph; BFF/single
  GraphQL service fits few frontends/one team.
  https://chillicream.com/comparison/graphql-federation-vs-bff
- REST at perimeter, GraphQL for aggregation, gRPC east-west, SSE/WS
  realtime; Connect bridges gRPC to browsers.
  https://gothar.com/en/insights/api-transport-2025-streaming
- Standard Webhooks signing/idempotency/at-least-once delivery.
  https://tech-stack.codeamanilabs.org/guide/webhooks
