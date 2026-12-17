package domain

import (
	"bytes"
	"encoding/json"
	"math"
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
//
// Packet48-D: a garbage entry (number/bool/null, record
// with non-integer/negative index) decodes as Index=-2
// (invalid, dropped by stamp decode) instead of erroring —
// Node part readers filter such entries, Go must not wedge
// the claim on them. Non-string externalId/key drop to "".
func (r *SendPartRecord) UnmarshalJSON(raw []byte) error {
	var legacy string
	if err := json.Unmarshal(raw, &legacy); err == nil && legacy != "" {
		r.Index = -1
		r.ExternalID = ""
		r.Key = legacy
		return nil
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		*r = SendPartRecord{Index: -2}
		return nil
	}
	index, ok := stampInt(fields["index"])
	if !ok || index < 0 {
		*r = SendPartRecord{Index: -2}
		return nil
	}
	r.Index = index
	r.ExternalID, _ = stampString(fields["externalId"])
	r.Key, _ = stampString(fields["key"])
	return nil
}

// stampString decodes a JSON string field; ok=false for
// absent/null/non-string (Packet48-D malformed = absent).
func stampString(raw json.RawMessage) (string, bool) {
	var text string
	if err := json.Unmarshal(raw, &text); err != nil {
		return "", false
	}
	return text, true
}

// stampInt decodes a JSON integral number (1 and 1.0 both,
// Node Number.isInteger parity).
func stampInt(raw json.RawMessage) (int, bool) {
	var num float64
	if err := json.Unmarshal(raw, &num); err != nil ||
		num != math.Trunc(num) || math.IsInf(num, 0) {
		return 0, false
	}
	return int(num), true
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

// stampTimeLayouts are the timestamp spellings a stamp
// time may legitimately carry beyond RFC3339Nano (what
// Node toISOString / Go marshal / PG to_jsonb(now()) all
// write): Postgres text output uses a space separator and
// may drop the tz colon. A value matching none of these
// (or not a string at all) is corruption, not a lease.
var stampTimeLayouts = []string{
	time.RFC3339Nano,
	"2006-01-02 15:04:05.999999999Z07:00",
	"2006-01-02T15:04:05.999999999Z0700",
	"2006-01-02 15:04:05.999999999Z0700",
	"2006-01-02T15:04:05.999999999Z07",
	"2006-01-02 15:04:05.999999999Z07",
}

// parseStampTime parses one stamp time field. ok=false
// means absent/null/unparseable — the field is dropped
// (Packet47-D, Node parity: Date.parse NaN = not a live
// lease / not deferred; the next claim stamp heals it).
func parseStampTime(raw json.RawMessage) (t *time.Time, ok bool) {
	var text string
	if err := json.Unmarshal(raw, &text); err != nil || text == "" {
		return nil, false
	}
	for _, layout := range stampTimeLayouts {
		if parsed, err := time.Parse(layout, text); err == nil {
			utc := parsed.UTC()
			return &utc, true
		}
	}
	return nil, false
}

// UnmarshalJSON decodes known fields and retains unknown
// keys in Extra. Node writes explicit nulls for cleared
// fields (claimOwner/claimUntil/reason/nextAttemptAt);
// null decodes to the zero value here, identical meaning.
//
// Packet47-D: malformed claimUntil/nextAttemptAt/updatedAt
// (garbage, empty, non-string) decode as absent instead of
// erroring — strict time.Time JSON wedged ClaimSend
// forever on a corrupt stamp, including the malformed
// nextAttemptAt row Packet46-D had just made sweepable
// (Node claim deletes it and proceeds). A parseable time
// in any stampTimeLayouts spelling is preserved, so a
// genuinely live lease still fences.
//
// Packet48-D: same rule for stamp SHAPE (Node claim/sweep
// parity). A non-object send ("garbage"/123/[]/true)
// decodes as no stamp; malformed known fields decode as
// absent — non-string claimOwner is not a live owner,
// non-object actor / non-string kind is no actor (claim
// falls back to staff), non-array parts / garbage entries
// drop — EXCEPT present-but-malformed approvalState,
// which decodes as pending (held): approval is never
// forged from corruption, matching the sweep SQL type
// guard both engines. Unknown keys still survive in Extra.
func (s *SendStamp) UnmarshalJSON(raw []byte) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		*s = SendStamp{}
		return nil
	}
	var all map[string]json.RawMessage
	if err := json.Unmarshal(raw, &all); err != nil {
		return err
	}
	times := map[string]*time.Time{}
	for _, key := range []string{"claimUntil", "nextAttemptAt", "updatedAt"} {
		if value, present := all[key]; present {
			if parsed, ok := parseStampTime(value); ok {
				times[key] = parsed
			}
			// Rewritten below from times (or dropped);
			// never let the strict decoder see it raw.
			delete(all, key)
		}
	}
	// Packet48-D field-shape sanitization: rewrite or drop
	// every known field the strict decoder would choke on.
	if value, present := all["v"]; present {
		if version, ok := stampInt(value); ok {
			rawVersion, _ := json.Marshal(version)
			all["v"] = rawVersion
		} else {
			delete(all, "v")
		}
	}
	for _, key := range []string{
		"idempotencyKey", "claimOwner", "outcome", "reason",
	} {
		if value, present := all[key]; present {
			if _, ok := stampString(value); !ok {
				delete(all, key)
			}
		}
	}
	if value, present := all["approvalState"]; present {
		if _, ok := stampString(value); !ok &&
			string(bytes.TrimSpace(value)) != "null" {
			// Held, never approved-by-corruption.
			all["approvalState"] = json.RawMessage(
				`"` + ApprovalPending + `"`)
		} else if !ok {
			delete(all, "approvalState")
		}
	}
	if value, present := all["actor"]; present {
		var actor map[string]json.RawMessage
		kind, kindOK := "", false
		if err := json.Unmarshal(value, &actor); err == nil {
			kind, kindOK = stampString(actor["kind"])
		}
		if !kindOK || kind == "" {
			delete(all, "actor")
		} else {
			clean := map[string]json.RawMessage{
				"kind": actor["kind"],
			}
			if userID, ok := stampString(actor["userId"]); ok {
				rawID, _ := json.Marshal(userID)
				clean["userId"] = rawID
			}
			rawActor, err := json.Marshal(clean)
			if err != nil {
				return err
			}
			all["actor"] = rawActor
		}
	}
	if value, present := all["parts"]; present {
		var entries []json.RawMessage
		if err := json.Unmarshal(value, &entries); err != nil {
			delete(all, "parts")
		}
	}
	sanitized, err := json.Marshal(all)
	if err != nil {
		return err
	}
	type stamp SendStamp
	var decoded stamp
	if err := json.Unmarshal(sanitized, &decoded); err != nil {
		return err
	}
	*s = SendStamp(decoded)
	// Drop garbage part entries (Index=-2 sentinel).
	if len(s.Parts) > 0 {
		kept := s.Parts[:0]
		for _, part := range s.Parts {
			if part.Index >= -1 {
				kept = append(kept, part)
			}
		}
		s.Parts = kept
	}
	s.ClaimUntil = times["claimUntil"]
	s.NextAttemptAt = times["nextAttemptAt"]
	s.UpdatedAt = times["updatedAt"]
	s.Extra = nil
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
