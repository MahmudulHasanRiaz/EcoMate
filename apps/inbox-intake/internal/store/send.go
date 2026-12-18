package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
)

// Connection mirrors InboxChannelConnection (send-relevant subset).
// Token fields stay encrypted here; decryption is the sender's job.
type Connection struct {
	ID                string
	TenantID          string
	Channel           string
	Status            string // CONNECTED | DISCONNECTED | ERROR | NOT_CONFIGURED
	ExternalAccountID *string
	AccessTokenEnc    *string
	RefreshTokenEnc   *string
	TokenExpiresAt    *time.Time
	Metadata          map[string]any
	LastError         *string
}

// DefaultClaimLease is the D1 lease (Node
// INBOX_CLAIM_LEASE_SECONDS), extended per part.
const DefaultClaimLease = 2 * time.Minute

// StampTimeHorizon is the Packet57-D far-future
// stamp-time bound (Node INBOX_STAMP_TIME_HORIZON_SECONDS
// parity, flag OFF, Go 0 live): Packet55-D bounded the
// lease duration at write, but a stamp already on the
// row with claimUntil far in the future (corrupt,
// pre-55 misconfigured ClaimLease, manual edit) still
// read as a live lease forever — claim refused, sweep
// and both counts excluded it, markFailed refused:
// silent QUEUED forever. A far-future nextAttemptAt
// deferred forever, counted nowhere. No legitimate
// stamp is that far out (D1 lease remaining <=120s, D8
// backoff <=40s: 5s exponential, attempts 5), so a stamp
// time beyond this horizon (D4 stuck age; absorbs
// app/DB clock skew on the app-clock backoff stamp) is
// malformed in effect (Packet47-D precedent): not a
// live lease, not a deferral. The next claim stamp
// heals it; in-horizon stamps behave as before.
const StampTimeHorizon = 300 * time.Second

// stampTimeWithinHorizon reports whether a stamp time
// is a plausible future lease/backoff instant: after
// now, but not beyond the Packet57-D horizon.
func stampTimeWithinHorizon(t *time.Time, now time.Time) bool {
	return t != nil && t.After(now) &&
		!t.After(now.Add(StampTimeHorizon))
}

// Packet54-D non-live claim stamp fence (Node claimSend
// parity, flag OFF, Go 0 live): liveClaimSQL only
// recognizes a non-empty claimOwner with a future
// claimUntil, but ClaimSend stamped whatever it was
// handed — an empty owner (zero-value ClaimStamp) or a
// past/zero LeaseUntil won a claim its own fence could
// not see, so every parallel copy also won and all sent
// to the provider. The empty owner also matched the
// ledger owner fence against a seeded/corrupt
// claimOwner=” stamp, letting a caller that never
// claimed complete/fail/release the row. Canonical both
// engines: a claim must stamp a lease the fence
// recognizes — empty owner is a caller bug and errors
// (no stamp, no attempt burn; the sender defaults a
// process owner, so no live caller passes one), a
// non-positive lease duration falls back to the D1
// default (sender ClaimLease withDefaults parity; the
// caller never reads the exact lease back), part-
// progress extension clamps identically, and the ledger
// fence requires a non-empty stored owner. A seeded
// claimOwner=” stamp stays claimable/sweepable — it is
// still not a live lease.
var errEmptyClaimOwner = errors.New("inbox claim owner must be a non-empty string")

// effectiveLeaseUntil stamps exactly the D1 lease
// (Packet54-D non-positive clamp, Packet55-D bound): a
// tiny positive duration expires before the provider
// call so a parallel copy reclaims and double-sends, and
// a huge duration wedges a crashed owner's row beyond
// claim/sweep/markFailed recovery (all refuse a live
// lease, sweep counts exclude it — silent QUEUED
// forever). D1 fixed the lease at 120s extended per part
// and no caller reads the exact lease back, so the
// caller duration is ignored (Node parity).
func effectiveLeaseUntil(now, leaseUntil time.Time) time.Time {
	return now.Add(DefaultClaimLease)
}

// ClaimStamp is what the claiming worker stamps into metadata.send.
type ClaimStamp struct {
	Owner         string
	LeaseUntil    time.Time
	Actor         domain.SendActor
	ApprovalState string
}

// ClaimOutcome distinguishes the ways a claim can resolve. Only
// ClaimWon may call a provider.
type ClaimOutcome string

const (
	ClaimWon            ClaimOutcome = "claimed"
	ClaimNotQueued      ClaimOutcome = "not_queued"      // already SENT/FAILED/etc — idempotent no-op (Node parity)
	ClaimAlreadyClaimed ClaimOutcome = "already_claimed" // a live lease is held — same owner included (Packet53-D)
	ClaimNotFound       ClaimOutcome = "not_found"
	// ClaimHeldApproval: Packet49-D stamp-approval gate —
	// the row stamp is pending/rejected (or the caller job
	// is), so no claim was stamped and no provider call may
	// follow. Node claimSend 'held_approval' parity.
	ClaimHeldApproval ClaimOutcome = "held_approval"
	// ClaimExhausted: Packet50-D exhausted-budget gate —
	// attempts at/over the D8 budget (SendMaxAttempts) is
	// sweep alert-only, so the claim refuses too: no stamp
	// write, no attempt burn, no second provider budget
	// from a stray/duplicate job. Node 'exhausted' parity.
	ClaimExhausted ClaimOutcome = "exhausted"
	// ClaimDeferred: Packet51-D deferred-backoff gate — a
	// future metadata.send.nextAttemptAt (release-for-retry
	// backoff stamp, D8) is sweep-ineligible (Packet46-D),
	// so the claim refuses too: no stamp write, no attempt
	// burn, no early provider attempt from a stray/
	// duplicate/early job. The delayed retry job, or the
	// D4 sweep after expiry, recovers the row. Node
	// 'deferred' parity.
	ClaimDeferred ClaimOutcome = "deferred"
)

// SendContext is everything one send attempt needs, loaded under the
// claim so window/connection facts cannot race another worker.
type SendContext struct {
	Message      *domain.Message
	Conversation *domain.Conversation
	Connection   *Connection // nil when the row is gone
	// LastInboundAt is the newest customer (INBOUND) message time in
	// the conversation — the messaging-window anchor. Nil = the
	// customer never messaged.
	LastInboundAt *time.Time
	// OutboundSinceInbound counts delivered outbound messages after
	// LastInboundAt (TikTok's 10-per-48h rule).
	OutboundSinceInbound int
	// QuotedExternalID is the provider id of the quoted message
	// (replyToMessageId target), for IG reply_to / WhatsApp context /
	// TikTok referenced_message_info. Empty when the quote target
	// has no provider id yet — send proceeds unquoted, the local
	// snapshot still renders.
	QuotedExternalID string
}

// TokenRefreshFunc performs the provider refresh call with the
// CURRENT stored (encrypted) tokens and returns the new encrypted
// pair. It runs while the connection row lock is held
// (single-flight), so it must be time-bounded by the caller.
type TokenRefreshFunc func(ctx context.Context, current *Connection) (accessEnc string, refreshEnc *string, expiresAt *time.Time, err error)

// SendStore is the sender's persistence boundary (Step 4). Both
// PostgresStore and MemoryStore implement it.
type SendStore interface {
	// ClaimSend atomically claims a QUEUED outbound message for one
	// worker: row lock + status check + stamp-approval gate
	// (Packet49-D: held stamp/job -> ClaimHeldApproval, the
	// stamp is the approval authority, a job stamped approved
	// never overwrites a held stamp) + exhausted-budget gate
	// (Packet50-D: attempts >= SendMaxAttempts ->
	// ClaimExhausted) + live-lease check (Packet53-D: a
	// live lease refuses every claim, same owner included
	// — the worker owner is process-wide, so a duplicate
	// job copy on that process must not re-claim and
	// double-send; lease renewal is RecordSendPart) +
	// deferred-backoff
	// gate (Packet51-D: future nextAttemptAt ->
	// ClaimDeferred) + non-live stamp fence (Packet54-D:
	// empty owner errors, non-positive lease duration
	// clamps to the D1 default — a won claim must stamp a
	// lease liveClaimSQL recognizes) + stamp
	// metadata.send (actor, approval state, claim lease) in one
	// transaction. Two workers racing the same message: exactly one
	// wins; the loser sees ClaimAlreadyClaimed and must not send.
	ClaimSend(ctx context.Context, tenantID, messageID string, stamp ClaimStamp) (SendContext, ClaimOutcome, error)

	// RecordSendPart persists one delivered part (and extends the
	// claim lease) so a retry resumes after it. Owner-guarded: a
	// worker that lost its lease cannot write progress.
	RecordSendPart(ctx context.Context, tenantID, messageID, owner string, partIndex int, externalID string, leaseUntil time.Time) error

	// CompleteSend atomically flips QUEUED -> SENT with the external
	// id, attempts+1, lastError cleared, claim released. applied=
	// false when the row was no longer QUEUED under this owner.
	CompleteSend(ctx context.Context, tenantID, messageID, owner, externalID string) (msg *domain.Message, applied bool, err error)

	// FailSend flips QUEUED -> FAILED with the staff-visible reason
	// in lastError. countAttempt increments attempts (provider
	// attempts); window/connection/approval failures pass false.
	FailSend(ctx context.Context, tenantID, messageID, owner, reason string, countAttempt bool) (msg *domain.Message, applied bool, err error)

	// ReleaseSendForRetry records a retryable failure (attempts+1,
	// lastError, nextAttemptAt) and releases the claim, leaving the
	// row QUEUED for the delayed retry job.
	ReleaseSendForRetry(ctx context.Context, tenantID, messageID, owner, reason string, nextAttemptAt time.Time) error

	// RefreshConnectionToken is the TikTok single-flight: it locks
	// the connection row, re-checks expiry inside the lock (a
	// concurrent worker may have just refreshed), and only then
	// calls refresh and writes the new tokens back in the same
	// transaction. Concurrent sends for one connection therefore
	// cause exactly one provider refresh and never a last-write-
	// wins older token. Returns the connection to send with.
	RefreshConnectionToken(ctx context.Context, tenantID, connectionID string, refreshBefore time.Time, refresh TokenRefreshFunc) (*Connection, error)
}

// validSendChannel is the Packet61-D malformed-channel
// fence predicate (Node INBOX_SEND_CHANNELS parity, flag
// OFF, Go 0 live): exactly the five canonical channels
// (domain.Channel*). InboxConversation.channel is TEXT
// with no CHECK, so ”, lowercase, trailing-space or
// garbage values (corrupt/import/manual edit) claimed
// normally — Node attemptSend skipped its plan-feature
// gate and fell through to the TikTok text send with
// whatever connection the row pointed at, Go planned
// its default branch and failed 'unsupported channel'
// only after claiming. A non-canonical channel is
// terminal in effect: claim refuses ClaimNotQueued,
// sweep/counts exclude, MarkSendFailed cleans up.
// validExternalThreadID is the Packet62-D empty-thread
// fence predicate, tightened Packet63-D to
// whitespace-free (Node claimSend parity, flag OFF, Go
// 0 live): externalThreadId is TEXT NOT NULL with no
// CHECK, so empty/whitespace-only claimed normally —
// the sender used it as the provider RecipientID ”
// (error, attempts burned) and Node WEBSITE marked the
// row SENT to no visitor; a padded/internal-whitespace
// id (' thread-1 ', 'thread 1') did the same, and no
// canonical recipient (provider PSID/IGSID/WhatsApp/
// TikTok id, website visitorId uuid) contains
// whitespace. The sweep relayed such rows every tick
// (bounded-batch starvation) with both alert counts
// including them. Canonical: non-empty with no
// whitespace anywhere; the whitespace set is POSIX
// [:space:], identical to the SQL predicate and the
// Node claim check (not strings.TrimSpace's unicode
// superset). Terminal: claim refuses ClaimNotQueued,
// sweep/counts exclude, MarkSendFailed cleans up even
// when held/deferred.
func validExternalThreadID(threadID string) bool {
	return threadID != "" &&
		!strings.ContainsAny(threadID, " \t\n\v\f\r")
}

// validConnectionID is the Packet65-D
// malformed-connectionId fence predicate (Node
// claimSend parity, flag OFF, Go 0 live):
// InboxConversation.connectionId is TEXT NOT NULL
// with no CHECK and an id-only FK, so a corrupt/
// imported connection row with an empty/whitespace/
// padded id (or a manual edit of both rows) claimed
// normally — the post-claim connection lookup by the
// padded id missed (Node markFailed 'Channel is not
// connected' only after claiming, Go loaded
// Connection nil), and the sweep relayed such rows
// every tick with both counts including them. No
// canonical connection id (uuid) contains
// whitespace. Canonical: non-empty with no POSIX
// [:space:] anywhere, identical to the SQL predicate
// and the Node claim check. Terminal: claim refuses
// ClaimNotQueued, sweep/counts exclude,
// MarkSendFailed cleans up even when held/deferred.
func validConnectionID(connectionID string) bool {
	return connectionID != "" &&
		!strings.ContainsAny(connectionID, " \t\n\v\f\r")
}

// validSendConversation is the Packet61/62/63/65-D
// combined conversation shape (channel canonical +
// recipient + connection reference whitespace-free),
// memory-store form of validSendConversationSQL.
func validSendConversation(conv *domain.Conversation) bool {
	return validSendChannel(conv.Channel) &&
		validExternalThreadID(conv.ExternalThreadID) &&
		validConnectionID(conv.ConnectionID)
}

// deliverableSendContent is the Packet64-D
// no-deliverable-content fence predicate (Node
// hasDeliverableSendContent parity, flag OFF, Go 0
// live): Packet61-63-D fenced the conversation
// shape, but a QUEUED row with an empty/whitespace
// body and no attachment/catalog/template/quick
// reply (body TEXT NOT NULL, no CHECK; corrupt/
// import/manual edit, media expiry nulling a
// body-less row's attachment) claimed normally —
// Plan/buildSendParts composed zero parts and failed
// only after claiming, Node WEBSITE marked SENT
// empty, and the sweep relayed such rows every tick
// with both alert counts including them. Canonical:
// deliverable iff a part source exists —
// non-whitespace body character (POSIX [:space:]
// set, SQL/Node identical), attachment
// kind/url/latitude/contact (type/link/contacts ride
// ExtraMetadata on the PG leg via the SQL predicate;
// the decoded Attachment carries kind/url), catalog
// products, template name, or a usable quick reply.
// Terminal: claim refuses ClaimNotQueued, sweep/
// counts exclude, MarkSendFailed cleans up even when
// held/deferred. Packet66-D blank/null tightening:
// a whitespace-only attachment kind/url, template
// name, or quick-reply string, a JSON-null
// latitude/contact(s) key (raw form), or a
// non-string scalar counted by SQL ->> alone is
// presence without content, not deliverable —
// claim won and Plan/buildSendParts composed a
// blank part the provider rejected (WEBSITE SENT
// blank), sweep relayed it every tick.

// nonBlankSendString is the Packet66-D blank-source
// check: a string part source counts only with a
// non-POSIX-whitespace character (identical to the
// SQL [^[:space:]] and Node checks).
func nonBlankSendString(s string) bool {
	return strings.ContainsFunc(s, func(r rune) bool {
		return !strings.ContainsRune(" \t\n\v\f\r", r)
	})
}

// deliverableSendContent is the memory-store form
// of deliverableSendContentSQL (Packet64/66-D).
func deliverableSendContent(m *domain.Message) bool {
	if nonBlankSendString(m.Body) {
		return true
	}
	if a := m.Attachment; a != nil &&
		(nonBlankSendString(a.Kind) || nonBlankSendString(a.URL) ||
			a.Latitude != nil || a.Contact != nil) {
		return true
	}
	switch c := m.Catalog.(type) {
	case *domain.Catalog:
		if c != nil && len(c.Products) > 0 {
			return true
		}
	case domain.Catalog:
		if len(c.Products) > 0 {
			return true
		}
	case map[string]any:
		if products, ok := c["products"].([]any); ok &&
			len(products) > 0 {
			return true
		}
	}
	for _, q := range m.QuickReplies {
		if nonBlankSendString(q) {
			return true
		}
	}
	for _, key := range []string{"template", "whatsappTemplate"} {
		if tpl, ok := m.ExtraMetadata[key].(map[string]any); ok {
			if name, ok := tpl["name"].(string); ok &&
				nonBlankSendString(name) {
				return true
			}
		}
	}
	// Legacy quick_replies shape (Node parity) rides
	// ExtraMetadata; object titles count when
	// non-blank, string chips when non-empty.
	if raw, ok := m.ExtraMetadata["quick_replies"].([]any); ok {
		for _, item := range raw {
			switch v := item.(type) {
			case string:
				if nonBlankSendString(v) {
					return true
				}
			case map[string]any:
				for _, k := range []string{"title", "label", "text"} {
					if title, ok := v[k].(string); ok &&
						strings.ContainsFunc(title, func(r rune) bool {
							return !strings.ContainsRune(" \t\n\v\f\r", r)
						}) {
						return true
					}
				}
			}
		}
	}
	return false
}

// deliverableSendContentRaw is the PG claim form:
// raw metadata jsonb, so legacy attachment
// type/link/contacts keys the decoded Attachment
// drops still count exactly like the SQL predicate
// and Node (Packet64-D).
func deliverableSendContentRaw(body string, raw []byte) bool {
	if nonBlankSendString(body) {
		return true
	}
	var meta map[string]any
	if err := json.Unmarshal(raw, &meta); err != nil {
		return false
	}
	str := func(m map[string]any, k string) string {
		s, _ := m[k].(string)
		return s
	}
	if att, ok := meta["attachment"].(map[string]any); ok {
		// Packet66-D: blank/non-string string sources
		// and JSON-null structured keys are presence
		// without content (Node/SQL parity).
		if nonBlankSendString(str(att, "kind")) ||
			nonBlankSendString(str(att, "type")) ||
			nonBlankSendString(str(att, "url")) ||
			nonBlankSendString(str(att, "link")) {
			return true
		}
		for _, k := range []string{"latitude", "contact", "contacts"} {
			if v, present := att[k]; present && v != nil {
				return true
			}
		}
	}
	if catalog, ok := meta["catalog"].(map[string]any); ok {
		if products, ok := catalog["products"].([]any); ok &&
			len(products) > 0 {
			return true
		}
	}
	for _, key := range []string{"template", "whatsappTemplate"} {
		if tpl, ok := meta[key].(map[string]any); ok &&
			nonBlankSendString(str(tpl, "name")) {
			return true
		}
	}
	quick, _ := meta["quickReplies"].([]any)
	if quick == nil {
		quick, _ = meta["quick_replies"].([]any)
	}
	for _, item := range quick {
		switch v := item.(type) {
		case string:
			if nonBlankSendString(v) {
				return true
			}
		case map[string]any:
			for _, k := range []string{"title", "label", "text"} {
				if strings.ContainsFunc(str(v, k), func(r rune) bool {
					return !strings.ContainsRune(" \t\n\v\f\r", r)
				}) {
					return true
				}
			}
		}
	}
	return false
}

func validSendChannel(channel string) bool {
	switch channel {
	case domain.ChannelMessenger, domain.ChannelInstagram,
		domain.ChannelWhatsApp, domain.ChannelTikTok,
		domain.ChannelWebsite:
		return true
	}
	return false
}

// approvalHeld is the Packet49-D claim gate predicate
// (Node claimSend parity): absent/empty/approved may claim;
// pending/rejected/any other stamp or caller value is held.
// Malformed stamp approval decodes as pending (Packet48-D),
// so it is held here too.
func approvalHeld(stampApproval, callerApproval string) bool {
	for _, v := range []string{stampApproval, callerApproval} {
		if v != "" && v != domain.ApprovalApproved {
			return true
		}
	}
	return false
}
