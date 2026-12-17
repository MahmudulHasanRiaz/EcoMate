package domain

import (
	"encoding/json"
	"time"
)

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
	// Key is Node's stable part key (packet37-A/B). Preserved
	// verbatim so a Go claim/progress rewrite never strips the
	// key Node resume matches on (packet38-D parity).
	Key string `json:"key,omitempty"`
}

// UnmarshalJSON accepts both stamp shapes: Go/Node records
// {index, externalId, key?} and legacy Node string keys
// ("text:0", pre-D3). A legacy entry decodes as Index=-1 +
// Key: its Go-plan index is unknown (Node order differed),
// so PartsDone must not count it as a delivered leading part
// — Go may re-send that part (bounded duplicate), but the
// stamp no longer fails decode and wedges the claim.
func (r *SendPartRecord) UnmarshalJSON(raw []byte) error {
	var legacy string
	if err := json.Unmarshal(raw, &legacy); err == nil {
		r.Index = -1
		r.ExternalID = ""
		r.Key = legacy
		return nil
	}
	type record SendPartRecord
	var decoded record
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return err
	}
	*r = SendPartRecord(decoded)
	return nil
}

// MarshalJSON writes a legacy key-only entry back as the
// plain string Node wrote (verbatim preservation until a
// Node plan-reaching attempt rewrites records); real records
// marshal as objects including Key when present.
func (r SendPartRecord) MarshalJSON() ([]byte, error) {
	if r.Index < 0 && r.Key != "" {
		return json.Marshal(r.Key)
	}
	type record SendPartRecord
	return json.Marshal(record(r))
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
	// Extra carries stamp keys this build does not know,
	// verbatim. Node's claim/ledger writes merge into the
	// existing stamp ({...send, ...patch}); a Go rewrite that
	// dropped unknown keys would silently delete a newer
	// Node field on every claim/progress/terminal write
	// (packet41-D cross-engine parity). Known keys never
	// land here, so clearing one (claimOwner etc.) still
	// clears it — no resurrection via Extra.
	Extra map[string]json.RawMessage `json:"-"`
}

var sendStampKnownKeys = map[string]bool{
	"v": true, "idempotencyKey": true, "actor": true,
	"approvalState": true, "claimOwner": true, "claimUntil": true,
	"parts": true, "outcome": true, "reason": true,
	"nextAttemptAt": true, "updatedAt": true,
}

// UnmarshalJSON decodes known fields and retains unknown
// keys in Extra. Node writes explicit nulls for cleared
// fields (claimOwner/claimUntil/reason/nextAttemptAt);
// null decodes to the zero value here, identical meaning.
func (s *SendStamp) UnmarshalJSON(raw []byte) error {
	type stamp SendStamp
	var decoded stamp
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return err
	}
	*s = SendStamp(decoded)
	s.Extra = nil
	var all map[string]json.RawMessage
	if err := json.Unmarshal(raw, &all); err != nil {
		return err
	}
	for key, value := range all {
		if sendStampKnownKeys[key] {
			continue
		}
		if s.Extra == nil {
			s.Extra = make(map[string]json.RawMessage)
		}
		s.Extra[key] = value
	}
	return nil
}

// MarshalJSON emits known fields merged over Extra, so an
// unknown Node key survives a Go rewrite byte-for-byte.
func (s SendStamp) MarshalJSON() ([]byte, error) {
	type stamp SendStamp
	known, err := json.Marshal(stamp(s))
	if err != nil {
		return nil, err
	}
	if len(s.Extra) == 0 {
		return known, nil
	}
	merged := make(map[string]json.RawMessage, len(s.Extra))
	for key, value := range s.Extra {
		if !sendStampKnownKeys[key] {
			merged[key] = value
		}
	}
	var knownMap map[string]json.RawMessage
	if err := json.Unmarshal(known, &knownMap); err != nil {
		return nil, err
	}
	for key, value := range knownMap {
		merged[key] = value
	}
	return json.Marshal(merged)
}

// IdempotencyKeyFor is the send job id, identical to the BullMQ
// jobId Node enqueues with (inbox.service.ts postMessage), so a
// message has ONE identity across both queues during canary/rollback.
func IdempotencyKeyFor(messageID string) string {
	return "inbox-send-" + messageID
}

// PartsDone is how many leading parts are already delivered:
// the contiguous index prefix starting at 0, order-insensitive
// (Node writes sorted, Go appends). Legacy key-only entries
// (Index=-1) never count — unknown Go-plan position.
func (s *SendStamp) PartsDone() int {
	if s == nil {
		return 0
	}
	seen := make(map[int]bool, len(s.Parts))
	for _, p := range s.Parts {
		if p.Index >= 0 {
			seen[p.Index] = true
		}
	}
	done := 0
	for seen[done] {
		done++
	}
	return done
}
