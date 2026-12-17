package domain

import (
	"encoding/json"
	"strings"
	"testing"
)

// Packet38-D Go parity: legacy Node string parts and Node part
// keys survive stamp decode/rewrite; PartsDone never counts a
// legacy key-only entry as a delivered leading part.
func TestSendStampLegacyAndKeyedParts(t *testing.T) {
	raw := []byte(`{"v":1,"idempotencyKey":"inbox-send-m1","actor":{"kind":"staff"},` +
		`"approvalState":"approved","claimOwner":"node:x",` +
		`"parts":["attachment",{"index":1,"externalId":"e1","key":"text:0"},` +
		`{"index":0,"externalId":"e0"}]}`)
	var stamp SendStamp
	if err := json.Unmarshal(raw, &stamp); err != nil {
		t.Fatalf("legacy stamp must decode: %v", err)
	}
	if len(stamp.Parts) != 3 || stamp.Parts[0].Index != -1 || stamp.Parts[0].Key != "attachment" {
		t.Fatalf("legacy entry = %+v", stamp.Parts)
	}
	if stamp.Parts[1].Key != "text:0" {
		t.Fatalf("node key dropped: %+v", stamp.Parts[1])
	}
	if got := stamp.PartsDone(); got != 2 {
		t.Fatalf("PartsDone = %d, want 2 (indexes 0,1; legacy ignored)", got)
	}
	out, err := json.Marshal(stamp)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"attachment"`, `"key":"text:0"`, `"index":0`} {
		if !strings.Contains(string(out), want) {
			t.Fatalf("round-trip lost %s: %s", want, out)
		}
	}
}

// Packet41-D: Node explicit-null clears decode to zero, and
// unknown stamp keys survive a Go decode/rewrite verbatim
// (Node merges {...send, ...patch}; Go must not drop keys a
// newer Node build added). Clearing a known key still clears.
func TestSendStampNullsAndUnknownKeys(t *testing.T) {
	raw := []byte(`{"v":1,"idempotencyKey":"inbox-send-m1","actor":{"kind":"staff"},` +
		`"approvalState":"approved","claimOwner":null,"claimUntil":null,` +
		`"outcome":"sent","reason":null,"nextAttemptAt":null,` +
		`"futureField":{"x":1},"futureFlag":true}`)
	var stamp SendStamp
	if err := json.Unmarshal(raw, &stamp); err != nil {
		t.Fatal(err)
	}
	if stamp.ClaimOwner != "" || stamp.ClaimUntil != nil || stamp.Reason != "" {
		t.Fatalf("nulls not zero: %+v", stamp)
	}
	stamp.ClaimOwner = "go:w1"
	out, err := json.Marshal(stamp)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"futureField":{"x":1}`, `"futureFlag":true`, `"claimOwner":"go:w1"`} {
		if !strings.Contains(string(out), want) {
			t.Fatalf("round-trip lost %s: %s", want, out)
		}
	}
	stamp.ClaimOwner = ""
	out, err = json.Marshal(stamp)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(out), `"claimOwner"`) {
		t.Fatalf("cleared claimOwner resurrected: %s", out)
	}
}

func TestPartsDoneNonPrefixAndLegacyOnly(t *testing.T) {
	stamp := &SendStamp{Parts: []SendPartRecord{
		{Index: -1, Key: "text:0"},
		{Index: 2, ExternalID: "e2"},
	}}
	if got := stamp.PartsDone(); got != 0 {
		t.Fatalf("PartsDone = %d, want 0 (no index 0)", got)
	}
	var nilStamp *SendStamp
	if got := nilStamp.PartsDone(); got != 0 {
		t.Fatalf("nil PartsDone = %d", got)
	}
}

// Packet47-D: malformed stamp times decode as absent
// (Node Date.parse-NaN parity), never wedge the claim;
// parseable PG-spelling times are preserved so a live
// lease still fences; garbage never resurrects on rewrite.
func TestSendStampMalformedTimes(t *testing.T) {
	raw := []byte(`{"v":1,"actor":{"kind":"ai"},"approvalState":"approved",` +
		`"claimOwner":"node:dead","claimUntil":"not-a-date",` +
		`"nextAttemptAt":12345,"updatedAt":"",` +
		`"parts":[{"index":0,"externalId":"e0"}],"futureField":{"x":1}}`)
	var stamp SendStamp
	if err := json.Unmarshal(raw, &stamp); err != nil {
		t.Fatalf("malformed stamp times must decode: %v", err)
	}
	if stamp.ClaimUntil != nil || stamp.NextAttemptAt != nil || stamp.UpdatedAt != nil {
		t.Fatalf("malformed times not dropped: %+v", stamp)
	}
	if stamp.ClaimOwner != "node:dead" || len(stamp.Parts) != 1 {
		t.Fatalf("rest of stamp lost: %+v", stamp)
	}
	out, err := json.Marshal(stamp)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{`not-a-date`, `"nextAttemptAt"`, `"claimUntil"`} {
		if strings.Contains(string(out), bad) {
			t.Fatalf("garbage %s resurrected: %s", bad, out)
		}
	}
	if !strings.Contains(string(out), `"futureField":{"x":1}`) {
		t.Fatalf("unknown key lost: %s", out)
	}

	// PG text spelling of a future lease: preserved.
	raw = []byte(`{"claimOwner":"node:live",` +
		`"claimUntil":"2999-01-01 00:00:00+00",` +
		`"nextAttemptAt":"2999-01-01T00:00:00.000Z"}`)
	if err := json.Unmarshal(raw, &stamp); err != nil {
		t.Fatal(err)
	}
	if stamp.ClaimUntil == nil || stamp.ClaimUntil.Year() != 2999 ||
		stamp.NextAttemptAt == nil || stamp.NextAttemptAt.Year() != 2999 {
		t.Fatalf("parseable times dropped: %+v", stamp)
	}
}
