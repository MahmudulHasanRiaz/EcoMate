package realtime

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ingest"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/presence"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/token"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

func (e *testEnv) adminTicketFor(t *testing.T, user string, perms ...string) string {
	t.Helper()
	ticket, err := e.signer.SignSocketTicket(tenant, token.ActorAdmin, user, perms, "")
	if err != nil {
		t.Fatal(err)
	}
	return ticket
}

func drain(s *testSocket) {
	s.pending = nil
	for {
		if _, ok := s.tryNext(120 * time.Millisecond); !ok {
			return
		}
	}
}

// inbox.reauth carries Node's exact {reason:"session_refresh"}
// payload, then the socket closes. Session cap is 15 minutes.
func TestReauthReasonAndSessionCap(t *testing.T) {
	if maxSessionDuration != 15*time.Minute {
		t.Fatalf("maxSessionDuration = %v, want 15m", maxSessionDuration)
	}
	if maxSendsPerMinute != 60 || typingThrottle != 1200*time.Millisecond {
		t.Fatalf("limits drifted: sends=%d typing=%v", maxSendsPerMinute, typingThrottle)
	}
	env := newTestEnv(t)
	env.gw.maxSession = 250 * time.Millisecond
	v := dial(t, env.server)
	v.connect(env.visitorTicket(t))
	payload := v.eventNamed("inbox.reauth", 2*time.Second)
	if payload["reason"] != "session_refresh" {
		t.Fatalf("reauth payload = %v", payload)
	}
	if len(payload) != 1 {
		t.Errorf("reauth payload has extra fields: %v (Node sends reason only)", payload)
	}
}

// viewer:null is emitted explicitly when the lock is released, so
// admin clients clear the badge.
func TestViewerNullEmittedOnRelease(t *testing.T) {
	env := newTestEnv(t)
	a1 := dial(t, env.server)
	a1.connect(env.adminTicketFor(t, "u1", "view_inbox", "create_inbox"))
	a2 := dial(t, env.server)
	a2.connect(env.adminTicketFor(t, "u2", "view_inbox", "create_inbox"))
	if ack := a1.emit(1, "conversation:join", map[string]any{"conversationId": env.convID}); ack["ok"] != true {
		t.Fatalf("join = %v", ack)
	}
	// a2 (admin room) saw the viewer set...
	payload := a2.eventNamed("inbox.viewer", 2*time.Second)
	if viewer, _ := payload["viewer"].(map[string]any); viewer == nil || viewer["userId"] != "u1" {
		t.Fatalf("viewer payload = %v", payload)
	}
	drain(a1)
	drain(a2)
	// ...and sees explicit null on leave.
	if ack := a1.emit(2, "conversation:leave", map[string]any{}); ack["ok"] != true {
		t.Fatalf("leave = %v", ack)
	}
	payload = a2.eventNamed("inbox.viewer", 2*time.Second)
	viewer, present := payload["viewer"]
	if !present || viewer != nil {
		t.Fatalf("viewer after release = %v (present=%v), want explicit null", viewer, present)
	}
}

// Typing ack parity: {ok:true} broadcast + throttled, {ok:false}
// when not joined.
func TestTypingAck(t *testing.T) {
	env := newTestEnv(t)
	a := dial(t, env.server)
	a.connect(env.adminTicketFor(t, "u1", "view_inbox", "create_inbox"))
	if ack := a.emit(1, "typing", map[string]any{"typing": true}); ack["ok"] != false {
		t.Fatalf("typing before join ack = %v, want ok:false", ack)
	}
	if ack := a.emit(2, "conversation:join", map[string]any{"conversationId": env.convID}); ack["ok"] != true {
		t.Fatalf("join = %v", ack)
	}
	drain(a)
	if ack := a.emit(3, "typing", map[string]any{"typing": true}); ack["ok"] != true {
		t.Fatalf("typing ack = %v, want ok:true", ack)
	}
	if ack := a.emit(4, "typing", map[string]any{"typing": true}); ack["ok"] != true {
		t.Fatalf("throttled typing ack = %v, want ok:true (Node)", ack)
	}
}

// Admin read clears unread, does not mark outbound READ, errors on
// missing conversation; visitor read marks outbound READ with
// channel WEBSITE + readThrough.
func TestReadSemanticsAdminVsVisitor(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	v := dial(t, env.server)
	v.connect(env.visitorTicket(t))
	a := dial(t, env.server)
	a.connect(env.adminTicketFor(t, "u1", "view_inbox", "create_inbox"))
	if ack := a.emit(1, "conversation:join", map[string]any{"conversationId": env.convID}); ack["ok"] != true {
		t.Fatalf("join = %v", ack)
	}
	v.emit(1, "message:send", map[string]any{"body": "hi", "clientMessageId": "client-read-001"})
	ack := a.emit(2, "message:send", map[string]any{"body": "reply", "clientMessageId": "client-read-002"})
	outID, _ := ack["message"].(map[string]any)["id"].(string)
	conv, _ := env.st.GetConversation(ctx, tenant, env.convID)
	if conv.UnreadCount != 1 {
		t.Fatalf("unread = %d, want 1", conv.UnreadCount)
	}
	drain(a)
	drain(v)

	// Admin read.
	if ack := a.emit(3, "read", map[string]any{"conversationId": env.convID}); ack["ok"] != true {
		t.Fatalf("admin read = %v", ack)
	}
	conv, _ = env.st.GetConversation(ctx, tenant, env.convID)
	if conv.UnreadCount != 0 {
		t.Errorf("unread after admin read = %d", conv.UnreadCount)
	}
	msg, _ := env.st.GetMessage(ctx, tenant, env.convID, outID)
	if msg.Status != domain.StatusSent {
		t.Errorf("outbound = %s after admin read, want SENT untouched", msg.Status)
	}
	readEv := v.eventNamed("inbox.read", 2*time.Second)
	if readEv["actor"] != "admin" || readEv["channel"] != "WEBSITE" {
		t.Errorf("admin read event = %v", readEv)
	}
	// Staff read stamps staffReadThroughAt and carries it as
	// readThrough (Node markRead parity) so clients can render
	// seen-per-message.
	if readEv["readThrough"] == nil || readEv["readThrough"] == "" {
		t.Errorf("admin read event missing readThrough: %v", readEv)
	}
	if conv.StaffReadThroughAt == nil {
		t.Errorf("staffReadThroughAt not stamped after admin read")
	}
	// Missing conversation -> read_failed.
	if ack := a.emit(4, "read", map[string]any{"conversationId": "nope"}); ack["ok"] != false || ack["error"] != "read_failed" {
		t.Fatalf("admin read missing = %v", ack)
	}

	// Visitor read.
	drain(a)
	if ack := v.emit(5, "read", map[string]any{}); ack["ok"] != true {
		t.Fatalf("visitor read = %v", ack)
	}
	msg, _ = env.st.GetMessage(ctx, tenant, env.convID, outID)
	if msg.Status != domain.StatusRead {
		t.Errorf("outbound = %s after visitor read, want READ", msg.Status)
	}
	readEv = a.eventNamed("inbox.read", 2*time.Second)
	if readEv["actor"] != "visitor" || readEv["channel"] != "WEBSITE" || readEv["readThrough"] == nil {
		t.Errorf("visitor read event = %v", readEv)
	}
}

// Catalog-only send accepted, snapshot stored + published;
// attachment validation rejects Node-invalid objects with Node text.
func TestCatalogOnlySendAndAttachmentValidation(t *testing.T) {
	env := newTestEnv(t)
	env.st.SeedCatalogProduct(tenant, domain.CatalogProduct{
		ProductID: "p1", Name: "Widget", Price: 499,
	}, true)
	a := dial(t, env.server)
	a.connect(env.adminTicketFor(t, "u1", "view_inbox", "create_inbox"))
	if ack := a.emit(1, "conversation:join", map[string]any{"conversationId": env.convID}); ack["ok"] != true {
		t.Fatalf("join = %v", ack)
	}
	drain(a)
	ack := a.emit(2, "message:send", map[string]any{
		"catalogProductIds": []string{"p1"}, "clientMessageId": "client-cat-0001",
	})
	if ack["ok"] != true {
		t.Fatalf("catalog-only send = %v", ack)
	}
	msg, _ := ack["message"].(map[string]any)
	catalog, _ := msg["catalog"].(map[string]any)
	products, _ := catalog["products"].([]any)
	if len(products) != 1 || products[0].(map[string]any)["name"] != "Widget" {
		t.Fatalf("ack catalog = %v", msg["catalog"])
	}
	rows, _, _ := env.st.MessagesAfter(context.Background(), tenant, env.convID, "", false, 10)
	if len(rows) != 1 || rows[0].Catalog == nil {
		t.Fatalf("stored catalog = %+v", rows)
	}
	conv, _ := env.st.GetConversation(context.Background(), tenant, env.convID)
	if conv.LastMessagePreview == nil || *conv.LastMessagePreview != "Catalog · 1 products" {
		t.Errorf("preview = %v", conv.LastMessagePreview)
	}
	// Unknown product -> Node error.
	ack = a.emit(3, "message:send", map[string]any{"catalogProductIds": []string{"ghost"}})
	if ack["ok"] != false || ack["error"] != "No active products found" {
		t.Fatalf("ghost catalog = %v", ack)
	}
	// Invalid attachment -> Node parseAttachment text, nothing stored.
	ack = a.emit(4, "message:send", map[string]any{
		"attachment": map[string]any{"kind": "image", "url": "javascript:alert(1)"},
	})
	if ack["ok"] != false || ack["error"] != "attachment.url is required" {
		t.Fatalf("bad attachment = %v", ack)
	}
	ack = a.emit(5, "message:send", map[string]any{
		"attachment": map[string]any{"kind": "image", "url": "/x.svg", "mimeType": "image/svg+xml"},
	})
	if ack["ok"] != false || !strings.Contains(ack["error"].(string), "Only photos") {
		t.Fatalf("svg attachment = %v", ack)
	}
	rows, _, _ = env.st.MessagesAfter(context.Background(), tenant, env.convID, "", false, 10)
	if len(rows) != 1 {
		t.Fatalf("stored messages = %d, want 1 (rejects stored nothing)", len(rows))
	}
}

// Visitor pinning: join forbidden; send/read/resume ignore a
// foreign conversationId and stay on the ticket conversation.
func TestVisitorPinning(t *testing.T) {
	env := newTestEnv(t)
	other := env.st.SeedConversation(tenant, "conn-web", domain.ChannelWebsite, "visitor-2", nil)
	v := dial(t, env.server)
	v.connect(env.visitorTicket(t))
	if ack := v.emit(1, "conversation:join", map[string]any{"conversationId": other.ID}); ack["ok"] != false || ack["error"] != "forbidden" {
		t.Fatalf("visitor join = %v", ack)
	}
	ack := v.emit(2, "message:send", map[string]any{
		"body": "pinned", "conversationId": other.ID, "clientMessageId": "client-pin-0001",
	})
	if ack["ok"] != true {
		t.Fatalf("visitor send = %v", ack)
	}
	if got := ack["message"].(map[string]any)["conversationId"]; got != env.convID {
		t.Errorf("message landed in %v, want ticket conversation %s", got, env.convID)
	}
	resume := v.emit(3, "resume", map[string]any{"conversationId": other.ID})
	msgs, _ := resume["messages"].([]any)
	if len(msgs) != 1 || msgs[0].(map[string]any)["conversationId"] != env.convID {
		t.Errorf("visitor resume = %v", resume)
	}
}

// Send side-effects through the gateway (Step 1 store parity,
// verified on the gateway path): outbound no unread/reopen +
// firstResponse/auto-assign; note touches nothing; visitor reopens.
func TestGatewaySendSideEffects(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	a := dial(t, env.server)
	a.connect(env.adminTicketFor(t, "u1", "view_inbox", "create_inbox"))
	if ack := a.emit(1, "conversation:join", map[string]any{"conversationId": env.convID}); ack["ok"] != true {
		t.Fatalf("join = %v", ack)
	}
	a.emit(2, "message:send", map[string]any{"body": "first reply", "clientMessageId": "client-se-00001"})
	conv, _ := env.st.GetConversation(ctx, tenant, env.convID)
	if conv.UnreadCount != 0 || conv.FirstResponseAt == nil ||
		conv.AssignedToUserID == nil || *conv.AssignedToUserID != "u1" {
		t.Fatalf("after outbound conv = %+v", conv)
	}
	preview := *conv.LastMessagePreview
	a.emit(3, "message:send", map[string]any{"body": "note", "kind": "note", "clientMessageId": "client-se-00002"})
	conv, _ = env.st.GetConversation(ctx, tenant, env.convID)
	if *conv.LastMessagePreview != preview || conv.UnreadCount != 0 {
		t.Errorf("note touched conversation: %+v", conv)
	}
	v := dial(t, env.server)
	v.connect(env.visitorTicket(t))
	v.emit(1, "message:send", map[string]any{"body": "again", "clientMessageId": "client-se-00003"})
	conv, _ = env.st.GetConversation(ctx, tenant, env.convID)
	if conv.UnreadCount != 1 || conv.Status != "OPEN" {
		t.Errorf("after visitor inbound conv unread=%d status=%s", conv.UnreadCount, conv.Status)
	}
}

// Quote lookup is direct: quoting a message older than 200 newer
// ones works; quoting an internal note in a public reply fails
// with Node's text.
func TestQuoteDirectLookupBeyondWindow(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	old, _, err := env.st.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: env.convID, Direction: domain.DirectionInbound,
		Body: "the old one", Status: domain.StatusReceived,
	})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 210; i++ {
		if _, _, err := env.st.CreateMessage(ctx, &domain.Message{
			TenantID: tenant, ConversationID: env.convID, Direction: domain.DirectionInbound,
			Body: "filler", Status: domain.StatusReceived,
		}); err != nil {
			t.Fatal(err)
		}
	}
	a := dial(t, env.server)
	a.connect(env.adminTicketFor(t, "u1", "view_inbox", "create_inbox"))
	if ack := a.emit(1, "conversation:join", map[string]any{"conversationId": env.convID}); ack["ok"] != true {
		t.Fatalf("join = %v", ack)
	}
	ack := a.emit(2, "message:send", map[string]any{
		"body": "quoting", "replyToMessageId": old.ID, "clientMessageId": "client-q-000001",
	})
	if ack["ok"] != true {
		t.Fatalf("quote old = %v", ack)
	}
	quoted, _ := ack["message"].(map[string]any)["quoted"].(map[string]any)
	if quoted == nil || quoted["body"] != "the old one" {
		t.Errorf("quoted = %v", quoted)
	}
	noteAck := a.emit(3, "message:send", map[string]any{
		"body": "secret", "kind": "note", "clientMessageId": "client-q-000002",
	})
	noteID := noteAck["message"].(map[string]any)["id"].(string)
	ack = a.emit(4, "message:send", map[string]any{
		"body": "leak?", "replyToMessageId": noteID, "clientMessageId": "client-q-000003",
	})
	if ack["ok"] != false || ack["error"] != "Internal notes cannot be quoted in a reply" {
		t.Fatalf("quote note = %v", ack)
	}
}

// Resume: sender names resolved, attachment stamped expired,
// limit 100 with nextCursor.
func TestResumeNamesStampingLimit(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	env.st.SetUserProfile(tenant, "u1", "Alice", "Admin")
	mediaID := "gone-media"
	// Explicit older timestamp: resume pages oldest-first by
	// (createdAt, id) with limit 100, and same-millisecond creates
	// tie-break on random UUIDs — without this the attachment can
	// legitimately fall past the first page (flaky, ~6/106).
	if _, _, err := env.st.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: env.convID, Direction: domain.DirectionOutbound,
		Body: "", Status: domain.StatusSent, SenderUserID: strPtr("u1"),
		CreatedAt:  time.Now().Add(-time.Minute),
		Attachment: &domain.Attachment{Kind: "image", URL: "/x.jpg", MediaID: &mediaID},
	}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 105; i++ {
		if _, _, err := env.st.CreateMessage(ctx, &domain.Message{
			TenantID: tenant, ConversationID: env.convID, Direction: domain.DirectionInbound,
			Body: "m", Status: domain.StatusReceived,
		}); err != nil {
			t.Fatal(err)
		}
	}
	a := dial(t, env.server)
	a.connect(env.adminTicketFor(t, "u1", "view_inbox", "create_inbox"))
	resume := a.emit(1, "resume", map[string]any{"conversationId": env.convID})
	msgs, _ := resume["messages"].([]any)
	if len(msgs) != 100 {
		t.Fatalf("resume page = %d, want limit 100", len(msgs))
	}
	if resume["nextCursor"] == nil {
		t.Error("nextCursor nil with more pages")
	} else {
		// Cursor page holds exactly the remaining 6 fillers.
		page2 := a.emit(2, "resume", map[string]any{
			"conversationId": env.convID, "cursor": resume["nextCursor"],
		})
		if msgs2, _ := page2["messages"].([]any); len(msgs2) != 6 {
			t.Errorf("resume cursor page = %d, want 6", len(msgs2))
		}
		if page2["nextCursor"] != nil {
			t.Errorf("cursor page nextCursor = %v, want nil", page2["nextCursor"])
		}
	}
	// Attachment is strictly oldest, so it is on the first page;
	// find it by attachment rather than assuming position.
	var found map[string]any
	for _, m := range msgs {
		mm := m.(map[string]any)
		if mm["attachment"] != nil {
			found = mm
		}
	}
	if found == nil {
		t.Fatal("attachment message not in resume page")
	}
	if found["senderName"] != "Alice Admin" {
		t.Errorf("senderName = %v", found["senderName"])
	}
	att, _ := found["attachment"].(map[string]any)
	if att == nil || att["status"] != "expired" {
		t.Errorf("attachment = %v, want status expired", att)
	}
}

func strPtr(s string) *string { return &s }

// Two gateway replicas sharing Redis (miniredis): one viewer lock,
// presence counts across replicas, Node→Go cross-delivery, and no
// echo duplication of Go-originated events.
func TestTwoReplicaRedisGateway(t *testing.T) {
	mr := miniredis.RunT(t)
	mkClient := func() *redis.Client {
		c := redis.NewClient(&redis.Options{Addr: mr.Addr(), MaxRetries: -1})
		t.Cleanup(func() { _ = c.Close() })
		return c
	}
	signer, err := token.NewSigner("test-secret")
	if err != nil {
		t.Fatal(err)
	}
	st := store.NewMemoryStore()
	conv := st.SeedConversation(tenant, "conn-web", domain.ChannelWebsite, "visitor-1", nil)

	type replica struct {
		gw     *Gateway
		server *httptest.Server
	}
	mkReplica := func() replica {
		client := mkClient()
		remote := publish.NewRedisPublisher(client)
		svc := ingest.NewService(st, remote, nil, nil)
		gw := New(signer, svc, remote, nil)
		gw.SetPresence(presence.NewRedisViewerLocks(client), presence.NewRedisPresence(client))
		fanout := publish.NewFanout(remote, gw.Local())
		gw.SetPublisher(fanout)
		svc.SetPublisher(fanout)
		sub := publish.NewSubscriber(client, gw.DeliverRemote, nil)
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		go func() { _ = sub.Run(ctx) }()
		server := httptest.NewServer(gw)
		t.Cleanup(server.Close)
		return replica{gw, server}
	}
	r1, r2 := mkReplica(), mkReplica()
	time.Sleep(200 * time.Millisecond) // subscriptions live

	ticketFor := func(user string, perms ...string) string {
		tk, err := signer.SignSocketTicket(tenant, token.ActorAdmin, user, perms, "")
		if err != nil {
			t.Fatal(err)
		}
		return tk
	}
	a1 := dial(t, r1.server)
	a1.connect(ticketFor("u1", "view_inbox", "create_inbox"))
	a2 := dial(t, r2.server)
	a2.connect(ticketFor("u2", "view_inbox", "create_inbox", "manage_channels_inbox"))

	if ack := a1.emit(1, "conversation:join", map[string]any{"conversationId": conv.ID}); ack["ok"] != true {
		t.Fatalf("replica1 join = %v", ack)
	}
	// Same conversation on replica 2: locked by u1 (Redis, not local).
	ack := a2.emit(1, "conversation:join", map[string]any{"conversationId": conv.ID})
	if ack["ok"] != false || ack["error"] != "locked" {
		t.Fatalf("replica2 join = %v, want locked", ack)
	}
	if viewer, _ := ack["viewer"].(map[string]any); viewer == nil || viewer["userId"] != "u1" {
		t.Fatalf("locked viewer = %v", ack["viewer"])
	}
	// Force from replica 2: evicted event reaches replica 1's socket
	// through the emitter, with by.
	drain(a1)
	if ack := a2.emit(2, "conversation:join", map[string]any{"conversationId": conv.ID, "force": true}); ack["ok"] != true {
		t.Fatalf("force join = %v", ack)
	}
	evicted := a1.eventNamed("inbox.viewer-evicted", 2*time.Second)
	if by, _ := evicted["by"].(map[string]any); by == nil || by["userId"] != "u2" {
		t.Fatalf("evicted payload = %v", evicted)
	}
	// Presence counts span replicas: a1 + a2 both in the room now.
	pres := a2.eventNamed("inbox.presence", 2*time.Second)
	if p, _ := pres["presence"].(map[string]any); p == nil || p["admins"] != float64(2) {
		t.Fatalf("presence = %v, want admins 2 across replicas", pres)
	}

	// Cross-delivery: message sent on replica 1 reaches replica 2's
	// socket exactly once (emitter), and replica 1's own socket
	// exactly once (echo dedupe).
	drain(a1)
	drain(a2)
	if ack := a1.emit(3, "message:send", map[string]any{
		"body": "across replicas", "conversationId": conv.ID, "clientMessageId": "client-x-000001",
	}); ack["ok"] != true {
		t.Fatalf("send = %v", ack)
	}
	got := a2.eventNamed("inbox.message", 2*time.Second)
	if m, _ := got["message"].(map[string]any); m["body"] != "across replicas" {
		t.Fatalf("replica2 message = %v", got)
	}
	_ = a1.eventNamed("inbox.message", 2*time.Second)
	if raw, ok := a1.tryNext(400 * time.Millisecond); ok && strings.Contains(raw, "across replicas") {
		t.Fatalf("echo duplicate on origin replica: %q", raw)
	}
	if raw, ok := a2.tryNext(400 * time.Millisecond); ok && strings.Contains(raw, "across replicas") {
		t.Fatalf("duplicate on replica 2: %q", raw)
	}

	// Node-originated frame (raw emitter publish) reaches Go sockets.
	client := mkClient()
	nodeEv := events.NewEvent(events.Event{
		Type: events.TypeMessage, TenantID: tenant, ConversationID: conv.ID, Channel: "WEBSITE",
		Message: &events.RealtimeMessage{
			ID: "node-msg-1", ConversationID: conv.ID, Direction: "INBOUND",
			Body: "from node", Status: "RECEIVED", CreatedAt: time.Now().UTC().Format(time.RFC3339Nano),
		},
	})
	if err := publish.NewRedisPublisher(client).Publish(context.Background(), nodeEv); err != nil {
		t.Fatal(err)
	}
	got = a1.eventNamed("inbox.message", 2*time.Second)
	if m, _ := got["message"].(map[string]any); m["body"] != "from node" {
		t.Fatalf("node-originated message = %v", got)
	}
}

// Graceful shutdown: going-away close frame (1001) with reconnect
// hint; new connections refused after CloseAll starts.
func TestGracefulShutdownGoingAway(t *testing.T) {
	env := newTestEnv(t)
	env.gw.shutdownJitter = 50 * time.Millisecond
	v := dial(t, env.server)
	v.connect(env.visitorTicket(t))
	if env.gw.ConnectionCount() != 1 {
		t.Fatalf("connections = %d", env.gw.ConnectionCount())
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	env.gw.CloseAll(ctx)
	select {
	case code := <-v.closeCode:
		if code != 1001 {
			t.Fatalf("close code = %d, want 1001 going away", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no close frame received")
	}
	select {
	case reason := <-v.closeReason:
		if !strings.Contains(reason, "reconnect_after_ms=") {
			t.Errorf("close reason = %q, want reconnect hint", reason)
		}
	case <-time.After(time.Second):
		t.Fatal("no close reason")
	}
	resp, err := http.Get(env.server.URL + "/api/socket.io/?EIO=4&transport=websocket")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("post-shutdown connect = %d, want 503", resp.StatusCode)
	}
}

// A second CONNECT never re-auths; a socket that never CONNECTs is
// dropped at the auth timeout.
func TestDoubleConnectAndAuthTimeout(t *testing.T) {
	env := newTestEnv(t)
	v := dial(t, env.server)
	v.connect(env.visitorTicket(t))
	drain(v)
	// Second CONNECT with an admin ticket must be ignored: still a
	// visitor (join stays forbidden).
	v.send(`40/inbox,{"ticket":"` + env.adminTicketFor(t, "u9", "view_inbox") + `"}`)
	if ack := v.emit(1, "conversation:join", map[string]any{"conversationId": env.convID}); ack["ok"] != false {
		t.Fatalf("after double CONNECT join = %v, want forbidden (still visitor)", ack)
	}

	env2 := newTestEnv(t)
	env2.gw.authTimeout = 200 * time.Millisecond
	_ = dial(t, env2.server)
	// No CONNECT: server drops the socket at the auth timeout.
	deadline := time.Now().Add(2 * time.Second)
	for env2.gw.ConnectionCount() != 0 {
		if time.Now().After(deadline) {
			t.Fatal("unauthenticated socket stayed open")
		}
		time.Sleep(25 * time.Millisecond)
	}
}
