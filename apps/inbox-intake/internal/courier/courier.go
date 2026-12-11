// Package courier is the Go intake front door for courier webhooks
// (Steadfast / Pathao / RedX / Carrybee): resolve tenant from Host,
// verify per-courier proof at exact Node parity, durably insert a
// CourierWebhookEvent ledger row + open WebhookAttempt row in one
// transaction, ack, and let the Node consumer process asynchronously
// (CourierWebhookService stays the processor — no courier business
// logic is reimplemented here). See COURIER.md for the contract,
// canary and rollback.
//
// Parity sources (do not drift without updating both sides):
//   - apps/backend/src/courier-manager/courier-webhook.controller.ts
//     (authenticate*, meta extraction, echo headers, status codes)
//   - apps/backend/src/courier-manager/webhook-verifier.ts
//   - apps/backend/src/courier-manager/steadfast-credential-sets.service.ts
//     (verifyWebhook candidate order)
//
// Behaviours preserved deliberately:
//   - UNCONFIGURED (no secret configured) = FAIL CLOSED (2026-12-11):
//     rejected 401 like a mismatch, loud log + detail on the attempt
//     row. Accepting unverified webhooks let anyone forge
//     delivered/paid status for a known consignment.
//   - Steadfast Bearer alone never authenticates; HMAC is the only
//     proof when a token is configured.
//   - Pathao/Carrybee echo headers are set ONLY after auth passes
//     (MATCHED) — the Carrybee echo IS the secret.
//   - Dedupe is the sender's Idempotency-Key only; keyless deliveries
//     are never deduped (no body-hash dedupe).
//   - Pathao/RedX/Carrybee verify against the legacy
//     CourierCredentials row only (RedX: env fallback), exactly as
//     Node does today; multi-account secrets for those couriers are
//     a separate product change, not a silent migration side effect.
package courier

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Name is a courier identifier as stored in CourierCredentials /
// WebhookAttempt / CourierWebhookEvent rows.
type Name string

const (
	Steadfast Name = "steadfast"
	Pathao    Name = "pathao"
	RedX      Name = "redx"
	Carrybee  Name = "carrybee"
)

// All lists every courier route, in Caddy-handle order.
var All = []Name{Steadfast, Pathao, RedX, Carrybee}

// Valid reports whether s names a known courier.
func Valid(s string) bool {
	switch Name(s) {
	case Steadfast, Pathao, RedX, Carrybee:
		return true
	}
	return false
}

// SuccessStatus is the ack status per courier (Node parity:
// Steadfast/RedX 200, Pathao/Carrybee 202).
func (n Name) SuccessStatus() int {
	switch n {
	case Pathao, Carrybee:
		return 202
	default:
		return 200
	}
}

// AuthResult mirrors Node's AuthDecision result union.
type AuthResult string

const (
	Matched      AuthResult = "MATCHED"
	Unconfigured AuthResult = "UNCONFIGURED"
	Missing      AuthResult = "MISSING"
	Mismatch     AuthResult = "MISMATCH"
)

// Passed reports whether the delivery may be accepted. Only a
// verified MATCHED delivery passes; UNCONFIGURED fails closed.
func (r AuthResult) Passed() bool { return r == Matched }

// AuthDecision is one authenticate* outcome. EchoName/EchoValue are
// set only when Result.Passed() — never on a 401/429 path.
type AuthDecision struct {
	Result AuthResult
	Detail string // persisted as authResult when not MATCHED
	// CredentialSetID is the matched Steadfast set, nil for legacy
	// match / other couriers / unconfigured.
	CredentialSetID *string
	EchoName        string
	EchoValue       string
}

// AuthResultText is what lands on the event/attempt authResult
// column: "MATCHED" for accepted events; the failure detail on
// rejected attempt rows (Node parity).
func (d AuthDecision) AuthResultText() string {
	if d.Result == Matched {
		return "MATCHED"
	}
	return d.Detail
}

// Headers carries the proof headers, already extracted. Empty means
// the header was absent or empty (Node treats both the same).
type Headers struct {
	SteadfastSignature  string // X-Signature
	PathaoSignature     string // X-PATHAO-Signature
	RedXSignature       string // X-RedX-Signature
	CarrybeeSignature   string // X-Carrybee-Webhook-Signature
	CarrybeeIntegration string // X-CB-Webhook-Integration-Header
}

// SetSecret is one Steadfast CourierCredentialSet webhook secret
// (still encrypted; decrypted only inside Authenticate).
type SetSecret struct {
	ID               string
	WebhookSecretEnc *string
}

// Secrets is everything verification needs, read under the tenant
// GUC by the store. Legacy fields are the raw stored values (Node
// trims for comparison; the Carrybee echo is the raw value).
type Secrets struct {
	LegacyWebhookSecret     *string
	PathaoIntegrationSecret *string
	// Steadfast only:
	Sets           []SetSecret
	PreferredSetID *string // booking dispatch's set, tried first
}

func (s Secrets) legacySecret() string {
	if s.LegacyWebhookSecret == nil {
		return ""
	}
	return strings.TrimSpace(*s.LegacyWebhookSecret)
}

// Decrypter decrypts a stored credential-set secret
// (provider.TokenCipher satisfies this).
type Decrypter interface {
	Decrypt(stored string) (string, error)
}

// PathaoIntegrationConstant is Pathao's published,
// merchant-independent webhook integration token, echoed when the
// tenant has no custom pathaoIntegrationSecret. It is a fixed public
// constant (identical for all merchants) and must NEVER be accepted
// as inbound proof. Value copied from
// courier-webhook.controller.ts PATHAO_WEBHOOK_INTEGRATION_SECRET.
const PathaoIntegrationConstant = "f3992ecc-59da-4cbe-a049-a13da2018d51"

func unconfiguredDetail(courierLabel, hint string) string {
	return fmt.Sprintf("%s webhook token not configured — rejected (fail closed). %s", courierLabel, hint)
}

// VerifyHMACSHA256Hex ports webhook-verifier.ts
// verifyRawHmacSha256Hex: signature must be exactly 64 hex chars,
// HMAC over the exact raw bytes, constant-time compare on the
// decoded 32-byte digests. Empty secret never verifies.
func VerifyHMACSHA256Hex(rawBody []byte, signature, secret string) bool {
	if secret == "" || len(signature) != 64 {
		return false
	}
	sig, err := hex.DecodeString(signature)
	if err != nil || len(sig) != sha256.Size {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(rawBody)
	return subtle.ConstantTimeCompare(sig, mac.Sum(nil)) == 1
}

// VerifyVerbatim ports timingSafeEqualText / verifyVerbatimSecret:
// constant-time compare, length mismatch is a mismatch, empty
// provided or expected never verifies.
func VerifyVerbatim(provided, expected string) bool {
	if provided == "" || expected == "" || len(provided) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

// Authenticate verifies one delivery at Node parity. rawBody is the
// exact received bytes (HMAC input); queryToken is RedX's ?token=
// value (never logged or persisted by callers). redxEnvSecret is the
// REDX_WEBHOOK_SECRET fallback (stored secret wins). cipher may be
// nil only when no Steadfast set secrets exist — a set that cannot
// be decrypted is skipped, exactly like Node.
func Authenticate(name Name, rawBody []byte, h Headers, queryToken string, secrets Secrets, cipher Decrypter, redxEnvSecret string) AuthDecision {
	switch name {
	case Steadfast:
		return authenticateSteadfast(rawBody, h, secrets, cipher)
	case Pathao:
		return authenticatePathao(h, secrets)
	case RedX:
		return authenticateRedX(rawBody, h, queryToken, secrets, redxEnvSecret)
	case Carrybee:
		return authenticateCarrybee(h, secrets)
	default:
		return AuthDecision{Result: Mismatch, Detail: "Unknown courier"}
	}
}

func authenticateSteadfast(rawBody []byte, h Headers, secrets Secrets, cipher Decrypter) AuthDecision {
	// Candidate order (steadfast-credential-sets.service.ts
	// verifyWebhook): booking record's set first, then every other
	// configured set, then the legacy row.
	ordered := make([]SetSecret, 0, len(secrets.Sets))
	if secrets.PreferredSetID != nil {
		for _, s := range secrets.Sets {
			if s.ID == *secrets.PreferredSetID {
				ordered = append(ordered, s)
			}
		}
	}
	for _, s := range secrets.Sets {
		if secrets.PreferredSetID == nil || s.ID != *secrets.PreferredSetID {
			ordered = append(ordered, s)
		}
	}
	anySetSecret := false
	for _, s := range ordered {
		if s.WebhookSecretEnc == nil || *s.WebhookSecretEnc == "" {
			continue
		}
		anySetSecret = true
		if cipher == nil {
			continue
		}
		secret, err := cipher.Decrypt(*s.WebhookSecretEnc)
		if err != nil {
			continue // undecryptable set is skipped (Node parity)
		}
		if VerifyHMACSHA256Hex(rawBody, h.SteadfastSignature, secret) {
			id := s.ID
			return AuthDecision{Result: Matched, CredentialSetID: &id}
		}
	}
	legacy := secrets.legacySecret()
	if legacy != "" && VerifyHMACSHA256Hex(rawBody, h.SteadfastSignature, legacy) {
		return AuthDecision{Result: Matched}
	}
	if !anySetSecret && legacy == "" {
		return AuthDecision{Result: Unconfigured, Detail: unconfiguredDetail("Steadfast",
			"Set the webhook token in courier settings (Steadfast panel → webhook URL) to enable HMAC verification.")}
	}
	return AuthDecision{Result: Mismatch, Detail: "HMAC signature verification failed"}
}

func authenticatePathao(h Headers, secrets Secrets) AuthDecision {
	echo := PathaoIntegrationConstant
	if secrets.PathaoIntegrationSecret != nil {
		if v := strings.TrimSpace(*secrets.PathaoIntegrationSecret); v != "" {
			echo = v
		}
	}
	secret := secrets.legacySecret()
	if secret == "" {
		return AuthDecision{
			Result: Unconfigured,
			Detail: unconfiguredDetail("Pathao",
				"Put the exact Secret from Pathao Webhook Integration page into the Webhook Secret box to enable verification."),
			// No echo: auth did not pass (fail closed).
		}
	}
	// Missing header with a secret configured is MISMATCH in Node
	// (verifyVerbatimSecret throws the same as a wrong value).
	if !VerifyVerbatim(h.PathaoSignature, secret) {
		return AuthDecision{Result: Mismatch, Detail: "Signature does not match the registered webhook secret"}
	}
	return AuthDecision{
		Result:    Matched,
		EchoName:  "X-Pathao-Merchant-Webhook-Integration-Secret",
		EchoValue: echo,
	}
}

func authenticateCarrybee(h Headers, secrets Secrets) AuthDecision {
	secret := secrets.legacySecret()
	if secret == "" {
		return AuthDecision{
			Result: Unconfigured,
			Detail: unconfiguredDetail("Carrybee",
				"Set the webhook secret from the Carrybee Webhook Integration page to enable verification."),
			// No echo: auth did not pass (fail closed).
		}
	}
	var candidates []string
	if h.CarrybeeSignature != "" {
		candidates = append(candidates, h.CarrybeeSignature)
	}
	if h.CarrybeeIntegration != "" {
		candidates = append(candidates, h.CarrybeeIntegration)
	}
	if len(candidates) == 0 {
		return AuthDecision{Result: Missing, Detail: "Carrybee signature header not provided"}
	}
	// Both headers arriving means both must match (Node parity).
	for _, c := range candidates {
		if !VerifyVerbatim(c, secret) {
			return AuthDecision{Result: Mismatch, Detail: "Signature does not match stored secret"}
		}
	}
	return AuthDecision{
		Result:    Matched,
		EchoName:  "X-CB-Webhook-Integration-Header",
		EchoValue: rawOrEmpty(secrets.LegacyWebhookSecret),
	}
}

func authenticateRedX(rawBody []byte, h Headers, queryToken string, secrets Secrets, envSecret string) AuthDecision {
	secret := secrets.legacySecret()
	if secret == "" {
		secret = strings.TrimSpace(envSecret)
	}
	if secret == "" {
		return AuthDecision{Result: Unconfigured, Detail: unconfiguredDetail("RedX",
			"Set the webhook secret (courier settings, or REDX_WEBHOOK_SECRET) matching the token in your RedX callback URL to enable verification.")}
	}
	// A present HMAC header is the only proof tried; it never falls
	// back to the query token (Node parity).
	if h.RedXSignature != "" {
		if VerifyHMACSHA256Hex(rawBody, h.RedXSignature, secret) {
			return AuthDecision{Result: Matched}
		}
		return AuthDecision{Result: Mismatch, Detail: "HMAC signature verification failed"}
	}
	if queryToken != "" {
		if VerifyVerbatim(queryToken, secret) {
			return AuthDecision{Result: Matched}
		}
		return AuthDecision{Result: Mismatch, Detail: "Callback token verification failed"}
	}
	return AuthDecision{Result: Missing, Detail: "RedX signature header and callback token both missing"}
}

func rawOrEmpty(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// Meta is the minimal per-courier extraction persisted on the event
// and attempt rows (controller parity). Empty means absent.
type Meta struct {
	NotificationType string
	ConsignmentID    string
	Invoice          string
}

// ErrInvalidPayload marks a body that is not a JSON object (or not
// valid UTF-8, so it cannot be stored as the rawBody text column).
var ErrInvalidPayload = errors.New("courier webhook payload is not a JSON object")

// ParseMeta strictly parses raw as a JSON object and extracts meta.
// The consumer later feeds the stored payload to the Node handler
// unchanged, so nothing else is interpreted here.
func ParseMeta(name Name, raw []byte) (Meta, error) {
	if !utf8.Valid(raw) {
		return Meta{}, ErrInvalidPayload
	}
	var body map[string]any
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	if err := dec.Decode(&body); err != nil || body == nil {
		return Meta{}, ErrInvalidPayload
	}
	// Trailing garbage after the object is invalid JSON for the
	// jsonb payload column too — reject rather than ack-drop.
	if dec.More() {
		return Meta{}, ErrInvalidPayload
	}
	return ExtractMeta(name, body), nil
}

// BestEffortMeta extracts meta without failing: used before auth so
// the Steadfast preferred-set lookup can order candidates. An
// unparseable body yields empty meta and verification still runs
// over the raw bytes (design §3.3).
func BestEffortMeta(name Name, raw []byte) Meta {
	meta, err := ParseMeta(name, raw)
	if err != nil {
		return Meta{}
	}
	return meta
}

// ExtractMeta mirrors the controller's per-courier field picks.
func ExtractMeta(name Name, body map[string]any) Meta {
	switch name {
	case Steadfast:
		nt := scalarString(body["notification_type"])
		if nt == "" {
			nt = scalarString(body["status"])
		}
		return Meta{
			NotificationType: nt,
			ConsignmentID:    strings.TrimSpace(scalarString(body["consignment_id"])),
			Invoice:          strings.TrimSpace(scalarString(body["invoice"])),
		}
	case Pathao:
		return Meta{
			NotificationType: scalarString(body["event"]),
			ConsignmentID:    strings.TrimSpace(scalarString(body["consignment_id"])),
			Invoice:          strings.TrimSpace(scalarString(body["invoice_id"])),
		}
	case RedX:
		// Node records no notificationType for RedX.
		return Meta{
			ConsignmentID: strings.TrimSpace(scalarString(body["tracking_number"])),
			Invoice:       strings.TrimSpace(scalarString(body["invoice_number"])),
		}
	case Carrybee:
		invoice := body["invoice_id"]
		if invoice == nil {
			invoice = body["invoice_number"]
		}
		return Meta{
			NotificationType: scalarString(body["event"]),
			ConsignmentID:    strings.TrimSpace(scalarString(body["consignment_id"])),
			Invoice:          strings.TrimSpace(scalarString(invoice)),
		}
	default:
		return Meta{}
	}
}

// scalarString is Node's String(value ?? ”) for scalar JSON values
// (numeric consignment ids are coerced). Objects/arrays yield ""
// instead of Node's "[object Object]" — a deliberate tightening so
// a malformed id can never pollute consignment lookups.
func scalarString(v any) string {
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		return t
	case json.Number:
		return t.String()
	case float64:
		return strconv.FormatFloat(t, 'f', -1, 64)
	case bool:
		if t {
			return "true"
		}
		return "false"
	default:
		return ""
	}
}

// Event is one CourierWebhookEvent ledger row (design §3.4 schema,
// Prisma-owned; the backend slice creates the table). RawBody is
// the exact received bytes; Payload is the same bytes as jsonb for
// the consumer. Query string and auth headers are never stored.
type Event struct {
	ID               string
	TenantID         string
	Courier          Name
	DedupeKey        *string // sender Idempotency-Key verbatim; nil = keyless
	RawBody          []byte
	AuthResult       string // MATCHED (only verified events are stored)
	CredentialSetID  *string
	CorrelationID    string
	SourceIP         string
	ConsignmentID    string
	Invoice          string
	NotificationType string
	AttemptID        string
	ReceivedAt       time.Time
}

// Attempt is one WebhookAttempt row. The intake opens it
// (Outcome UNKNOWN_ERROR, no idempotency key — the key lives on the
// event so the event insert is the single atomic claim) and the
// Node consumer completes it. Completed attempts (auth failure,
// rate limit, invalid payload, duplicate) are written in one insert.
type Attempt struct {
	ID               string
	TenantID         string
	Courier          Name
	Path             string // never contains a query string
	CorrelationID    string
	SourceIP         string
	AuthResult       string
	NotificationType string
	ConsignmentID    string
	Invoice          string
	Outcome          string // WebhookAttemptOutcome value
	FailureStage     string // WebhookAttemptStage value; "" = NULL
	Message          string
	IsDuplicate      bool
	ResponseStatus   *int
	DurationMs       *int
	ReceivedAt       time.Time
	CompletedAt      *time.Time
}

// Attempt outcomes/stages (Prisma enums WebhookAttemptOutcome /
// WebhookAttemptStage), named here so callers never typo a literal.
const (
	OutcomeSuccess           = "SUCCESS"
	OutcomeAuthFailed        = "AUTH_FAILED"
	OutcomeAuthHeaderMissing = "AUTH_HEADER_MISSING"
	OutcomeRateLimited       = "RATE_LIMITED"
	OutcomePayloadInvalid    = "PAYLOAD_INVALID"
	OutcomeUnknownError      = "UNKNOWN_ERROR"

	StageRateLimit = "RATE_LIMIT"
	StageAuth      = "AUTH"
	StagePayload   = "PAYLOAD"
)

// AuthOutcome maps a failed AuthResult to its attempt outcome
// (controller authOutcomeFromResult).
func AuthOutcome(r AuthResult) string {
	if r == Missing {
		return OutcomeAuthHeaderMissing
	}
	return OutcomeAuthFailed
}

// Store is the persistence courier intake needs. Implemented by
// store.PostgresStore (same pool, same tenant-GUC transactions);
// there is deliberately no memory implementation — courier intake
// fails closed without Postgres.
type Store interface {
	// LoadSecrets reads verification secrets under the tenant GUC.
	// consignmentID (best-effort, may be "") selects the preferred
	// Steadfast set via the booking dispatch.
	LoadSecrets(ctx context.Context, tenantID string, name Name, consignmentID string) (Secrets, error)
	// InsertEvent atomically inserts the open attempt + PENDING
	// event. A dedupe-key conflict inserts a completed duplicate
	// attempt instead and reports duplicate=true (no second event).
	InsertEvent(ctx context.Context, ev Event, attempt Attempt) (duplicate bool, err error)
	// RecordAttempt inserts one completed attempt row (auth
	// failure / rate limit / invalid payload diagnostics).
	RecordAttempt(ctx context.Context, attempt Attempt) error
}

// Allowlist is the canary tenant allowlist
// (COURIER_WEBHOOK_GO_TENANT_IDS): empty = nobody (all forwarded),
// "*" = everybody.
type Allowlist struct {
	All bool
	IDs map[string]bool
}

// Allows reports whether tenantID takes the Go intake path.
func (a Allowlist) Allows(tenantID string) bool {
	return a.All || a.IDs[tenantID]
}
