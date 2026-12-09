package realtime

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ingest"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/token"
	"github.com/coder/websocket"
)

const tenant = "tenant-1"

type testEnv struct {
	signer *token.Signer
	svc    *ingest.Service
	st     *store.MemoryStore
	pub    *publish.MemoryPublisher
	gw     *Gateway
	server *httptest.Server
	convID string
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	signer, err := token.NewSigner("test-secret")
	if err != nil {
		t.Fatal(err)
	}
	st := store.NewMemoryStore()
	remote := publish.NewMemoryPublisher()
	svc := ingest.NewService(st, remote, nil, nil)
	gw := New(signer, svc, remote, nil)
	fanout := publish.NewFanout(remote, gw.Local())
	gw.SetPublisher(fanout)
	svc.SetPublisher(fanout)
	server := httptest.NewServer(gw)
	conv := st.SeedConversation(tenant, "conn-web", domain.ChannelWebsite, "visitor-1", nil)
	t.Cleanup(server.Close)
	return &testEnv{signer: signer, svc: svc, st: st, pub: remote, gw: gw, server: server, convID: conv.ID}
}

func (e *testEnv) visitorTicket(t *testing.T) string {
	t.Helper()
	ticket, err := e.signer.SignSocketTicket(tenant, token.ActorVisitor, "", nil, e.convID)
	if err != nil {
		t.Fatal(err)
	}
	return ticket
}

func (e *testEnv) adminTicket(t *testing.T, perms ...string) string {
	t.Helper()
	ticket, err := e.signer.SignSocketTicket(tenant, token.ActorAdmin, "u1", perms, "")
	if err != nil {
		t.Fatal(err)
	}
	return ticket
}

// testSocket is a minimal Engine.IO v4 / Socket.IO v5 client.
// Broadcasts that arrive while waiting for an ack are stashed in
// pending so event() can observe them afterwards.
type testSocket struct {
	t       *testing.T
	conn    *websocket.Conn
	msgs    chan string
	pending []string
	// closeCode/closeReason capture the server close frame, if any.
	closeCode   chan int
	closeReason chan string
}

func dial(t *testing.T, server *httptest.Server) *testSocket {
	t.Helper()
	url := "ws" + strings.TrimPrefix(server.URL, "http") + "/api/socket.io/?EIO=4&transport=websocket"
	conn, resp, err := websocket.Dial(context.Background(), url, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	conn.SetReadLimit(-1) // resume acks exceed coder's 32KiB default
	s := &testSocket{t: t, conn: conn, msgs: make(chan string, 64),
		closeCode: make(chan int, 1), closeReason: make(chan string, 1)}
	go func() {
		for {
			_, raw, err := conn.Read(context.Background())
			if err != nil {
				var closeErr websocket.CloseError
				if errors.As(err, &closeErr) {
					s.closeCode <- int(closeErr.Code)
					s.closeReason <- closeErr.Reason
				}
				return
			}
			s.msgs <- string(raw)
		}
	}()
	// Engine.IO open packet.
	if got := s.next(2 * time.Second); !strings.HasPrefix(got, "0{") {
		t.Fatalf("open packet = %q, want 0{...}", got)
	}
	t.Cleanup(func() { _ = conn.CloseNow() })
	return s
}

func (s *testSocket) next(timeout time.Duration) string {
	select {
	case m := <-s.msgs:
		return m
	case <-time.After(timeout):
		s.t.Fatal("timed out waiting for a socket message")
		return ""
	}
}

func (s *testSocket) tryNext(timeout time.Duration) (string, bool) {
	select {
	case m := <-s.msgs:
		return m, true
	case <-time.After(timeout):
		return "", false
	}
}

func (s *testSocket) send(raw string) {
	s.t.Helper()
	if err := s.conn.Write(context.Background(), websocket.MessageText, []byte(raw)); err != nil {
		s.t.Fatalf("write: %v", err)
	}
}

// connect authenticates with a ticket and waits for inbox.ready.
// Presence events may precede ready (same as Node's handleConnection:
// join + emitPresence, then the ready emit).
func (s *testSocket) connect(ticket string) {
	s.t.Helper()
	s.send(`40/inbox,{"ticket":"` + ticket + `"}`)
	if got := s.next(2 * time.Second); !strings.HasPrefix(got, `40/inbox,`) {
		s.t.Fatalf("connect ok = %q, want 40/inbox,...", got)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		raw := s.nextRaw(deadline)
		if strings.Contains(raw, `"inbox.ready"`) {
			return
		}
	}
}

// emit sends an event with an ack id and returns the decoded ack payload.
// Any broadcast that arrives first is stashed for event().
func (s *testSocket) emit(ackID int, name string, payload any) map[string]any {
	s.t.Helper()
	raw, _ := json.Marshal([]any{name, payload})
	s.send("42/inbox," + itoa(ackID) + string(raw))
	prefix := "43/inbox," + itoa(ackID) + "["
	deadline := time.Now().Add(2 * time.Second)
	for {
		msg := s.nextRaw(deadline)
		if strings.HasPrefix(msg, prefix) {
			var out map[string]any
			inner := strings.TrimSuffix(strings.TrimPrefix(msg, prefix), "]")
			if err := json.Unmarshal([]byte(inner), &out); err != nil {
				s.t.Fatalf("ack payload %q: %v", msg, err)
			}
			return out
		}
		s.pending = append(s.pending, msg)
	}
}

// nextRaw reads one raw packet, stashing nothing, until deadline.
func (s *testSocket) nextRaw(deadline time.Time) string {
	// Check the stash first (only used by event(), not emit()).
	select {
	case m := <-s.msgs:
		return m
	case <-time.After(time.Until(deadline)):
		s.t.Fatal("timed out waiting for a socket message")
		return ""
	}
}

// eventNamed waits for the next ["name", payload] Socket.IO event
// with the given name, skipping other events (presence, updated,
// viewer) that may be queued ahead of it. It consults the stash
// (broadcasts that arrived during an emit) before reading fresh
// packets.
func (s *testSocket) eventNamed(want string, timeout time.Duration) map[string]any {
	s.t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		var raw string
		if len(s.pending) > 0 {
			raw, s.pending = s.pending[0], s.pending[1:]
		} else {
			var ok bool
			raw, ok = s.tryNext(time.Until(deadline))
			if !ok {
				s.t.Fatalf("timed out waiting for %s", want)
			}
		}
		if !strings.HasPrefix(raw, "42/inbox,[") {
			continue // pings / acks / noise
		}
		var arr []json.RawMessage
		if err := json.Unmarshal([]byte(strings.TrimPrefix(raw, "42/inbox,")), &arr); err != nil {
			continue
		}
		var name string
		_ = json.Unmarshal(arr[0], &name)
		if name != want {
			continue
		}
		var payload map[string]any
		if len(arr) > 1 {
			_ = json.Unmarshal(arr[1], &payload)
		}
		return payload
	}
}

func itoa(v int) string {
	if v == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}

func TestVisitorConnectSendAndIdempotentResend(t *testing.T) {
	env := newTestEnv(t)
	v := dial(t, env.server)
	v.connect(env.visitorTicket(t))

	ack := v.emit(1, "message:send", map[string]any{"body": "hello", "clientMessageId": "client-abc12345"})
	if ack["ok"] != true {
		t.Fatalf("send ack = %v", ack)
	}
	msg, _ := ack["message"].(map[string]any)
	if msg == nil || msg["body"] != "hello" || msg["direction"] != "INBOUND" {
		t.Fatalf("ack message = %v", msg)
	}
	id, _ := msg["id"].(string)
	if id == "" {
		t.Fatal("ack message has no id")
	}
	// The visitor's own socket receives the broadcast of its message.
	payload := v.eventNamed("inbox.message", 2*time.Second)
	if m, _ := payload["message"].(map[string]any); m["id"] != id {
		t.Fatalf("broadcast message id = %v, want %s", m["id"], id)
	}
	// Idempotent resend returns the same message, no duplicate stored.
	ack2 := v.emit(2, "message:send", map[string]any{"body": "hello again", "clientMessageId": "client-abc12345"})
	msg2, _ := ack2["message"].(map[string]any)
	if msg2["id"] != id || msg2["body"] != "hello" {
		t.Fatalf("resend ack = %v, want original message %s", ack2, id)
	}
	rows, _, _ := env.st.MessagesAfter(context.Background(), tenant, env.convID, "", false, 100)
	if len(rows) != 1 {
		t.Fatalf("stored messages = %d, want 1", len(rows))
	}
}

func TestInvalidTicketRejected(t *testing.T) {
	env := newTestEnv(t)
	s := dial(t, env.server)
	s.send(`40/inbox,{"ticket":"garbage"}`)
	got := s.next(2 * time.Second)
	if !strings.HasPrefix(got, "44/inbox,") || !strings.Contains(got, "invalid_ticket") {
		t.Fatalf("connect error = %q, want 44/inbox invalid_ticket", got)
	}
	// The socket closes shortly after the error.
	if _, ok := s.tryNext(2 * time.Second); ok {
		t.Fatal("socket stayed open after invalid ticket")
	}
}

func TestInternalNoteNeverReachesVisitor(t *testing.T) {
	env := newTestEnv(t)
	v := dial(t, env.server)
	v.connect(env.visitorTicket(t))
	a := dial(t, env.server)
	a.connect(env.adminTicket(t, "view_inbox", "create_inbox"))

	// Admin joins the conversation to receive its messages.
	ack := a.emit(1, "conversation:join", map[string]any{"conversationId": env.convID})
	if ack["ok"] != true {
		t.Fatalf("join ack = %v", ack)
	}
	// Drain presence/viewer events on both sockets.
	drain := func(s *testSocket) {
		for {
			if _, ok := s.tryNext(150 * time.Millisecond); !ok {
				return
			}
		}
	}
	drain(v)
	drain(a)

	// Visitor sends → admin receives it.
	v.emit(2, "message:send", map[string]any{"body": "hi staff", "clientMessageId": "client-visitor-1"})
	payload := a.eventNamed("inbox.message", 2*time.Second)
	if m, _ := payload["message"].(map[string]any); m["body"] != "hi staff" {
		t.Fatalf("admin message = %v", m)
	}
	drain(v)

	// Admin sends an internal note → visitor must NOT receive it.
	ack = a.emit(3, "message:send", map[string]any{"body": "secret note", "kind": "note", "clientMessageId": "client-note-1234"})
	if ack["ok"] != true {
		t.Fatalf("note ack = %v", ack)
	}
	if msg, _ := ack["message"].(map[string]any); msg["direction"] != "INTERNAL_NOTE" {
		t.Fatalf("note ack message = %v", msg)
	}
	// Admin (in the admin room) DOES receive the note.
	a.eventNamed("inbox.message", 2*time.Second)
	// Visitor receives nothing for 400ms.
	if raw, ok := v.tryNext(400 * time.Millisecond); ok {
		t.Fatalf("visitor received %q after internal note", raw)
	}
	// And the visitor's resume excludes the note.
	resume := v.emit(4, "resume", map[string]any{})
	msgs, _ := resume["messages"].([]any)
	for _, m := range msgs {
		if mm, _ := m.(map[string]any); mm["direction"] == "INTERNAL_NOTE" {
			t.Fatalf("visitor resume included internal note: %v", mm)
		}
	}
	if len(msgs) != 1 {
		t.Fatalf("visitor resume = %d messages, want 1 (the inbound one)", len(msgs))
	}
}

func TestPresenceLock(t *testing.T) {
	env := newTestEnv(t)
	a1 := dial(t, env.server)
	a1.connect(env.adminTicket(t, "view_inbox", "create_inbox"))
	a2 := dial(t, env.server)
	// Second admin has a different user id.
	ticket2, err := env.signer.SignSocketTicket(tenant, token.ActorAdmin, "u2", []string{"view_inbox", "create_inbox"}, "")
	if err != nil {
		t.Fatal(err)
	}
	a2.connect(ticket2)

	ack := a1.emit(1, "conversation:join", map[string]any{"conversationId": env.convID})
	if ack["ok"] != true {
		t.Fatalf("first join = %v", ack)
	}
	ack = a2.emit(1, "conversation:join", map[string]any{"conversationId": env.convID})
	if ack["ok"] != false || ack["error"] != "locked" {
		t.Fatalf("second join = %v, want locked", ack)
	}
	if ack["viewer"] == nil {
		t.Error("locked response carries no viewer")
	}
	// Force-open with manage_channels_inbox works.
	ticket3, _ := env.signer.SignSocketTicket(tenant, token.ActorAdmin, "u2",
		[]string{"view_inbox", "create_inbox", "manage_channels_inbox"}, "")
	a3 := dial(t, env.server)
	a3.connect(ticket3)
	ack = a3.emit(1, "conversation:join", map[string]any{"conversationId": env.convID, "force": true})
	if ack["ok"] != true {
		t.Fatalf("force join = %v", ack)
	}
}

func TestTypingBroadcastExceptSender(t *testing.T) {
	env := newTestEnv(t)
	v := dial(t, env.server)
	v.connect(env.visitorTicket(t))
	a := dial(t, env.server)
	a.connect(env.adminTicket(t, "view_inbox", "create_inbox"))
	if ack := a.emit(1, "conversation:join", map[string]any{"conversationId": env.convID}); ack["ok"] != true {
		t.Fatalf("join = %v", ack)
	}
	// Drain join noise on the admin socket.
	for {
		if _, ok := a.tryNext(150 * time.Millisecond); !ok {
			break
		}
	}
	v.send(`42/inbox,["typing",{"typing":true}]`)
	payload := a.eventNamed("inbox.typing", 2*time.Second)
	if payload["actor"] != "visitor" || payload["typing"] != true {
		t.Fatalf("typing payload = %v", payload)
	}
	// A second typing within 1200ms is throttled: no second event.
	v.send(`42/inbox,["typing",{"typing":true}]`)
	if raw, ok := a.tryNext(400 * time.Millisecond); ok && strings.Contains(raw, "inbox.typing") {
		t.Fatalf("throttled typing leaked: %q", raw)
	}
}

func TestSendRateLimit(t *testing.T) {
	env := newTestEnv(t)
	v := dial(t, env.server)
	v.connect(env.visitorTicket(t))
	limited := false
	for i := 0; i < 65; i++ {
		ack := v.emit(100+i, "message:send", map[string]any{
			"body": "spam", "clientMessageId": "client-rate-" + itoa(1000+i),
		})
		if ack["ok"] == false && ack["error"] == "rate_limited" {
			limited = true
			break
		}
	}
	if !limited {
		t.Error("60 sends/min rate limit never triggered")
	}
}

func TestPollingTransportRejected(t *testing.T) {
	env := newTestEnv(t)
	resp, err := http.Get(env.server.URL + "/api/socket.io/?EIO=4&transport=polling")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("polling = %d, want 400", resp.StatusCode)
	}
}

func TestResumeCursorPagination(t *testing.T) {
	env := newTestEnv(t)
	v := dial(t, env.server)
	v.connect(env.visitorTicket(t))
	for i := 0; i < 3; i++ {
		ack := v.emit(10+i, "message:send", map[string]any{
			"body": "m" + itoa(i), "clientMessageId": "client-resume-" + itoa(i),
		})
		if ack["ok"] != true {
			t.Fatalf("send %d = %v", i, ack)
		}
	}
	resume := v.emit(20, "resume", map[string]any{})
	msgs, _ := resume["messages"].([]any)
	if len(msgs) != 3 {
		t.Fatalf("resume = %d messages, want 3", len(msgs))
	}
	if resume["nextCursor"] != nil {
		t.Errorf("nextCursor = %v, want nil when exhausted", resume["nextCursor"])
	}
}

// A conn that closes while a join is in flight must not be left in
// hub rooms (close() snapshots rooms; joining after leaks forever),
// and CloseAll must be idempotent.
func TestJoinAfterCloseDoesNotLeakRoom(t *testing.T) {
	env := newTestEnv(t)
	c := newConn(env.gw, &fakeWS{})
	env.gw.hub.register(c)
	c.close()
	c.joinRoom("tenant:tenant-1:conversation:x")
	env.gw.hub.mu.Lock()
	members := len(env.gw.hub.rooms["tenant:tenant-1:conversation:x"])
	env.gw.hub.mu.Unlock()
	if members != 0 {
		t.Errorf("closed conn leaked into hub room (%d members)", members)
	}
	env.gw.CloseAll(context.Background())
	env.gw.CloseAll(context.Background()) // must not panic
}

type fakeWS struct{}

func (fakeWS) ReadText(context.Context) (string, error) { return "", errors.New("closed") }
func (fakeWS) WriteText(string) error                   { return nil }
func (fakeWS) Close(int, string)                        {}
func (fakeWS) CloseNow()                                {}
