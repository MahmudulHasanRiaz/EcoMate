# 04 — Inbox claim Go-parity spec (D1–D8 all A, DECISIONS #37)

Design source: `INBOX-CLAIM-OUTBOX-DESIGN.md` (Packet 28) +
`INBOX-D-DECISIONS-BOSS.md`. Implementations at p36, both dark:
Node `inbox-claim-outbox-drizzle.repository.ts` (closure
`inbox.claim-outbox`, flag OFF fail-to-Prisma) and Go
`apps/inbox-intake/internal/store/send_postgres.go` (sender OFF).
**No flip in this packet.** Rollout order D6=A: Node claim ON first
(closes live double-send), Go canary after; never both senders for
one tenant until canary gate, even though the stamp fences overlap.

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
  tenant-scoped.
- Honest bound: no provider idempotency key exists → at most one
  owner sends at a time, at-least-once delivery, at most the single
  in-flight part can duplicate. Crash → lease expiry → reclaim resumes
  after persisted parts.

## Parity gaps to close before Go canary (prep list)

1. **Parts shape (D3)**: Node persists string keys, Go
   `{index, externalId}` records — cross-engine resume impossible
   today. Unify on Go records at canary; in-flight QUEUED rows with
   Node parts resume on Node or restart parts (duplicate bound above).
   Golden must cover Node-claim→Go-resume and Go-claim→Node-resume.
2. **Sweep (D4)**: build 5m stuck-QUEUED re-enqueue + alert; needs
   cross-tenant enumeration under FORCE RLS (per-tenant sweep from
   registry or SECURITY DEFINER — schema decision, not assumed here),
   same jobId/dedupe key, single configured target per tenant
   (BullMQ **or** Go list, never both).
3. **Concurrency golden**: N workers claim one row → exactly 1 win
   (Go test exists; Node packet28/29 golden exists) + mixed Node/Go
   workers on one row → exactly 1 win, fencing on stale owner.
4. **Recipient-side proof**: staging canary one tenant cohort, message
   actually received/playable by recipient (Boss rule) for text,
   image, voice, quote-reply separately; sender SENT alone proves
   nothing. Outbound voice + IG quote-reply stay unproven until then.
5. DEC-27 soak + flag companions (env/compose/portainer, default OFF)
   in the same change as any flip; rollback = flag OFF (stamps remain,
   Prisma ignores, Go respects, claims expire by lease).
