# go-api — Go realtime / webhook service (folder: apps/inbox-intake)

Go front door for Unified Inbox (Round 2): it receives provider
webhooks and Socket.IO-compatible realtime traffic, validates the
same signed tickets as the Node backend, enforces tenant isolation,
writes the same Prisma-owned Postgres tables Node writes, and
publishes the same versioned `inbox.message` events — with no
behaviour change for clients.

**Status: Step 0 (foundations/fixtures) + Step 1 (Postgres store +
transactional ingest) + Step 2 (Redis rate limiting) + Step 3
(realtime completion) + Step 4 (outbound sends, dark by default)
implemented and tested, including real-Postgres integration tests.
The service is deployed on staging as `go-api` (dark: no Caddy
handle fronts traffic to it yet); the Node backend
(`apps/backend/src/inbox/`) remains the live path until the staged
canary (plan §3 Step 6). Courier webhook intake (verify → durable
ledger → ack, Node consumer processes) is implemented dark behind
`COURIER_WEBHOOK_GO_ENABLED=false` — see COURIER.md.**

## What it mirrors (Node sources of truth)

| Area | Node source | Go equivalent |
| --- | --- | --- |
| Socket tickets (60s, HMAC) | `apps/backend/src/inbox/inbox-state.ts` | `internal/token` |
| Event payload + room routing | `inbox-events.service.ts` (`realtimeMessage`, `roomsFor`, `publishMessage`) | `internal/events` |
| Webhook intake | `inbox-webhooks.controller.ts` | `internal/httpapi` + `internal/ingest` |
| Ingest / send / idempotency | `inbox-channels.service.ts`, `inbox.service.ts` (`postMessage`) | `internal/ingest` |
| Realtime gateway | `inbox-realtime.gateway.ts` | `internal/realtime` |
| Redis emitter | `@socket.io/redis-emitter` v5.1.0 | `internal/publish` (RedisPublisher) |
| Channel config / bindings | `channel-apps.client.ts` | `internal/platform` |
| Prisma models | `apps/backend/prisma/schema.prisma` (`InboxConversation`, `InboxMessage`, `InboxWebhookEvent`, `UserProfile`) | `internal/domain`, `internal/store` (pgx) |

## Contract (unchanged for clients)

- Namespace `/inbox`, path `/api/socket.io`, **WebSocket only**
  (Boss decision, Step 3: both clients pin
  `transports:['websocket']` — polling was never attempted; Engine.IO
  polling is a fast-follow, requests get a plain 400).
- Rooms: `tenant:{tenantId}:admin`,
  `tenant:{tenantId}:conversation:{id}` — derived only from the
  ticket, never from client-supplied ids.
- Events: `inbox.message`, `inbox.updated`, `inbox.typing`,
  `inbox.presence`, `inbox.viewer`, `inbox.viewer-request`,
  `inbox.read`, plus `inbox.ready` / `inbox.reauth`.
- **Internal notes never reach visitor rooms.** Enforced in two
  places: `events.RoomsFor` routes `INTERNAL_NOTE` messages to the
  admin room only, and the store's `publicOnly` filter excludes them
  from visitor resume.
- **Idempotency:** webhooks dedupe on `providerEventId`
  (`MESSENGER:<mid>`, `WHATSAPP:<id>`, `TIKTOK:<id>`) and on
  `externalMessageId`; sends dedupe on `clientMessageId`
  (`^[A-Za-z0-9._:-]{8,100}$`, same rule as Node).
- **Versioning:** the Socket.IO payload itself carries no version
  field (Node's doesn't either, and adding one would change the
  client-visible contract). Versioning lives on the durable boundary:
  every event is also published as JSON
  `{"version": 1, "event": {...}}` on Redis channel `inbox.events.v1`
  — the consumer contract for the Node backend and the future V2 AI
  service. Bump that version only as a deliberate migration.
- **Ticket format is byte-compatible with Node** (verified
  cross-language, see below): `base64url(JSON).base64url(HMAC-SHA256)`,
  secret chain `OAUTH_STATE_SECRET` → `APP_ENCRYPTION_KEY` →
  `LICENSE_ENCRYPTION_KEY`, 60s TTL, fail closed with no secret.

## Layout (repo convention)

There was no Go (or Rust) service in the repo before this one — all
services live under `apps/<name>/` with a `Dockerfile` + `README.md`
(`apps/backend`, `apps/platform-api`, `apps/auth-service`). This
service follows that convention and establishes the Go pattern:

```
apps/inbox-intake/
  cmd/inbox-intake/main.go      # wiring + graceful shutdown
  internal/
    config/    # env (same variable names as Node where they exist)
    token/     # inbox-socket tickets + HMAC verification
    domain/    # InboxConversation/Message/WebhookEvent types
    events/    # wire payload, room routing, versioned envelope
    store/     # persistence boundary: PostgresStore (pgx) + MemoryStore (tests/dev)
    pgtest/    # throwaway-Postgres harness for integration tests (test-only)
    publish/   # Publisher, Memory/RedisPublisher, Fanout, emitter Subscriber
    presence/  # Redis/memory viewer locks (Lua CAS) + presence counts
    metrics/   # Prometheus-text registry (internal listener only)
    platform/  # platform-api channel-apps + binding resolution
    ratelimit/ # Redis Lua token bucket (Node store_webhook parity)
    ingest/    # webhook parsing/signatures, ingest + send service
    httpapi/   # HTTP routes (webhooks, health, ticket verify)
    realtime/  # Engine.IO v4 + Socket.IO v5 gateway (WS only)
  Dockerfile
```

## Routes

| Route | Behaviour |
| --- | --- |
| `GET /health`, `GET /api/health` | Liveness: `{"status":"ok",...}` (process up; never flaps on dependencies) |
| `GET /readyz`, `GET /api/readyz` | Readiness: DB + Redis checks, `503 {"status":"not_ready","checks":{...}}` when a dependency is down |
| `GET /api/webhooks/inbox/meta`, `.../whatsapp` | Meta hub verification handshake (constant-time `verify_token`, echoes `hub.challenge`) |
| `POST /api/webhooks/inbox/meta` | Messenger + Instagram: `X-Hub-Signature-256` over the raw body; echoes skipped; delivery mids → `DELIVERED` |
| `POST /api/webhooks/inbox/whatsapp` | WhatsApp: same Meta signature; per-change-block binding so statuses stay tenant-scoped; `sent/delivered/read/failed` mapping |
| `POST /api/webhooks/inbox/tiktok` | TikTok: `TikTok-Signature` (`t=`, `s=HMAC(t + "." + raw)`), 300s freshness; `im_receive_msg` only |
| `POST /internal/inbox/socket-ticket/verify` | Service-token-guarded ticket verification for the Node gateway during migration; returns claims or `{"valid":false}` |
| `/api/socket.io/` | Realtime gateway (WebSocket only; polling → 400) |
| `GET /metrics` (internal listener, `INBOX_METRICS_ADDR`) | Prometheus text; separate listener, default loopback, never a public/Caddy route |

Webhook semantics: body cap **3MiB** (Boss decision — Meta's stated
WhatsApp payload limit), signature verified over the raw body
**before** JSON parsing; bad signature → generic `401`; unknown
binding → `200 {"received":true}` with the event dropped (no oracle
for probers); verified events are ingested **transactionally**
(ledger + conversation + message in one Postgres transaction) and
answered `200` — duplicates included. **Any ingest or binding-
resolution failure → `5xx`** so the provider retries; a verified
webhook is never acked after a failed ingest (no silent message
loss). Bindings resolve once per `(channel, accountId)` per POST;
events process with bounded concurrency (default 12), serial within
one conversation.

### Rate limiting + secrets (Step 2)

- **Redis Lua token bucket at Node `store_webhook` parity**:
  capacity 200 burst, refill 600/min (all trust tiers identical in
  Node), same Lua script, same key shape
  `rl:{tenant}:store_webhook:unknown:bucket:ip:{ip}`, same env
  overrides (`STORE_WEBHOOK_RATE_BURST`,
  `STORE_WEBHOOK_RATE_LIMIT_PER_MIN`, `RATE_LIMIT_TENANT`) — Go and
  Node share buckets during canary. See `internal/ratelimit` for
  the full mapping.
- **Post-signature only**: the bucket is consulted after signature
  verification *fails* (incl. failed hub handshakes). Verified
  webhooks never consume a token and are never 429'd — the
  Boss-approved fix for the signed-webhook gap. Node bypasses on
  signature-header presence (claim only); Go verifies first, so
  fake-signature floods are bucketed too. Denied unverified traffic
  gets Node's 429 shape + `X-RateLimit-*`/`Retry-After` headers;
  allowed unverified traffic gets the generic 401.
- **Client IP trust**: Caddy appends its peer to `X-Forwarded-For`;
  with `INBOX_TRUSTED_PROXY_COUNT=1` (default; 2 = Cloudflare +
  Caddy) the client IP is that many entries from the right, so
  client-spoofed left entries cannot rotate buckets. XFF is honoured
  only from a loopback/private peer (Caddy on the docker network) —
  a directly-exposed port ignores XFF entirely. (Node trusts the
  first XFF entry; Go deliberately does not.)
- **Redis down**: degrade to the in-memory bucket with identical
  math (Node parity), logged — never unlimited. Verified traffic
  bypasses the bucket, so a Redis outage cannot lose provider
  messages. No Redis configured at all = memory bucket + loud
  startup warning (dev/single-replica only).
- **Secrets**: channel-app secrets from platform-api
  (`/api/internal/settings/inbox-channel-apps`, 60s cache, console
  DB is the source of truth — no env secrets for operator config).
  Platform-api outage past cache expiry → webhook **5xx** (provider
  retries), never a bad-signature drop; stale secrets are never
  served past TTL; failures negative-cache 2s. Ticket signing key
  stays the infra env chain (`OAUTH_STATE_SECRET` →
  `APP_ENCRYPTION_KEY`), exactly like Node — not operator config.

### Postgres store + tenant isolation

- Connects via `TENANT_DATABASE_URL` as **`ecomate_app`
  (NOSUPERUSER, NOBYPASSRLS)**. Startup verifies the login role
  cannot bypass RLS and refuses an owner/superuser DSN.
- Every transaction starts with
  `SELECT set_config('app.tenant_id', $1, true)`; no pool-level SET,
  no acquire hooks. Missing/invalid tenant id fails closed before
  any query. Explicit `tenant_id` predicates ride on top of FORCE
  RLS + the guard trigger.
- No DSN → the service **refuses to start** unless
  `INBOX_ALLOW_MEMORY_STORE=true` (local dev only), so webhooks can
  never be silently swallowed into RAM.
- Staff/customer display names resolve from `UserProfile` /
  conversation `customerName` in the same transaction/query
  (fallbacks `"Staff"` / `"Customer"`, Node parity).

### Deliberate differences from Node (all no-silent-loss fixes)

1. **Transactional ingest.** Node writes ledger → conversation →
   message as separate awaits; a crash after the ledger loses the
   message and the retry dedupes away. Go commits all three or
   none. A pre-existing ledger row without its message (Node crash
   window) is *healed* on retry instead of deduped.
2. **Duplicate externalMessageId** leaves no ledger row and no
   unread bump (Node bumps unread, then swallows the create error).
3. **Ingest/binding failure → 5xx** (Node acks 200 / drops on
   platform-api failure). Unknown binding (404) still drops with
   200; transport/5xx/config failure retries.
4. **Send side effects are atomic and exact:** outbound sets
   preview + `firstResponseAt` (once) + auto-assign (if unassigned),
   never unread/reopen; internal notes touch nothing; visitor
   inbound reopens + unread. Concurrent `clientMessageId` resends
   serialize on an advisory lock (Node can double-store).
5. **`senderRole` is null for staff.** `UserProfile` has no role
   column since the identity collapse; Node's `attachSenderNames`
   still selects `role` (stale). Customer role stays `"customer"`.
6. Preview truncation counts runes, not UTF-16 code units
   (Node `slice(0, 200)` can split a surrogate pair).
7. Admin resume with no conversation is tenant-wide (Node parity);
   public resume without a conversation returns nothing.

Realtime semantics match the Node gateway: ticket auth at CONNECT,
admin → admin room, visitor → own conversation room only (pinned for
join/send/read/resume/typing), 15-minute max session
(`inbox.reauth {reason:"session_refresh"}` + disconnect), 60
sends/min per socket, typing throttled to 1200ms and acked
`{ok:true}`, durable resume via `<ISO createdAt>|<id>` cursor, limit
100 (sender names resolved, attachment availability stamped
`expired` when the Media row is gone).

### Realtime completion (Step 3)

- **Cross-delivery both directions.** Go→Node via the Redis emitter
  (existing); Node→Go via a PSUBSCRIBE on `socket.io#/inbox#*`
  decoding emitter msgpack frames and delivering the payload
  verbatim to local sockets. Echoes of this replica's own publishes
  are deduped by event id (local fast path kept; each socket sees
  each event exactly once).
- **Redis presence + viewer locks.** Lock key
  `inbox:viewer:{tenant}:{conversation}` (PX 45000); acquire /
  heartbeat-extend-if-owner / force-CAS / release-if-owner are
  single Lua scripts — two replicas can never both hold the lock,
  and a heartbeat after expiry cannot resurrect a stolen lock.
  Same-user rejoin OK, other-user refused with viewer name,
  `manage_channels_inbox` force-open emits `inbox.viewer-evicted`
  (with `by`) through the emitter. Registry unavailable → join
  fails closed (`presence_unavailable`), never double-view.
  Presence is a Redis hash (`inbox:presence:...`, per-socket entry
  TTL 60s, refreshed on the ping tick) with TTL reconciliation on
  read. Counts cover Go-gateway sockets; Node sockets are not in
  the registry (Node's `fetchSockets` is equally blind to Go
  sockets) — per-tenant cutover makes counts exact. Without Redis:
  memory implementations, loud startup warning, single-replica
  only.
- **Contract parity fixes:** `reauth` reason payload, explicit
  `viewer:null` (WS + emitter), admin `read` = clear `unreadCount`
  only (visitor read = outbound→READ, channel `WEBSITE`, missing
  conversation errors), `catalogProductIds` resolved to the
  `metadata.catalog` snapshot (catalog-only send accepted),
  attachment validation = Node `parseAttachment` exactly, resume
  sender names + attachment stamping, quote = direct lookup,
  typing ack.
- **Graceful shutdown:** SIGTERM stops the subscriber, closes every
  socket with WS going-away (1001, reason carries a jittered
  `reconnect_after_ms` hint; no Socket.IO DISCONNECT packet, so
  clients auto-reconnect with their jittered backoff), then drains
  HTTP. New sockets refused once shutdown starts.
- **Transport:** gorilla/websocket → **coder/websocket v1.8.16**
  behind a small `wsConn` interface (`internal/realtime/ws.go`).

### Outbound sends (Step 4)

Go sender worker behind `INBOX_SENDER_ENABLED` (dark by default):
Redis handoff queue (`inbox:send:queue`, job carries tenantId +
messageId + actor + approval state, BullMQ jobId parity), atomic
claim in `metadata.send`, bounded concurrency + per-tenant fairness
(Node key/Lua parity), 5-attempt exponential retry, media/catalog
provider sends per channel capability, 24h (Messenger/Instagram/
WhatsApp) and 48h/10-reply (TikTok) window enforcement with
staff-visible FAILED reasons and no provider call, TikTok token
refresh single-flight (`SELECT … FOR UPDATE`). Full contract,
capability matrix, duplicate-send analysis, rollback/drain and the
`inbox.events.v1` Node-consumer spec: **SENDS.md**. Real provider
APIs are untested (fake-server payload tests only) until the
staging send canary.

## Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `4300` | HTTP + realtime on one port (tenant-api 4000, saas-api 4100, auth 4200) |
| `INBOX_METRICS_ADDR` | `127.0.0.1:4301` | Internal Prometheus listener; `off` disables. Compose may widen to the stack network — never publish/Caddy-route it |
| `OAUTH_STATE_SECRET` / `APP_ENCRYPTION_KEY` / `LICENSE_ENCRYPTION_KEY` | — (required) | Ticket signing secret chain, same as Node; missing → fail closed at boot |
| `PLATFORM_API_URL` | `http://saas-api:4100/api` | platform-api base **including `/api`** (bare origin gets `/api` appended) |
| `INTERNAL_SERVICE_SECRET` | — | `x-platform-service-token` value; empty → `/internal/*` disabled |
| `INBOX_PUBLISHER` | `auto` | `auto` (Redis when `REDIS_URL`/`REDIS_HOST` set, else memory), `memory`, `redis` |
| `REDIS_URL` / `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` | — | Same as Node's `createInboxRedis()` |
| `TENANT_DATABASE_URL` | — (required) | Postgres DSN as `ecomate_app` (NOBYPASSRLS); missing → fail closed at boot |
| `INBOX_ALLOW_MEMORY_STORE` | `false` | Dev only: allow the in-memory store without a DSN |
| `INBOX_DB_MAX_CONNS` | `16` | pgxpool cap |
| `INBOX_WEBHOOK_CONCURRENCY` | `12` | Bounded in-flight ingest jobs per webhook POST |
| `INBOX_MAX_WEBHOOK_BODY_BYTES` | `3145728` (3MiB) | Webhook body cap; signature verified before parse |
| `INBOX_TRUSTED_PROXY_COUNT` | `1` | XFF-appending proxies in front (1 = Caddy, 2 = Cloudflare + Caddy, 0 = never trust XFF) |
| `STORE_WEBHOOK_RATE_BURST` / `STORE_WEBHOOK_RATE_LIMIT_PER_MIN` | `200` / `600` | Token bucket capacity/refill — Node's own env names, one stack env tunes both |
| `RATE_LIMIT_TENANT` | `default` | Bucket key namespace (Node parity) |
| `INBOX_SENDER_ENABLED` | `false` | Go outbound sender (Step 4), dark until send canary; enabling requires encryption key + Redis, fail-closed |
| `INBOX_SEND_CONCURRENCY` | `8` | Bounded in-flight provider sends |
| `INBOX_SEND_PER_TENANT_CONCURRENCY` | `2` | Per-tenant fairness cap (Node tenant-fairness parity; `<=0` disables) |
| `PUBLIC_API_BASE_URL` | — | Absolutizes same-origin media/product URLs for provider fetches |

No secrets are stored in this repo. Copy values from the staging
env/Portainer config at deploy time; never commit them.

## Run

```sh
cd apps/inbox-intake
# Go 1.27.4 (see Dockerfile: golang:1.27.4-alpine; go.mod pins 1.27.4)
go run ./cmd/inbox-intake
# or: go build -o /tmp/go-api ./cmd/inbox-intake
OAUTH_STATE_SECRET=<secret> PORT=4100 /tmp/go-api
curl localhost:4300/api/health
# Docker (build context is the REPO ROOT, like every other service —
# shared CI uses context "." + file "apps/<service>/Dockerfile"):
cd ../..   # repo root
docker build -f apps/inbox-intake/Dockerfile -t ecomate-saas-go-api .
```

Without Redis it starts in memory-publisher mode and logs a warning;
events stay in-process. With `REDIS_URL` set it publishes through
the Redis emitter protocol, so the Node gateway fans events out to
its connected clients with zero client change.

## Gates

```sh
cd apps/inbox-intake
gofmt -l cmd internal        # must be empty
go vet ./...
go test -race -count=1 ./...
go build ./...
govulncheck ./...            # and: govulncheck -test ./...
golangci-lint run ./...      # v2.15.0, .golangci.yml; 0 issues
```

## Tests (what is covered)

- `token`: ticket round-trip (admin/visitor), tamper/expiry/wrong-kind/
  missing-field rejection, cross-secret rejection, fail-closed secret,
  HMAC-SHA256 hex vectors.
- `events`: room routing — internal notes go to the admin room only;
  all other routing cases; `realtimeMessage` mapping (clientMessageId,
  quote snapshot, `ACTIVE` default); `publishMessage` emits
  `inbox.message` + `inbox.updated`.
- `domain`/`store`: `clientMessageId` validation, atomic ingest
  dedupe (no unread bump on duplicates), ledger-heal, conversation
  upsert semantics, send side-effect parity (firstResponse/auto-
  assign/note), monotonic status rank, resume cursor pagination +
  `publicOnly` note exclusion + tenant-wide admin resume, tenant
  isolation, metadata jsonb packing.
- `store` **Postgres integration** (real PG, FORCE RLS + guard
  trigger, two tenants; throwaway cluster auto-provisioned by
  `internal/pgtest`, or `INBOX_TEST_PG_ADMIN_DSN`): cross-tenant
  read/write failure, no-GUC returns nothing / writes rejected,
  guard-trigger tenant rewrite, duplicate storm (32 concurrent →
  1 row), crash-injection rollback (mid-ingest failure → no
  ledger/conversation/message, retry stores exactly once),
  ledger-heal, concurrent distinct ingest unread exactness,
  concurrent `clientMessageId` sends, metadata/payload row shapes,
  superuser-DSN refusal.
- `ingest` **corpus replay on Postgres**: the whole webhook corpus
  ingested + replayed; message/ledger/conversation/unread counts
  and bodies match the manifest exactly once.
- `httpapi`: 5xx on ingest/binding failure, per-POST binding
  dedupe (counted), 3MiB cap boundary (2MiB accepted, >3MiB 413),
  signature-before-parse (401 vs 400), duplicate storm over HTTP +
  Postgres (24 concurrent POSTs → 1 row, all 200).
- `platform`/`config`: binding 404-vs-failure distinction,
  channel-apps 60s cache + outage-error + recovery, fail-closed
  config defaults (3MiB, DSN required, `PLATFORM_API_URL` /api
  default + suffix, bucket/proxy env parity).
- `ratelimit`: Node policy numbers + key shape, burst exactly 200
  then 429-reset math, continuous refill (Lua + memory, injected
  clock), concurrent-consume exactness, Redis-down degradation to
  the memory bucket (miniredis executes the real Lua).
- `ingest`: Meta/TikTok signature verification (incl. stale TikTok
  timestamps), hub challenge, Meta/WhatsApp/TikTok parsing,
  end-to-end inbound ingest (replay + duplicate `externalMessageId`
  → one event), status monotonicity, send idempotency + permission /
  quote-a-note / visitor-channel / cross-tenant rules.
- `publish`: memory publisher room/envelope recording; Redis
  publisher against miniredis — channel names + msgpack frame.
- `httpapi`: full webhook round-trips over `httptest` (Meta happy
  path + replay, bad signature → 401, unknown account → 200 silent
  drop, hub verify, WhatsApp, TikTok, ticket-verify endpoint auth);
  Step 2: verified traffic bypasses a drained bucket, unverified
  429 shape/headers, spoofed-XFF cannot rotate buckets (Caddy peer,
  public peer, trust-count model), platform outage → 5xx.
- `provider`/`sender`/`sendqueue` (Step 4): AES fixture decrypt +
  round-trip, per-provider text/media/catalog payload shapes against
  fake servers, error classification (incl. TikTok code!=0), window
  block with zero provider calls, retry/backoff/exhaustion,
  duplicate-claim one-send, fairness burst vs other tenant,
  unapproved-job hold, TikTok refresh single-flight (concurrent
  sends, one refresh), multi-part resume, queue dedupe/defer/
  promote/reap (miniredis), fairness Node-key parity. Store
  Postgres: claim race exactly-one-winner, finalize/retry/fail,
  metadata merge preservation, refresh single-flight under row lock.
- `realtime`: real WebSocket clients — visitor connect/send/idempotent
  resend, invalid ticket → `connect_error` + close, internal note
  never reaches the visitor (but reaches the admin) + visitor resume
  excludes it, presence lock + force-open, typing broadcast except
  sender + 1200ms throttle, 60/min send rate limit, resume cursor
  pagination, polling → 400.

Cross-language fixtures are committed in-tree under `testdata/`
(Round 2 Step 0; they replace the 2026-12-07 `/tmp` one-off proofs).
They are generated by the Node implementations
(`testdata/generate-fixtures.js`, deterministic — a regeneration
diff means a Node-side contract changed) and consumed by Go tests:

- `ticket/socket-ticket.json` — Node-signed admin/visitor tickets
  verify in Go with identical claims; expired/tampered rejected
  (`internal/token/fixture_test.go`).
- `emitter/frame.json` — Node `@socket.io/redis-emitter` msgpack
  frames (conversation-room message + admin-room-only internal
  note); Go decodes them and encodes a structurally identical frame
  (`internal/publish/fixture_test.go`). This fixture caught Go
  emitting `updatedAt: null` where Node omits the key — fixed via
  msgpack `omitempty` on that one field.
- `aes256gcm/token.json` — Node `EncryptionService` ciphertext
  (`hex(iv16):hex(tag16):hex(ct)`, the `accessTokenEnc` format);
  the production decryptor (`internal/provider` TokenCipher, Step 4)
  satisfies this fixture in its tests.
- `webhooks/` — synthetic Meta/Instagram/WhatsApp/TikTok corpus
  (text, duplicates, echo, attachment/media, postback,
  delivery/read, statuses, non-message event) with manifest
  expectations asserted by `internal/ingest/fixture_test.go`,
  including duplicate delivery storing exactly one message.

All fixture data is synthetic (fixed test secret/key/IV, fake ids).
See `testdata/README.md`.

Known wire nuance: Go's WebSocket JSON omits null optional fields
(`omitempty`) where Node's JSON sends them as `null`; clients treat
absent and `null` identically, and the Redis emitter path (the one
that reaches Node-connected clients) carries explicit nulls, matching
Node exactly.

## What remains (Round 2 plan steps)

Done: Step 0 (foundations, fixtures, Go 1.27.4), Step 1
(Postgres store + transactional ingest), Step 2 (Redis rate
limiting + config/secrets), Step 3 (realtime completion) and
Step 4 (outbound sends — see SENDS.md; dark by default, Node
BullMQ remains the live sender until the send canary). Remaining,
in plan order:

1. **CI + deploy + canary (Steps 5–7).** No workflow, no Portainer
   service, no staging deploy yet. Add the CI job (`gofmt`,
   `go vet`, `go test -race`, `golangci-lint`, `govulncheck`,
   Docker build), compose/Portainer/Caddy wiring dark, then the
   staged canary (shadow → webhooks → realtime → sends).
2. **OAuth callback + public website chat HTTP** stay on Node by
   design (`/api/inbox/oauth/:channel/callback`,
   `/api/inbox/public/website/*`); only the realtime side joins Go.

## Design decisions (for review)

- **New top-level location `apps/inbox-intake/`, not
  `services/`.** The repo has no `services/` directory and no
  Go/Rust code anywhere; every service lives under `apps/` with a
  Dockerfile. This follows the existing convention instead of
  inventing a conflicting one.
- **Same tables, transactional writer (Step 1).** Go writes the
  Prisma-owned inbox tables directly (no schema fork, no new
  columns); unique constraints + transactional ingest make the
  dual-writer canary window safe. The store interface is atomic
  operations with `ctx`, not a port of Node's separate awaits.
- **No new Go Socket.IO library.** The realtime gateway is a
  minimal Engine.IO v4 + Socket.IO v5 implementation over
  `coder/websocket` rather than a third-party
  Socket.IO server port, so the handshake/room/ticket semantics stay
  exactly the ones in `inbox-realtime.gateway.ts` and are covered by
  tests against real WebSocket clients.
- **Two publish channels, one event.** Socket.IO rooms via the
  emitter protocol (Node gateway compatibility) + the versioned
  durable envelope (future consumers). Both derive from the same
  `events.Event`, so they cannot drift.
