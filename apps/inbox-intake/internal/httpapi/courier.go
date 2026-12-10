package httpapi

// Courier webhook intake handlers (design: courier-go-webhook
// GO-DESIGN.md; contract in COURIER.md). Flow per delivery:
//
//	read raw body (1MiB cap) → resolve tenant from Host via
//	platform-api → canary allowlist (not listed: forward verbatim
//	to tenant-api, relay its response) → load secrets under tenant
//	GUC → verify at Node parity → strict JSON-object parse → ONE
//	transaction: open WebhookAttempt + PENDING CourierWebhookEvent
//	(dedupe = Idempotency-Key only) → ack 200/202 (+ echo headers,
//	auth-passed only). The Node consumer processes asynchronously.
//
// Failure discipline: unknown host = generic 404 (bucketed as
// unverified); platform/DB failure = 503 (courier retries, nothing
// ack-dropped); auth failure = bucket, then 429 or generic 401;
// invalid JSON after auth passes = 400 + attempt row, no event.
// Verified traffic never consumes a rate token and is never 429'd.
// Secrets, the RedX ?token= query value and raw bodies are never
// logged or persisted outside the event row's rawBody/payload.

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/correlation"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/courier"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/metrics"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/platform"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ratelimit"
	"github.com/google/uuid"
)

// CourierIntake is the wired courier front door. Main builds it
// only when COURIER_WEBHOOK_GO_ENABLED=true (config fails closed
// on missing key/Redis/secret/DSN before this point).
type CourierIntake struct {
	Resolver      platform.HostResolver
	Store         courier.Store
	Cipher        courier.Decrypter // Steadfast set-secret decrypt
	Limiter       ratelimit.Limiter // courier_webhook bucket (unverified only)
	Allowlist     courier.Allowlist
	FallbackURL   string // non-allowlisted forward target, no trailing slash
	MaxBodyBytes  int64
	RedxEnvSecret string
	// ForwardClient forwards non-allowlisted deliveries; nil uses a
	// default with a bounded timeout. Redirects are never followed:
	// the Node response is relayed verbatim.
	ForwardClient *http.Client
	Metrics       *metrics.Registry
}

func (c *CourierIntake) forwardClient() *http.Client {
	if c.ForwardClient != nil {
		return c.ForwardClient
	}
	return &http.Client{
		Timeout: 14 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func (c *CourierIntake) count(name courier.Name, outcome string) {
	if c.Metrics != nil {
		c.Metrics.Inc("courier_webhook_total", map[string]string{
			"courier": string(name), "outcome": outcome,
		})
	}
}

func (s *Server) courierWebhook(name courier.Name) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s.handleCourier(w, r, name)
	}
}

func (s *Server) handleCourier(w http.ResponseWriter, r *http.Request, name courier.Name) {
	c := s.courier
	startedAt := time.Now()
	// Preserve the inbound correlation id (middleware-adopted or
	// minted) so attempt/event rows and the Node forward share it.
	correlationID := correlation.FromContext(r.Context())
	if correlationID == "" {
		correlationID = uuid.NewString()
	}
	sourceIP := s.clientIP(r)
	path := "/api/webhooks/courier/" + string(name) // never the query string

	maxBody := c.MaxBodyBytes
	if maxBody <= 0 {
		maxBody = 1 << 20
	}
	raw, ok := s.readBodyCap(w, r, maxBody)
	if !ok {
		c.count(name, "error")
		return
	}

	tenant, err := c.Resolver.ResolveHost(r.Context(), r.Host)
	if err != nil {
		s.log.Error("courier host resolution failed; answering 503 for courier retry",
			"courier", string(name), "correlationId", correlationID, "error", err)
		c.count(name, "error")
		writeCourierError(w, http.StatusServiceUnavailable, "Webhook processing failed")
		return
	}
	if tenant == nil {
		// Unknown/platform/reserved host: generic 404, bucketed as
		// unverified probe traffic. No tenant, so no attempt row
		// (Node tenant-guard parity).
		decision, ok := s.consumeUnverified(w, r, c.Limiter)
		if !ok {
			c.count(name, "error")
			return
		}
		if !decision.Allowed {
			c.count(name, "rate_limited")
			s.writeRateLimited(w, c.Limiter, decision)
			return
		}
		c.count(name, "unknown_host")
		writeCourierError(w, http.StatusNotFound, "Not found")
		return
	}

	if !c.Allowlist.Allows(tenant.TenantID) {
		s.forwardCourier(w, r, name, raw, correlationID)
		return
	}

	// Best-effort meta before auth, for the Steadfast preferred-set
	// lookup only; verification runs over the raw bytes regardless.
	bestMeta := courier.BestEffortMeta(name, raw)
	secrets, err := c.Store.LoadSecrets(r.Context(), tenant.TenantID, name, bestMeta.ConsignmentID)
	if err != nil {
		s.log.Error("courier secret load failed; answering 503 for courier retry",
			"courier", string(name), "tenantId", tenant.TenantID,
			"correlationId", correlationID, "error", err)
		c.count(name, "error")
		writeCourierError(w, http.StatusServiceUnavailable, "Webhook processing failed")
		return
	}

	decision := courier.Authenticate(name, raw, courierHeaders(r), r.URL.Query().Get("token"),
		secrets, c.Cipher, c.RedxEnvSecret)

	if !decision.Result.Passed() {
		s.rejectCourierAuth(w, r, name, tenant.TenantID, decision, bestMeta,
			path, correlationID, sourceIP, startedAt)
		return
	}
	if decision.Result == courier.Unconfigured {
		// Owner-locked accept-with-warning: never silent.
		s.log.Warn("courier webhook accepted WITHOUT verification (no secret configured)",
			"courier", string(name), "tenantId", tenant.TenantID,
			"correlationId", correlationID, "detail", decision.Detail)
	}

	meta, err := courier.ParseMeta(name, raw)
	if err != nil {
		attempt := completedAttempt(name, tenant.TenantID, path, correlationID, sourceIP,
			decision.AuthResultText(), courier.Meta{}, courier.OutcomePayloadInvalid,
			courier.StagePayload, "Payload is not a JSON object",
			http.StatusBadRequest, startedAt)
		s.recordCourierAttempt(r.Context(), attempt)
		c.count(name, "error")
		// Echo headers: auth passed, so Pathao/Carrybee integration
		// headers still apply (Node sets them before processing).
		setEcho(w, decision)
		writeCourierError(w, http.StatusBadRequest, "Invalid webhook payload")
		return
	}

	now := time.Now()
	attemptID := uuid.NewString()
	durationMs := int(time.Since(startedAt).Milliseconds())
	ev := courier.Event{
		ID:               uuid.NewString(),
		TenantID:         tenant.TenantID,
		Courier:          name,
		DedupeKey:        idempotencyKey(r),
		RawBody:          raw,
		AuthResult:       decision.AuthResultText(),
		CredentialSetID:  decision.CredentialSetID,
		CorrelationID:    correlationID,
		SourceIP:         sourceIP,
		ConsignmentID:    meta.ConsignmentID,
		Invoice:          meta.Invoice,
		NotificationType: meta.NotificationType,
		AttemptID:        attemptID,
		ReceivedAt:       now,
	}
	attempt := courier.Attempt{
		ID:               attemptID,
		TenantID:         tenant.TenantID,
		Courier:          name,
		Path:             path,
		CorrelationID:    correlationID,
		SourceIP:         sourceIP,
		AuthResult:       decision.AuthResultText(),
		NotificationType: meta.NotificationType,
		ConsignmentID:    meta.ConsignmentID,
		Invoice:          meta.Invoice,
		Outcome:          courier.OutcomeUnknownError, // open; consumer completes
		DurationMs:       &durationMs,                 // used if this becomes the duplicate row
		ReceivedAt:       now,
	}

	insertStart := time.Now()
	duplicate, err := c.Store.InsertEvent(r.Context(), ev, attempt)
	if c.Metrics != nil {
		labels := map[string]string{"courier": string(name)}
		c.Metrics.Add("courier_webhook_insert_seconds_sum", labels, time.Since(insertStart).Seconds())
		c.Metrics.Inc("courier_webhook_insert_seconds_count", labels)
	}
	if err != nil {
		// Durable-before-ack: no ledger row, no ack. 503 so the
		// courier redelivers; dedupe makes the retry safe.
		s.log.Error("courier webhook ledger insert failed; answering 503 for courier retry",
			"courier", string(name), "tenantId", tenant.TenantID,
			"correlationId", correlationID, "error", err)
		c.count(name, "error")
		writeCourierError(w, http.StatusServiceUnavailable, "Webhook processing failed")
		return
	}

	setEcho(w, decision)
	if duplicate {
		c.count(name, "duplicate")
		s.log.Warn("courier duplicate Idempotency-Key ignored (no reprocess)",
			"courier", string(name), "tenantId", tenant.TenantID, "correlationId", correlationID)
		writeJSON(w, name.SuccessStatus(), map[string]any{
			"status": "success", "message": "Duplicate webhook ignored", "duplicate": true,
		})
		return
	}
	if decision.Result == courier.Unconfigured {
		c.count(name, "unconfigured")
	} else {
		c.count(name, "accepted")
	}
	s.log.Info("courier webhook accepted for async processing",
		"courier", string(name), "tenantId", tenant.TenantID,
		"correlationId", correlationID, "consignmentId", meta.ConsignmentID,
		"authResult", decision.Result)
	writeJSON(w, name.SuccessStatus(), map[string]any{
		"status": "success", "message": "Webhook received",
	})
}

// rejectCourierAuth answers an auth failure: one token from the
// courier_webhook bucket, then 429 (drained) or generic 401. The
// attempt row records RATE_LIMITED or the auth outcome either way.
// Echo headers are never set here.
func (s *Server) rejectCourierAuth(w http.ResponseWriter, r *http.Request, name courier.Name,
	tenantID string, decision courier.AuthDecision, meta courier.Meta,
	path, correlationID, sourceIP string, startedAt time.Time) {
	c := s.courier
	bucket, ok := s.consumeUnverified(w, r, c.Limiter)
	if !ok {
		c.count(name, "error")
		return
	}
	if !bucket.Allowed {
		attempt := completedAttempt(name, tenantID, path, correlationID, sourceIP,
			decision.Detail, meta, courier.OutcomeRateLimited, courier.StageRateLimit,
			"Rate limit exceeded — unverified courier webhook rejected",
			http.StatusTooManyRequests, startedAt)
		s.recordCourierAttempt(r.Context(), attempt)
		c.count(name, "rate_limited")
		s.writeRateLimited(w, c.Limiter, bucket)
		return
	}
	attempt := completedAttempt(name, tenantID, path, correlationID, sourceIP,
		decision.Detail, meta, courier.AuthOutcome(decision.Result), courier.StageAuth,
		"", http.StatusUnauthorized, startedAt)
	s.recordCourierAttempt(r.Context(), attempt)
	c.count(name, "auth_failed")
	s.log.Warn("courier webhook auth failed",
		"courier", string(name), "tenantId", tenantID,
		"correlationId", correlationID, "result", decision.Result)
	writeJSON(w, http.StatusUnauthorized, map[string]any{
		"statusCode": http.StatusUnauthorized,
		"message":    "Invalid webhook signature",
		"error":      "Unauthorized",
	})
}

// forwardCourier relays a non-allowlisted delivery byte-verbatim
// (raw body, headers, Host, query) to tenant-api and relays its
// response — the Node synchronous path, unchanged for that tenant.
// Forward failure is 503 (courier retries), never an ack-drop.
func (s *Server) forwardCourier(w http.ResponseWriter, r *http.Request, name courier.Name,
	raw []byte, correlationID string) {
	c := s.courier
	target := strings.TrimRight(c.FallbackURL, "/") + r.URL.Path
	if r.URL.RawQuery != "" {
		target += "?" + r.URL.RawQuery
	}
	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, target, bytes.NewReader(raw))
	if err != nil {
		s.log.Error("courier forward request build failed", "courier", string(name), "error", err)
		c.count(name, "error")
		writeCourierError(w, http.StatusServiceUnavailable, "Webhook processing failed")
		return
	}
	for key, values := range r.Header {
		if isHopByHopHeader(key) {
			continue
		}
		for _, v := range values {
			req.Header.Add(key, v)
		}
	}
	// Stamp the correlation id explicitly (overwrites any copied
	// inbound value) so Node attempt rows carry the same id.
	req.Header.Set(correlation.Header, correlationID)
	req.Host = r.Host // tenant resolution in Node is Host-based
	req.ContentLength = int64(len(raw))

	resp, err := c.forwardClient().Do(req)
	if err != nil {
		s.log.Error("courier forward to tenant-api failed; answering 503 for courier retry",
			"courier", string(name), "correlationId", correlationID, "error", err)
		c.count(name, "error")
		writeCourierError(w, http.StatusServiceUnavailable, "Webhook processing failed")
		return
	}
	defer func() { _ = resp.Body.Close() }()
	for key, values := range resp.Header {
		if isHopByHopHeader(key) {
			continue
		}
		for _, v := range values {
			w.Header().Add(key, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	if _, err := io.Copy(w, resp.Body); err != nil {
		s.log.Warn("courier forward response relay interrupted",
			"courier", string(name), "correlationId", correlationID, "error", err)
	}
	c.count(name, "forwarded")
}

func isHopByHopHeader(key string) bool {
	switch http.CanonicalHeaderKey(key) {
	case "Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization",
		"Te", "Trailer", "Transfer-Encoding", "Upgrade", "Content-Length":
		return true
	}
	return false
}

func courierHeaders(r *http.Request) courier.Headers {
	return courier.Headers{
		SteadfastSignature:  r.Header.Get("X-Signature"),
		PathaoSignature:     r.Header.Get("X-PATHAO-Signature"),
		RedXSignature:       r.Header.Get("X-RedX-Signature"),
		CarrybeeSignature:   r.Header.Get("X-Carrybee-Webhook-Signature"),
		CarrybeeIntegration: r.Header.Get("X-CB-Webhook-Integration-Header"),
	}
}

// idempotencyKey mirrors Node idempotencyKeyOf: trimmed, empty =
// absent. The key is stored verbatim (trimmed) as the dedupe key.
func idempotencyKey(r *http.Request) *string {
	key := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	if key == "" {
		return nil
	}
	return &key
}

// setEcho sets the Pathao/Carrybee integration echo header. The
// decision only carries an echo when auth passed; this is the
// single place it reaches the wire.
func setEcho(w http.ResponseWriter, decision courier.AuthDecision) {
	if decision.EchoName != "" {
		w.Header().Set(decision.EchoName, decision.EchoValue)
	}
}

func completedAttempt(name courier.Name, tenantID, path, correlationID, sourceIP,
	authResult string, meta courier.Meta, outcome, stage, message string,
	status int, startedAt time.Time) courier.Attempt {
	now := time.Now()
	durationMs := int(now.Sub(startedAt).Milliseconds())
	return courier.Attempt{
		ID:               uuid.NewString(),
		TenantID:         tenantID,
		Courier:          name,
		Path:             path,
		CorrelationID:    correlationID,
		SourceIP:         sourceIP,
		AuthResult:       authResult,
		NotificationType: meta.NotificationType,
		ConsignmentID:    meta.ConsignmentID,
		Invoice:          meta.Invoice,
		Outcome:          outcome,
		FailureStage:     stage,
		Message:          message,
		ResponseStatus:   &status,
		DurationMs:       &durationMs,
		ReceivedAt:       startedAt,
		CompletedAt:      &now,
	}
}

// recordCourierAttempt writes a diagnostic attempt row best-effort
// (Node safe*Attempt parity: diagnostics never break the courier
// contract — the event ledger, by contrast, is fail-closed).
func (s *Server) recordCourierAttempt(ctx context.Context, attempt courier.Attempt) {
	if err := s.courier.Store.RecordAttempt(ctx, attempt); err != nil {
		s.log.Warn("courier webhook attempt record failed",
			"courier", string(attempt.Courier), "tenantId", attempt.TenantID,
			"correlationId", attempt.CorrelationID, "error", err)
	}
}

func writeCourierError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]any{"status": "error", "message": message})
}
