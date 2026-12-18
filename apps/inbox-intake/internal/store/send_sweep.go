package store

import (
	"context"
	"encoding/json"
	"fmt"
)

// Packet42-D Go sweep parity (prep, flag OFF, Go still 0 live
// traffic, standalone service end state): the D4 stuck-QUEUED
// sweep legs and the exhausted markFailed leg existed only on
// the Node claim closure (inbox-claim-outbox-drizzle.
// repository.ts stuckQueued/stuckExhaustedCount/failSend
// owner=null, packet37-B). A standalone Go sender needs the
// identical legs or a lost enqueue / exhausted job on a
// Go-owned tenant has no recovery path once Node retires.
// Same SQL contract: row-as-outbox, 120s DB-clock lease,
// owner-fenced, NOT LIVE_CLAIM verbatim, age from createdAt
// (claim stamps bump updatedAt), attempts budget D8=5.
// Enqueue/alert stay the caller's (single target per tenant,
// never both queues); this is only the store boundary.
//
// Packet46-D sweep eligibility parity (Node identical SQL,
// flag OFF, Go 0 live): StuckQueued excludes held-approval
// rows (pending/rejected stamp — Packet44/45-D held them in
// the caller, but they consumed the bounded 100-row batch
// oldest-first, so >=100 held AI drafts starved every
// recoverable row behind them; StuckHeldApprovalCount now
// counts them alert-only, exhausted pattern) and rows
// deferred by a future metadata.send.nextAttemptAt (this
// service's own release-for-retry backoff stamp, D8 — the
// sweep force re-enqueue bypassed that backoff and burned
// provider attempts early). A malformed nextAttemptAt is
// not a deferral (pg_input_is_valid guard, PG16+): the row
// stays sweepable instead of cast-poisoning the tenant
// query. Summary semantics preserved: stuck counts held.
//
// Packet47-D malformed-stamp-time parity (Node identical,
// flag OFF, Go 0 live): the same guard now covers
// claimUntil in liveClaimSQL and the ClaimSend conditional
// fence — a garbage/empty/non-string claimUntil is not a
// live lease (Node JS claim check parity), so the row is
// reclaimable/sweepable instead of cast-poisoning every
// sweep leg for the tenant. Domain stamp decode likewise
// drops unparseable claimUntil/nextAttemptAt/updatedAt
// instead of wedging the claim forever.
//
// Packet48-D malformed-stamp-SHAPE parity (Node identical,
// flag OFF, Go 0 live): jsonb_typeof='string' guards on
// claimOwner (123 read as live lease '123' in SQL),
// approvalState ({} / [] read as NULL = eligible, held
// seam bypass; present-but-malformed is now held), and
// nextAttemptAt (12345 is a valid far-future timestamptz
// via ->>); actor projections type-guarded; merge bases
// require JSON objects. Domain stamp decode sanitizes
// the same shapes instead of erroring/wedging the claim.
//
// Packet56-D sweep-parameter bound fence (Node identical,
// flag OFF, Go 0 live): stuckDefaults mapped <=0 to the
// D4 300s/100 defaults here while Node took the params
// verbatim — explicit 0 relayed every fresh QUEUED row
// on Node (duplicate jobs for in-flight sends) yet
// relayed none at limit 0, and a negative limit threw a
// PG error that failed the leg every tick. Both engines
// also honored a tiny positive threshold (premature
// relay of in-flight rows), a huge threshold (recovery
// wedged, counts silently 0), and a huge limit (bounded
// 100-row batch defeated, one tick re-enqueues the whole
// backlog). D4 fixed the stuck age at 300s and both
// sweep callers pass exactly 300/100, so the threshold
// is now exactly D4 whatever the caller hands in
// (Packet55-D lease precedent) and the batch is capped
// at StuckQueuedLimit with <=0 falling back to it; a
// smaller positive limit is honored (bounded-smaller
// is safe).
//
// Packet52-D ownerless-markFailed gate (Node identical,
// flag OFF, Go 0 live): MarkSendFailed was fenced only by
// NOT liveClaimSQL, so a stale exhausted job flipped a
// QUEUED row FAILED even after it was re-held for human
// approval or released with a future nextAttemptAt and a
// delayed retry scheduled — killing the approval/retry
// path Packet46/49/51-D protect at claim/sweep. It now
// also requires OUTBOUND + approvalEligibleSQL +
// notDeferredSQL; exhausted rows still flip (this leg's
// purpose, attempts deliberately not gated).
//
// Packet60-D soft-deleted QUEUED fence (Node
// identical, flag OFF, Go 0 live): claim/sweep/
// markFailed keyed only on status/direction/attempts/
// stamp, never deletedAt — but a QUEUED outbound row
// can be soft-deleted before it sends: part progress
// stamps externalMessageId while still QUEUED, and
// the provider edit/revoke webhook (Node
// ingestMessageEdit, no status filter) then sets
// deletedAt + clears body on that row. The retry job /
// D4 sweep then claimed and re-sent a revoked message
// (cleared body, remaining parts), and deleted rows
// occupied the bounded relay batch and the exhausted/
// held alert counts. Canonical both engines: deletedAt
// non-null is terminal intent — claim refuses
// ClaimNotQueued (no stamp, no attempt burn; the
// conditional stamp fence carries deletedAt IS NULL),
// the sweep relay and both counts exclude it, and
// MarkSendFailed flips it FAILED even when held for
// approval or backoff-deferred (no approval/retry
// path remains to protect), still refused under a
// live claim. Owner-fenced ledger writes are
// unchanged: an owner mid-send when the revoke lands
// may already have delivered parts, so its complete/
// fail/release stays truthful; a released deleted row
// is then claim-refused and markFailed-cleaned.
// deletedAt-null rows behave exactly as before.
//
// Packet61-D malformed-channel conversation fence
// (Node identical, flag OFF, Go 0 live): claim/sweep/
// markFailed keyed only on the message row, never the
// conversation channel shape — channel is TEXT with
// no CHECK, so ''/lowercase/garbage (corrupt/import/
// manual edit) claimed normally: Node fell through to
// its TikTok send (feature gate skipped), Go failed
// 'unsupported channel' only after claiming, and the
// sweep relayed such rows every tick (bounded-batch
// starvation) with both alert counts including them.
// Canonical: the conversation must exist in the
// message tenant with a canonical channel (the five
// domain.Channel* values) — the same EXISTS predicate
// fences a cross-tenant conversationId (FK is
// id-only) or an orphan. Claim refuses
// ClaimNotQueued (no stamp, no attempt burn), sweep
// relay + both counts exclude it, MarkSendFailed
// flips it FAILED even when held/deferred, still
// refused under a live claim. Owner-fenced ledger
// unchanged. Canonical-channel rows behave as before.
//
// Packet62-D empty-thread conversation fence (Node
// identical, flag OFF, Go 0 live), tightened
// Packet63-D to whitespace-free: Packet61-D fenced
// the channel shape, but claim/sweep/markFailed still
// never checked the recipient — externalThreadId is
// TEXT NOT NULL with no CHECK, so ''/whitespace-only
// claimed normally and the sender used RecipientID ''
// (provider error, attempts burned; Node WEBSITE
// marked SENT to no visitor), and a padded/internal-
// whitespace id (' thread-1 ') did the same — no
// canonical recipient contains whitespace — while the
// sweep relayed such rows every tick with both counts
// including them. Canonical: externalThreadId is
// non-empty with no [:space:] anywhere (identical
// Go/Node/SQL) beside the Packet61-D channel check in
// validSendConversationSQL. Claim refuses
// ClaimNotQueued (no stamp, no attempt burn), sweep
// relay + both counts exclude it, MarkSendFailed
// flips it FAILED even when held/deferred, still
// refused under a live claim. Owner-fenced ledger
// unchanged. Whitespace-free rows behave as before.
//
// Packet64-D no-deliverable-content fence (Node
// identical, flag OFF, Go 0 live): Packet61-63-D
// fenced the conversation shape, but claim/sweep/
// markFailed never checked message content — a
// QUEUED row with empty/whitespace body and no
// attachment/catalog/template/quick reply claimed
// normally, Plan/buildSendParts composed zero parts
// and failed only after claiming, Node WEBSITE
// marked SENT empty, and the sweep relayed such
// rows every tick with both counts including them.
// Canonical: deliverableSendContentSQL beside
// validSendConversationSQL on every leg. Claim
// refuses ClaimNotQueued, sweep relay + both counts
// exclude, MarkSendFailed flips FAILED even when
// held/deferred, still refused under a live claim.
// Owner-fenced ledger unchanged.
//
// Packet65-D malformed-connectionId conversation
// fence (Node identical, flag OFF, Go 0 live):
// Packet61-64-D fenced channel/thread/content, but
// connectionId is TEXT NOT NULL with no CHECK and an
// id-only FK, so ''/whitespace/padded claimed
// normally — the post-claim connection lookup by the
// padded id missed (Node markFailed only after
// claiming, Go Connection nil) and the sweep relayed
// such rows every tick with both counts including
// them. Canonical: connectionId non-empty with no
// [:space:] anywhere (identical Go/Node/SQL) beside
// the channel/thread checks in
// validSendConversationSQL. Claim refuses
// ClaimNotQueued, sweep/counts exclude,
// MarkSendFailed flips FAILED even when
// held/deferred, still refused under a live claim.
// Owner-fenced ledger unchanged.
//
// Packet66-D blank/null deliverable-content fence
// (Node identical, flag OFF, Go 0 live): Packet64-D
// counted a part source by mere presence — a
// whitespace-only attachment kind/type/url/link,
// template name, or quick-reply string, a JSON-null
// latitude/contact(s) key, or (SQL only) a
// non-string scalar such as kind=123 via ->> counted
// as deliverable on an empty-body QUEUED row. Claim
// won, Plan/buildSendParts composed a blank part
// the provider rejected (Node WEBSITE SENT blank),
// and the sweep relayed such rows every tick with
// both counts including them. Canonical: a string
// source counts only as a JSON string with a
// non-[:space:] character, structured
// latitude/contact(s) only present non-null
// (deliverableSendContentSQL tightened identically
// Go/Node/SQL). Claim refuses ClaimNotQueued,
// sweep/counts exclude, MarkSendFailed flips FAILED
// even when held/deferred, still refused under a
// live claim. Owner-fenced ledger unchanged.
//
// Packet59-D malformed-createdAt sweep fence (Node
// identical, flag OFF, Go 0 live): the D4 sweep keyed
// only on createdAt < now-300s and cast
// extract(epoch ...)::int. An ancient createdAt
// (corrupt/import/manual edit, e.g. 1900) overflowed
// that cast and poisoned StuckQueued for the whole
// tenant every tick (Packet47-D cast-poison class) —
// no recoverable row relayed. A far-future createdAt
// (app-clock skew/manual edit) never aged past the
// stuck threshold and was counted nowhere — silent
// QUEUED forever if its enqueue was lost (Packet57-D
// horizon class). Canonical: createdAt beyond the
// 300s horizon in the future is malformed in effect
// and stuck-eligible (relay batch first, never
// starved behind it), AgeSeconds saturates to
// [0, 2^31-1], and the exhausted/held counts use the
// identical predicate. In-horizon future (clock skew)
// and normal rows behave exactly as before; claim and
// MarkSendFailed are unchanged (neither keys on
// createdAt).

// StuckQueuedSeconds is D4=A: QUEUED older than this with no
// live claim is stuck (Node INBOX_STUCK_QUEUED_SECONDS).
const StuckQueuedSeconds = 300

// StuckQueuedLimit bounds one tenant's relay batch per
// tick (Node INBOX_STUCK_QUEUED_LIMIT; sender SweepBatch).
const StuckQueuedLimit = 100

// SendMaxAttempts is the D8 retry budget (Node
// INBOX_SEND_MAX_ATTEMPTS; sender MaxAttempts default).
// At/over it a stuck row is exhausted: alert-only, the sweep
// never grants a second provider budget.
const SendMaxAttempts = 5

// attemptsExhausted is the Packet58-D negative-attempts
// budget fence (Node parity, flag OFF, Go 0 live):
// Packet50-D gated attempts >= SendMaxAttempts, but a
// malformed negative attempts (corrupt/manual edit; no
// CHECK on the column) read as budget remaining —
// claim won, release incremented toward zero, so
// attempts=-100 granted ~105 provider sends and the
// sweep relayed it as recoverable. The spent count is
// unknowable, so outside [0, SendMaxAttempts) is
// exhausted in effect (Packet47/57-D malformed
// precedent): claim refuses ClaimExhausted, sweep
// excludes it, exhausted count includes it (held
// negative counts exhausted only), ownerless
// markFailed still flips it terminal.
func attemptsExhausted(attempts int) bool {
	return attempts < 0 || attempts >= SendMaxAttempts
}

// StuckQueuedRow mirrors Node InboxStuckQueuedRow, plus
// Packet44-D actor/approval stamp fields (below).
type StuckQueuedRow struct {
	ID           string
	SenderUserID *string
	Attempts     int
	// ActorKind/ActorUserID/ApprovalState are the row's
	// existing metadata.send stamp verbatim (empty when the
	// row was never claimed — lost enqueue at create).
	// Packet44-D: the sweep must re-enqueue under the
	// ORIGINAL actor/approval, never forge staff/approved:
	// a pending/rejected AI draft (actor=ai,
	// approvalState=pending, SENDS.md §2.5 seam) stuck >5m
	// would otherwise be swept as staff-approved and reach
	// a provider with no human approval, and a system
	// auto-reply would be misattributed to staff. Node's
	// sweep got the identical fix in Packet45-D
	// (stuckQueued actor/approval + heldApproval hold on
	// both targets) — parity closed, flag still OFF.
	ActorKind     string
	ActorUserID   *string
	ApprovalState string
	// AgeSeconds is seconds since createdAt (wall-as-UTC),
	// for alerting.
	AgeSeconds int
}

// SweepStore is the D4 recovery boundary, separate from
// SendStore so the sender path is untouched. Both
// PostgresStore and MemoryStore implement it.
type SweepStore interface {
	// StuckQueued lists recoverable stuck rows for one
	// tenant: OUTBOUND QUEUED, created over the D4 stuck
	// age ago (Packet56-D: the threshold is exactly
	// StuckQueuedSeconds and the batch capped at
	// StuckQueuedLimit whatever olderThanSeconds/limit
	// the caller hands in; <=0 limit = StuckQueuedLimit,
	// a smaller positive limit is honored), no live
	// claim, retry budget remaining, approval-eligible
	// and not backoff-deferred (Packet46-D — held/
	// deferred rows never occupy the bounded relay
	// batch). Oldest first. The caller re-enqueues
	// each to the tenant's single target; the claim fence
	// makes a duplicate job a no-op.
	StuckQueued(ctx context.Context, tenantID string, olderThanSeconds, limit int) ([]StuckQueuedRow, error)

	// StuckHeldApprovalCount counts held-approval rows
	// (Packet46-D): stuck, budget remaining, no live claim,
	// stamp approvalState pending/rejected (any non-approved
	// value). Alert-only like exhausted — only a human
	// approval re-enqueue may flip them. Exhausted held
	// rows count as exhausted only (Packet44/45-D parity).
	StuckHeldApprovalCount(ctx context.Context, tenantID string, olderThanSeconds int) (int, error)

	// StuckExhaustedCount counts exhausted-but-QUEUED rows
	// (attempts at/over budget, stuck, no live claim): the
	// processor should have marked these FAILED, so the
	// sweep alerts and never re-enqueues them.
	StuckExhaustedCount(ctx context.Context, tenantID string, olderThanSeconds int) (int, error)

	// MarkSendFailed is Node failSend(owner=null): QUEUED ->
	// FAILED, tenant-scoped, OUTBOUND only, refusing rows
	// under a live claim, held for approval, or deferred
	// by a future nextAttemptAt (Packet52-D: a stale
	// exhausted job must not flip a row a new owner is
	// sending, a human is about to approve, or a delayed
	// retry is scheduled for). applied=false when fenced
	// out, not QUEUED, or cross-tenant. Stamp merge
	// preserves parts/actor/unknown keys exactly like Node.
	MarkSendFailed(ctx context.Context, tenantID, messageID, reason string, countAttempt bool) (applied bool, err error)
}

// Packet57-D far-future stamp-time horizon fence (Node
// identical, flag OFF, Go 0 live): a claimUntil beyond
// StampTimeHorizon read as a live lease forever (claim/
// sweep/counts/markFailed all refuse — silent QUEUED
// forever, the Packet55-D wedge for stamps already on
// the row) and a nextAttemptAt beyond it deferred
// forever, counted nowhere. No D1 lease has >300s
// remaining and no D8 backoff exceeds 40s, so beyond-
// horizon stamp times are malformed in effect
// (Packet47-D precedent): not live, not deferred.
//
// approvalEligibleSQL / notDeferredSQL are Node
// APPROVAL_ELIGIBLE / NOT_DEFERRED verbatim (Packet46-D,
// Packet48-D type guards: present-but-malformed
// approvalState is held, non-string nextAttemptAt is not
// a deferral; Packet57-D horizon bound).
const approvalEligibleSQL = `(
	(m.metadata -> 'send' -> 'approvalState') IS NULL
	OR jsonb_typeof(m.metadata -> 'send' -> 'approvalState') = 'null'
	OR (jsonb_typeof(m.metadata -> 'send' -> 'approvalState') = 'string'
		AND COALESCE(m.metadata -> 'send' ->> 'approvalState', '')
			IN ('', 'approved'))
)`

const notDeferredSQL = `NOT (
	jsonb_typeof(m.metadata -> 'send' -> 'nextAttemptAt') = 'string'
	AND COALESCE(m.metadata -> 'send' ->> 'nextAttemptAt', '') <> ''
	AND pg_input_is_valid(
		m.metadata -> 'send' ->> 'nextAttemptAt', 'timestamptz')
	AND (m.metadata -> 'send' ->> 'nextAttemptAt')::timestamptz > now()
	AND (m.metadata -> 'send' ->> 'nextAttemptAt')::timestamptz
		<= now() + make_interval(secs => 300)
)`

// liveClaimSQL is Node LIVE_CLAIM verbatim (alias m).
// Packet47-D: pg_input_is_valid guard — a malformed
// claimUntil is not a live lease, never a cast error
// poisoning the tenant sweep / markFailed legs.
// Packet48-D: claimOwner must be a JSON string.
// Packet57-D: claimUntil beyond the 300s stamp-time
// horizon is not a live lease either.
const liveClaimSQL = `(
	jsonb_typeof(m.metadata -> 'send' -> 'claimOwner') = 'string'
	AND COALESCE(m.metadata -> 'send' ->> 'claimOwner', '') <> ''
	AND (m.metadata -> 'send' ->> 'claimUntil') IS NOT NULL
	AND pg_input_is_valid(
		m.metadata -> 'send' ->> 'claimUntil', 'timestamptz')
	AND (m.metadata -> 'send' ->> 'claimUntil')::timestamptz > now()
	AND (m.metadata -> 'send' ->> 'claimUntil')::timestamptz
		<= now() + make_interval(secs => 300)
)`

// validSendConversationSQL is Node
// VALID_SEND_CONVERSATION verbatim (Packet61-D channel
// + Packet62/63-D recipient shape + Packet65-D
// connection reference shape, alias m): the
// message's conversation exists in its own tenant with
// a canonical channel AND whitespace-free
// externalThreadId and connectionId. NOT EXISTS =
// malformed channel, empty/whitespace thread or
// connectionId, cross-tenant conversationId, or
// orphan.
const validSendConversationSQL = `EXISTS (
	SELECT 1 FROM "InboxConversation" c
	WHERE c.tenant_id = m.tenant_id
		AND c.id = m."conversationId"
		AND c.channel IN ('MESSENGER', 'INSTAGRAM', 'WHATSAPP',
			'TIKTOK', 'WEBSITE')
		AND c."externalThreadId" ~ '^[^[:space:]]+$'
		AND c."connectionId" ~ '^[^[:space:]]+$'
)`

// deliverableSendContentSQL is Node
// DELIVERABLE_SEND_CONTENT verbatim (Packet64-D,
// tightened Packet66-D blank/null/non-string,
// alias m): non-whitespace body, attachment
// kind/type/url/link/latitude/contact(s), catalog
// products, template name, or usable quick reply —
// the exact Plan/buildSendParts part sources.
const deliverableSendContentSQL = `(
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
)`

// Packet48-D merge bases (Node METADATA_BASE/SEND_BASE
// verbatim): non-object metadata/send = empty object, so
// a stamp merge never buries the stamp inside an array.
const metadataBaseSQL = `(CASE WHEN jsonb_typeof(m.metadata) = 'object'
	THEN m.metadata ELSE '{}'::jsonb END)`

const sendBaseSQL = `(CASE WHEN jsonb_typeof(m.metadata -> 'send') = 'object'
	THEN m.metadata -> 'send' ELSE '{}'::jsonb END)`

// stuckDefaults is the Packet56-D sweep-parameter bound
// (Node effectiveStuckSeconds/effectiveStuckLimit
// parity): D4 fixed the stuck age at 300s — a tiny/zero/
// negative threshold relays in-flight rows as duplicate
// jobs and a huge one wedges recovery with counts
// silently 0, so the threshold is exactly D4 whatever
// the caller hands in. The batch cap is
// StuckQueuedLimit: <=0 falls back to it, a huge limit
// cannot defeat the bound, and a smaller positive limit
// is honored.
func stuckDefaults(olderThanSeconds, limit int) (int, int) {
	_ = olderThanSeconds
	if limit <= 0 || limit > StuckQueuedLimit {
		limit = StuckQueuedLimit
	}
	return StuckQueuedSeconds, limit
}

// stuckAgeSQL is Node STUCK_AGE verbatim (Packet59-D):
// older than the D4 threshold ($2, always
// StuckQueuedSeconds per Packet56-D), OR createdAt
// beyond the same 300s horizon in the future
// (malformed in effect; in-horizon skew stays
// in-flight).
const stuckAgeSQL = `(m."createdAt" < ((now() AT TIME ZONE 'UTC') - make_interval(secs => $2))
	OR m."createdAt" > ((now() AT TIME ZONE 'UTC') + make_interval(secs => $2)))`

// maxStuckAgeSeconds saturates AgeSeconds (Packet59-D
// Node parity): the PG ::int cast bound, so an ancient
// createdAt cannot overflow the sweep projection.
const maxStuckAgeSeconds = 2147483647

func (s *PostgresStore) StuckQueued(ctx context.Context, tenantID string, olderThanSeconds, limit int) ([]StuckQueuedRow, error) {
	olderThanSeconds, limit = stuckDefaults(olderThanSeconds, limit)
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	rows, err := tx.Query(ctx, `
		SELECT m.id, m."senderUserId", m.attempts,
			LEAST(GREATEST(extract(epoch FROM ((now() AT TIME ZONE 'UTC') - m."createdAt")), 0), 2147483647)::int
			AS "ageSeconds",
			(CASE WHEN jsonb_typeof(m.metadata -> 'send' -> 'actor' -> 'kind') = 'string'
				THEN COALESCE(m.metadata -> 'send' -> 'actor' ->> 'kind', '') ELSE '' END),
			(CASE WHEN jsonb_typeof(m.metadata -> 'send' -> 'actor' -> 'userId') = 'string'
				THEN m.metadata -> 'send' -> 'actor' ->> 'userId' END),
			(CASE WHEN jsonb_typeof(m.metadata -> 'send' -> 'approvalState') = 'string'
				THEN COALESCE(m.metadata -> 'send' ->> 'approvalState', '') ELSE '' END)
			FROM "InboxMessage" m
		WHERE m.tenant_id = $1::uuid AND m.direction = 'OUTBOUND'
			AND m.status = 'QUEUED' AND m."deletedAt" IS NULL
			AND `+validSendConversationSQL+`
			AND `+deliverableSendContentSQL+`
			AND `+stuckAgeSQL+`
			AND m.attempts >= 0 AND m.attempts < $3
		AND NOT `+liveClaimSQL+`
			AND `+approvalEligibleSQL+` AND `+notDeferredSQL+`
		ORDER BY (m."createdAt" > ((now() AT TIME ZONE 'UTC') + make_interval(secs => $2))) DESC,
			m."createdAt" ASC, m.id ASC LIMIT $4`,
		tenantID, olderThanSeconds, SendMaxAttempts, limit)
	if err != nil {
		return nil, fmt.Errorf("stuck queued: %w", err)
	}
	defer rows.Close()
	var out []StuckQueuedRow
	for rows.Next() {
		var r StuckQueuedRow
		if err := rows.Scan(&r.ID, &r.SenderUserID, &r.Attempts, &r.AgeSeconds,
			&r.ActorKind, &r.ActorUserID, &r.ApprovalState); err != nil {
			return nil, fmt.Errorf("stuck queued scan: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("stuck queued: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *PostgresStore) StuckExhaustedCount(ctx context.Context, tenantID string, olderThanSeconds int) (int, error) {
	olderThanSeconds, _ = stuckDefaults(olderThanSeconds, 0)
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var n int
	if err := tx.QueryRow(ctx, `
		SELECT count(*)::int AS n FROM "InboxMessage" m
		WHERE m.tenant_id = $1::uuid AND m.direction = 'OUTBOUND'
			AND m.status = 'QUEUED' AND m."deletedAt" IS NULL
			AND `+validSendConversationSQL+`
			AND `+deliverableSendContentSQL+`
			AND `+stuckAgeSQL+`
			AND (m.attempts < 0 OR m.attempts >= $3)
		AND NOT `+liveClaimSQL,
		tenantID, olderThanSeconds, SendMaxAttempts).Scan(&n); err != nil {
		return 0, fmt.Errorf("stuck exhausted count: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return n, nil
}

func (s *PostgresStore) StuckHeldApprovalCount(ctx context.Context, tenantID string, olderThanSeconds int) (int, error) {
	olderThanSeconds, _ = stuckDefaults(olderThanSeconds, 0)
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var n int
	if err := tx.QueryRow(ctx, `
		SELECT count(*)::int AS n FROM "InboxMessage" m
		WHERE m.tenant_id = $1::uuid AND m.direction = 'OUTBOUND'
			AND m.status = 'QUEUED' AND m."deletedAt" IS NULL
			AND `+validSendConversationSQL+`
			AND `+deliverableSendContentSQL+`
			AND `+stuckAgeSQL+`
			AND m.attempts >= 0 AND m.attempts < $3
		AND NOT `+liveClaimSQL+`
			AND NOT `+approvalEligibleSQL,
		tenantID, olderThanSeconds, SendMaxAttempts).Scan(&n); err != nil {
		return 0, fmt.Errorf("stuck held approval count: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return n, nil
}

func (s *PostgresStore) MarkSendFailed(ctx context.Context, tenantID, messageID, reason string, countAttempt bool) (bool, error) {
	// Node stampPatch + MERGE_STAMP: explicit nulls, merged
	// into the existing send stamp (parts/actor/unknown keys
	// survive), updatedAt on the DB clock.
	patch, err := json.Marshal(map[string]any{
		"claimOwner":    nil,
		"claimUntil":    nil,
		"outcome":       "failed",
		"reason":        reason,
		"nextAttemptAt": nil,
	})
	if err != nil {
		return false, err
	}
	tx, err := s.beginTenantTx(ctx, tenantID)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	tag, err := tx.Exec(ctx, `
		UPDATE "InboxMessage" m SET status = 'FAILED',
			"lastError" = $3,
			attempts = m.attempts + CASE WHEN $4 THEN 1 ELSE 0 END,
			metadata = jsonb_set(
				`+metadataBaseSQL+` ||
				jsonb_build_object('send',
					`+sendBaseSQL+` || $5::jsonb),
				'{send,updatedAt}', to_jsonb(now())),
			"updatedAt" = (now() AT TIME ZONE 'UTC')
		WHERE m.tenant_id = $1::uuid AND m.id = $2
			AND m.status = 'QUEUED' AND m.direction = 'OUTBOUND'
			AND NOT `+liveClaimSQL+`
			AND (m."deletedAt" IS NOT NULL OR
				NOT `+validSendConversationSQL+` OR
				NOT `+deliverableSendContentSQL+` OR
				(`+approvalEligibleSQL+` AND `+notDeferredSQL+`))`,
		tenantID, messageID, reason, countAttempt, patch)
	if err != nil {
		return false, fmt.Errorf("mark send failed: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

var _ SweepStore = (*PostgresStore)(nil)
