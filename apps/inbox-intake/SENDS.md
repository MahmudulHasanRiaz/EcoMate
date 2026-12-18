# Outbound sends in Go (Round 2 Step 4)

Status: implemented + tested, **dark by default**
(`INBOX_SENDER_ENABLED=false`). Node's BullMQ `inbox-send` worker
remains the live send path until the send canary (plan §3 Step 6.4)
flips tenants to the Go queue. Nothing here is pushed/deployed by
this step.

## What changed vs Node today

Node `attemptSend` sends **text only**: attachments/catalog on an
outbound message are accepted by `postMessage` and silently not
delivered, the 24h window is a comment, there is no provider
idempotency key, no claim (read `QUEUED` → send), no concurrency or
fairness config, and TikTok token refresh races. Boss decisions for
this round: media/catalog provider sends **in**, window enforcement
**in** with a clear FAILED reason.

Go sender (`internal/sender` + `internal/provider` +
`internal/sendqueue` + store send ops):

- Bounded concurrency (default 8) + per-tenant fairness cap
  (default 2, Node `tenant-fairness.ts` semantics: over-cap jobs
  defer ~1s+jitter, never fail; same Redis key/Lua
  `fairness:inbox-send:inflight:{tenant}` so Node and Go share one
  cap during canary; fail-open to a memory counter on Redis trouble).
- Retry parity: 5 attempts, exponential backoff 5/10/20/40s,
  jobId `inbox-send-{messageId}`, 15s provider timeout, retryable =
  network/429/5xx, `attempts` + `lastError` recorded per attempt.
- Atomic claim: row lock + `QUEUED` check + claim lease stamped in
  `metadata.send` (existing jsonb, no schema fork/migration). Two
  workers racing one message: exactly one sends. Finalize is atomic
  `QUEUED → SENT` + external id, or `QUEUED → FAILED` + reason in
  `lastError` (also carried on the realtime payload as `lastError`,
  additive over Node's allow-list, so staff can see *why*).
- Multi-part sends (text + media + catalog = several provider
  calls) persist per-part progress in `metadata.send.parts`; a retry
  resumes after the last delivered part instead of re-sending it.
- Actor + approval state on every job and stamped at claim
  (`metadata.send.actor/approvalState`): staff = approved; V2 AI
  drafts enqueue as `actor.kind=ai, approvalState=pending` into the
  **same** queue and never reach a provider until a human approval
  re-enqueues them approved (plan §2.5 seam; no second AI send path).

## Handoff contract (Node `postMessage` → Go)

Chosen: **Redis list + delayed sorted set** (`internal/sendqueue`),
not a Postgres poll and not BullMQ.

Why not poll `QUEUED` rows: under FORCE RLS the `ecomate_app` role
sees no rows without a tenant GUC, and enumerating tenants would
need a SECURITY DEFINER function or a new non-RLS table — a schema
fork + migration for a wake-up signal. Why not BullMQ: Go would have
to speak BullMQ's Redis protocol exactly (job hashes, stalled-job
semantics) for zero benefit once Node stops enqueueing there.

The job carries the tenant, exactly like today's BullMQ job:

```jsonc
// RPUSH inbox:send:queue
{
  "tenantId": "<uuid>",
  "messageId": "<InboxMessage.id>",
  "actor": { "kind": "staff", "userId": "<staff user id>" },
  "approvalState": "approved",          // staff default
  "idempotencyKey": "inbox-send-<messageId>",
  "attempt": 1,
  "enqueuedAt": "<RFC3339>"
}
```

Keys: `inbox:send:queue` (list, FIFO), `inbox:send:processing`
(list, visibility/reaper), `inbox:send:delayed` (zset, retry/defer,
score = due ms), `inbox:send:enqueued:{messageId}` (SET NX 24h
dedupe = BullMQ jobId parity).

Rules:

1. **Exactly one enqueue target per tenant.** Node enqueues to
   BullMQ (today) *or* to `inbox:send:queue` (canary tenant), never
   both. Node's `attemptSend` does not claim atomically, so a
   message present in both queues could double-send; the Go claim
   cannot stop the Node worker. The flip is a Node-side flag/config
   change in `postMessage` (spec below) — not implemented in this
   step (backend files are Chunk 4's surface; see "Node side" ).
2. The `InboxMessage` row is the source of truth. Losing a job
   never loses the message: the row stays `QUEUED` and can be
   re-enqueued to either queue under the same idempotency key.
3. Delivery is at-least-once (processing list + reaper after the
   visibility timeout; claim lease 2m extended per part). Duplicate
   delivery is a no-op via the claim + `QUEUED` check.
4. Go realtime sends already enqueue here when the sender is
   enabled (`ingest.Service.SetSendQueue`).

**Rollback/drain:** flip the tenant back to BullMQ enqueue; Go
drains its list (or is disabled — leftover jobs sit in Redis and
rows stay `QUEUED`); re-enqueue any still-`QUEUED` rows to BullMQ
under `inbox-send-{messageId}`. No data migration either way.

### Node side (implemented, dark by default)

`InboxService.postMessage` chooses exactly one enqueue target per
tenant (`apps/backend/src/inbox/inbox-send-enqueue.ts`): tenants in
`INBOX_GO_SEND_TENANT_IDS` (comma-separated UUIDs, `*` = all; empty
default = BullMQ for everyone, no behaviour change on deploy)
enqueue via one atomic Lua step (SET NX
`inbox:send:enqueued:{messageId}` 24h + RPUSH `inbox:send:queue`),
actor `{kind:'staff', userId}`, approvalState `approved`. No
fallback between queues on failure (double-send risk); the QUEUED
row stays re-enqueueable under the same idempotency key.
`lastError` is in Node's `realtimeMessage` allow-list and the admin
thread renders the FAILED reason (meta line + message detail).

## Provider capability matrix

| Channel | Text | Image / video / voice / file | Catalog (`metadata.catalog`) |
| --- | --- | --- | --- |
| Messenger | text ≤2000 (split) | attachment by URL (voice→audio, file→file) | generic template cards, ≤10/part |
| Instagram | text ≤1000 (split) | attachment by URL (voice→audio) | generic template cards, ≤10/part |
| WhatsApp | text ≤4096 (split) | media by link; body as caption ≤1024 (audio: separate text) | product image+caption cards (text card when no image) |
| TikTok | text ≤6000 (split) | **image only**, via media upload (JPG/PNG ≤3MB); video/voice/file → text part with link | text cards in one text part |

Notes / best equivalents (never a silent drop):

- WhatsApp interactive product/catalog messages need a Meta
  `catalog_id` + retailer ids; the snapshot carries neither (it is
  the tenant's own product snapshot: name/price/image/`/product/slug`),
  so catalog sends as product cards with name, variant, price and
  link. If a Meta catalog sync lands later, this is the seam.
- Catalog price has no currency in the snapshot; cards show a plain
  grouped number (`Price: 1,250`) rather than inventing a currency.
- Relative attachment/product URLs are absolutized with
  `PUBLIC_API_BASE_URL`. Media links must end up https (providers
  fetch them); if they cannot, the send FAILs with a clear reason
  instead of dropping the attachment. A catalog image/link that
  cannot be absolutized is omitted from that card, not the card.
- TikTok image bytes are fetched by Go (https only, no
  localhost/private-IP literal hosts, 3MB cap, JPG/PNG sniffed from
  magic bytes) and uploaded for a `media_id`. Residual SSRF surface:
  redirects and DNS rebinding are not fully pinned; the URL comes
  from a validated attachment (upload-issued or staff-supplied https
  link). Harden before production if staff can attach arbitrary URLs.
- TikTok send payload includes both `recipient` (current docs) and
  `conversation_id` (what Node sends today) — unverified against
  the real API which one it requires.
- TikTok HTTP 200 with `code != 0` is treated as an error (Node's
  `jsonFetch` missed this and read failures as success with an
  empty id). Non-zero codes are non-retryable (no verified retryable
  code list; do not invent one).

## Messaging-window enforcement

Checked under the claim, **before any provider call**, from the
last inbound customer message in the conversation:

- Messenger / Instagram / WhatsApp: **24h**. Outside (or no inbound
  ever) → `FAILED`, reason e.g. *"Outside the 24-hour messaging
  window: the customer last messaged more than 24 hours ago, so
  WhatsApp does not allow this reply. Ask the customer to message
  again first."* No attempt counted, no provider call.
- TikTok: **48h and max 10 outbound replies** since the last
  inbound (TikTok Business Messaging docs). Same FAILED treatment
  with the specific reason.
- **No template exception**: Node has no template/tag send support,
  so none is invented here. A future template feature plugs in at
  this gate (approved template → skip window check for that part).

## Duplicate-send safety

No provider here offers a client idempotency key for sends
(verified against current Meta/WhatsApp/TikTok docs, Dec 2026), so
a lost response after the provider accepted **can duplicate** on
retry. What bounds it:

- Atomic claim: only one Go worker ever sends a given message.
- Per-part progress: a retry resumes after delivered parts; at most
  the single in-flight part can duplicate.
- Ambiguous failures (network/timeout on a send POST) are logged
  and metered (`inbox_send_ambiguous_total`) instead of hidden.
- The external id of the last part becomes `externalMessageId`, so
  provider status webhooks reconcile the row afterwards.

## Tokens

- Decrypt: AES-256-GCM exactly like Node `EncryptionService`
  (`hex(iv16):hex(tag16):hex(ct)`, 16-byte nonce, key
  `APP_ENCRYPTION_KEY` else `LICENSE_ENCRYPTION_KEY`), pinned by
  `testdata/aes256gcm/token.json`. Refresh write-back encrypts in
  the same format so Node can still read Go-written tokens.
- TikTok refresh (expiry <5m, Node parity) is single-flight per
  connection: `SELECT … FOR UPDATE` on the connection row, expiry
  re-checked inside the lock, refresh + write-back in one
  transaction. Concurrent sends cause exactly one provider refresh;
  no last-write-wins older token. (The refresh HTTP call runs while
  the row lock is held, bounded by the 15s provider timeout.)
- A token that cannot decrypt FAILs immediately with a reconnect
  reason (Node would burn 5 BullMQ retries first). Channel-app
  config outage during a needed TikTok refresh is retryable, never
  a FAILED send.

## `inbox.events.v1` envelope + Node consumer spec

Every event Go publishes (received/sent/failed/typing/presence/…)
already goes out as `{"version":1,"event":{...}}` JSON on Redis
channel `inbox.events.v1`, alongside the Socket.IO emitter frame.
Message lifecycle mapping for consumers:

- received: `event.type=inbox.message`, `message.direction=INBOUND`
- sent: `inbox.message`, `direction=OUTBOUND`, `message.status=SENT`
  (also `DELIVERED`/`READ` via status webhooks)
- failed: `inbox.message`, `status=FAILED`, `message.lastError` =
  staff-visible reason

**Node consumer: implemented**
(`apps/backend/src/inbox/inbox-events-consumer.service.ts`,
registered in `InboxModule`; disable with
`INBOX_EVENTS_CONSUMER_ENABLED=false`). It follows this spec:

1. New `InboxEventsConsumerService` (ioredis `SUBSCRIBE
   inbox.events.v1`, same Redis config as `InboxEventsService`),
   registered in `InboxModule` providers; start/stop with module
   lifecycle; reconnect with backoff; never throw into the app.
2. Validate `version === 1` and `event.tenantId` present; ignore
   (log + metric) anything else. Dedupe on `event.id` with a short
   Redis `SET NX` window if the handler is not idempotent.
3. Handler seam: `onInboxEvent(event)` dispatch by `event.type` —
   first consumers are audit/cost metering and the V2 AI service
   boundary; the consumer must NOT re-publish to Socket.IO rooms
   (the emitter frame already does that; double-delivery otherwise).
4. Tests: envelope decode, version/tenant rejection, dedupe,
   handler dispatch for received/sent/failed.

## Config

| Variable | Default | Notes |
| --- | --- | --- |
| `INBOX_SENDER_ENABLED` | `false` | Dark until send canary; enabling requires key + Redis (fail-closed at boot) |
| `INBOX_SEND_CONCURRENCY` | `8` | Bounded in-flight provider sends |
| `INBOX_SEND_PER_TENANT_CONCURRENCY` | `2` | Fairness cap; `<=0` disables |
| `APP_ENCRYPTION_KEY` / `LICENSE_ENCRYPTION_KEY` | — | Token decrypt key (Node chain); required when sender enabled |
| `PUBLIC_API_BASE_URL` | — | Absolutizes same-origin media/product URLs for provider fetches |
| `INBOX_GO_SEND_TENANT_IDS` | empty | Node side: tenant UUIDs (or `*`) whose staff sends enqueue to the Go queue instead of BullMQ. Go side (Packet43-D): explicit UUIDs are also the D4 stuck-QUEUED sweep tenant list (dark with `INBOX_SENDER_ENABLED`); `*` cannot be enumerated without tenant registry sync — sweep gap logged loudly, sends unaffected |
| `INBOX_EVENTS_CONSUMER_ENABLED` | `true` | Node side: `inbox.events.v1` consumer kill switch |

Metrics: `inbox_send_total{channel,outcome}`,
`inbox_send_window_blocked_total{channel}`,
`inbox_send_ambiguous_total{channel}` (internal `/metrics`).

## Cross-engine stamp parity (Packet41-D prep)

Standalone service only (own binary/container/pool; never a
library in Node), still dark, Go gets 0 live traffic. The
Node claim closure and this store share one `metadata.send`
contract; `internal/store/send_parity_golden_test.go` pins it
on real Postgres: Node-shaped stamps (explicit nulls, keyed
+ legacy string parts, unknown future keys) survive Go
claim/progress/terminal rewrites verbatim (unknown keys via
`SendStamp.Extra`, Node's `{...send, ...patch}` merge
parity), actor/approval default like Node (staff sender /
approved, never `{"kind":""}`), 16 parallel claims → 1,
expired-lease reclaim fences the stale owner out of every
ledger write, cross-tenant = `not_found`, status stays
QUEUED while claimed (no SENDING). Remaining before any
flip: GO-MESSAGING-TAKEOVER-PLAN §3 checklist (window/
attempts counting, token/media parity, pool budget,
standalone + resource-savings gates, DEC-27 soak/WAL).

## Sweep actor/approval parity (Packet44-D)

Standalone Go sweep now surfaces the row's `metadata.send`
actor/approvalState: pending/rejected rows are held
(alert-only, `HeldApproval`), approved AI/system rows keep
their actor — never forged staff/approved. Warn log
throttled 15m (Node OpsAlerts parity). Node sweep got the
identical fix in Packet45-D (original stamp actor, held
pending/rejected on both targets) — parity closed. Still
dark (`INBOX_SENDER_ENABLED=false`), Go 0 live traffic.

## Sweep eligibility parity (Packet46-D)

Held-approval rows are excluded in SQL on both engines and
counted by a separate leg (`StuckHeldApprovalCount` /
`stuckHeldApprovalCount`, alert-only like exhausted), so
>=100 held AI drafts can no longer starve the bounded
100-row relay batch. Rows deferred by a future
`metadata.send.nextAttemptAt` (Go backoff stamp) are not
relayed early on either engine; a malformed
`nextAttemptAt` stays sweepable (`pg_input_is_valid`
guard, PG16+) instead of cast-poisoning the tenant sweep.
Summary semantics preserved (`stuck` counts held). Flag
OFF, send behaviour unchanged, Go still 0 live traffic,
standalone service only (never a Node library).

## Stamp-approval claim gate (Packet49-D)

The sweep held pending/rejected stamps, but the claim did
not: a stray BullMQ job sent a held draft on Node, and a Go
job stamped approved overwrote the held stamp and sent.
Both engines now refuse the claim (`held_approval` /
`ClaimHeldApproval`, no stamp write, no attempt burn) when
the row stamp — the approval authority, D2 row-as-outbox —
is present-but-not-approved (malformed included), or the
Go caller job is held. Absent/empty/approved claims as
before. Only a human approval flipping the stamp to
`approved` plus re-enqueue releases the row. Flag OFF,
Go still 0 live traffic, standalone only.

## Exhausted-budget claim gate (Packet50-D)

The sweep treated attempts >= 5 QUEUED as exhausted
alert-only (never a second provider budget), but the
claim did not: a stray/duplicate job (fresh BullMQ
attemptsMade on Node, reset job attempt on Go) claimed
the row and burned a 6th+ provider attempt. Both engines
now refuse the claim (`exhausted` / `ClaimExhausted`, no
stamp write, no attempt burn) at attempts >= 5, with the
attempts predicate in the conditional claim UPDATE too.
Boundary: the 5th send runs at attempts=4 (increment on
release/complete/fail), so attempts=4 still claims. Row
stays QUEUED for the exhausted alert / markFailed leg.
Flag OFF, Go still 0 live traffic, standalone only.

## Deferred-backoff claim gate (Packet51-D)

The sweep excluded rows deferred by a future
`metadata.send.nextAttemptAt` (Packet46-D), but the claim
did not: a stray/duplicate/early job claimed the row
before its release-for-retry backoff expired, deleted the
stamp, and burned a provider attempt early. Both engines
now refuse the claim (`deferred` / `ClaimDeferred`, DB
clock, no stamp write, no attempt burn), with
`NOT_DEFERRED` in the conditional claim UPDATE too.
Malformed/non-string `nextAttemptAt` is not a deferral
(Packet46-48-D). The delayed retry job that stamped it,
or the D4 sweep after expiry, recovers the row; the early
job simply completes (no duplicate defer spin). Node's
own release never stamps `nextAttemptAt` (BullMQ owns
its timing), so Node-only rows are unaffected. Flag OFF,
Go still 0 live traffic, standalone only.

## Same-owner live-lease claim fence (Packet53-D)

The live-lease check exempted the SAME owner, so parallel
claims under one owner string all won. Node mints a
per-attempt owner (`node:<uuid>`) so its duplicates read
as foreign, but the Go worker owner is process-wide — a
duplicate job copy on the same Go process (sweep force
re-enqueue racing the original, queue redelivery)
re-claimed its own live lease and both copies sent to the
provider. Both engines now refuse every claim under a
live lease, same owner included (`already_claimed` /
`ClaimAlreadyClaimed`, no stamp write — lease not
extended — no attempt burn), with `NOT LIVE_CLAIM` and no
owner exemption in the conditional claim UPDATE. Lease
renewal is part-progress (D1), never re-claim;
expiry/release reclaim as before. Flag OFF, Go still 0
live traffic, standalone only.

## Unverified

Real provider APIs are **untested** — all provider tests run
against fake HTTP servers asserting payload shapes from Node's
`providers.ts` + current provider docs. Specifically unverified:
Instagram generic-template/file acceptance, TikTok
`recipient` vs `conversation_id`, TikTok media-upload field names,
WhatsApp media-by-link acceptance for tenant media URLs, and every
provider's real error shapes. First live proof is the staging send
canary (plan §3 Step 6.4), one channel at a time.
