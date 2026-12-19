# ADR-010 — WebSocket-first realtime; SSE exceptional

- **Status:** Proposed (Boss direction, 2026-12-19: "WebSocket smartly
  everywhere; SSE only exceptional" — approval pending at time of writing;
  flip to Accepted together with the ADR-008 supersession notes on approval)
- **Date:** 2026-12-19
- **Supersedes:** the realtime rows of ADR-008 (one-way live updates verdict,
  Boss decision 3, addendum trigger 4, bulk-status SSE mention). Everything
  else in ADR-008 (REST/GraphQL/gRPC purpose-fit) stands.
- **Evidence:** SSE-vs-WebSocket audit, 2026-12-19, repo
  `MahmudulHasanRiaz/EcoMate` main @ `53350e7` (GitHub code search; ADR-008,
  AGENT.md and AGENTS.md re-fetched per-file at `main` and `staging` for this
  packet — byte-identical across both branches).

## Context

The written direction was SSE-first for everything one-way, without Boss
approval for that choice: ADR-008 said one-way live updates → "SSE is the
upgrade path … not WebSocket" and "recommend SSE over extending Socket.IO
beyond inbox", and the 2026-12-18 perf audit repeated it ("GO SSE fan-out"
for dashboard push). AGENT.md never sanctioned SSE at all — it already named
WebSocket/Socket.IO for admin live updates, notifications, operational
dashboards and realtime monitoring.

Reality in code today (audit inventory):

- **SSE: 2 places, 1 live, 1 dark.** `GET /orders/stream/updates`
  (`@Sse()` in orders controller, tenant-filtered, 10 s heartbeat) is live
  but **no client consumes it** (`new EventSource` = 0 hits). The Go
  `apps/realtime-fanout` SSE service is dark (0 replicas, token mint 503s
  until env is set, no live client).
- **WebSocket: already correct where it exists.** Unified Inbox Socket.IO
  gateway (namespace `/inbox`, path `/api/socket.io`, Redis adapter, 60 s
  signed tickets, tenant/conversation rooms), admin inbox client and
  storefront live chat both pin websocket-only; Go `inbox-intake` mirrors
  the gateway (dark/canary, no traffic flipped).
- **Polling is the actual "most places" problem:** admin has 61
  `refetchInterval` sites / 27 files, dashboard ≈840 req/hour/tab, Flutter
  packing polls every 15 s, payment-pending entitlements recheck every 30 s
  (so approval does not lift instantly, against a standing Boss
  requirement).

So the fix is not "replace SSE everywhere" — there is almost no SSE. The
fix is to reverse the written plan before it is built, and to close the
polling gap over the WebSocket stack that already works.

## Decision

**WebSocket is the default and only general realtime mechanism in EcoMate,
for one-way and two-way surfaces alike. SSE is exceptional and needs
per-surface Boss sign-off. Polling is a safety net, not the mechanism.**

One-way-ness is not a reason to pick SSE. A surface that only receives
updates still benefits from the one authenticated connection it already
holds for inbox/orders/etc.: one auth handshake, one reconnect/backoff
policy, one tenant-isolation story, presence and client→server signals
(ack, typing, lock heartbeat, subscription change) available when the
surface grows them — which live surfaces reliably do.

### Shape (smart, not per-feature sockets)

- **One authenticated WebSocket connection per client surface** (tenant
  admin, storefront chat, Flutter apps, POS, console). No per-feature
  sockets, no second realtime stack.
- **Socket.IO is that stack** (existing rooms/Redis adapter/ticket pattern
  proven by Unified Inbox), websocket-only transport on both sides — the
  server-side `'polling'` transport fallback is removed to match clients.
  Go stays wire-compatible when its gateway flips (inbox-intake already
  proves Socket.IO-compatible Go); no native-WS second protocol.
- **Rooms/topics per tenant + feature:** `tenant:<id>` with topics such as
  `orders`, `packing`, `payments`, `dispatch`, `inventory`, `dashboard`,
  `entitlements`, beside the existing inbox namespace/rooms. Topic join is
  feature-gated (canUse check at join, re-checked on entitlement change).
- **Server pushes invalidation + small payloads; REST stays authoritative.**
  Clients invalidate TanStack Query (or Flutter equivalent) and refetch.
  Realtime never becomes a second data API and never carries state the
  client cannot re-derive over REST.
- **Auth and isolation reuse the inbox pattern:** short-lived signed
  tickets from the same guard chain, tenant-scoped rooms, forged or
  other-tenant tickets rejected (negative test required, see Proof).
  Cross-replica fan-out via the Redis adapter / Redis emitter so workers
  publish without owning a server (ADR-009: Redis pub/sub is ephemeral
  realtime fan-out, never a record).
- **Core commerce never depends on WebSocket** (AGENT.md rule stands):
  checkout, order placement, payment, inventory, auth and storefront
  browsing work fully with realtime down; only live UX degrades.
- **Self-healing:** refetch on reconnect/focus plus a slow safety poll
  (e.g. 5 min) so a missed event heals itself. Conditional polling that
  stops when settled (job/import progress) is a correct pattern and moves
  to WS progress only when the packet is cheap.

### SSE exception criteria (all must hold, plus Boss sign-off)

1. Truly one-way — no plausible client→server signal, presence or ack.
2. Public/anonymous — no authenticated session whose connection could be
   reused.
3. Must work through proxies/environments that break the WS upgrade.

No surface meets these today (storefront chat is already WebSocket).
Default answer for any new live surface: WebSocket.

### What happens to the existing SSE

- Orders `@Sse() stream/updates` + `stream/token` mint: replaced by the
  tenant gateway `orders` topic (which also gives the order stream its
  first real client), then deleted.
- Dark Go `realtime-fanout` SSE service: **do not flip it live in SSE
  form.** Recommendation: delete the SSE shape (Nest gateway + Redis
  adapter already fans out cross-replica; Caddy `/api/realtime/stream`
  handle removed with it) and keep the Go WebSocket path via inbox-intake
  for the Go phase. Final call is an open decision below.

## Migration packets (order, not a big bang)

Sequencing fits the standing order (migration → build-once → Go/Rust):
packets 0–4 are Nest/client-side and do not block on Go; the Go WS gateway
flip stays in the Go phase.

- **Packet 0 — Decision record (docs only):** this ADR, ADR-008 realtime
  rows superseded, AGENT.md WebSocket-first line.
- **Packet 1 — Tenant realtime gateway (backend):** second Socket.IO
  namespace `/tenant` on the same server/Redis adapter/ticket pattern as
  inbox, websocket-only both sides (drop server `'polling'` from inbox
  too). Rooms/topics above; publish helper mirroring `InboxEventsService`.
- **Packet 2 — Orders SSE → WS:** order events publish to the `orders`
  topic; admin orders list/dashboard subscribes, invalidates, toast/sound
  on new order; then delete the SSE endpoint + token mint.
- **Packet 3 — Admin polling → push invalidation, by group:** dashboard
  widgets, packing, payment verification, dispatch, payment-pending
  entitlements (approval push = instant lift), inventory, security,
  monitoring. Emit at the write site, client invalidates, slow safety poll
  + reconnect/focus refetch retained. Job-progress group last.
- **Packet 4 — Flutter packing WS:** socket client, packing queue topic,
  remove the 15 s timer poll, reconnect + refetch heal.
- **Packet 5 — realtime-fanout decision:** delete the dark SSE service
  (recommended) or convert it to WS in the Go phase; never flip SSE live.
- **Packet 6 — Proof:** staging two-operator test (order created in one
  session appears in the other without refresh; packing claim sync;
  payment-pending lift on approval), tenant-isolation negative test,
  connections-per-tab = 1, polling request-rate before/after measured;
  then production. Staging first, as always.

## Consequences

- One realtime stack to secure, observe and load-test; inbox work
  (tickets, rooms, Redis adapter, Go mirror) is reused, not duplicated.
- Polling load (dashboard ≈840 req/hour/tab and friends) collapses to
  event-driven refetch; freshness becomes push-latency, not poll-interval.
- Long-lived connections are a real cost: connection count, memory per
  socket and reconnect storms must be measured in Packet 6, and the
  gateway must shed load without touching core commerce.
- Anything already planned as "SSE next" (perf-audit dashboard fan-out,
  ADR-008 decision 3) is replanned as WS topics; no SSE surface is built
  in the interim.

## Open decisions for Boss

1. Delete the dark Go SSE fanout (recommended) vs convert it to WS now.
2. Socket.IO everywhere incl. Flutter (recommended — existing stack) vs
   native WebSocket.
3. Analytics 60 s polling: push-invalidate (recommended) vs keep slow poll.
