package domain

import "time"

// Actor kinds for outbound sends (Round 2 Step 4, plan §2.5 V2 seam).
// Every queued provider send carries who authored it and its approval
// state, so the V2 AI service plugs into the SAME queue with the same
// guardrails instead of growing a second send path: staff sends are
// approved by construction, AI drafts arrive as pending and only a
// human approval (which re-enqueues the job as approved) lets the
// sender touch a provider.
const (
	ActorStaff    = "staff"
	ActorAI       = "ai"
	ActorSystem   = "system"
	ActorCustomer = "customer"
)

// Approval states for queued sends.
const (
	ApprovalApproved = "approved"
	ApprovalPending  = "pending"
	ApprovalRejected = "rejected"
)

// SendActor attributes a queued send (metadata.send.actor).
type SendActor struct {
	Kind   string  `json:"kind"`             // staff | ai | system | customer
	UserID *string `json:"userId,omitempty"` // staff user id when known
}

// SendPartRecord is one delivered provider part of a multi-part send
// (text + media + catalog can be several provider calls). Persisting
// each part as it lands lets a retry resume after the last delivered
// part instead of re-sending the whole message — the duplicate-send
// guard for the parts a provider already accepted.
type SendPartRecord struct {
	Index      int    `json:"index"`
	ExternalID string `json:"externalId"`
}

// SendStamp is metadata.send: the Go sender's durable bookkeeping on
// the InboxMessage row. It lives in the existing metadata jsonb (no
// schema fork, no migration): Node writes metadata only at create
// time (contentMetadata) and the retention sweep only nulls
// metadata.attachment, so this key survives the Node path untouched.
// It carries the atomic claim lease (duplicate-worker guard), the
// actor + approval state (§2.5), per-part progress, and the final
// outcome/reason for audit. The customer-visible failure reason is
// ALSO written to the lastError column (the UI-visible field).
type SendStamp struct {
	Version        int              `json:"v"`
	IdempotencyKey string           `json:"idempotencyKey"` // inbox-send-{messageId}, BullMQ jobId parity
	Actor          SendActor        `json:"actor"`
	ApprovalState  string           `json:"approvalState"`
	ClaimOwner     string           `json:"claimOwner,omitempty"`
	ClaimUntil     *time.Time       `json:"claimUntil,omitempty"`
	Parts          []SendPartRecord `json:"parts,omitempty"`
	Outcome        string           `json:"outcome,omitempty"` // sent | failed
	Reason         string           `json:"reason,omitempty"`
	NextAttemptAt  *time.Time       `json:"nextAttemptAt,omitempty"`
	UpdatedAt      *time.Time       `json:"updatedAt,omitempty"`
}

// IdempotencyKeyFor is the send job id, identical to the BullMQ
// jobId Node enqueues with (inbox.service.ts postMessage), so a
// message has ONE identity across both queues during canary/rollback.
func IdempotencyKeyFor(messageID string) string {
	return "inbox-send-" + messageID
}

// PartsDone is how many leading parts are already delivered.
func (s *SendStamp) PartsDone() int {
	if s == nil {
		return 0
	}
	done := 0
	for _, p := range s.Parts {
		if p.Index == done {
			done++
		}
	}
	return done
}
