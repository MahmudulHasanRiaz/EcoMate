package store

import (
	"context"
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
	// ClaimDeferred) + stamp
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
