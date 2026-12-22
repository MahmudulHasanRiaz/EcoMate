# Realtime gateway — Rust port coverage (wave 4 lane B, 2026-12-22)

Node evidence: main `69d487c` — `inbox/inbox-realtime.gateway.ts`,
`inbox/inbox-state.ts`, `inbox/inbox-events.service.ts`,
`realtime/tenant-realtime.gateway.ts`,
`realtime/tenant-socket-ticket.ts`, `realtime/tenant-events.service.ts`.

## Implemented (crates/ecomate-realtime, hard-rule modules)

- `ticket.rs` — 60s HMAC tickets byte-compatible both kinds
  (`inbox-socket` / `tenant-socket`, distinct-kind isolation),
  secret chain OAUTH_STATE_SECRET → APP_ENCRYPTION_KEY →
  LICENSE_ENCRYPTION_KEY fail-closed, exp/kind/actor rules,
  TENANT_TOPICS + topic permission map + topicsForStaff.
  Golden vectors Python-computed over the Node recipe.
- `rooms.rs` — Node room names verbatim
  (`tenant:{id}`, `tenant:{id}:topic:{topic}`, `tenant:{id}:admin`,
  `tenant:{id}:conversation:{id}`) + roomsFor routing
  (internal notes admin-only, fail-closed empty tenant).
- `presence.rs` — viewer lock registry: 45s TTL, heartbeat,
  force-take, release, prune (in-memory per process like Node).
- `gateway.rs` — handshake middleware (sameHostOrigin +
  ticket, `origin_not_allowed` / `invalid_ticket`), tenant ns
  join + `tenant.ready`, 15min reauth force-disconnect both ns,
  viewer prune sweep 15s, publish helpers (inbox roomsFor;
  tenant topic-only + `tenant.invalidate` twin, fail-closed).
- `inbox_handlers.rs` — `inbox.ready`, conversation:join/leave
  (viewer lock, locked+viewer ack, force evict event),
  presence:heartbeat/request, message:send (60/min rate limit,
  empty_message, create_inbox gate, visitor ticket-bound,
  note kind, 300-char error truncation), typing (1200ms
  throttle, sender-excluded), read, resume (seam, limit 100,
  publicOnly visitor).
- `seams.rs` — DB/service seam trait-objects (assert, staff
  name, send, mark-read, resume). Absent seam = honest ack
  error, never fake success.
- Binary: tenant-api inbox publish seam now routes via
  `publish_inbox_event` (was wrong `{tenant}:{conv}` room).

## Gaps / not yet wired

1. Binary does not yet pass DB seams (`socket_layer()` default):
   join/send/read/resume ack honest errors until tenant-api
   wires InboxSeams to the inbox repo (next slice).
2. No connectionStateRecovery in socketioxide: `recovered`
   always false; resume+DB replay + refetch-on-reconnect cover
   (Node design). Redis adapter incompatible with JS adapter:
   gateway cutover atomic (REALTIME-SPIKE.md).
3. One 64KiB payload cap both namespaces (Node tenant 16KiB;
   tenant ns has no client handlers).
4. Viewer locks + presence counts in-memory per process
   (Node same; multi-replica needs Redis).
5. Backpressure/slow-consumer and load numbers not measured.
6. Ticket mint endpoints: inbox realtime-ticket exists in
   ecomate-api; tenant POST /realtime/ticket mint not verified
   in this lane.
