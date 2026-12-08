package token

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

const testSecret = "test-signing-secret-0123456789abcdef"

func TestSocketTicketRoundTrip(t *testing.T) {
	s, err := NewSigner(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	admin, err := s.SignSocketTicket("tenant-1", ActorAdmin, "u1", []string{"view_inbox", "create_inbox"}, "")
	if err != nil {
		t.Fatal(err)
	}
	got := s.VerifySocketTicket(admin)
	if got == nil || got.UserID != "u1" || got.TenantID != "tenant-1" || got.Actor != ActorAdmin {
		t.Fatalf("admin ticket did not verify: %+v", got)
	}
	if len(got.Permissions) != 2 {
		t.Fatalf("permissions lost: %v", got.Permissions)
	}

	visitor, err := s.SignSocketTicket("tenant-1", ActorVisitor, "", nil, "c1")
	if err != nil {
		t.Fatal(err)
	}
	got = s.VerifySocketTicket(visitor)
	if got == nil || got.ConversationID != "c1" || got.Actor != ActorVisitor {
		t.Fatalf("visitor ticket did not verify: %+v", got)
	}
}

func TestSocketTicketRejects(t *testing.T) {
	s, _ := NewSigner(testSecret)
	visitor, _ := s.SignSocketTicket("tenant-1", ActorVisitor, "", nil, "c1")
	cases := map[string]string{
		"tampered":        visitor + "x",
		"garbage":         "garbage",
		"empty":           "",
		"no-dot":          "abc",
		"wrong-kind":      mustSign(t, s, map[string]any{"kind": "inbox-visitor", "tenantId": "t", "exp": time.Now().Add(time.Minute).UnixMilli()}),
		"expired":         mustSign(t, s, map[string]any{"kind": KindSocket, "tenantId": "t", "actor": "visitor", "conversationId": "c1", "nonce": "n", "exp": time.Now().Add(-time.Second).UnixMilli()}),
		"admin-no-user":   mustSign(t, s, map[string]any{"kind": KindSocket, "tenantId": "t", "actor": "admin", "nonce": "n", "exp": time.Now().Add(time.Minute).UnixMilli()}),
		"visitor-no-conv": mustSign(t, s, map[string]any{"kind": KindSocket, "tenantId": "t", "actor": "visitor", "nonce": "n", "exp": time.Now().Add(time.Minute).UnixMilli()}),
		"bad-actor":       mustSign(t, s, map[string]any{"kind": KindSocket, "tenantId": "t", "actor": "root", "nonce": "n", "exp": time.Now().Add(time.Minute).UnixMilli()}),
		"no-tenant":       mustSign(t, s, map[string]any{"kind": KindSocket, "actor": "visitor", "conversationId": "c1", "nonce": "n", "exp": time.Now().Add(time.Minute).UnixMilli()}),
	}
	for name, tok := range cases {
		if got := s.VerifySocketTicket(tok); got != nil {
			t.Errorf("%s: expected nil, got %+v", name, got)
		}
	}
	// A token signed with another secret must not verify.
	other, _ := NewSigner("different-secret")
	if got := other.VerifySocketTicket(visitor); got != nil {
		t.Errorf("cross-secret token verified: %+v", got)
	}
}

func TestSignerFailsClosedWithoutSecret(t *testing.T) {
	if _, err := NewSigner(""); err == nil {
		t.Error("expected error for empty secret")
	}
	if SecretFromChain("", "  ", "second") != "second" {
		t.Error("secret chain did not pick the first non-blank value")
	}
}

func TestSignRejectsInvalidInput(t *testing.T) {
	s, _ := NewSigner(testSecret)
	for _, tc := range []struct{ tenant, actor, user, conv string }{
		{"", ActorAdmin, "u1", ""},
		{"t", ActorAdmin, "", ""},
		{"t", ActorVisitor, "", ""},
		{"t", "root", "u1", ""},
	} {
		if _, err := s.SignSocketTicket(tc.tenant, tc.actor, tc.user, nil, tc.conv); err == nil {
			t.Errorf("expected error for %+v", tc)
		}
	}
}

func TestVerifyHMACSHA256Hex(t *testing.T) {
	// Known vector: HMAC-SHA256("key", "The quick brown fox jumps over the lazy dog").
	mac := hmac.New(sha256.New, []byte("key"))
	mac.Write([]byte("The quick brown fox jumps over the lazy dog"))
	want := hex.EncodeToString(mac.Sum(nil))
	body := []byte("The quick brown fox jumps over the lazy dog")
	if !VerifyHMACSHA256Hex(body, "key", want) {
		t.Error("valid hex MAC rejected")
	}
	if !VerifyHMACSHA256Hex(body, "key", strings.ToUpper(want)) {
		t.Error("uppercase hex MAC rejected (Node lowercases before compare)")
	}
	if VerifyHMACSHA256Hex(body, "key", want[:len(want)-1]+"0") {
		t.Error("tampered MAC accepted")
	}
	if VerifyHMACSHA256Hex(body, "", want) || VerifyHMACSHA256Hex(body, "key", "") {
		t.Error("empty secret/provided accepted")
	}
}

// mustSign builds a token with an arbitrary payload using the signer's
// secret, for negative tests.
func mustSign(t *testing.T, s *Signer, payload map[string]any) string {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	body := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, []byte(s.secret))
	mac.Write([]byte(body))
	return body + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}
