// Package token implements the signed, self-contained tokens from
// apps/backend/src/inbox/inbox-state.ts, byte-for-byte compatible at
// the algorithm level:
//
//	token = base64url(JSON payload) + "." + base64url(HMAC-SHA256(secret, body))
//
// The signing secret reuses the same chain as Node (OAUTH_STATE_SECRET
// first, then APP_ENCRYPTION_KEY / LICENSE_ENCRYPTION_KEY). No secret
// configured fails closed, exactly like Node. Verification is over the
// raw body string with a constant-time MAC comparison, so tokens minted
// by Node verify here and vice versa — JSON field order is irrelevant
// because the payload is parsed, never re-serialised, for verification.
package token

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// SocketTicketTTL is the 60s ticket lifetime (INBOX_SOCKET_TICKET_TTL_MS).
const SocketTicketTTL = 60 * time.Second

// KindSocket is the "kind" claim for realtime tickets.
const KindSocket = "inbox-socket"

// Actor values carried by a socket ticket.
const (
	ActorAdmin   = "admin"
	ActorVisitor = "visitor"
)

// SocketTicket mirrors InboxSocketTicket in inbox-state.ts.
type SocketTicket struct {
	Kind           string   `json:"kind"`
	TenantID       string   `json:"tenantId"`
	Actor          string   `json:"actor"` // admin | visitor
	UserID         string   `json:"userId,omitempty"`
	Permissions    []string `json:"permissions,omitempty"`
	ConversationID string   `json:"conversationId,omitempty"`
	Nonce          string   `json:"nonce"`
	Exp            int64    `json:"exp"` // epoch milliseconds
}

// Signer signs and verifies inbox tokens with one secret.
type Signer struct {
	secret string
}

// NewSigner returns a Signer, failing closed when the secret is blank.
func NewSigner(secret string) (*Signer, error) {
	if strings.TrimSpace(secret) == "" {
		return nil, errors.New("OAUTH_STATE_SECRET / APP_ENCRYPTION_KEY is not configured; inbox tokens cannot be signed")
	}
	return &Signer{secret: secret}, nil
}

// SecretFromChain picks the first non-blank value, mirroring Node's
// secret() in inbox-state.ts (whitespace-only counts as unset).
func SecretFromChain(candidates ...string) string {
	for _, c := range candidates {
		if strings.TrimSpace(c) != "" {
			return c
		}
	}
	return ""
}

func newNonce() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(fmt.Sprintf("token: crypto/rand failed: %v", err))
	}
	// UUIDv4 shape, matching Node's randomUUID().
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x",
		b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// SignSocketTicket mints a 60s ticket. Input validation mirrors
// verifyInboxSocketTicket's structural rules so we never mint a
// ticket that would fail verification.
func (s *Signer) SignSocketTicket(tenantID, actor, userID string, permissions []string, conversationID string) (string, error) {
	if tenantID == "" {
		return "", errors.New("tenantId is required")
	}
	switch actor {
	case ActorAdmin:
		if userID == "" {
			return "", errors.New("admin ticket requires userId")
		}
	case ActorVisitor:
		if conversationID == "" {
			return "", errors.New("visitor ticket requires conversationId")
		}
	default:
		return "", errors.New("actor must be admin or visitor")
	}
	t := SocketTicket{
		Kind:           KindSocket,
		TenantID:       tenantID,
		Actor:          actor,
		UserID:         userID,
		Permissions:    permissions,
		ConversationID: conversationID,
		Nonce:          newNonce(),
		Exp:            time.Now().Add(SocketTicketTTL).UnixMilli(),
	}
	return s.sign(t)
}

func (s *Signer) sign(payload any) (string, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	body := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, []byte(s.secret))
	mac.Write([]byte(body))
	return body + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}

// VerifySocketTicket verifies a ticket and returns its claims, or nil
// when the token is malformed, tampered with, expired, of the wrong
// kind, or structurally invalid — the same fail-closed cases as Node.
func (s *Signer) VerifySocketTicket(token string) *SocketTicket {
	var t SocketTicket
	if !s.verify(token, KindSocket, &t) {
		return nil
	}
	if t.TenantID == "" {
		return nil
	}
	switch t.Actor {
	case ActorAdmin:
		if t.UserID == "" {
			return nil
		}
	case ActorVisitor:
		if t.ConversationID == "" {
			return nil
		}
	default:
		return nil
	}
	return &t
}

// verify checks the MAC (constant-time) and decodes the payload,
// enforcing kind and expiry (exp is epoch milliseconds).
func (s *Signer) verify(token, kind string, out any) bool {
	body, mac, ok := splitToken(token)
	if !ok {
		return false
	}
	expected := hmac.New(sha256.New, []byte(s.secret))
	expected.Write([]byte(body))
	want := base64.RawURLEncoding.EncodeToString(expected.Sum(nil))
	if len(mac) != len(want) || subtle.ConstantTimeCompare([]byte(mac), []byte(want)) != 1 {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(body)
	if err != nil {
		return false
	}
	var probe struct {
		Kind string `json:"kind"`
		Exp  int64  `json:"exp"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil {
		return false
	}
	if probe.Kind != kind || probe.Exp < time.Now().UnixMilli() {
		return false
	}
	return json.Unmarshal(raw, out) == nil
}

func splitToken(token string) (body, mac string, ok bool) {
	for i := 0; i < len(token); i++ {
		if token[i] == '.' {
			return token[:i], token[i+1:], token[:i] != "" && token[i+1:] != ""
		}
	}
	return "", "", false
}

// VerifyHMACSHA256Hex is Node's verifyHmacSha256Hex: constant-time
// HMAC-SHA256 hex check over the raw body (Meta X-Hub-Signature-256).
func VerifyHMACSHA256Hex(rawBody []byte, secret, providedHex string) bool {
	if secret == "" || providedHex == "" {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(rawBody)
	expected := hex.EncodeToString(mac.Sum(nil))
	a := []byte(lowerHex(providedHex))
	b := []byte(expected)
	return len(a) == len(b) && subtle.ConstantTimeCompare(a, b) == 1
}

func lowerHex(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'F' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}
