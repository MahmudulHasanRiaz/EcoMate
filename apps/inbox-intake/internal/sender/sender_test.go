package sender

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/platform"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/provider"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/sendqueue"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
)

const testKey = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"

type fakeApps struct{ apps platform.ChannelApps }

func (f fakeApps) GetApps(context.Context) (platform.ChannelApps, error) { return f.apps, nil }

type harness struct {
	store  *store.MemoryStore
	queue  *sendqueue.MemoryQueue
	pub    *publish.MemoryPublisher
	worker *Worker
	cipher *provider.TokenCipher
	now    time.Time
}

func newHarness(t *testing.T, graphURL, tiktokURL string) *harness {
	t.Helper()
	cipher, err := provider.NewTokenCipher(testKey)
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{
		store:  store.NewMemoryStore(),
		queue:  sendqueue.NewMemoryQueue(),
		pub:    publish.NewMemoryPublisher(),
		cipher: cipher,
		// Real clock, not a fixed date: MemoryStore claim leases are
		// compared against real time, so a fixed harness "now" turns
		// into a time bomb once wall time passes it (lease already
		// expired → duplicate-claim test sends twice).
		now: time.Now().UTC(),
	}
	h.worker = &Worker{
		Store:     h.store,
		Queue:     h.queue,
		Provider:  &provider.Client{GraphBase: graphURL, TikTokBase: tiktokURL, PublicBase: "https://shop.example.com"},
		Cipher:    cipher,
		Apps:      fakeApps{},
		Publisher: h.pub,
		Fairness:  NewMemoryFairness(2),
		Config:    Config{Owner: "test-worker", BackoffBase: time.Second},
		Now:       func() time.Time { return h.now },
	}
	return h
}

// seedConversation creates connection + conversation + one inbound
// at inboundAt, and returns ids.
func (h *harness) seedConversation(t *testing.T, tenant, channel string, inboundAt time.Time) (convID string) {
	t.Helper()
	ctx := context.Background()
	tokenEnc, err := h.cipher.Encrypt("provider-token")
	if err != nil {
		t.Fatal(err)
	}
	acct := "acct-" + channel
	h.store.SeedConnection(&store.Connection{
		ID: "conn-" + channel, TenantID: tenant, Channel: channel, Status: "CONNECTED",
		ExternalAccountID: &acct, AccessTokenEnc: &tokenEnc,
	})
	conv := h.store.SeedConversation(tenant, "conn-"+channel, channel, "user-1", nil)
	if _, _, err := h.store.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: conv.ID, Direction: domain.DirectionInbound,
		Body: "hi", Status: domain.StatusReceived, CreatedAt: inboundAt,
	}); err != nil {
		t.Fatal(err)
	}
	return conv.ID
}

func (h *harness) queueOutbound(t *testing.T, tenant, convID, body string, att *domain.Attachment, catalog any) *domain.Message {
	t.Helper()
	msg, _, err := h.store.CreateMessage(context.Background(), &domain.Message{
		TenantID: tenant, ConversationID: convID, Direction: domain.DirectionOutbound,
		Body: body, Status: domain.StatusQueued, Attachment: att, Catalog: catalog,
		CreatedAt: h.now,
	})
	if err != nil {
		t.Fatal(err)
	}
	return msg
}

func (h *harness) job(tenant, messageID string) sendqueue.Job {
	return sendqueue.NewJob(tenant, messageID, domain.SendActor{Kind: domain.ActorStaff})
}

func (h *harness) messageState(t *testing.T, tenant, convID, messageID string) *domain.Message {
	t.Helper()
	msg, err := h.store.GetMessage(context.Background(), tenant, convID, messageID)
	if err != nil {
		t.Fatal(err)
	}
	return msg
}

// waitPastBackoff simulates the delayed retry job arriving
// after its backoff: Packet51-D claim refuses a future
// nextAttemptAt, so a retry Process must wait it out
// (real clock; the memory claim compares real time).
func (h *harness) waitPastBackoff(t *testing.T, tenant, convID, messageID string) {
	t.Helper()
	msg := h.messageState(t, tenant, convID, messageID)
	if msg.Send == nil || msg.Send.NextAttemptAt == nil {
		return
	}
	if d := time.Until(*msg.Send.NextAttemptAt); d > 0 {
		time.Sleep(d + 10*time.Millisecond)
	}
}

type countingServer struct {
	mu      sync.Mutex
	calls   int
	bodies  []map[string]any
	respond func(call int) (int, string)
}

func (s *countingServer) handler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		s.mu.Lock()
		s.calls++
		n := s.calls
		s.bodies = append(s.bodies, body)
		respond := s.respond
		s.mu.Unlock()
		status, payload := 200, `{"message_id":"mid-1","messages":[{"id":"wa-1"}],"code":0,"data":{"message":{"message_id":"tt-1"},"media_id":"tt-media","access_token":"tt-new","refresh_token":"tt-ref-new","expires_in":86400}}`
		if respond != nil {
			status, payload = respond(n)
		}
		w.Header().Set("content-type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(payload))
	}
}

func (s *countingServer) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls
}

func TestSendHappyPathStampsActorAndPublishesEnvelope(t *testing.T) {
	graph := &countingServer{}
	srv := httptest.NewServer(graph.handler())
	defer srv.Close()
	h := newHarness(t, srv.URL, srv.URL)
	convID := h.seedConversation(t, "tenant-1", domain.ChannelMessenger, h.now.Add(-time.Hour))
	msg := h.queueOutbound(t, "tenant-1", convID, "hello back", nil, nil)

	if got := h.worker.Process(context.Background(), h.job("tenant-1", msg.ID)); got != OutcomeSent {
		t.Fatalf("outcome = %s", got)
	}
	final := h.messageState(t, "tenant-1", convID, msg.ID)
	if final.Status != domain.StatusSent || final.ExternalMessageID == nil || *final.ExternalMessageID != "mid-1" {
		t.Errorf("final = status %s ext %v", final.Status, final.ExternalMessageID)
	}
	if final.Attempts != 1 || final.LastError != nil {
		t.Errorf("attempts/lastError = %d/%v", final.Attempts, final.LastError)
	}
	if final.Send == nil || final.Send.Actor.Kind != domain.ActorStaff ||
		final.Send.ApprovalState != domain.ApprovalApproved ||
		final.Send.IdempotencyKey != "inbox-send-"+msg.ID || final.Send.Outcome != "sent" {
		t.Errorf("send stamp = %+v", final.Send)
	}
	// inbox.events.v1 envelope carries the sent event.
	_, envelopes, _ := h.pub.Snapshot()
	found := false
	for _, env := range envelopes {
		if env.Version == 1 && env.Event.Type == "inbox.message" &&
			env.Event.Message != nil && env.Event.Message.Status == domain.StatusSent {
			found = true
		}
	}
	if !found {
		t.Error("no inbox.events.v1 envelope with SENT message")
	}
	// Duplicate job delivery after SENT is a no-op (no second call).
	if got := h.worker.Process(context.Background(), h.job("tenant-1", msg.ID)); got != OutcomeNotQueued {
		t.Errorf("duplicate outcome = %s", got)
	}
	if graph.count() != 1 {
		t.Errorf("provider calls = %d, want 1", graph.count())
	}
}

func TestWindowEnforcementBlocksWithoutProviderCall(t *testing.T) {
	graph := &countingServer{}
	srv := httptest.NewServer(graph.handler())
	defer srv.Close()
	h := newHarness(t, srv.URL, srv.URL)

	// WhatsApp: last inbound 25h ago -> FAILED, clear reason, no call.
	convID := h.seedConversation(t, "tenant-1", domain.ChannelWhatsApp, h.now.Add(-25*time.Hour))
	msg := h.queueOutbound(t, "tenant-1", convID, "late reply", nil, nil)
	if got := h.worker.Process(context.Background(), h.job("tenant-1", msg.ID)); got != OutcomeFailed {
		t.Fatalf("outcome = %s", got)
	}
	final := h.messageState(t, "tenant-1", convID, msg.ID)
	if final.Status != domain.StatusFailed || final.LastError == nil ||
		!strings.Contains(*final.LastError, "24-hour messaging window") {
		t.Errorf("final = %s / %v", final.Status, final.LastError)
	}
	if final.Attempts != 0 {
		t.Errorf("window failure counted an attempt: %d", final.Attempts)
	}
	if graph.count() != 0 {
		t.Errorf("provider called %d times despite window block", graph.count())
	}
	// FAILED reason rides the realtime payload (UI-visible field).
	events, _, _ := h.pub.Snapshot()
	seen := false
	for _, ev := range events {
		if ev.Message != nil && ev.Message.Status == domain.StatusFailed &&
			ev.Message.LastError != nil && strings.Contains(*ev.Message.LastError, "24-hour") {
			seen = true
		}
	}
	if !seen {
		t.Error("FAILED event did not carry lastError reason")
	}

	// TikTok: inside 48h but 10 replies already sent -> blocked.
	h2 := newHarness(t, srv.URL, srv.URL)
	conv2 := h2.seedConversation(t, "tenant-1", domain.ChannelTikTok, h2.now.Add(-time.Hour))
	for i := 0; i < 10; i++ {
		sent, _, err := h2.store.CreateMessage(context.Background(), &domain.Message{
			TenantID: "tenant-1", ConversationID: conv2, Direction: domain.DirectionOutbound,
			Body: fmt.Sprintf("r%d", i), Status: domain.StatusSent, CreatedAt: h2.now.Add(-30 * time.Minute),
		})
		if err != nil || sent == nil {
			t.Fatal(err)
		}
	}
	msg2 := h2.queueOutbound(t, "tenant-1", conv2, "one too many", nil, nil)
	if got := h2.worker.Process(context.Background(), h2.job("tenant-1", msg2.ID)); got != OutcomeFailed {
		t.Fatalf("tiktok outcome = %s", got)
	}
	final2 := h2.messageState(t, "tenant-1", conv2, msg2.ID)
	if final2.LastError == nil || !strings.Contains(*final2.LastError, "10 replies") {
		t.Errorf("tiktok reason = %v", final2.LastError)
	}
	if graph.count() != 0 {
		t.Errorf("provider called despite TikTok cap")
	}
}

func TestRetryBackoffThenSuccessAndExhaustion(t *testing.T) {
	// Fail twice with 500, then succeed: attempts 1,2 retry with
	// backoff 1s,2s (test base), attempt 3 sent. Part progress:
	// single text part, provider sees 3 calls total.
	graph := &countingServer{respond: func(call int) (int, string) {
		if call <= 2 {
			return 500, `{"error":{"message":"boom"}}`
		}
		return 200, `{"message_id":"mid-ok"}`
	}}
	srv := httptest.NewServer(graph.handler())
	defer srv.Close()
	h := newHarness(t, srv.URL, srv.URL)
	convID := h.seedConversation(t, "tenant-1", domain.ChannelMessenger, h.now.Add(-time.Hour))
	msg := h.queueOutbound(t, "tenant-1", convID, "retry me", nil, nil)

	job := h.job("tenant-1", msg.ID)
	if got := h.worker.Process(context.Background(), job); got != OutcomeRetry {
		t.Fatalf("attempt1 = %s", got)
	}
	mid := h.messageState(t, "tenant-1", convID, msg.ID)
	if mid.Status != domain.StatusQueued || mid.Attempts != 1 || mid.LastError == nil || *mid.LastError != "boom" {
		t.Errorf("after attempt1 = %s attempts %d err %v", mid.Status, mid.Attempts, mid.LastError)
	}
	if mid.Send == nil || mid.Send.NextAttemptAt == nil ||
		!mid.Send.NextAttemptAt.Equal(h.now.Add(time.Second)) {
		t.Errorf("nextAttemptAt = %v, want +1s backoff", mid.Send)
	}
	job.Attempt = 2
	h.waitPastBackoff(t, "tenant-1", convID, msg.ID)
	if got := h.worker.Process(context.Background(), job); got != OutcomeRetry {
		t.Fatalf("attempt2 = %s", got)
	}
	job.Attempt = 3
	h.waitPastBackoff(t, "tenant-1", convID, msg.ID)
	if got := h.worker.Process(context.Background(), job); got != OutcomeSent {
		t.Fatalf("attempt3 = %s", got)
	}
	final := h.messageState(t, "tenant-1", convID, msg.ID)
	if final.Status != domain.StatusSent || final.Attempts != 3 {
		t.Errorf("final = %s attempts %d", final.Status, final.Attempts)
	}
	// Backoff parity table (production base 5s).
	cfg := Config{}
	for attempt, want := range map[int]time.Duration{1: 5 * time.Second, 2: 10 * time.Second, 3: 20 * time.Second, 4: 40 * time.Second} {
		if got := cfg.Backoff(attempt); got != want {
			t.Errorf("Backoff(%d) = %s, want %s", attempt, got, want)
		}
	}

	// Exhaustion: 5 retryable failures -> FAILED with last reason.
	graph2 := &countingServer{respond: func(int) (int, string) {
		return 503, `{"error":{"message":"still down"}}`
	}}
	srv2 := httptest.NewServer(graph2.handler())
	defer srv2.Close()
	h2 := newHarness(t, srv2.URL, srv2.URL)
	conv2 := h2.seedConversation(t, "tenant-1", domain.ChannelMessenger, h2.now.Add(-time.Hour))
	msg2 := h2.queueOutbound(t, "tenant-1", conv2, "doomed", nil, nil)
	for attempt := 1; attempt <= 5; attempt++ {
		h2.waitPastBackoff(t, "tenant-1", conv2, msg2.ID)
		job := h2.job("tenant-1", msg2.ID)
		job.Attempt = attempt
		got := h2.worker.Process(context.Background(), job)
		want := OutcomeRetry
		if attempt == 5 {
			want = OutcomeFailed
		}
		if got != want {
			t.Fatalf("attempt %d = %s, want %s", attempt, got, want)
		}
	}
	final2 := h2.messageState(t, "tenant-1", conv2, msg2.ID)
	if final2.Status != domain.StatusFailed || final2.Attempts != 5 ||
		final2.LastError == nil || *final2.LastError != "still down" {
		t.Errorf("exhausted = %s attempts %d err %v", final2.Status, final2.Attempts, final2.LastError)
	}
	if graph2.count() != 5 {
		t.Errorf("provider calls = %d, want 5", graph2.count())
	}

	// Non-retryable: immediate FAILED, one call.
	graph3 := &countingServer{respond: func(int) (int, string) {
		return 400, `{"error":{"message":"bad recipient"}}`
	}}
	srv3 := httptest.NewServer(graph3.handler())
	defer srv3.Close()
	h3 := newHarness(t, srv3.URL, srv3.URL)
	conv3 := h3.seedConversation(t, "tenant-1", domain.ChannelMessenger, h3.now.Add(-time.Hour))
	msg3 := h3.queueOutbound(t, "tenant-1", conv3, "nope", nil, nil)
	if got := h3.worker.Process(context.Background(), h3.job("tenant-1", msg3.ID)); got != OutcomeFailed {
		t.Fatalf("non-retryable = %s", got)
	}
	if graph3.count() != 1 {
		t.Errorf("provider calls = %d, want 1", graph3.count())
	}
}

func TestDuplicateClaimTwoWorkersOneSend(t *testing.T) {
	graph := &countingServer{}
	srv := httptest.NewServer(graph.handler())
	defer srv.Close()
	h := newHarness(t, srv.URL, srv.URL)
	convID := h.seedConversation(t, "tenant-1", domain.ChannelMessenger, h.now.Add(-time.Hour))
	msg := h.queueOutbound(t, "tenant-1", convID, "once only", nil, nil)

	// Worker A claims directly (simulating an in-flight send);
	// worker B processing the same job must not call the provider.
	_, outcome, err := h.store.ClaimSend(context.Background(), "tenant-1", msg.ID, store.ClaimStamp{
		Owner: "worker-a", LeaseUntil: h.now.Add(time.Minute),
		Actor: domain.SendActor{Kind: domain.ActorStaff}, ApprovalState: domain.ApprovalApproved,
	})
	if err != nil || outcome != store.ClaimWon {
		t.Fatalf("claim A = %s %v", outcome, err)
	}
	if got := h.worker.Process(context.Background(), h.job("tenant-1", msg.ID)); got != OutcomeClaimedElse {
		t.Fatalf("worker B outcome = %s", got)
	}
	if graph.count() != 0 {
		t.Errorf("provider called by non-owner")
	}
}

func TestFairnessBurstDoesNotStarveOtherTenant(t *testing.T) {
	// Tenant A holds both fairness slots (cap 2): its next job
	// defers, tenant B's job still sends immediately.
	graph := &countingServer{}
	srv := httptest.NewServer(graph.handler())
	defer srv.Close()
	h := newHarness(t, srv.URL, srv.URL)
	fairness := h.worker.Fairness.(*MemoryFairness)
	ctx := context.Background()
	for i := 0; i < 2; i++ {
		ok, _ := fairness.TryAcquire(ctx, "tenant-a")
		if !ok {
			t.Fatal("seed acquire failed")
		}
	}
	convA := h.seedConversation(t, "tenant-a", domain.ChannelMessenger, h.now.Add(-time.Hour))
	msgA := h.queueOutbound(t, "tenant-a", convA, "burst", nil, nil)
	if got := h.worker.Process(ctx, h.job("tenant-a", msgA.ID)); got != OutcomeDeferred {
		t.Fatalf("tenant A over-cap outcome = %s, want deferred", got)
	}
	if state := h.messageState(t, "tenant-a", convA, msgA.ID); state.Status != domain.StatusQueued || state.Attempts != 0 {
		t.Errorf("deferred message = %s attempts %d, want QUEUED/0", state.Status, state.Attempts)
	}

	convB := h.seedConversation(t, "tenant-b", domain.ChannelMessenger, h.now.Add(-time.Hour))
	msgB := h.queueOutbound(t, "tenant-b", convB, "important", nil, nil)
	if got := h.worker.Process(ctx, h.job("tenant-b", msgB.ID)); got != OutcomeSent {
		t.Fatalf("tenant B outcome = %s, want sent (not starved)", got)
	}
	if graph.count() != 1 {
		t.Errorf("provider calls = %d, want 1 (only B)", graph.count())
	}
}

func TestUnapprovedJobNeverSends(t *testing.T) {
	graph := &countingServer{}
	srv := httptest.NewServer(graph.handler())
	defer srv.Close()
	h := newHarness(t, srv.URL, srv.URL)
	convID := h.seedConversation(t, "tenant-1", domain.ChannelMessenger, h.now.Add(-time.Hour))
	msg := h.queueOutbound(t, "tenant-1", convID, "ai draft", nil, nil)
	job := h.job("tenant-1", msg.ID)
	job.Actor = domain.SendActor{Kind: domain.ActorAI}
	job.ApprovalState = domain.ApprovalPending
	if got := h.worker.Process(context.Background(), job); got != OutcomeUnapproved {
		t.Fatalf("outcome = %s", got)
	}
	if graph.count() != 0 {
		t.Error("unapproved job reached provider")
	}
	if state := h.messageState(t, "tenant-1", convID, msg.ID); state.Status != domain.StatusQueued {
		t.Errorf("unapproved message status = %s, want QUEUED (not FAILED)", state.Status)
	}
}

// Packet49-D: an approved job must not send a row whose
// stamp is held — the stamp is the approval authority.
func TestHeldStampNeverSendsOnApprovedJob(t *testing.T) {
	graph := &countingServer{}
	srv := httptest.NewServer(graph.handler())
	defer srv.Close()
	h := newHarness(t, srv.URL, srv.URL)
	convID := h.seedConversation(t, "tenant-1", domain.ChannelMessenger, h.now.Add(-time.Hour))
	msg, _, err := h.store.CreateMessage(context.Background(), &domain.Message{
		TenantID: "tenant-1", ConversationID: convID,
		Direction: domain.DirectionOutbound, Body: "ai draft",
		Status: domain.StatusQueued, CreatedAt: h.now,
		Send: &domain.SendStamp{
			Actor:         domain.SendActor{Kind: domain.ActorAI},
			ApprovalState: domain.ApprovalPending,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	job := h.job("tenant-1", msg.ID) // staff, approved
	if got := h.worker.Process(context.Background(), job); got != OutcomeUnapproved {
		t.Fatalf("outcome = %s, want unapproved", got)
	}
	if graph.count() != 0 {
		t.Error("held-stamp message reached provider")
	}
	if state := h.messageState(t, "tenant-1", convID, msg.ID); state.Status != domain.StatusQueued || state.Attempts != 0 {
		t.Errorf("held message = %s attempts %d, want QUEUED/0", state.Status, state.Attempts)
	}
}

func TestTikTokRefreshSingleFlightConcurrentSends(t *testing.T) {
	// Two concurrent TikTok sends, token near expiry: exactly one
	// refresh call, both sends succeed with the new token.
	var mu sync.Mutex
	refreshCalls, sendCalls := 0, 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		mu.Lock()
		isRefresh := strings.Contains(r.URL.Path, "refresh_token")
		if isRefresh {
			refreshCalls++
		} else {
			sendCalls++
		}
		mu.Unlock()
		if isRefresh {
			time.Sleep(50 * time.Millisecond) // widen the race window
			_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"tt-new","refresh_token":"tt-ref-new","expires_in":86400}}`))
			return
		}
		_, _ = w.Write([]byte(`{"code":0,"data":{"message":{"message_id":"tt-1"}}}`))
	}))
	defer srv.Close()

	h := newHarness(t, srv.URL, srv.URL)
	clientID, clientSecret := "cid", "csecret"
	h.worker.Apps = fakeApps{apps: platform.ChannelApps{
		TikTok: platform.TikTokApp{Enabled: true, ClientID: &clientID, ClientSecret: &clientSecret},
	}}
	h.worker.Fairness = NewMemoryFairness(0) // isolate refresh race from fairness
	convID := h.seedConversation(t, "tenant-1", domain.ChannelTikTok, h.now.Add(-time.Hour))
	// Near-expiry token + refresh token on the connection.
	refreshEnc, _ := h.cipher.Encrypt("tt-ref-old")
	expires := h.now.Add(time.Minute)
	conn := h.store.ConnectionSnapshot("tenant-1", "conn-TIKTOK")
	conn.RefreshTokenEnc = &refreshEnc
	conn.TokenExpiresAt = &expires
	h.store.SeedConnection(conn)

	msg1 := h.queueOutbound(t, "tenant-1", convID, "one", nil, nil)
	msg2 := h.queueOutbound(t, "tenant-1", convID, "two", nil, nil)
	var wg sync.WaitGroup
	outcomes := make([]Outcome, 2)
	for i, msg := range []*domain.Message{msg1, msg2} {
		wg.Add(1)
		go func(i int, id string) {
			defer wg.Done()
			outcomes[i] = h.worker.Process(context.Background(), h.job("tenant-1", id))
		}(i, msg.ID)
	}
	wg.Wait()
	if outcomes[0] != OutcomeSent || outcomes[1] != OutcomeSent {
		t.Fatalf("outcomes = %v", outcomes)
	}
	mu.Lock()
	defer mu.Unlock()
	if refreshCalls != 1 {
		t.Errorf("refresh calls = %d, want exactly 1 (single-flight)", refreshCalls)
	}
	if sendCalls != 2 {
		t.Errorf("send calls = %d, want 2", sendCalls)
	}
	stored := h.store.ConnectionSnapshot("tenant-1", "conn-TIKTOK")
	plain, err := h.cipher.Decrypt(*stored.AccessTokenEnc)
	if err != nil || plain != "tt-new" {
		t.Errorf("stored access token = %q %v", plain, err)
	}
}

func TestMultiPartResumeSkipsDeliveredParts(t *testing.T) {
	// Body + catalog on Messenger = text part + template part.
	// Template fails retryable once; retry must NOT re-send text.
	graph := &countingServer{respond: func(call int) (int, string) {
		if call == 2 {
			return 500, `{"error":{"message":"template boom"}}`
		}
		return 200, fmt.Sprintf(`{"message_id":"mid-%d"}`, call)
	}}
	srv := httptest.NewServer(graph.handler())
	defer srv.Close()
	h := newHarness(t, srv.URL, srv.URL)
	convID := h.seedConversation(t, "tenant-1", domain.ChannelMessenger, h.now.Add(-time.Hour))
	catalog := &domain.Catalog{Products: []domain.CatalogProduct{
		{ProductID: "p1", Name: "Panjabi", Price: 1250},
	}}
	msg := h.queueOutbound(t, "tenant-1", convID, "see this", nil, catalog)

	job := h.job("tenant-1", msg.ID)
	if got := h.worker.Process(context.Background(), job); got != OutcomeRetry {
		t.Fatalf("attempt1 = %s", got)
	}
	job.Attempt = 2
	h.waitPastBackoff(t, "tenant-1", convID, msg.ID)
	if got := h.worker.Process(context.Background(), job); got != OutcomeSent {
		t.Fatalf("attempt2 = %s", got)
	}
	if graph.count() != 3 {
		t.Errorf("provider calls = %d, want 3 (text, template-fail, template)", graph.count())
	}
	final := h.messageState(t, "tenant-1", convID, msg.ID)
	if final.ExternalMessageID == nil || *final.ExternalMessageID != "mid-3" {
		t.Errorf("external id = %v, want last part mid-3", final.ExternalMessageID)
	}
	if final.Send == nil || len(final.Send.Parts) != 2 {
		t.Errorf("part records = %+v", final.Send)
	}
}

// Packet50-D: an exhausted row (attempts >= 5) must not
// reach a provider on a stray/duplicate job — sweep
// alert-only binds the claim too, no second budget.
func TestExhaustedRowNeverSendsOnStrayJob(t *testing.T) {
	graph := &countingServer{}
	srv := httptest.NewServer(graph.handler())
	defer srv.Close()
	h := newHarness(t, srv.URL, srv.URL)
	convID := h.seedConversation(t, "tenant-1", domain.ChannelMessenger, h.now.Add(-time.Hour))
	msg, _, err := h.store.CreateMessage(context.Background(), &domain.Message{
		TenantID: "tenant-1", ConversationID: convID,
		Direction: domain.DirectionOutbound, Body: "reply",
		Status: domain.StatusQueued, CreatedAt: h.now,
		Attempts: store.SendMaxAttempts,
	})
	if err != nil {
		t.Fatal(err)
	}
	job := h.job("tenant-1", msg.ID) // fresh job, attempt reset
	if got := h.worker.Process(context.Background(), job); got != OutcomeExhausted {
		t.Fatalf("outcome = %s, want exhausted", got)
	}
	if graph.count() != 0 {
		t.Error("exhausted message reached provider")
	}
	if state := h.messageState(t, "tenant-1", convID, msg.ID); state.Status != domain.StatusQueued ||
		state.Attempts != store.SendMaxAttempts {
		t.Errorf("exhausted message = %s attempts %d, want QUEUED/%d",
			state.Status, state.Attempts, store.SendMaxAttempts)
	}
}

// Packet51-D: a row deferred by a future nextAttemptAt
// backoff stamp must not reach a provider on an early/
// duplicate job — sweep eligibility binds the claim too.
func TestDeferredRowNeverSendsEarlyOnStrayJob(t *testing.T) {
	graph := &countingServer{}
	srv := httptest.NewServer(graph.handler())
	defer srv.Close()
	h := newHarness(t, srv.URL, srv.URL)
	convID := h.seedConversation(t, "tenant-1", domain.ChannelMessenger, h.now.Add(-time.Hour))
	next := h.now.Add(time.Minute)
	msg, _, err := h.store.CreateMessage(context.Background(), &domain.Message{
		TenantID: "tenant-1", ConversationID: convID,
		Direction: domain.DirectionOutbound, Body: "reply",
		Status: domain.StatusQueued, CreatedAt: h.now,
		Attempts: 2,
		Send: &domain.SendStamp{
			Actor:         domain.SendActor{Kind: domain.ActorStaff},
			ApprovalState: domain.ApprovalApproved,
			Reason:        "provider 500",
			NextAttemptAt: &next,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	job := h.job("tenant-1", msg.ID) // early duplicate copy
	if got := h.worker.Process(context.Background(), job); got != OutcomeDeferredBackoff {
		t.Fatalf("outcome = %s, want deferred_backoff", got)
	}
	if graph.count() != 0 {
		t.Error("deferred message reached provider early")
	}
	if state := h.messageState(t, "tenant-1", convID, msg.ID); state.Status != domain.StatusQueued ||
		state.Attempts != 2 {
		t.Errorf("deferred message = %s attempts %d, want QUEUED/2",
			state.Status, state.Attempts)
	}
}
