package ingest

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/platform"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
)

const tenant = "tenant-1"

// fakeBindings resolves fixed bindings for tests.
type fakeBindings struct {
	m map[string]platform.Binding // channel|account -> binding
}

func (f *fakeBindings) ResolveBinding(_ context.Context, channel, account string) (*platform.Binding, error) {
	b, ok := f.m[channel+"|"+account]
	if !ok {
		return nil, nil
	}
	return &b, nil
}

func strPtr(s string) *string { return &s }

// fakeApps returns fixed channel secrets for tests.
type fakeApps struct {
	apps platform.ChannelApps
	err  error
}

func (f *fakeApps) GetApps(_ context.Context) (platform.ChannelApps, error) { return f.apps, f.err }

func testApps() platform.ChannelApps {
	return platform.ChannelApps{
		Stored: true,
		Meta: platform.MetaApp{
			Enabled: true, AppID: strPtr("app-1"), AppSecret: strPtr("meta-secret"),
			ConfigID: strPtr("cfg-1"), VerifyToken: strPtr("verify-me"), GraphVersion: strPtr("v23.0"),
		},
		TikTok: platform.TikTokApp{Enabled: true, ClientID: strPtr("tt-1"), ClientSecret: strPtr("tiktok-secret")},
	}
}

func testService() (*Service, *store.MemoryStore, *publish.MemoryPublisher) {
	st := store.NewMemoryStore()
	pub := publish.NewMemoryPublisher()
	bindings := &fakeBindings{m: map[string]platform.Binding{
		"MESSENGER|page-1": {TenantID: tenant, ConnectionID: "conn-msg"},
		"INSTAGRAM|ig-1":   {TenantID: tenant, ConnectionID: "conn-ig"},
		"WHATSAPP|pn-1":    {TenantID: tenant, ConnectionID: "conn-wa"},
		"TIKTOK|biz-1":     {TenantID: tenant, ConnectionID: "conn-tt"},
	}}
	svc := NewService(st, pub, bindings, &fakeApps{apps: testApps()})
	return svc, st, pub
}

func hmacHex(secret string, raw []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(raw)
	return hex.EncodeToString(mac.Sum(nil))
}

func TestVerifyMetaSignature(t *testing.T) {
	raw := []byte(`{"object":"page"}`)
	sig := "sha256=" + hmacHex("meta-secret", raw)
	if !VerifyMetaSignature(raw, "meta-secret", sig) {
		t.Error("valid signature rejected")
	}
	if VerifyMetaSignature(raw, "meta-secret", "sha256=deadbeef") {
		t.Error("bad signature accepted")
	}
	if VerifyMetaSignature(raw, "meta-secret", hmacHex("meta-secret", raw)) {
		t.Error("signature without sha256= prefix accepted")
	}
	if VerifyMetaSignature([]byte(`{"object":"page","x":1}`), "meta-secret", sig) {
		t.Error("signature over different body accepted")
	}
}

func TestVerifyTikTokSignature(t *testing.T) {
	raw := []byte(`{"event":"im_receive_msg"}`)
	now := time.Unix(1780000000, 0)
	ts := "1780000000"
	mac := hmac.New(sha256.New, []byte("tiktok-secret"))
	mac.Write([]byte(ts + "."))
	mac.Write(raw)
	sig := "t=" + ts + ",s=" + hex.EncodeToString(mac.Sum(nil))
	if !VerifyTikTokSignature(raw, "tiktok-secret", sig, now) {
		t.Error("valid TikTok signature rejected")
	}
	if VerifyTikTokSignature(raw, "tiktok-secret", sig, now.Add(301*time.Second)) {
		t.Error("stale TikTok signature accepted")
	}
	if VerifyTikTokSignature(raw, "wrong", sig, now) {
		t.Error("wrong-secret TikTok signature accepted")
	}
}

func TestVerifyHubChallenge(t *testing.T) {
	q := map[string]string{"hub.mode": "subscribe", "hub.verify_token": "verify-me", "hub.challenge": "ch-1"}
	ch, ok := VerifyHubChallenge(q, "verify-me")
	if !ok || ch != "ch-1" {
		t.Errorf("valid handshake failed: %q %v", ch, ok)
	}
	q["hub.verify_token"] = "wrong"
	if _, ok := VerifyHubChallenge(q, "verify-me"); ok {
		t.Error("wrong verify token accepted")
	}
	if _, ok := VerifyHubChallenge(q, ""); ok {
		t.Error("empty verify token accepted")
	}
}

func TestParseMetaPayload(t *testing.T) {
	body := []byte(`{"object":"page","entry":[{"id":"page-1","messaging":[
		{"sender":{"id":"user-1"},"message":{"mid":"mid-1","text":"hello"}},
		{"sender":{"id":"user-1"},"message":{"mid":"mid-2","is_echo":true,"text":"echo"}},
		{"sender":{"id":"user-1"},"delivery":{"mids":["mid-0"]}}
	]}]}`)
	evs, err := ParseMetaPayload(body)
	if err != nil {
		t.Fatal(err)
	}
	if len(evs) != 3 {
		t.Fatalf("got %d events, want 3", len(evs))
	}
	if evs[0].MID != "mid-1" || evs[0].Text != "hello" || evs[0].IsEcho {
		t.Errorf("first event = %+v", evs[0])
	}
	if !evs[1].IsEcho {
		t.Error("echo not flagged")
	}
	if len(evs[2].DeliveryMIDs) != 1 || evs[2].DeliveryMIDs[0] != "mid-0" {
		t.Errorf("delivery mids = %v", evs[2].DeliveryMIDs)
	}
	ig, err := ParseMetaPayload([]byte(`{"object":"instagram","entry":[{"id":"ig-1","messaging":[]}]}`))
	if err != nil {
		t.Fatal(err)
	}
	_ = ig
	body2 := []byte(`{"object":"instagram","entry":[{"id":"ig-1","messaging":[{"sender":{"id":"u"},"message":{"mid":"m","text":"hi"}}]}]}`)
	evs2, _ := ParseMetaPayload(body2)
	if evs2[0].Channel != domain.ChannelInstagram {
		t.Errorf("channel = %q, want INSTAGRAM", evs2[0].Channel)
	}
}

func TestParseWhatsAppPayload(t *testing.T) {
	body := []byte(`{"object":"whatsapp_business_account","entry":[{"changes":[{"value":{
		"metadata":{"phone_number_id":"pn-1"},
		"contacts":[{"profile":{"name":"Ana"}}],
		"messages":[{"from":"8801711111111","id":"wamid-1","type":"text","text":{"body":"hi"}}],
		"statuses":[{"id":"wamid-0","status":"delivered"}]
	}}]}]}`)
	changes, err := ParseWhatsAppPayload(body)
	if err != nil {
		t.Fatal(err)
	}
	if len(changes) != 1 || changes[0].PhoneNumberID != "pn-1" {
		t.Fatalf("changes = %+v", changes)
	}
	if len(changes[0].Messages) != 1 || changes[0].Messages[0].ProfileName != "Ana" {
		t.Fatalf("messages = %+v", changes[0].Messages)
	}
	if len(changes[0].Statuses) != 1 || changes[0].Statuses[0].Status != "delivered" {
		t.Fatalf("statuses = %+v", changes[0].Statuses)
	}
	for in, want := range map[string]string{"sent": "SENT", "delivered": "DELIVERED", "read": "READ", "failed": "FAILED", "unknown": ""} {
		if got := MapWhatsAppStatus(in); got != want {
			t.Errorf("MapWhatsAppStatus(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestParseTikTokPayload(t *testing.T) {
	msg, ok, err := ParseTikTokPayload([]byte(`{"event":"im_receive_msg","data":{
		"business_id":"biz-1","conversation_id":"conv-9","message_id":"tt-1",
		"text":{"body":"hello"}}}`))
	if err != nil || !ok {
		t.Fatalf("parse = %+v %v %v", msg, ok, err)
	}
	if msg.BusinessID != "biz-1" || msg.MessageID != "tt-1" || msg.Body != "hello" {
		t.Errorf("message = %+v", msg)
	}
	_, ok, _ = ParseTikTokPayload([]byte(`{"event":"other_event","data":{}}`))
	if ok {
		t.Error("non-im event parsed as message")
	}
}

func TestIngestInboundEndToEnd(t *testing.T) {
	svc, _, pub := testService()
	ctx := context.Background()

	ok, err := svc.IngestInbound(ctx, IngestInboundInput{
		Channel: "MESSENGER", ConnectionID: "conn-msg", TenantID: tenant,
		ExternalThreadID: "user-1", ExternalMessageID: "mid-1",
		Body: "hello", ProviderEventID: "MESSENGER:mid-1",
	})
	if err != nil || !ok {
		t.Fatalf("ingest = %v %v, want true nil", ok, err)
	}
	// Replay of the same provider event is a duplicate.
	ok, err = svc.IngestInbound(ctx, IngestInboundInput{
		Channel: "MESSENGER", ConnectionID: "conn-msg", TenantID: tenant,
		ExternalThreadID: "user-1", ExternalMessageID: "mid-1",
		Body: "hello", ProviderEventID: "MESSENGER:mid-1",
	})
	if err != nil || ok {
		t.Fatalf("replay = %v %v, want false nil", ok, err)
	}
	// Same message id under a new provider event id is still a
	// duplicate (unique externalMessageId).
	ok, _ = svc.IngestInbound(ctx, IngestInboundInput{
		Channel: "MESSENGER", ConnectionID: "conn-msg", TenantID: tenant,
		ExternalThreadID: "user-1", ExternalMessageID: "mid-1",
		Body: "hello", ProviderEventID: "MESSENGER:mid-1-retry",
	})
	if ok {
		t.Error("duplicate externalMessageId ingested")
	}

	// Exactly one inbox.message published with the versioned envelope,
	// routed to the conversation room.
	evs, envs, deliveries := pub.Snapshot()
	var messageEvents []events.Event
	for _, e := range evs {
		if e.Type == events.TypeMessage {
			messageEvents = append(messageEvents, e)
		}
	}
	if len(messageEvents) != 1 {
		t.Fatalf("inbox.message events = %d, want 1", len(messageEvents))
	}
	me := messageEvents[0]
	if me.Message == nil || me.Message.Body != "hello" || me.Message.Direction != "INBOUND" {
		t.Errorf("message event = %+v", me)
	}
	if me.Message.SenderName == nil || *me.Message.SenderName != "Customer" {
		t.Errorf("senderName = %v, want Customer", me.Message.SenderName)
	}
	if len(envs) == 0 || envs[0].Version != 1 {
		t.Fatalf("envelopes = %v, want version 1", envs)
	}
	wantRoom := events.ConversationRoom(tenant, me.ConversationID)
	found := false
	for _, d := range deliveries {
		if d.EventID == me.ID && d.Room == wantRoom {
			found = true
		}
		if d.Room == events.AdminRoom(tenant) && d.EventID == me.ID {
			t.Error("inbound message also delivered to admin room (expected: conversation room only for inbox.message)")
		}
	}
	if !found {
		t.Errorf("no delivery to %s in %v", wantRoom, deliveries)
	}
}

func TestIngestStatusMonotonic(t *testing.T) {
	svc, st, pub := testService()
	ctx := context.Background()
	_, _ = svc.IngestInbound(ctx, IngestInboundInput{
		Channel: "WHATSAPP", ConnectionID: "conn-wa", TenantID: tenant,
		ExternalThreadID: "8801", ExternalMessageID: "wamid-9",
		Body: "hi", ProviderEventID: "WHATSAPP:wamid-9",
	})
	// Outbound statuses apply to the stored message; use a stored
	// outbound message for the rank check.
	outConv := st.SeedConversation(tenant, "conn-wa", "WHATSAPP", "8801", nil)
	msg, _, _ := st.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: outConv.ID, Direction: "OUTBOUND",
		Body: "reply", ExternalMessageID: strPtr("wamid-out"), Status: "SENT",
	})
	_ = msg
	pub.Reset()
	if err := svc.IngestStatus(ctx, tenant, "wamid-out", "DELIVERED", nil); err != nil {
		t.Fatal(err)
	}
	evs, _, _ := pub.Snapshot()
	if len(evs) == 0 {
		t.Fatal("status update published nothing")
	}
	// Stale SENT after DELIVERED publishes nothing.
	pub.Reset()
	if err := svc.IngestStatus(ctx, tenant, "wamid-out", "SENT", nil); err != nil {
		t.Fatal(err)
	}
	evs, _, _ = pub.Snapshot()
	if len(evs) != 0 {
		t.Errorf("stale status published %d events, want 0", len(evs))
	}
	// Unknown message id is a silent no-op.
	if err := svc.IngestStatus(ctx, tenant, "wamid-nope", "READ", nil); err != nil {
		t.Errorf("unknown status id errored: %v", err)
	}
}

func TestSendIdempotentAndRules(t *testing.T) {
	svc, st, pub := testService()
	ctx := context.Background()

	// Seed a WEBSITE conversation for the visitor path.
	conv := st.SeedConversation(tenant, "conn-web", "WEBSITE", "visitor-1", nil)

	// Visitor send, then the same clientMessageId returns the same row.
	m1, err := svc.Send(ctx, SendInput{
		TenantID: tenant, ConversationID: conv.ID, Actor: "visitor",
		Body: "hello", ClientMessageID: "client-abc12345",
	})
	if err != nil {
		t.Fatal(err)
	}
	if m1.Status != "RECEIVED" || m1.Direction != "INBOUND" {
		t.Errorf("visitor message = %+v", m1)
	}
	m2, err := svc.Send(ctx, SendInput{
		TenantID: tenant, ConversationID: conv.ID, Actor: "visitor",
		Body: "hello again", ClientMessageID: "client-abc12345",
	})
	if err != nil || m2.ID != m1.ID {
		t.Fatalf("idempotent resend = %v %v, want same id %s", m2, err, m1.ID)
	}
	if m2.Body != "hello" {
		t.Error("idempotent resend returned the new body instead of the original")
	}

	// Admin without create_inbox may not send.
	if _, err := svc.Send(ctx, SendInput{
		TenantID: tenant, ConversationID: conv.ID, Actor: "admin", UserID: "u1",
		Permissions: []string{"view_inbox"}, Body: "staff hi",
	}); err == nil {
		t.Error("admin without create_inbox sent a message")
	}
	// Admin with permission sends OUTBOUND; a note is INTERNAL_NOTE.
	staff, err := svc.Send(ctx, SendInput{
		TenantID: tenant, ConversationID: conv.ID, Actor: "admin", UserID: "u1",
		Permissions: []string{"create_inbox"}, Body: "staff reply",
	})
	if err != nil {
		t.Fatal(err)
	}
	if staff.Direction != "OUTBOUND" {
		t.Errorf("staff direction = %q", staff.Direction)
	}
	note, err := svc.Send(ctx, SendInput{
		TenantID: tenant, ConversationID: conv.ID, Actor: "admin", UserID: "u1",
		Permissions: []string{"create_inbox"}, Body: "secret note", Kind: "note",
	})
	if err != nil {
		t.Fatal(err)
	}
	if note.Direction != "INTERNAL_NOTE" || note.Status != "RECORDED" {
		t.Errorf("note = %+v", note)
	}
	// The note's inbox.message must NOT reach the visitor room.
	_, _, deliveries := pub.Snapshot()
	for _, d := range deliveries {
		if d.Room == events.ConversationRoom(tenant, conv.ID) {
			// Find which event this delivery belongs to.
			evs, _, _ := pub.Snapshot()
			for _, e := range evs {
				if e.ID == d.EventID && e.Message != nil && e.Message.Direction == "INTERNAL_NOTE" {
					t.Error("internal note delivered to visitor conversation room")
				}
			}
		}
	}
	// A public reply may never quote an internal note.
	if _, err := svc.Send(ctx, SendInput{
		TenantID: tenant, ConversationID: conv.ID, Actor: "admin", UserID: "u1",
		Permissions: []string{"create_inbox"}, Body: "quoting note",
		ReplyToMessageID: note.ID,
	}); err == nil || !strings.Contains(err.Error(), "Internal notes cannot be quoted") {
		t.Errorf("quoting a note succeeded or wrong error: %v", err)
	}
	// Quoting a normal message works and snapshots the quote.
	quoted, err := svc.Send(ctx, SendInput{
		TenantID: tenant, ConversationID: conv.ID, Actor: "admin", UserID: "u1",
		Permissions: []string{"create_inbox"}, Body: "quoting staff",
		ReplyToMessageID: staff.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if quoted.QuotedBody == nil || *quoted.QuotedBody != "staff reply" {
		t.Errorf("quote = %+v", quoted)
	}
	// Visitor may not send to a non-website conversation.
	msgConv := st.SeedConversation(tenant, "conn-msg", "MESSENGER", "user-9", nil)
	if _, err := svc.Send(ctx, SendInput{
		TenantID: tenant, ConversationID: msgConv.ID, Actor: "visitor", Body: "hi",
	}); err == nil {
		t.Error("visitor sent to a Messenger conversation")
	}
	// Cross-tenant conversation is not found.
	if _, err := svc.Send(ctx, SendInput{
		TenantID: "tenant-2", ConversationID: conv.ID, Actor: "visitor", Body: "hi",
	}); err == nil {
		t.Error("cross-tenant send succeeded")
	}
	// Invalid clientMessageId is rejected.
	if _, err := svc.Send(ctx, SendInput{
		TenantID: tenant, ConversationID: conv.ID, Actor: "visitor",
		Body: "hi", ClientMessageID: "bad id!",
	}); err == nil {
		t.Error("invalid clientMessageId accepted")
	}
}
