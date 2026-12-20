import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import type { InboxSendPartRecord } from './inbox-send-parts';
import {
  mapConversationRow,
  mapMessageRow,
  type InboxConversationRow,
  type InboxMessageRow,
} from './inbox-drizzle.repository';

/**
 * Packet28-D — inbox claim/outbox owning closure
 * ('inbox.claim-outbox', flag OFF, fail-to-Prisma).
 * Design: prisma-migration/INBOX-CLAIM-OUTBOX-DESIGN.md.
 *
 * The QUEUED InboxMessage row is the outbox record (no new
 * table, no DDL). Node attemptSend today reads QUEUED then
 * sends with no claim, so duplicate workers can double-send.
 * Flag-ON, the claim/ledger legs convert whole:
 * - claimSend: one withTenant tx, SELECT ... FOR UPDATE,
 *   QUEUED+OUTBOUND check, live-lease check, Go-compatible
 *   metadata.send stamp (claimOwner/claimUntil, 120s lease,
 *   actor/approvalState/idempotencyKey; existing parts
 *   preserved as-is). Commits BEFORE any external call.
 * - recordPartProgress / completeSend / failSend /
 *   releaseForRetry: single owner-fenced statements
 *   (status='QUEUED' AND metadata.send.claimOwner = owner),
 *   jsonb merge instead of stale whole-metadata overwrite.
 * - failSend(owner=null) is the markFailed leg: tenant-scoped
 *   (Prisma leg has no tenant predicate) and refuses to flip
 *   a row under a live claim (stale exhausted job vs new
 *   owner). Pinned divergences, golden-asserted.
 *
 * Exactly-once bound (no provider idempotency key exists):
 * at most one claim owner sends at a time; delivery is
 * at-least-once; at most the in-flight part can duplicate.
 * Lease expiry + fencing make a crashed/slow owner safe.
 *
 * NOT here (stay Prisma even flag-ON): connection/token read
 * (secret columns are never selected here), provider calls,
 * enqueue, postMessage create, ingest tx, echo-claim, webhook
 * status updates. Every converted leg is autocommit today; no
 * caller tx is split and no external call enters a tx.
 *
 * Packet37-A (Boss D1-D8 all A): D1 lease 120s extended per
 * part on the DB clock; D2 row-as-outbox kept; D3 parts unify
 * on the Go record shape {index, externalId} (+ Node `key`,
 * ignored by Go JSON) — Node resume is key-exact, legacy
 * string keys still parse, foreign index-only (Go) records
 * are NOT skipped by Node (Node/Go part ordering differs for
 * catalog combos; skipping could lose a part, re-sending is
 * the bounded duplicate). Cross-engine index resume stays a
 * Go-canary gate until ordering parity is proven. D5 no
 * SENDING status; D6 Node claim first; D7 ingest later;
 * D8 BullMQ retry timing. Claim UPDATE is conditional
 * (QUEUED+OUTBOUND+no live foreign lease) under the row lock.
 *
 * Packet29-D safe expansion (Boss inbox D1-D8 still pending;
 * none of these legs depends on them, no send behaviour
 * change, no claim-shape fork, no DDL): the two
 * messaging-window reads, the quoted-message lookup in
 * buildSendParts, and the quoteDelivered=false mark. The
 * last one matters flag-ON: the Prisma leg overwrites whole
 * metadata from the pre-claim snapshot, which would wipe the
 * claim stamp mid-send and fence the owner out of its own
 * ledger writes; the SQL leg jsonb-merges one key and
 * preserves metadata.send verbatim. Golden:
 * __tests__/packet29d-inbox-claim-outbox.golden.spec.ts.
 *
 * Packet37-B (Boss inbox D all A): D3 parts unify — flag-ON
 * progress writes Go records {index, externalId} (see
 * inbox-send-parts.ts; legacy string keys normalize on the
 * first plan-reaching attempt, complete/fail/release carry
 * the normalized records when the caller has a plan); D4
 * stuck-QUEUED sweep legs (stuckQueued/stuckExhaustedCount,
 * 5m, no live claim — relay + alert in
 * inbox-stuck-send-sweep.service.ts); D5 no SENDING status
 * (QUEUED + claim stamp, unchanged); D8 BullMQ owns retry
 * timing (no nextAttemptAt stamp, unchanged).
 *
 * Packet38-D remaining send-claim legs (D1-D8 all A, same
 * closure, no registry/env change): postMessage outbox
 * creation (message INSERT + OUTBOUND conversation preview/
 * first-response/assign UPDATE in ONE tx — today two
 * autocommit Prisma writes with enqueue between them; flag-ON
 * enqueue runs after commit, D4 sweep heals an enqueue
 * failure), findByClientMessageId heal lookup (oldest match,
 * deterministic), attachSenderNames for the send ack/realtime
 * payload when 'inbox.reads' is OFF, and DB-clock stamp
 * updatedAt on complete/fail/release (claim/record already
 * DB-clock). Secret connection/token + freshToken and
 * provider calls stay Prisma pinned; visitor inbound create
 * stays ingest-side (D7), not a send-claim leg.
 *
 * Packet46-D sweep eligibility parity (Node + standalone
 * Go identical SQL, flag OFF): stuckQueued excludes (a)
 * held-approval rows (pending/rejected stamp) — Packet44/45-D
 * held them in the caller, but they consumed the bounded
 * 100-row batch oldest-first, so >=100 held AI drafts
 * starved every recoverable row behind them forever; they
 * are now counted by stuckHeldApprovalCount (alert-only,
 * exhausted pattern) and never occupy the relay batch — and
 * (b) rows deferred by a future metadata.send.nextAttemptAt
 * (Go release-for-retry backoff stamp, D8): the sweep force
 * re-enqueue bypassed that backoff and burned provider
 * attempts early. A malformed nextAttemptAt is not a
 * deferral (pg_input_is_valid guard, PG16+) — the row stays
 * sweepable instead of poisoning the whole tenant query
 * with a cast error. Summary semantics preserved: stuck
 * still counts held rows (caller adds the count leg).
 *
 * Packet47-D malformed-stamp-time parity (Node + standalone
 * Go, flag OFF): a claimUntil that is not a parseable
 * timestamp (garbage/empty/non-string stamp corruption) is
 * NOT a live lease — claimSend's JS check already treated it
 * so, but LIVE_CLAIM cast it to timestamptz and threw,
 * poisoning the claim conditional, every sweep leg for the
 * tenant, and failSend(owner=null). LIVE_CLAIM now carries
 * the same pg_input_is_valid guard as NOT_DEFERRED, so the
 * row is reclaimable/sweepable and the next claim stamp
 * heals it. Go additionally tolerates malformed
 * claimUntil/nextAttemptAt/updatedAt at stamp decode (its
 * strict time.Time JSON wedged the claim forever on a row
 * Packet46-D had just made sweepable).
 *
 * Packet48-D malformed-stamp-SHAPE parity (Node + standalone
 * Go, flag OFF): the same poison one layer up. A non-object
 * metadata.send ("garbage"/123/[]), non-object actor,
 * non-array/garbage-entry parts, or non-string
 * v/idempotencyKey/claimOwner/approvalState/outcome/reason
 * wedged Go stamp decode forever (claim error, attempts
 * never move, sweep re-enqueues into the same error), while
 * Node healed it in claimSend — except claimOwner=123 read
 * as a LIVE lease in SQL (->> '123', JS check said not
 * live: claim fenced until expiry) and approvalState={}
 * read as eligible in the sweep (->> NULL), bypassing the
 * held-approval seam. Canonical both engines: malformed
 * field = absent, EXCEPT present-but-malformed
 * approvalState = held (never forge approval;
 * Packet49-D: held at claim, so no rewrite happens). SQL type guards
 * (jsonb_typeof='string') on claimOwner/approvalState/
 * nextAttemptAt + actor projections; claim stamp rewrite
 * sanitizes actor/approval/parts; metadata/send merge
 * bases require jsonb objects (array metadata || stamp
 * otherwise buries the stamp inside an array). Go decode
 * drops/sanitizes identically instead of erroring.
 *
 * Packet49-D stamp-approval claim gate (Node + standalone
 * Go, flag OFF): the sweep held pending/rejected stamps
 * (Packet44-46-D) but the CLAIM did not — a stray/duplicate
 * BullMQ job claimed and sent a held AI draft on Node
 * (attemptSend has no approval gate), and a Go job stamped
 * approved overwrote the held stamp and sent. The row stamp
 * is the approval authority (D2 row-as-outbox): claimSend
 * refuses a present-but-not-approved stamp (pending/
 * rejected/any other value, malformed included — Packet48-D
 * held shape) with outcome 'held_approval', no stamp write,
 * no attempt burn; the APPROVAL_ELIGIBLE predicate rides
 * the conditional claim UPDATE too. Absent/null/''/
 * 'approved' claim as before. Only a human approval that
 * flips the stamp to 'approved' (then re-enqueues) may
 * release the row — a job alone never forges approval.
 *
 * Packet50-D exhausted-budget claim gate (Node + standalone
 * Go, flag OFF): the sweep treats attempts >= 5 QUEUED as
 * exhausted alert-only (never a second provider budget),
 * but the CLAIM did not — a stray/duplicate job (fresh
 * BullMQ attemptsMade, Go job attempt reset) claimed the
 * row and burned a 6th+ provider attempt. claimSend now
 * refuses attempts >= INBOX_SEND_MAX_ATTEMPTS with outcome
 * 'exhausted', no stamp write, no attempt burn; the
 * attempts predicate rides the conditional claim UPDATE
 * too. Boundary attempts=4 is the last claimable attempt
 * (attempts increments on release/complete/fail, so the
 * 5th send runs at attempts=4). The row stays QUEUED for
 * the sweep's exhausted alert / markFailed leg.
 *
 * Packet51-D deferred-backoff claim gate (Node + standalone
 * Go, flag OFF): the sweep excludes rows deferred by a
 * future metadata.send.nextAttemptAt (Packet46-D, Go
 * release-for-retry backoff stamp, D8), but the CLAIM did
 * not — a stray/duplicate/early job (duplicate BullMQ copy,
 * Go redelivery, sweep race) claimed the row before its
 * backoff expired, deleted the stamp, and burned a provider
 * attempt early, defeating the retry timing the stamp
 * exists to enforce. claimSend now refuses a future
 * nextAttemptAt (DB clock) with outcome 'deferred', no
 * stamp write, no attempt burn; NOT_DEFERRED rides the
 * conditional claim UPDATE too. Malformed/non-string
 * nextAttemptAt is not a deferral (Packet46-48-D parity:
 * JS Date.parse + jsonb_typeof guard agree). The delayed
 * retry job that stamped it, or the D4 sweep after expiry,
 * is the recovery path — the early job simply completes.
 * Node's own release never stamps nextAttemptAt (BullMQ
 * owns its timing), so Node-only rows are unaffected.
 *
 * Packet52-D ownerless-markFailed gate (Node + standalone
 * Go, flag OFF): claim/sweep now refuse held-approval and
 * backoff-deferred rows (Packet46/49/51-D), but the
 * ownerless terminal flip did not — a stale BullMQ job
 * whose own budget ran out (processor markFailed) flipped
 * a QUEUED row FAILED even after it was re-held for human
 * approval or released by Go with a future nextAttemptAt
 * and a delayed retry already scheduled, killing the
 * approval/retry path the gates exist to protect (live
 * claim was the only fence). failSend(owner=null) now
 * also requires OUTBOUND + APPROVAL_ELIGIBLE +
 * NOT_DEFERRED, the identical predicates; exhausted rows
 * still flip (that is this leg's purpose — attempts is
 * deliberately not gated: a job budget can run out on
 * pre-claim errors at attempts < 5). Malformed approval
 * is held, malformed nextAttemptAt is not a deferral
 * (Packet48-D). Owner-fenced failSend is unchanged: the
 * claiming worker already passed every gate.
 *
 * Packet53-D same-owner live-lease claim fence (Node +
 * standalone Go, flag OFF): the live-lease check exempted
 * the SAME owner, so 16 parallel claims under one owner
 * string all won (serialized by the row lock, each
 * re-stamping). Node mints a per-attempt owner
 * (node:<uuid>) so its duplicates always read as foreign,
 * but the Go worker's owner is process-wide — a duplicate
 * job copy on the same Go process (sweep force re-enqueue
 * racing the original, queue redelivery) re-claimed its
 * own live lease and both copies sent to the provider,
 * breaking the at-most-one-sender bound. A live lease now
 * refuses every claim, same owner included, with outcome
 * 'already_claimed', no stamp write (lease untouched, not
 * extended), no attempt burn; NOT LIVE_CLAIM rides the
 * conditional claim UPDATE with no owner exemption. No
 * caller re-claims to renew — lease extension is
 * recordPartProgress (D1); expiry/release reclaim as
 * before. Malformed claimUntil is still not a live lease
 * (Packet47/48-D), so a corrupt stamp stays reclaimable.
 *
 * Packet54-D non-live claim stamp fence (Node +
 * standalone Go, flag OFF): LIVE_CLAIM only recognizes a
 * non-empty string claimOwner with a future claimUntil,
 * but claimSend stamped whatever it was handed — an
 * empty/non-string owner or a non-positive/non-finite
 * leaseSeconds won a claim its own fence could not see,
 * so every parallel copy also won (serialized by the row
 * lock, each re-stamping a dead lease) and all sent to
 * the provider. The empty owner also matched the ledger
 * OWNER_FENCE against a seeded/corrupt claimOwner=''
 * stamp, letting a caller that never claimed complete/
 * fail/release the row. Canonical both engines: a claim
 * must stamp a lease LIVE_CLAIM recognizes — empty/
 * non-string owner is a caller bug and throws (no stamp,
 * no attempt burn; Node mints node:<uuid>, Go defaults
 * a process owner, so no live caller passes one), a
 * non-positive/non-finite lease falls back to the D1
 * 120s default (Go ClaimLease withDefaults parity; the
 * caller never reads the exact lease back, so clamping
 * cannot fence it out), recordPartProgress lease
 * extension clamps identically, and the ledger fence
 * requires a non-empty stored owner. A seeded
 * claimOwner='' stamp stays claimable/sweepable exactly
 * as before — it is still not a live lease.
 *
 * Packet55-D lease-duration bound fence (Node + standalone
 * Go, flag OFF): Packet54-D clamped a non-positive lease,
 * but a tiny positive lease (1ms) still stamped a fence
 * that expired before the winner reached the provider —
 * the next parallel copy reclaimed and both sent — and a
 * huge lease (misconfigured ClaimLease/leaseSeconds)
 * wedged a crashed owner's row beyond every recovery leg:
 * claim/sweep/markFailed all refuse a live lease and the
 * sweep counts exclude it too, so the row sat QUEUED
 * silently forever. D1 fixed the lease at 120s extended
 * per part and no caller reads the exact lease back, so
 * the stamped duration is now exactly the D1 lease
 * whatever duration the caller hands in (claim +
 * part-progress extension, both engines).
 *
 * Packet57-D far-future stamp-time horizon fence (Node +
 * standalone Go, flag OFF): Packet55-D bounded the lease
 * DURATION at write, but a stamp already on the row with
 * claimUntil far in the future (corrupt, pre-55
 * misconfigured ClaimLease, manual edit) still read as a
 * live lease forever — claim refused already_claimed, the
 * sweep and both counts excluded it, markFailed refused:
 * silent QUEUED forever, the exact wedge Packet55-D
 * closed at write. Same for a far-future nextAttemptAt:
 * deferred forever, counted nowhere. No legitimate stamp
 * can be that far out — D1 lease remaining is at most
 * 120s, D8 backoff at most 40s (5s exponential, attempts
 * 5, BullMQ and Go defaults alike) — so a stamp time more
 * than the 300s horizon (D4 stuck age; absorbs app/DB
 * clock skew on the Go app-clock backoff stamp and legacy
 * app-clock leases) in the future is malformed in effect
 * (Packet47-D precedent): not a live lease, not a
 * deferral. The row is reclaimable/sweepable/markFailed-
 * able and the next claim stamp heals it; an in-horizon
 * stamp behaves exactly as before.
 *
 * Packet58-D negative-attempts budget fence (Node +
 * standalone Go, flag OFF): Packet50-D gated attempts
 * >= 5, but a malformed negative attempts (corrupt/
 * manual edit; column has no CHECK) read as budget
 * remaining — claim won, release incremented toward
 * zero, so attempts=-100 granted ~105 provider sends,
 * and the sweep relayed it as recoverable. The spent
 * count is unknowable, so outside [0,5) is exhausted in
 * effect (Packet47/57-D malformed precedent): claim
 * refuses 'exhausted' (JS + conditional UPDATE), sweep
 * excludes it, exhausted count includes it (held
 * negative counts exhausted only, exhausted-held
 * precedent), ownerless markFailed still flips it
 * terminal. In-range attempts behave exactly as before.
 *
 *
 * Packet59-D malformed-createdAt sweep fence (Node +
 * standalone Go, flag OFF): the D4 sweep keyed only on
 * createdAt < now-300s and cast extract(epoch ...)::int.
 * An ancient createdAt (corrupt/import/manual edit, e.g.
 * 1900) overflowed that cast and poisoned stuckQueued
 * for the whole tenant every tick (Packet47-D cast-
 * poison class) — no recoverable row relayed. A far-
 * future createdAt (app-clock skew/manual edit) never
 * aged past the stuck threshold and was counted
 * nowhere — silent QUEUED forever if its enqueue was
 * lost (Packet57-D horizon class). Canonical: createdAt
 * beyond the 300s horizon in the future is malformed in
 * effect and stuck-eligible (relay batch first, never
 * starved behind it), ageSeconds saturates to
 * [0, 2^31-1], and the exhausted/held counts use the
 * identical predicate. In-horizon future (clock skew)
 * and normal rows behave exactly as before; claim and
 * ownerless markFailed are unchanged (neither keys on
 * createdAt).
 *
 * Packet60-D soft-deleted QUEUED fence (Node +
 * standalone Go, flag OFF): claim/sweep/markFailed
 * keyed only on status/direction/attempts/stamp, never
 * deletedAt — but a QUEUED outbound row can be soft-
 * deleted before it sends: part progress stamps
 * externalMessageId while still QUEUED, and the
 * provider edit/revoke webhook (ingestMessageEdit, no
 * status filter) then sets deletedAt + clears body on
 * that row; staff/visitor website delete likewise has
 * no status guard. The retry job / D4 sweep then
 * claimed and re-sent a revoked message (cleared body,
 * remaining attachment/catalog parts), and deleted
 * rows occupied the bounded relay batch and the
 * exhausted/held alert counts. Every other surface
 * refuses deleted rows (quote/react/edit). Canonical
 * both engines: deletedAt non-null is terminal intent
 * — claim refuses 'not_queued' (no stamp, no attempt
 * burn; conditional UPDATE carries deletedAt IS NULL),
 * the sweep relay and both counts exclude it, and
 * ownerless markFailed flips it FAILED even when held
 * for approval or backoff-deferred (no approval/retry
 * path remains to protect), still refused under a
 * live claim. Owner-fenced ledger writes are
 * unchanged: an owner mid-send when the revoke lands
 * may already have delivered parts, so its complete/
 * fail/release stays truthful; a released deleted row
 * is then claim-refused and markFailed-cleaned.
 * deletedAt-null rows behave exactly as before.
 *
 * Packet61-D malformed-channel conversation fence (Node +
 * standalone Go, flag OFF): claim/sweep/markFailed keyed
 * only on the message row, never the conversation's
 * channel shape — but InboxConversation.channel is TEXT
 * with no CHECK (DTO/ingest write the five canonical
 * values; corrupt/import/manual edit can leave '',
 * lowercase 'whatsapp', or garbage). Node attemptSend
 * then skipped the plan-feature gate (unknown channel
 * is not in INBOX_CHANNELS) and buildSendParts fell
 * through to the TikTok text send with whatever
 * connection the row pointed at — a cross-channel
 * mis-send; Go planned its default branch and failed
 * 'unsupported channel' only after claiming. The sweep
 * relayed such rows every tick (bounded-batch
 * starvation) and both alert counts included them.
 * Canonical both engines: the conversation must exist
 * in the message's tenant with a canonical channel
 * (MESSENGER/INSTAGRAM/WHATSAPP/TIKTOK/WEBSITE, the
 * INBOX_CHANNELS / Go domain set) — the same EXISTS
 * predicate also fences a cross-tenant conversationId
 * (FK is id-only) or an orphan. Claim refuses
 * 'not_queued' (no stamp, no attempt burn; conditional
 * UPDATE carries the predicate), sweep relay + both
 * counts exclude it, ownerless markFailed flips it
 * FAILED even when held/deferred (no approval/retry
 * path can fix the channel shape), still refused under
 * a live claim. Owner-fenced ledger unchanged (parts
 * may already be delivered). Canonical-channel rows
 * behave exactly as before.
 *
 * Packet62-D empty-thread conversation fence (Node +
 * standalone Go, flag OFF): Packet61-D fenced the
 * conversation channel shape, but claim/sweep/
 * markFailed still never checked the recipient —
 * InboxConversation.externalThreadId is TEXT NOT NULL
 * with no CHECK (ingest writes the provider sender id /
 * website visitorId; corrupt/import/manual edit can
 * leave '' or whitespace-only). Node attemptSend then
 * sent to recipient '' (provider error, attempts burned
 * to FAILED) or, WEBSITE, completeSend marked it SENT
 * and published to no visitor — silently delivered to
 * nobody; Go sent RecipientID '' the same way. The
 * sweep relayed such rows every tick (bounded-batch
 * starvation) and both alert counts included them.
 * Canonical both engines: the conversation's
 * externalThreadId must carry a non-whitespace
 * character (POSIX [:space:] set, identical JS/Go/SQL)
 * — the VALID_SEND_CONVERSATION predicate carries it
 * beside the Packet61-D channel check. Claim refuses
 * 'not_queued' (no stamp, no attempt burn; conditional
 * UPDATE carries the predicate), sweep relay + both
 * counts exclude it, ownerless markFailed flips it
 * FAILED even when held/deferred (no approval/retry
 * path can invent a recipient), still refused under a
 * live claim. Owner-fenced ledger unchanged (parts may
 * already be delivered). Non-empty-thread rows behave
 * exactly as before.
 *
 * Packet63-D whitespace-thread conversation fence (Node +
 * standalone Go, flag OFF): Packet62-D required a
 * non-whitespace character in externalThreadId, but a
 * padded/internal-whitespace id (' thread-1 ',
 * 'thread 1', corrupt/import/manual edit) still claimed
 * — no canonical recipient contains whitespace (provider
 * PSID/IGSID/WhatsApp/TikTok ids, website visitorId
 * uuid), so the provider rejected the padded recipient
 * (attempts burned to FAILED) and WEBSITE published to a
 * visitor id that matches nobody, silently SENT. The
 * sweep relayed such rows every tick (bounded-batch
 * starvation) and both alert counts included them.
 * Canonical both engines: externalThreadId is non-empty
 * with NO POSIX [:space:] character anywhere — the
 * VALID_SEND_CONVERSATION predicate tightens to
 * ^[^[:space:]]+$ beside the Packet61-D channel check.
 * Claim refuses 'not_queued' (no stamp, no attempt burn;
 * conditional UPDATE carries the predicate), sweep relay
 * + both counts exclude it, ownerless markFailed flips
 * it FAILED even when held/deferred (no approval/retry
 * path can repair the recipient), still refused under a
 * live claim. Owner-fenced ledger unchanged (parts may
 * already be delivered). Whitespace-free thread rows
 * behave exactly as before.
 *
 * Packet64-D no-deliverable-content fence (Node +
 * standalone Go, flag OFF): Packet61-63-D fenced the
 * conversation shape, but claim/sweep/markFailed
 * never checked the message content — body is TEXT
 * NOT NULL with no CHECK, so a QUEUED outbound row
 * with an empty/whitespace-only body and no
 * attachment/catalog/template/quick-replies
 * (corrupt/import/manual edit, or media expiry
 * nulling the attachment of a body-less row) claimed
 * normally: Node buildSendParts produced zero parts
 * and failed 'Message has no deliverable content'
 * only after claiming, Go Plan errored the same way,
 * WEBSITE marked the empty row SENT to the visitor,
 * and the sweep relayed such rows every tick
 * (bounded-batch starvation) with both alert counts
 * including them. Canonical both engines: a QUEUED
 * row is sendable only with deliverable content —
 * a non-whitespace body character, an attachment
 * (kind/type/url/link/latitude/contact(s)), catalog
 * products, a template name, or a usable quick
 * reply (the exact buildSendParts/Plan part sources;
 * DELIVERABLE_SEND_CONTENT, identical JS/Go/SQL).
 * Claim refuses 'not_queued' (no stamp, no attempt
 * burn; conditional UPDATE carries the predicate),
 * sweep relay + both counts exclude it, ownerless
 * markFailed flips it FAILED even when
 * held/deferred, still refused under a live claim.
 * Owner-fenced ledger unchanged (parts may already
 * be delivered). Content-bearing rows behave exactly
 * as before.
 *
 * Packet65-D malformed-connectionId conversation fence
 * (Node + standalone Go, flag OFF): Packet61-64-D fenced
 * channel/thread/content, but claim/sweep/markFailed
 * never checked the connection reference —
 * InboxConversation.connectionId is TEXT NOT NULL with
 * no CHECK (the FK is id-only, so a corrupt/imported
 * connection row with an empty/whitespace/padded id, or
 * a manual edit of both rows, leaves '' / ' conn-1 ' /
 * 'conn 1'). No canonical connection id (uuid) contains
 * whitespace. Claim won, then Node attemptSend looked
 * the connection up by the padded id, missed (or read a
 * corrupt row), and markFailed 'Channel is not
 * connected' only after claiming; Go loaded Connection
 * nil the same way. The sweep relayed such rows every
 * tick (bounded-batch starvation) and both alert counts
 * included them. Canonical both engines: connectionId
 * is non-empty with NO POSIX [:space:] character
 * anywhere — VALID_SEND_CONVERSATION carries it beside
 * the Packet61-D channel and Packet63-D thread checks.
 * Claim refuses 'not_queued' (no stamp, no attempt
 * burn; conditional UPDATE carries the predicate),
 * sweep relay + both counts exclude it, ownerless
 * markFailed flips it FAILED even when held/deferred
 * (no approval/retry path can repair the reference),
 * still refused under a live claim. Owner-fenced ledger
 * unchanged (parts may already be delivered).
 * Whitespace-free connectionId rows behave exactly as
 * before.
 *
 * Packet66-D blank/null deliverable-content fence
 * (Node + standalone Go, flag OFF): Packet64-D counted
 * a part source by mere presence — a whitespace-only
 * attachment kind/type/url/link, template name, or
 * quick-reply string, a JSON-null latitude/contact(s)
 * key, or (SQL only) a non-string scalar such as
 * kind=123 read as '123' via ->> all counted as
 * deliverable on an empty-body QUEUED row (corrupt/
 * import/manual edit, media expiry nulling fields).
 * Claim won, then buildSendParts/Plan composed a
 * blank template/attachment/chip the provider
 * rejected (attempts burned) or WEBSITE marked SENT
 * blank, and the sweep relayed such rows every tick
 * (bounded-batch starvation) with both alert counts
 * including them; SQL also disagreed with the JS/Go
 * claim check on non-string scalars. Canonical both
 * engines: a string part source counts only with a
 * non-POSIX-whitespace character and JSON-string
 * type, a structured latitude/contact(s) source only
 * when present and non-null — DELIVERABLE_SEND_CONTENT
 * tightened identically in JS/Go/SQL. Claim refuses
 * 'not_queued' (no stamp, no attempt burn; conditional
 * UPDATE carries the predicate), sweep relay + both
 * counts exclude it, ownerless markFailed flips it
 * FAILED even when held/deferred, still refused under
 * a live claim. Owner-fenced ledger unchanged (parts
 * may already be delivered). Non-blank content rows
 * behave exactly as before.
 *
 * Packet56-D sweep-parameter bound fence (Node + standalone
 * Go, flag OFF): the sweep legs took olderThanSeconds/limit
 * verbatim here while Go stuckDefaults mapped <=0 to the
 * D4 300s/100 defaults — explicit 0 relayed every fresh
 * QUEUED row on Node (duplicate jobs for in-flight sends)
 * yet relayed none at limit 0, and a negative limit threw
 * a PG error that failed the leg every tick. Both engines
 * also honored a tiny positive threshold (premature relay
 * of in-flight rows), a huge threshold (recovery wedged,
 * counts silently 0), and a huge limit (bounded 100-row
 * batch defeated, one tick re-enqueues the whole backlog).
 * D4 fixed the stuck age at 300s and both sweep callers
 * pass exactly 300/100, so the threshold is now exactly
 * D4 whatever the caller hands in (Packet55-D lease
 * precedent) and the batch is capped at 100 with
 * <=0/non-finite falling back to 100; a smaller positive
 * limit is honored (bounded-smaller is safe).
 *
 * Tenant isolation: withTenant GUC + FORCE RLS AND explicit
 * tenant_id = $1 on every statement; cross-tenant id claims
 * as not_found. SQL-first parameterized pure SQL on tx.query;
 * TIMESTAMP(3) AT TIME ZONE 'UTC' (Prisma wall-time-as-UTC).
 * Golden: __tests__/packet28d-inbox-claim-outbox.golden.spec.ts.
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;
const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
/** Go sender parity (SENDS.md): 2m lease, extended per part. */
export const INBOX_CLAIM_LEASE_SECONDS = 120;
/** D4=A: QUEUED older than this with no live claim is stuck. */
export const INBOX_STUCK_QUEUED_SECONDS = 300;
/** Bounded relay batch per tenant per tick (Go StuckQueuedLimit). */
export const INBOX_STUCK_QUEUED_LIMIT = 100;
/**
 * D8=A: BullMQ/Go own the retry budget (5 attempts). A row
 * at/over it is exhausted-but-QUEUED: alert-only, the sweep
 * never grants a second provider budget.
 */
export const INBOX_SEND_MAX_ATTEMPTS = 5;
/**
 * Packet57-D stamp-time horizon (Go StampTimeHorizon
 * parity): a claimUntil/nextAttemptAt further than this
 * in the future cannot be a D1 lease (<=120s remaining)
 * or a D8 backoff (<=40s) — malformed in effect, not a
 * live lease / not a deferral. 300s = D4 stuck age,
 * absorbing app/DB clock skew.
 */
export const INBOX_STAMP_TIME_HORIZON_SECONDS = 300;

/**
 * Packet54-D: a non-positive/non-finite lease is a caller
 * bug that would stamp a born-expired lease LIVE_CLAIM
 * cannot see. Packet55-D: a tiny positive lease expires
 * before the provider call (parallel copy reclaims and
 * double-sends) and a huge lease wedges a crashed owner's
 * row beyond claim/sweep/markFailed recovery. D1 fixed
 * the lease at 120s, so the stamped duration is exactly
 * that whatever the caller hands in (Go parity).
 */
function effectiveLeaseSeconds(leaseSeconds: number): number {
  void leaseSeconds;
  return INBOX_CLAIM_LEASE_SECONDS;
}

/**
 * Packet56-D sweep-parameter bound (Go stuckDefaults
 * parity): D4 fixed the stuck age at 300s — a tiny/zero/
 * negative threshold relays in-flight rows as duplicate
 * jobs and a huge one wedges recovery with counts
 * silently 0, so the threshold is exactly D4 whatever
 * the caller hands in. The batch cap is 100: <=0 or
 * non-finite falls back to it (explicit 0 relayed none
 * here while Go defaulted to 100; a negative LIMIT threw
 * and failed the leg every tick), a huge limit cannot
 * defeat the bound, and a smaller positive limit is
 * honored.
 */
function effectiveStuckSeconds(olderThanSeconds: number): number {
  void olderThanSeconds;
  return INBOX_STUCK_QUEUED_SECONDS;
}

function effectiveStuckLimit(limit: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return INBOX_STUCK_QUEUED_LIMIT;
  }
  const floored = Math.floor(limit);
  if (floored < 1) return INBOX_STUCK_QUEUED_LIMIT;
  return Math.min(floored, INBOX_STUCK_QUEUED_LIMIT);
}

export interface InboxStuckQueuedRow {
  id: string;
  senderUserId: string | null;
  attempts: number;
  /**
   * Packet45-D actor/approval stamp fields (Go
   * StuckQueuedRow parity, Packet44-D): the row's existing
   * metadata.send stamp verbatim (''/null when never
   * claimed — lost enqueue at create). The sweep must
   * re-enqueue under the ORIGINAL actor/approval, never
   * forge staff/approved: a pending/rejected AI draft
   * (actor=ai, approvalState=pending) stuck >5m would
   * otherwise be swept as staff-approved and reach a
   * provider with no human approval, and a system
   * auto-reply would be misattributed to staff.
   */
  actorKind: string;
  actorUserId: string | null;
  approvalState: string;
  /** Seconds since createdAt (wall-as-UTC), for alerting. */
  ageSeconds: number;
}

const MESSAGE_COLUMNS = [
  'm.tenant_id AS "tenantId"',
  'm.id',
  'm."conversationId"',
  'm.direction',
  'm.body',
  'm."senderUserId"',
  'm."replyToMessageId"',
  'm."quotedBody"',
  'm."quotedDirection"',
  'm."quotedSenderLabel"',
  'm."externalMessageId"',
  'm.status',
  'm.attempts',
  'm."lastError"',
  'm.metadata',
  'm."mediaStatus"',
  `(m."mediaExpiredAt" AT TIME ZONE 'UTC') AS "mediaExpiredAt"`,
  `(m."editedAt" AT TIME ZONE 'UTC') AS "editedAt"`,
  `(m."deletedAt" AT TIME ZONE 'UTC') AS "deletedAt"`,
  `(m."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(m."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

const CONVERSATION_COLUMNS = [
  'c.tenant_id AS "tenantId"',
  'c.id',
  'c."connectionId"',
  'c.channel',
  'c."externalThreadId"',
  'c."customerId"',
  'c."customerName"',
  'c."customerPhone"',
  'c.status',
  'c."assignedToUserId"',
  'c."unreadCount"',
  `(c."lastMessageAt" AT TIME ZONE 'UTC') AS "lastMessageAt"`,
  'c."lastMessagePreview"',
  `(c."firstResponseAt" AT TIME ZONE 'UTC') AS "firstResponseAt"`,
  `(c."resolvedAt" AT TIME ZONE 'UTC') AS "resolvedAt"`,
  `(c."customerReadThroughAt" AT TIME ZONE 'UTC') AS "customerReadThroughAt"`,
  `(c."staffReadThroughAt" AT TIME ZONE 'UTC') AS "staffReadThroughAt"`,
  `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

export type InboxClaimOutcome =
  | 'claimed'
  /** Live lease held — same owner included (Packet53-D). */
  | 'already_claimed'
  | 'not_queued'
  | 'not_found'
  /** Packet49-D: stamp approval held; no claim, no send. */
  | 'held_approval'
  /** Packet50-D: D8 budget spent; no claim, no 2nd budget. */
  | 'exhausted'
  /** Packet51-D: backoff not expired; no claim, no early burn. */
  | 'deferred';

export interface InboxClaimResult {
  outcome: InboxClaimOutcome;
  message?: InboxMessageRow;
  conversation?: Omit<InboxConversationRow, 'tags'>;
}

/**
 * Go SendPartRecord parity (apps/inbox-intake domain/send.go):
 * {index, externalId}. Node also stamps its stable part `key`
 * (template/attachment/catalog:N/text:N); Go's JSON decoder
 * ignores the extra field, Node resume matches on key exactly.
 */
export type { InboxSendPartRecord };

/** Normalize legacy string keys / records to sorted records. */
export function normalizeInboxSendParts(
  parts: ReadonlyArray<string | InboxSendPartRecord>,
): InboxSendPartRecord[] {
  const byIndex = new Map<number, InboxSendPartRecord>();
  parts.forEach((part, position) => {
    const record: InboxSendPartRecord =
      typeof part === 'string'
        ? { index: position, externalId: '', key: part }
        : {
            index: part.index,
            externalId: part.externalId ?? '',
            ...(part.key ? { key: part.key } : {}),
          };
    if (!Number.isInteger(record.index) || record.index < 0) return;
    byIndex.set(record.index, record);
  });
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

/**
 * Delivered part keys from metadata.send.parts, both shapes:
 * legacy Node string keys and unified records carrying `key`.
 * Index-only (Go-written) records yield no key on purpose —
 * see header (ordering divergence; never skip on foreign index).
 */
export function inboxSendDoneKeys(
  metadata: Record<string, unknown>,
): Set<string> {
  const send =
    metadata.send && typeof metadata.send === 'object'
      ? (metadata.send as Record<string, unknown>)
      : {};
  const keys = new Set<string>();
  if (!Array.isArray(send.parts)) return keys;
  for (const part of send.parts as unknown[]) {
    if (typeof part === 'string') keys.add(part);
    else if (
      part &&
      typeof part === 'object' &&
      typeof (part as { key?: unknown }).key === 'string'
    ) {
      keys.add((part as { key: string }).key);
    }
  }
  return keys;
}

/** Keyed records already persisted, by index (externalId kept). */
export function inboxSendPartRecords(
  metadata: Record<string, unknown>,
): InboxSendPartRecord[] {
  const send =
    metadata.send && typeof metadata.send === 'object'
      ? (metadata.send as Record<string, unknown>)
      : {};
  if (!Array.isArray(send.parts)) return [];
  return normalizeInboxSendParts(
    (send.parts as unknown[]).filter(
      (part): part is string | InboxSendPartRecord =>
        typeof part === 'string' ||
        (!!part &&
          typeof part === 'object' &&
          typeof (part as { key?: unknown }).key === 'string'),
    ),
  );
}

type Stamp = Record<string, unknown>;

function asRecord(value: unknown): Stamp {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Stamp)
    : {};
}

/** Stamp patch merged into metadata.send; null deletes a key. */
function stampPatch(patch: Stamp): string {
  return JSON.stringify(patch);
}

/**
 * Packet48-D claim-stamp sanitization (Go stamp decode
 * verbatim): malformed known fields are absent, never
 * preserved into the healed stamp — actor must be an
 * object with a string kind (userId string/null only),
 * approvalState a string (present-but-malformed = held
 * 'pending', never forged approval), parts an array of
 * legacy string keys / {index>=0 int, externalId, key?}
 * records (garbage entries dropped, order preserved).
 * Unknown stamp keys survive (Go Extra parity).
 */
function sanitizeStampActor(
  actor: unknown,
  senderUserId: string | null,
): Stamp {
  const record = asRecord(actor);
  if (typeof record.kind === 'string' && record.kind !== '') {
    return {
      kind: record.kind,
      ...(typeof record.userId === 'string' || record.userId === null
        ? { userId: record.userId }
        : {}),
    };
  }
  return senderUserId
    ? { kind: 'staff', userId: senderUserId }
    : { kind: 'staff' };
}

function sanitizeStampApproval(approvalState: unknown): string {
  // '' is unstamped (gate-eligible); normalize to approved
  // like Go claim (caller approved overwrites empty).
  if (typeof approvalState === 'string' && approvalState !== '') {
    return approvalState;
  }
  if (
    approvalState === undefined ||
    approvalState === null ||
    approvalState === ''
  ) {
    return 'approved';
  }
  return 'pending';
}

function sanitizeStampParts(parts: unknown): unknown[] | undefined {
  if (!Array.isArray(parts)) return undefined;
  const kept: unknown[] = [];
  for (const part of parts as unknown[]) {
    if (typeof part === 'string' && part !== '') {
      kept.push(part);
    } else if (part && typeof part === 'object' && !Array.isArray(part)) {
      const record = part as Record<string, unknown>;
      if (!Number.isInteger(record.index) || (record.index as number) < 0) {
        continue;
      }
      kept.push({
        index: record.index,
        externalId:
          typeof record.externalId === 'string' ? record.externalId : '',
        ...(typeof record.key === 'string' && record.key
          ? { key: record.key }
          : {}),
      });
    }
  }
  return kept;
}

/**
 * Packet54-D: the stored owner must be non-empty — an
 * empty caller owner otherwise matches a seeded/corrupt
 * claimOwner='' stamp and finalizes a row it never
 * claimed (equality then implies the caller is non-empty).
 */
const OWNER_FENCE =
  `COALESCE(m.metadata -> 'send' ->> 'claimOwner', '') <> '' ` +
  `AND m.metadata -> 'send' ->> 'claimOwner' = $3`;
/**
 * Packet47-D: pg_input_is_valid guard — a malformed
 * claimUntil is not a live lease (claimSend JS parity),
 * never a cast error poisoning claim/sweep/fail legs.
 * Packet48-D: claimOwner must be a JSON string — 123/true
 * read as '123'/'true' via ->> and fenced the row as a
 * live lease the JS check (typeof string) said was dead.
 * Packet57-D: claimUntil beyond the stamp-time horizon
 * is not a live lease either — no D1 lease has >300s
 * remaining, and honoring it wedged the row beyond
 * claim/sweep/markFailed recovery forever.
 */
const LIVE_CLAIM = `(
  jsonb_typeof(m.metadata -> 'send' -> 'claimOwner') = 'string'
  AND COALESCE(m.metadata -> 'send' ->> 'claimOwner', '') <> ''
  AND (m.metadata -> 'send' ->> 'claimUntil') IS NOT NULL
  AND pg_input_is_valid(
    m.metadata -> 'send' ->> 'claimUntil', 'timestamptz')
  AND (m.metadata -> 'send' ->> 'claimUntil')::timestamptz > now()
  AND (m.metadata -> 'send' ->> 'claimUntil')::timestamptz
    <= now() + make_interval(
      secs => ${INBOX_STAMP_TIME_HORIZON_SECONDS})
)`;
/**
 * Packet46-D sweep eligibility (Go send_sweep.go verbatim):
 * only unstamped/approved rows may be relayed; a stamped
 * pending/rejected row is held (count leg, alert-only).
 * Packet48-D: present-but-malformed approvalState (123,
 * true, {}, []) is held too — {} / [] read as NULL via ->>
 * and bypassed the held seam as if unstamped. Absent/null
 * stays unstamped-eligible; never forge approval.
 */
const APPROVAL_ELIGIBLE = `(
  (m.metadata -> 'send' -> 'approvalState') IS NULL
  OR jsonb_typeof(m.metadata -> 'send' -> 'approvalState') = 'null'
  OR (jsonb_typeof(m.metadata -> 'send' -> 'approvalState') = 'string'
    AND COALESCE(m.metadata -> 'send' ->> 'approvalState', '')
      IN ('', 'approved'))
)`;
/**
 * Packet46-D: a future nextAttemptAt (Go backoff stamp) is
 * not stuck yet — relaying it defeats D8 retry timing.
 * pg_input_is_valid (PG16+) keeps a malformed stamp from
 * cast-poisoning the tenant sweep; malformed = sweepable.
 * Packet48-D: non-string nextAttemptAt is malformed too
 * (12345 ->> '12345' is a valid far-future timestamptz and
 * deferred the row effectively forever; Go decode drops
 * it, so the sweep must not defer on it either).
 * Packet57-D: a string nextAttemptAt beyond the
 * stamp-time horizon is the same wedge with a valid
 * shape — no D8 backoff exceeds 40s, so it is not a
 * deferral.
 */
const NOT_DEFERRED = `NOT (
  jsonb_typeof(m.metadata -> 'send' -> 'nextAttemptAt') = 'string'
  AND COALESCE(m.metadata -> 'send' ->> 'nextAttemptAt', '') <> ''
  AND pg_input_is_valid(
    m.metadata -> 'send' ->> 'nextAttemptAt', 'timestamptz')
  AND (m.metadata -> 'send' ->> 'nextAttemptAt')::timestamptz > now()
  AND (m.metadata -> 'send' ->> 'nextAttemptAt')::timestamptz
    <= now() + make_interval(
      secs => ${INBOX_STAMP_TIME_HORIZON_SECONDS})
)`;
/**
 * Packet59-D stuck-age predicate (Go stuckAgeSQL
 * verbatim): older than the D4 threshold, OR createdAt
 * beyond the same 300s horizon in the future (malformed
 * in effect — no DB-clock creation is that far ahead,
 * in-horizon skew stays in-flight). $2 is the effective
 * D4 seconds (Packet56-D: always 300).
 */
const STUCK_AGE = `(m."createdAt" < (${NOW_UTC} - make_interval(secs => $2))
  OR m."createdAt" > (${NOW_UTC} + make_interval(secs => $2)))`;
/**
 * Packet48-D merge bases: metadata/send must be JSON
 * objects — array/scalar metadata || stamp object buries
 * the stamp inside an array where no fence can read it.
 * Non-object base = empty object (malformed = absent).
 */
/**
 * Packet61-D canonical send channels (Node
 * INBOX_CHANNELS / Go domain.Channel* verbatim): exactly
 * these five, no email. A conversation channel outside
 * the set is malformed in effect — no provider dispatch
 * exists for it (Node fell through to TikTok, Go failed
 * unsupported after claiming).
 */
export const INBOX_SEND_CHANNELS = [
  'MESSENGER',
  'INSTAGRAM',
  'WHATSAPP',
  'TIKTOK',
  'WEBSITE',
] as const;
/**
 * Packet61-D valid-channel conversation predicate (Go
 * validSendConversationSQL verbatim), extended
 * Packet62-D with the recipient shape, Packet63-D to
 * whitespace-free, and Packet65-D with the connection
 * reference shape: the message's conversation exists
 * in its own tenant with a canonical channel AND an
 * externalThreadId and connectionId with no whitespace
 * anywhere (the provider recipient / website visitorId
 * and the connection uuid; no canonical id contains
 * [:space:]). NOT EXISTS = malformed channel,
 * empty/whitespace thread or connectionId, cross-tenant
 * conversationId (FK is id-only), or orphan — terminal
 * for claim/sweep, markFailed-cleanable. [:space:] is
 * the exact JS/Go whitespace set checked at claim.
 */
const VALID_SEND_CONVERSATION = `EXISTS (
  SELECT 1 FROM "InboxConversation" c
  WHERE c.tenant_id = m.tenant_id
    AND c.id = m."conversationId"
    AND c.channel IN ('MESSENGER', 'INSTAGRAM', 'WHATSAPP',
      'TIKTOK', 'WEBSITE')
    AND c."externalThreadId" ~ '^[^[:space:]]+$'
    AND c."connectionId" ~ '^[^[:space:]]+$'
)`;
/**
 * Packet64-D deliverable-content predicate (Go
 * deliverableSendContentSQL verbatim, alias m): the
 * exact part sources Node buildSendParts / Go Plan
 * compose from — non-whitespace body, attachment
 * kind/type/url/link/latitude/contact(s), catalog
 * products, template name, usable quick reply.
 * Packet66-D: string sources must be JSON strings
 * with a non-whitespace character and structured
 * latitude/contact(s) present non-null — blank/null/
 * non-string presence is not deliverable.
 * NOT deliverable = terminal for claim/sweep,
 * markFailed-cleanable.
 */
const DELIVERABLE_SEND_CONTENT = `(
  m.body ~ '[^[:space:]]'
  OR (
    COALESCE(jsonb_typeof(m.metadata -> 'attachment') = 'object', false)
    AND (
      (COALESCE(jsonb_typeof(m.metadata -> 'attachment' -> 'kind') = 'string', false)
        AND COALESCE(m.metadata -> 'attachment' ->> 'kind', '') ~ '[^[:space:]]')
      OR (COALESCE(jsonb_typeof(m.metadata -> 'attachment' -> 'type') = 'string', false)
        AND COALESCE(m.metadata -> 'attachment' ->> 'type', '') ~ '[^[:space:]]')
      OR (COALESCE(jsonb_typeof(m.metadata -> 'attachment' -> 'url') = 'string', false)
        AND COALESCE(m.metadata -> 'attachment' ->> 'url', '') ~ '[^[:space:]]')
      OR (COALESCE(jsonb_typeof(m.metadata -> 'attachment' -> 'link') = 'string', false)
        AND COALESCE(m.metadata -> 'attachment' ->> 'link', '') ~ '[^[:space:]]')
      OR COALESCE(jsonb_typeof(m.metadata -> 'attachment' -> 'latitude') <> 'null', false)
      OR COALESCE(jsonb_typeof(m.metadata -> 'attachment' -> 'contact') <> 'null', false)
      OR COALESCE(jsonb_typeof(m.metadata -> 'attachment' -> 'contacts') <> 'null', false)
    )
  )
  OR (
    COALESCE(jsonb_typeof(m.metadata -> 'catalog' -> 'products') = 'array', false)
    AND jsonb_array_length(m.metadata -> 'catalog' -> 'products') > 0
  )
  OR (COALESCE(jsonb_typeof(m.metadata -> 'template' -> 'name') = 'string', false)
    AND COALESCE(m.metadata -> 'template' ->> 'name', '') ~ '[^[:space:]]')
  OR (COALESCE(jsonb_typeof(m.metadata -> 'whatsappTemplate' -> 'name') = 'string', false)
    AND COALESCE(m.metadata -> 'whatsappTemplate' ->> 'name', '') ~ '[^[:space:]]')
  OR EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(m.metadata -> 'quickReplies') = 'array'
          THEN m.metadata -> 'quickReplies'
        WHEN jsonb_typeof(m.metadata -> 'quick_replies') = 'array'
          THEN m.metadata -> 'quick_replies'
        ELSE '[]'::jsonb
      END
    ) AS q(elem)
    WHERE (jsonb_typeof(q.elem) = 'string' AND q.elem #>> '{}' ~ '[^[:space:]]')
      OR (jsonb_typeof(q.elem) = 'object' AND COALESCE(
        q.elem ->> 'title', q.elem ->> 'label', q.elem ->> 'text', ''
      ) ~ '[^[:space:]]')
  )
)`;
const METADATA_BASE = `(CASE WHEN jsonb_typeof(m.metadata) = 'object'
  THEN m.metadata ELSE '{}'::jsonb END)`;
const SEND_BASE = `(CASE WHEN jsonb_typeof(m.metadata -> 'send') = 'object'
  THEN m.metadata -> 'send' ELSE '{}'::jsonb END)`;
const MERGE_STAMP = `metadata = jsonb_set(
  ${METADATA_BASE} ||
  jsonb_build_object('send', ${SEND_BASE} || $STAMP::jsonb),
  '{send,updatedAt}', to_jsonb(now()))`;

/**
 * Packet64-D JS form of DELIVERABLE_SEND_CONTENT,
 * tightened Packet66-D blank/null (Go
 * deliverableSendContent parity): same part sources,
 * same POSIX whitespace set for the body check.
 */
function hasDeliverableSendContent(
  body: string,
  metadata: Record<string, unknown>,
): boolean {
  if (/[^ \t\n\v\f\r]/.test(body)) return true;
  const rec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  // Packet66-D blank/null fence (Go parity): a
  // whitespace-only string source or a JSON-null
  // structured key is presence without content.
  const nonBlank = (v: unknown): boolean =>
    /[^ \t\n\v\f\r]/.test(str(v));
  const present = (v: unknown): boolean =>
    v !== undefined && v !== null;
  const attachment = rec(metadata.attachment);
  if (
    nonBlank(attachment.kind) ||
    nonBlank(attachment.type) ||
    nonBlank(attachment.url) ||
    nonBlank(attachment.link) ||
    present(attachment.latitude) ||
    present(attachment.contact) ||
    present(attachment.contacts)
  ) {
    return true;
  }
  const catalog = rec(metadata.catalog);
  if (Array.isArray(catalog.products) && catalog.products.length > 0) {
    return true;
  }
  if (nonBlank(rec(metadata.template).name)) return true;
  if (nonBlank(rec(metadata.whatsappTemplate).name)) return true;
  const quick = Array.isArray(metadata.quickReplies)
    ? metadata.quickReplies
    : Array.isArray(metadata.quick_replies)
      ? metadata.quick_replies
      : [];
  return quick.some((item) =>
    typeof item === 'string'
      ? nonBlank(item)
      : /[^ \t\n\v\f\r]/.test(
          str(rec(item).title) || str(rec(item).label) || str(rec(item).text),
        ),
  );
}

export class InboxClaimOutboxDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  /**
   * Atomic QUEUED claim. Exactly one concurrent caller wins;
   * losers resolve already_claimed/not_queued/not_found and
   * must not call a provider. Existing send stamp fields
   * (parts, actor, approvalState) are preserved (Go parity).
   */
  async claimSend(
    tenantId: string,
    messageId: string,
    owner: string,
    leaseSeconds: number = INBOX_CLAIM_LEASE_SECONDS,
  ): Promise<InboxClaimResult> {
    // Packet54-D non-live claim stamp fence (Go ClaimSend
    // parity): an empty/non-string owner stamps a lease
    // LIVE_CLAIM cannot see — every parallel copy would
    // also win and send. Caller bug, fail loud, no stamp.
    if (typeof owner !== 'string' || owner === '') {
      throw new Error('inbox claim owner must be a non-empty string');
    }
    const lease = effectiveLeaseSeconds(leaseSeconds);
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${MESSAGE_COLUMNS} FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 FOR UPDATE OF m`,
          [tenantId, messageId],
        );
        if (!rows.length) return { outcome: 'not_found' as const };
        const message = mapMessageRow(rows[0]);
        if (
          message.status !== 'QUEUED' ||
          message.direction !== 'OUTBOUND' ||
          // Packet60-D soft-deleted fence (Go ClaimSend
          // parity): a revoked/deleted QUEUED row is
          // terminal intent, never claimed or re-sent.
          message.deletedAt !== null
        ) {
          return { outcome: 'not_queued' as const };
        }
        const metadata = asRecord(message.metadata);
        const send = asRecord(metadata.send);
        // Packet49-D stamp-approval gate (Go ClaimSend
        // parity): a held stamp is never claimed, however
        // the job arrived. Malformed approval is held too
        // (Packet48-D); absent/null/'' is unstamped staff.
        if (
          send.approvalState !== undefined &&
          send.approvalState !== null &&
          send.approvalState !== '' &&
          send.approvalState !== 'approved'
        ) {
          return { outcome: 'held_approval' as const };
        }
        // Packet50-D exhausted-budget gate (Go ClaimSend
        // parity): sweep alert-only must also bind the
        // claim, or a stray job grants a second budget.
        // Packet58-D: negative attempts is malformed —
        // spent count unknowable, exhausted in effect,
        // never ~abs(attempts)+5 extra provider sends.
        if (
          message.attempts < 0 ||
          message.attempts >= INBOX_SEND_MAX_ATTEMPTS
        ) {
          return { outcome: 'exhausted' as const };
        }
        const claimUntil =
          typeof send.claimUntil === 'string'
            ? Date.parse(send.claimUntil)
            : NaN;
        // DB clock is the lease authority (app/DB skew must not
        // reclaim a live lease or stamp a born-expired one).
        const clockRows = await tx.query(
          `SELECT now() AS "dbNow"`,
          [],
        );
        const dbNowValue = (clockRows[0] as { dbNow: unknown }).dbNow;
        const dbNow =
          dbNowValue instanceof Date
            ? dbNowValue
            : new Date(dbNowValue as string);
        // Packet53-D same-owner live-lease fence (Go
        // ClaimSend parity): a live lease refuses every
        // claim, same owner included — the Go worker owner
        // is process-wide, so a duplicate job copy on that
        // process must not re-claim and double-send. Lease
        // renewal is recordPartProgress, never re-claim.
        // Packet57-D horizon (LIVE_CLAIM parity): a
        // claimUntil beyond the horizon is malformed in
        // effect, not a live lease — reclaimable, and the
        // claim stamp below heals it.
        if (
          typeof send.claimOwner === 'string' &&
          send.claimOwner !== '' &&
          Number.isFinite(claimUntil) &&
          claimUntil > dbNow.getTime() &&
          claimUntil <=
            dbNow.getTime() + INBOX_STAMP_TIME_HORIZON_SECONDS * 1000
        ) {
          return { outcome: 'already_claimed' as const };
        }
        // Packet51-D deferred-backoff gate (Go ClaimSend
        // parity): sweep eligibility must also bind the
        // claim, or an early job defeats D8 backoff. Only a
        // string, parseable, future stamp defers (malformed
        // = sweepable/claimable, Packet46-48-D).
        const nextAttemptAt =
          typeof send.nextAttemptAt === 'string'
            ? Date.parse(send.nextAttemptAt)
            : NaN;
        // Packet57-D horizon (NOT_DEFERRED parity): a
        // nextAttemptAt beyond the horizon is no D8
        // backoff — not a deferral.
        if (
          Number.isFinite(nextAttemptAt) &&
          nextAttemptAt > dbNow.getTime() &&
          nextAttemptAt <=
            dbNow.getTime() + INBOX_STAMP_TIME_HORIZON_SECONDS * 1000
        ) {
          return { outcome: 'deferred' as const };
        }
        const convRows = await tx.query(
          `SELECT ${CONVERSATION_COLUMNS} FROM "InboxConversation" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2`,
          [tenantId, message.conversationId],
        );
        if (!convRows.length) return { outcome: 'not_found' as const };
        // Packet61-D malformed-channel fence (Go ClaimSend
        // parity): a non-canonical conversation channel
        // has no provider dispatch — Node attemptSend
        // skipped the feature gate and fell through to
        // the TikTok send. Terminal, never claimed.
        const conversation = mapConversationRow(convRows[0]);
        if (
          !(INBOX_SEND_CHANNELS as readonly string[]).includes(
            conversation.channel,
          ) ||
          // Packet62-D empty-thread fence, Packet63-D
          // whitespace-thread fence (Go ClaimSend parity):
          // no usable recipient — provider send to '' or a
          // padded id burns attempts, WEBSITE marks SENT
          // to no visitor. Terminal, never claimed.
          // Whitespace set is POSIX [:space:],
          // VALID_SEND_CONVERSATION parity (not JS trim's
          // unicode superset).
          !/^[^ \t\n\v\f\r]+$/.test(conversation.externalThreadId) ||
          // Packet65-D malformed-connectionId fence (Go
          // ClaimSend parity): no usable connection
          // reference — the post-claim connection lookup
          // by a padded/empty id misses and markFails
          // only after claiming. Terminal, never claimed.
          !/^[^ \t\n\v\f\r]+$/.test(conversation.connectionId) ||
          // Packet64-D no-deliverable-content fence (Go
          // ClaimSend parity): empty/whitespace body
          // with no attachment/catalog/template/quick
          // reply composes zero parts — WEBSITE would
          // mark SENT empty. Terminal, never claimed.
          !hasDeliverableSendContent(message.body, metadata)
        ) {
          return { outcome: 'not_queued' as const };
        }
        const now = dbNow;
        const parts = sanitizeStampParts(send.parts);
        const stamp: Stamp = {
          ...send,
          v: 1,
          idempotencyKey: `inbox-send-${messageId}`,
          // Packet48-D: malformed actor/approval/parts heal
          // to the canonical shape (Go decode parity) instead
          // of being preserved verbatim into the new stamp.
          actor: sanitizeStampActor(send.actor, message.senderUserId),
          approvalState: sanitizeStampApproval(send.approvalState),
          ...(parts ? { parts } : {}),
          claimOwner: owner,
          claimUntil: new Date(now.getTime() + lease * 1000).toISOString(),
          updatedAt: now.toISOString(),
        };
        if (!parts) delete stamp.parts;
        delete stamp.outcome;
        delete stamp.reason;
        delete stamp.nextAttemptAt;
        // Conditional claim (defence in depth under the row
        // lock): QUEUED + OUTBOUND + no live lease at all
        // (Packet53-D: no same-owner exemption), evaluated
        // on the DB clock. 0 rows = lost the race.
        const claimedRows = await tx.query(
          `UPDATE "InboxMessage" m SET ` +
            `metadata = ${METADATA_BASE} || ` +
            `jsonb_build_object('send', $3::jsonb), ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 ` +
            `AND m.status = 'QUEUED' AND m.direction = 'OUTBOUND' ` +
            `AND m."deletedAt" IS NULL ` +
            `AND ${VALID_SEND_CONVERSATION} ` +
            `AND ${DELIVERABLE_SEND_CONTENT} ` +
            `AND m.attempts >= 0 AND m.attempts < $4 ` +
            `AND ${APPROVAL_ELIGIBLE} AND ${NOT_DEFERRED} ` +
            `AND NOT ${LIVE_CLAIM} ` +
            `RETURNING m.id`,
          [tenantId, messageId, JSON.stringify(stamp), INBOX_SEND_MAX_ATTEMPTS],
        );
        if (!claimedRows.length) {
          return { outcome: 'already_claimed' as const };
        }
        return {
          outcome: 'claimed' as const,
          message: {
            ...message,
            metadata: { ...metadata, send: stamp },
          },
          conversation,
        };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Persist delivered part records ({index, externalId},
   * D3 Go shape) + external id, extend lease.
   * applied=false when the claim was lost (fenced out).
   */
  async recordPartProgress(
    tenantId: string,
    messageId: string,
    owner: string,
    parts: InboxSendPartRecord[],
    externalMessageId: string | null,
    leaseSeconds: number = INBOX_CLAIM_LEASE_SECONDS,
  ): Promise<boolean> {
    const patch = stampPatch({ parts: normalizeInboxSendParts(parts) });
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage" m SET ` +
            `"externalMessageId" = COALESCE($4, m."externalMessageId"), ` +
            `metadata = jsonb_set(jsonb_set(` +
            `${METADATA_BASE} || ` +
            `jsonb_build_object('send', ` +
            `${SEND_BASE} || $5::jsonb), ` +
            `'{send,claimUntil}', ` +
            `to_jsonb(now() + make_interval(secs => $6))), ` +
            `'{send,updatedAt}', to_jsonb(now())), ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 ` +
            `AND m.status = 'QUEUED' AND ${OWNER_FENCE} RETURNING m.id`,
          // Packet54-D: lease extension clamps like the claim
          // stamp — a non-positive lease must not kill a live
          // lease mid-send and invite a duplicate claim.
          [
            tenantId,
            messageId,
            owner,
            externalMessageId,
            patch,
            effectiveLeaseSeconds(leaseSeconds),
          ],
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }

  /** QUEUED -> SENT under the claim owner; null when fenced out. */
  async completeSend(
    tenantId: string,
    messageId: string,
    owner: string,
    externalMessageId: string | null,
    parts?: InboxSendPartRecord[],
  ): Promise<InboxMessageRow | null> {
    const patch = stampPatch({
      claimOwner: null,
      claimUntil: null,
      outcome: 'sent',
      reason: null,
      nextAttemptAt: null,
      // D3: normalized records when the caller reached a
      // plan, so a legacy string-key stamp never survives a
      // flag-ON terminal write Go must decode.
      ...(parts ? { parts } : {}),
    });
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage" m SET status = 'SENT', ` +
            `"externalMessageId" = COALESCE($4, m."externalMessageId"), ` +
            `attempts = m.attempts + 1, "lastError" = NULL, ` +
            `${MERGE_STAMP.replace('$STAMP', '$5')}, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 ` +
            `AND m.status = 'QUEUED' AND ${OWNER_FENCE} ` +
            `RETURNING ${MESSAGE_COLUMNS}`,
          [tenantId, messageId, owner, externalMessageId, patch],
        );
        return rows.length ? mapMessageRow(rows[0]) : null;
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * QUEUED -> FAILED. With owner: owner-fenced terminal fail.
   * owner=null: markFailed leg — tenant-scoped, OUTBOUND
   * only, refuses rows under a live claim, held for
   * approval, or deferred by a future nextAttemptAt
   * (Packet52-D); a soft-deleted, malformed-channel /
   * empty/whitespace-thread-or-connectionId /
   * cross-tenant row flips
   * regardless of held/deferred (Packet60/61/62-D
   * terminal cleanup).
   * Returns whether a row flipped.
   */
  async failSend(
    tenantId: string,
    messageId: string,
    owner: string | null,
    reason: string,
    countAttempt: boolean,
    parts?: InboxSendPartRecord[],
  ): Promise<boolean> {
    const patch = stampPatch({
      claimOwner: null,
      claimUntil: null,
      outcome: 'failed',
      reason,
      nextAttemptAt: null,
      ...(parts ? { parts } : {}),
    });
    const fence =
      owner !== null
        ? OWNER_FENCE
        : // Packet60-D: a soft-deleted row flips even
          // when held/deferred (terminal cleanup; no
          // approval/retry path to protect), still
          // refused under a live claim (Go parity).
          // Packet61/62/63/65-D: same for a malformed-channel
          // / empty/whitespace-thread-or-connectionId /
          // cross-tenant row.
          // Packet64-D: same for no-deliverable-content.
          `m.direction = 'OUTBOUND' AND NOT ${LIVE_CLAIM} ` +
          `AND (m."deletedAt" IS NOT NULL OR ` +
          `NOT ${VALID_SEND_CONVERSATION} OR ` +
          `NOT ${DELIVERABLE_SEND_CONTENT} OR ` +
          `(${APPROVAL_ELIGIBLE} AND ${NOT_DEFERRED}))`;
    const params: unknown[] =
      owner !== null
        ? [tenantId, messageId, owner, reason, countAttempt, patch]
        : [tenantId, messageId, reason, countAttempt, patch];
    const at = (n: number) => `$${owner !== null ? n : n - 1}`;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage" m SET status = 'FAILED', ` +
            `"lastError" = ${at(4)}, ` +
            `attempts = m.attempts + CASE WHEN ${at(5)} THEN 1 ELSE 0 END, ` +
            `${MERGE_STAMP.replace('$STAMP', at(6))}, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 ` +
            `AND m.status = 'QUEUED' AND ${fence} RETURNING m.id`,
          params,
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Retryable failure: attempts+1, lastError, claim released,
   * row stays QUEUED for the queue's backoff retry.
   */
  async releaseForRetry(
    tenantId: string,
    messageId: string,
    owner: string,
    reason: string,
    parts?: InboxSendPartRecord[],
  ): Promise<boolean> {
    const patch = stampPatch({
      claimOwner: null,
      claimUntil: null,
      reason,
      ...(parts ? { parts } : {}),
    });
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage" m SET ` +
            `attempts = m.attempts + 1, "lastError" = $4, ` +
            `${MERGE_STAMP.replace('$STAMP', '$5')}, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 ` +
            `AND m.status = 'QUEUED' AND ${OWNER_FENCE} RETURNING m.id`,
          [tenantId, messageId, owner, reason, patch],
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }


  // ── Packet37-B D4 stuck-QUEUED sweep legs ────────────────

  /**
   * Recoverable stuck rows for one tenant: OUTBOUND QUEUED,
   * created over the D4 stuck age ago (Packet56-D: the
   * threshold is exactly INBOX_STUCK_QUEUED_SECONDS and
   * the batch capped at INBOX_STUCK_QUEUED_LIMIT whatever
   * olderThanSeconds/limit the caller hands in), no live claim,
   * retry budget remaining (attempts < INBOX_SEND_MAX_ATTEMPTS,
   * D8), approval-eligible and not backoff-deferred
   * (Packet46-D — held/deferred rows never occupy the
   * bounded relay batch). Oldest first, bounded. The relay re-enqueues each to
   * the tenant's single target (BullMQ or Go, never both);
   * the claim fence makes a duplicate job a no-op. Age is
   * createdAt (not updatedAt): claim/progress stamps bump
   * updatedAt, and a row orphaned at create must age from
   * create even if a later stamp touched it. TIMESTAMP(3)
   * wall-as-UTC on both sides of the comparison.
   */
  async stuckQueued(
    tenantId: string,
    olderThanSeconds: number = INBOX_STUCK_QUEUED_SECONDS,
    limit: number = INBOX_STUCK_QUEUED_LIMIT,
  ): Promise<InboxStuckQueuedRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT m.id, m."senderUserId", m.attempts, ` +
            // Packet59-D: saturate — ancient createdAt
            // overflowed ::int and poisoned the tenant
            // sweep; far-future age floors at 0.
            `LEAST(GREATEST(extract(epoch FROM ` +
            `(${NOW_UTC} - m."createdAt")), 0), 2147483647)::int ` +
            `AS "ageSeconds", ` +
            // Packet48-D: non-string stamp fields project as
            // absent (kind=7 must not surface as actor '7').
            `(CASE WHEN jsonb_typeof(m.metadata -> 'send' -> 'actor' -> 'kind') = 'string' ` +
            `THEN COALESCE(m.metadata -> 'send' -> 'actor' ->> 'kind', '') ELSE '' END) ` +
            `AS "actorKind", ` +
            `(CASE WHEN jsonb_typeof(m.metadata -> 'send' -> 'actor' -> 'userId') = 'string' ` +
            `THEN m.metadata -> 'send' -> 'actor' ->> 'userId' END) ` +
            `AS "actorUserId", ` +
            `(CASE WHEN jsonb_typeof(m.metadata -> 'send' -> 'approvalState') = 'string' ` +
            `THEN COALESCE(m.metadata -> 'send' ->> 'approvalState', '') ELSE '' END) ` +
            `AS "approvalState" FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m.direction = 'OUTBOUND' ` +
            `AND m.status = 'QUEUED' AND m."deletedAt" IS NULL ` +
            `AND ${VALID_SEND_CONVERSATION} ` +
            `AND ${DELIVERABLE_SEND_CONTENT} ` +
            `AND ${STUCK_AGE} ` +
            `AND m.attempts >= 0 AND m.attempts < $3 ` +
            `AND NOT ${LIVE_CLAIM} ` +
            `AND ${APPROVAL_ELIGIBLE} AND ${NOT_DEFERRED} ` +
            // Packet59-D: far-future malformed first —
            // oldest-first alone would sort it last
            // behind every batch until its date passes.
            `ORDER BY (m."createdAt" > ` +
            `(${NOW_UTC} + make_interval(secs => $2))) DESC, ` +
            `m."createdAt" ASC, m.id ASC LIMIT $4`,
          [tenantId, effectiveStuckSeconds(olderThanSeconds), INBOX_SEND_MAX_ATTEMPTS, effectiveStuckLimit(limit)],
        );
        return (rows as Array<Record<string, unknown>>).map((row) => ({
          id: String(row.id),
          senderUserId:
            typeof row.senderUserId === 'string' ? row.senderUserId : null,
          attempts: Number(row.attempts),
          actorKind: typeof row.actorKind === 'string' ? row.actorKind : '',
          actorUserId:
            typeof row.actorUserId === 'string' ? row.actorUserId : null,
          approvalState:
            typeof row.approvalState === 'string' ? row.approvalState : '',
          ageSeconds: Number(row.ageSeconds),
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * Exhausted-but-QUEUED count (attempts at/over the D8
   * budget, stuck, no live claim): the processor should have
   * marked these FAILED, so the sweep alerts and never
   * re-enqueues them into a second provider budget.
   */
  async stuckExhaustedCount(
    tenantId: string,
    olderThanSeconds: number = INBOX_STUCK_QUEUED_SECONDS,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT count(*)::int AS n FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m.direction = 'OUTBOUND' ` +
            `AND m.status = 'QUEUED' AND m."deletedAt" IS NULL ` +
            `AND ${VALID_SEND_CONVERSATION} ` +
            `AND ${DELIVERABLE_SEND_CONTENT} ` +
            `AND ${STUCK_AGE} ` +
            `AND (m.attempts < 0 OR m.attempts >= $3) ` +
            `AND NOT ${LIVE_CLAIM}`,
          [tenantId, effectiveStuckSeconds(olderThanSeconds), INBOX_SEND_MAX_ATTEMPTS],
        );
        return Number((rows[0] as { n: unknown }).n);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Held-approval count (Packet46-D): stuck, budget
   * remaining, no live claim, but stamp approvalState is
   * pending/rejected (or any non-approved value). Alert-only
   * like exhausted — only a human approval re-enqueue may
   * flip these. Counted separately so held rows never
   * consume the bounded stuckQueued relay batch (starvation
   * fix); exhausted held rows count as exhausted only,
   * exactly as the Packet44/45-D caller behaved.
   */
  async stuckHeldApprovalCount(
    tenantId: string,
    olderThanSeconds: number = INBOX_STUCK_QUEUED_SECONDS,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT count(*)::int AS n FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m.direction = 'OUTBOUND' ` +
            `AND m.status = 'QUEUED' AND m."deletedAt" IS NULL ` +
            `AND ${VALID_SEND_CONVERSATION} ` +
            `AND ${DELIVERABLE_SEND_CONTENT} ` +
            `AND ${STUCK_AGE} ` +
            `AND m.attempts >= 0 AND m.attempts < $3 ` +
            `AND NOT ${LIVE_CLAIM} ` +
            `AND NOT ${APPROVAL_ELIGIBLE}`,
          [tenantId, effectiveStuckSeconds(olderThanSeconds), INBOX_SEND_MAX_ATTEMPTS],
        );
        return Number((rows[0] as { n: unknown }).n);
      },
      READ_OPTIONS,
    );
  }


  // ── Packet38-D remaining send-claim legs ─────────────────

  /**
   * postMessage outbox creation, whole-op: INSERT the message
   * (QUEUED external / SENT website / RECORDED note, exactly
   * the caller's status) and, for OUTBOUND, the conversation
   * lastMessage/preview + first-response + auto-assign UPDATE
   * in one withTenant tx. firstResponseAt/assigned use
   * COALESCE (race-safe form of the Prisma snapshot checks:
   * never overwrite an existing value, never reassign).
   * Conversation vanished/cross-tenant -> throw, tx rolls
   * back, no orphan message (Prisma leg leaves the message
   * and throws on the update — pinned atomic divergence).
   * Enqueue is the caller's, after commit (D4 sweep heals a
   * lost enqueue; same jobId/dedupe key). No credential
   * columns; metadata is the caller's contentMetadata verbatim.
   */
  async createPostMessage(
    tenantId: string,
    input: {
      conversationId: string;
      direction: string;
      body: string;
      senderUserId: string | null;
      status: string;
      replyToMessageId?: string | null;
      quotedBody?: string | null;
      quotedDirection?: string | null;
      quotedSenderLabel?: string | null;
      metadata?: Record<string, unknown> | null;
      preview: string;
    },
  ): Promise<InboxMessageRow> {
    const id = randomUUID();
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const inserted = await tx.query(
          `INSERT INTO "InboxMessage" (tenant_id, id, "conversationId", ` +
            `direction, body, "senderUserId", status, "replyToMessageId", ` +
            `"quotedBody", "quotedDirection", "quotedSenderLabel", metadata, ` +
            `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, $7, ` +
            `$8, $9, $10, $11, $12::jsonb, ${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING "createdAt"`,
          [
            tenantId,
            id,
            input.conversationId,
            input.direction,
            input.body,
            input.senderUserId,
            input.status,
            input.replyToMessageId ?? null,
            input.quotedBody ?? null,
            input.quotedDirection ?? null,
            input.quotedSenderLabel ?? null,
            input.metadata ? JSON.stringify(input.metadata) : null,
          ],
        );
        if (input.direction === 'OUTBOUND') {
          const createdAt = inserted[0].createdAt as Date | string;
          const updated = await tx.query(
            `UPDATE "InboxConversation" c SET ` +
              `"lastMessageAt" = $3, "lastMessagePreview" = $4, ` +
              `"firstResponseAt" = COALESCE(c."firstResponseAt", $3), ` +
              `"assignedToUserId" = COALESCE(c."assignedToUserId", $5), ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 RETURNING c.id`,
            [
              tenantId,
              input.conversationId,
              createdAt,
              input.preview,
              input.senderUserId,
            ],
          );
          if (!updated.length) {
            throw new Error(
              'Conversation not found for postMessage outbox create',
            );
          }
        }
        const rows = await tx.query(
          `SELECT ${MESSAGE_COLUMNS} FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m.id = $2`,
          [tenantId, id],
        );
        return mapMessageRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Idempotent-repost heal lookup (findByClientMessageId):
   * oldest row in the conversation carrying the client id.
   * Prisma findFirst has no order; oldest is the heal target
   * that owns the original enqueue identity (pinned).
   */
  async findByClientMessageId(
    tenantId: string,
    conversationId: string,
    clientMessageId: string,
  ): Promise<InboxMessageRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${MESSAGE_COLUMNS} FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
            `AND m.metadata ->> 'clientMessageId' = $3 ` +
            `ORDER BY m."createdAt" ASC, m.id ASC LIMIT 1`,
          [tenantId, conversationId, clientMessageId],
        );
        return rows.length ? mapMessageRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Sender-name attach for the send ack / realtime payload
   * (same semantics as inbox.reads attachSenderNames: staff
   * name from "User", inbound customer name, 'Staff'/
   * 'Customer' fallbacks) so a claim-ON send never falls
   * back to Prisma for its publish payload.
   */
  async attachSenderNames<
    T extends {
      conversationId: string;
      direction: string;
      senderUserId?: string | null;
    },
  >(
    tenantId: string,
    rows: T[],
  ): Promise<Array<T & { senderName: string | null; senderRole: string | null }>> {
    if (!rows.length) return [];
    const staffIds = [
      ...new Set(
        rows.filter((r) => r.senderUserId).map((r) => r.senderUserId as string),
      ),
    ];
    const conversationIds = [...new Set(rows.map((r) => r.conversationId))];
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const staff = staffIds.length
          ? await tx.query(
              'SELECT u.id, u."firstName", u."lastName" FROM "User" u ' +
                'WHERE u.tenant_id = $1 AND u.id = ANY($2::text[])',
              [tenantId, staffIds],
            )
          : [];
        const conversations = await tx.query(
          'SELECT c.id, c."customerName" FROM "InboxConversation" c ' +
            'WHERE c.tenant_id = $1 AND c.id = ANY($2::text[])',
          [tenantId, conversationIds],
        );
        const staffById = new Map(
          staff.map((u) => [
            u.id as string,
            `${u.firstName as string} ${u.lastName as string}`.trim() ||
              'Staff',
          ]),
        );
        const customerByConversation = new Map(
          conversations.map(
            (c) =>
              [c.id as string, (c.customerName as string | null) ?? null] as const,
          ),
        );
        return rows.map((row) => {
          if (row.direction === 'INBOUND') {
            return {
              ...row,
              senderName:
                customerByConversation.get(row.conversationId) ?? 'Customer',
              senderRole: 'customer',
            };
          }
          return {
            ...row,
            senderName:
              (row.senderUserId
                ? staffById.get(row.senderUserId)
                : undefined) ?? 'Staff',
            senderRole: null,
          };
        });
      },
      READ_OPTIONS,
    );
  }

  // ── Packet29-D safe send-path legs (see header) ──────────

  /**
   * Messaging-window leg 1: latest inbound createdAt for the
   * conversation (Prisma orderBy createdAt desc, id desc).
   * TIMESTAMP(3) wall-as-UTC, returned as a Date instant.
   */
  async lastInboundAt(
    tenantId: string,
    conversationId: string,
  ): Promise<Date | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT (m."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
            `FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
            `AND m.direction = 'INBOUND' ` +
            `ORDER BY m."createdAt" DESC, m.id DESC LIMIT 1`,
          [tenantId, conversationId],
        );
        if (!rows.length) return null;
        const value = (rows[0] as { createdAt: unknown }).createdAt;
        return value instanceof Date ? value : new Date(value as string);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Messaging-window leg 2 (TikTok 10-replies cap): outbound
   * SENT/DELIVERED/READ count strictly after the last inbound.
   * The bound is an instant; compare against the wall-as-UTC
   * column via AT TIME ZONE 'UTC' (exact Prisma gt parity).
   */
  async outboundRepliesSince(
    tenantId: string,
    conversationId: string,
    since: Date,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT count(*)::int AS n FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m."conversationId" = $2 ` +
            `AND m.direction = 'OUTBOUND' ` +
            `AND m.status IN ('SENT', 'DELIVERED', 'READ') ` +
            `AND m."createdAt" > ($3::timestamptz AT TIME ZONE 'UTC')`,
          [tenantId, conversationId, since.toISOString()],
        );
        return Number((rows[0] as { n: unknown }).n);
      },
      READ_OPTIONS,
    );
  }

  /** Quoted-message lookup (buildSendParts): provider id + body. */
  async quotedMessageRef(
    tenantId: string,
    messageId: string,
  ): Promise<{ externalMessageId: string | null; body: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT m."externalMessageId", m.body FROM "InboxMessage" m ` +
            `WHERE m.tenant_id = $1 AND m.id = $2`,
          [tenantId, messageId],
        );
        if (!rows.length) return null;
        const row = rows[0] as {
          externalMessageId: string | null;
          body: string;
        };
        return { externalMessageId: row.externalMessageId, body: row.body };
      },
      READ_OPTIONS,
    );
  }

  /**
   * quoteDelivered=false after the plain-retry fallback.
   * Jsonb merge of the single key: every other metadata key,
   * including the live metadata.send claim stamp, survives
   * (the Prisma leg's stale whole-metadata overwrite would
   * wipe it flag-ON). No status/owner fence, exactly like
   * the Prisma updateMany it replaces.
   */
  async markQuoteUndelivered(
    tenantId: string,
    messageId: string,
  ): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "InboxMessage" m SET ` +
            `metadata = ${METADATA_BASE} || ` +
            `jsonb_build_object('quoteDelivered', false), ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE m.tenant_id = $1 AND m.id = $2 RETURNING m.id`,
          [tenantId, messageId],
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }
}

/**
 * Dual-path selection ('inbox.claim-outbox' only). Enabled
 * but DatabaseService unwired throws — never silent Prisma
 * fallback. Flag OFF returns null: today's Prisma path.
 */
export function inboxClaimOutbox(
  repository: InboxClaimOutboxDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): {
  repository: InboxClaimOutboxDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('inbox.claim-outbox', tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "inbox.claim-outbox" is enabled but DatabaseService ' +
        'is not wired into InboxModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/**
 * Dual-path selection keyed by an explicit validated
 * tenantId (packet37-B sweep: per-tenant relay from the
 * tenant registry, no request ALS). Same contract as
 * inboxClaimOutbox: flag OFF null, enabled-but-unwired
 * throws — never silent fallback.
 */
export function inboxClaimOutboxFor(
  repository: InboxClaimOutboxDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
  tenantId: string,
): {
  repository: InboxClaimOutboxDrizzleRepository;
  tenantId: string;
} | null {
  if (!flags) return null;
  if (!flags.isClosureEnabled('inbox.claim-outbox', tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "inbox.claim-outbox" is enabled but DatabaseService ' +
        'is not wired into InboxModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId };
}
