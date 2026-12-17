# 04 — Inbox claim Go-parity spec (D1–D8 all A, DECISIONS #37)

Design source: `INBOX-CLAIM-OUTBOX-DESIGN.md` (Packet 28) +
`INBOX-D-DECISIONS-BOSS.md`. Implementations, both dark:
Node `inbox-claim-outbox-drizzle.repository.ts` (closure
`inbox.claim-outbox`, flag OFF fail-to-Prisma) and Go
`apps/inbox-intake/internal/store/send_postgres.go` (sender OFF).
**No flip in this packet.** Rollout order D6=A: Node claim ON first
(closes live double-send), Go canary after; never both senders for
one tenant until canary gate, even though the stamp fences overlap.

Packet 38-D (head `f3c8b78c`, flags OFF, no shared registry/env
change, no push) finished the remaining convertible send-claim
legs and closed the Go parity gaps below; this doc is the
updated contract. Go still 0 live traffic, Rust analytics only.

## Decisions locked (all A)

D1 lease **120s**, extended per part · D2 **message row = outbox**
(no new table) · D3 parts **unify on Go shape** `{index, externalId}`
at Go canary · D4 stuck-QUEUED **sweep after 5m** re-enqueue + alert ·
D5 **no visible SENDING** (staff see QUEUED) · D6 **Node claim first**
· D7 ingest conversion later, own whole-tx closure · D8 **BullMQ**
owns retry timing (Node `nextAttemptAt` unset).

## Claim contract (identical Node/Go)

- One withTenant tx (`02-…`): `SELECT … FOR UPDATE` message row,
  explicit `tenant_id=$1`, QUEUED + OUTBOUND check, live-lease check,
  stamp merge into `metadata.send`, **commit before any external
  call** (window/token/provider work after claim).
- Outcomes: `claimed | already_claimed | not_queued | not_found`.
  Cross-tenant id = `not_found` (no existence leak). Loser must not
  call a provider.
- Stamp `metadata.send` v1: `idempotencyKey=inbox-send-<messageId>`,
  `actor`, `approvalState`, `claimOwner` (`node:<uuid>` / Go owner),
  `claimUntil` (now+120s), `parts`, terminal `outcome`/`reason`,
  `updatedAt`. Merge preserves other metadata keys and existing
  parts/actor/approvalState; no body/token/PII in stamp; claim repo
  selects no credential columns (Node) — Go connection load stays
  inside its claim tx as today, secret handling unchanged.
- Owner fencing on **every** ledger write (part progress, complete,
  fail, release): `status='QUEUED' AND metadata->'send'->>'claimOwner'
  = owner`. Lease-expired/reclaimed owner stops sending further parts
  and cannot flip status or clear the new claim.
- Terminal: QUEUED→SENT / QUEUED→FAILED, attempts counting unchanged
  (success +1, provider error +1, pre-provider terminal +0, website
  +1). Retryable failure releases immediately (attempts+1, lastError,
  claim cleared, still QUEUED) for BullMQ backoff. Exhausted-retry
  `markFailed` (no owner) flips only QUEUED with **no live claim**,
  tenant-scoped. Packet50-D: claim also refuses
  `attempts >= 5` (`exhausted`/`ClaimExhausted`, conditional
  UPDATE carries the predicate) — sweep exhausted alert-only
  now binds stray jobs too, no second provider budget;
  attempts=4 (the 5th send) still claims.
- Honest bound: no provider idempotency key exists → at most one
  owner sends at a time, at-least-once delivery, at most the single
  in-flight part can duplicate. Crash → lease expiry → reclaim resumes
  after persisted parts.
- Lease/stamp clock is the **DB clock** on both engines (Node
  p37-A + p38-D terminal stamps; Go p38-D: `now()` in the claim
  tx, caller app-clock deadline contributes duration only).
  App/DB skew never reclaims a live lease or stamps a
  born-expired one.
- Every ledger write is owner-fenced **in SQL** on both engines
  (Go p38-D: conditional claim stamp + fenced column/stamp
  writes, not row-lock-reliant alone; 0 rows = claim lost,
  tx rolls back).
- Part progress stamps `externalMessageId` on the row on both
  engines (Go p38-D; echo dedupe / quote target parity).
- Parts decode is shape-tolerant both ways (p38-D): legacy
  Node string keys decode in Go as key-only entries (Index=-1,
  preserved verbatim on rewrite, never counted by `PartsDone`
  — unknown Go-plan position, bounded duplicate), and Node's
  part `key` survives a Go claim/progress rewrite.

## Outbox creation leg (Node, p38-D)

- `postMessage` flag-ON: message INSERT + OUTBOUND conversation
  preview/first-response (`COALESCE`, never overwrite) /
  auto-assign (`COALESCE`, never reassign) UPDATE in **one**
  withTenant tx; enqueue (BullMQ jobId / Go dedupe key, single
  target) after commit; D4 sweep heals a lost enqueue.
  Cross-tenant/vanished conversation rolls the create back
  (Prisma leg leaves an orphan + throws — pinned divergence).
- `findByClientMessageId` heal lookup rides the closure
  (oldest match deterministic; no unique index exists, so
  concurrent duplicate creates still both land — pinned, not
  silently "fixed" without DDL).
- Send-ack/realtime sender names ride the closure when
  `inbox.reads` is OFF (same staff/customer/fallback semantics).
- Still Prisma pinned, deliberately: connection/token read and
  TikTok `freshToken` write (secret columns), provider calls,
  visitor inbound create (ingest-side, D7), catalog/collect
  order writes (other domains). Claim tx commits before all
  external work; no pool held across a provider call.

## Parity gaps: closed p37/p38-D vs still gated

Closed (code + golden/unit, flag OFF):
1. **Parts shape (D3)**: Node flag-ON writes Go records in Go
   plan order (p37-B); Go decodes legacy string keys + preserves
   Node `key` (p38-D). Non-prefix delivered set handed to Go can
   still duplicate the non-leading part (`PartsDone` = leading
   prefix) — drain legacy QUEUED on Node first (D6 order).
   Text-split (UTF-16 vs rune), TikTok catalog-as-text and
   quick-reply shaping can shift part counts: canary content
   shapes must be recipient-proven per shape.
2. **Sweep (D4)**: built p37-B — 5m stuck-QUEUED, per-tenant
   registry enumeration (no SECURITY DEFINER), single target,
   retained-BullMQ-job handling, exhausted alert-only.
   Packet42-D: Go store legs added (`send_sweep.go`
   StuckQueued/StuckExhaustedCount/MarkSendFailed =
   Node failSend owner=null, Postgres + Memory, same SQL /
   NOT LIVE_CLAIM / 300s / attempts<5, stamp-merge preserves
   parts+unknown) so the standalone Go service owns recovery
   without Node; enqueue/alert caller still Node-only, dark.
   Golden: 16 parallel claims on sweep row → 1, 16 parallel
   markFailed → 1, live-claim fence, expired-lease re-entry.
   Packet43-D: Go sweep CALLER built (`sender.Sweeper`,
   60s tick, batch 100, exhausted alert-only, per-row error
   isolation, overlap skip) + sweep-only force re-enqueue
   (`sendqueue.ForceEnqueue`, Node `GO_SEND_REENQUEUE_LUA`
   verbatim — plain dedupe cannot heal a lost job), wired
   dark inside `INBOX_SENDER_ENABLED` for explicit
   `INBOX_GO_SEND_TENANT_IDS` tenants only (compose go-api
   companion added, default empty). `*` sweep still gated:
   Go has no tenant registry sync to enumerate ACTIVE
   tenants — logged loudly at boot, sends unaffected;
   Node sweep remains the live recovery until canary.
   Golden: dedupe-marker trap healed by force, exhausted
   never enqueued, 16 parallel claims on swept row → 1.
3. **Concurrency golden**: Node 16-claim/8-complete on a
   p38-D-created QUEUED row + p37-A/B suites; Go store tests
   exist. **Mixed Node+Go workers on one row still unproven**
   (needs both engines against one DB — canary gate).
4. **DB-clock lease + SQL owner fencing + externalId progress**:
   both engines (p38-D).

Still gated before any flip:
5. **Recipient-side proof**: staging canary one tenant cohort,
   message actually received/playable by recipient (Boss rule)
   for text, image, voice, quote-reply separately; sender SENT
   alone proves nothing. Outbound voice + IG quote-reply stay
   unproven until then.
6. DEC-27 soak + flag companions (env/compose/portainer, default
   OFF) in the same change as any flip; rollback = flag OFF
   (stamps remain, Prisma ignores, Go respects, claims expire
   by lease). Template sends: Node-only (Go fails clear).
   Human-agent window tag: Node-only. Go `nextAttemptAt` vs
   Node BullMQ backoff (D8) is an intentional divergence.
