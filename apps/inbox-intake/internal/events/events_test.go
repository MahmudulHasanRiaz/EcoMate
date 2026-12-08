package events

import (
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
)

const tenant = "11111111-1111-4111-8111-111111111111"

func TestRoomsForNeverLeaksInternalNotes(t *testing.T) {
	note := NewEvent(Event{
		Type: TypeMessage, TenantID: tenant, ConversationID: "c1",
		Message: &RealtimeMessage{Direction: domain.DirectionInternalNote},
	})
	rooms := RoomsFor(note)
	if len(rooms) != 1 || rooms[0] != AdminRoom(tenant) {
		t.Fatalf("internal note rooms = %v, want admin room only", rooms)
	}
	for _, r := range rooms {
		if r == ConversationRoom(tenant, "c1") {
			t.Fatal("internal note routed to visitor conversation room")
		}
	}
}

func TestRoomsFor(t *testing.T) {
	cases := []struct {
		name string
		ev   Event
		want []string
	}{
		{"inbound goes to conversation room",
			Event{Type: TypeMessage, TenantID: tenant, ConversationID: "c1", Message: &RealtimeMessage{Direction: domain.DirectionInbound}},
			[]string{ConversationRoom(tenant, "c1")}},
		{"outbound goes to conversation room",
			Event{Type: TypeMessage, TenantID: tenant, ConversationID: "c1", Message: &RealtimeMessage{Direction: domain.DirectionOutbound}},
			[]string{ConversationRoom(tenant, "c1")}},
		{"typing goes to conversation room",
			Event{Type: TypeTyping, TenantID: tenant, ConversationID: "c1"},
			[]string{ConversationRoom(tenant, "c1")}},
		{"presence goes to conversation room",
			Event{Type: TypePresence, TenantID: tenant, ConversationID: "c1"},
			[]string{ConversationRoom(tenant, "c1")}},
		{"read goes to conversation room",
			Event{Type: TypeRead, TenantID: tenant, ConversationID: "c1"},
			[]string{ConversationRoom(tenant, "c1")}},
		{"viewer-request goes to conversation room",
			Event{Type: TypeViewerRequest, TenantID: tenant, ConversationID: "c1"},
			[]string{ConversationRoom(tenant, "c1")}},
		{"updated goes to admin room",
			Event{Type: TypeUpdated, TenantID: tenant, ConversationID: "c1"},
			[]string{AdminRoom(tenant)}},
		{"viewer goes to admin room",
			Event{Type: TypeViewer, TenantID: tenant, ConversationID: "c1"},
			[]string{AdminRoom(tenant)}},
		{"no tenant goes nowhere",
			Event{Type: TypeMessage, ConversationID: "c1"},
			nil},
	}
	for _, tc := range cases {
		got := RoomsFor(NewEvent(tc.ev))
		if len(got) != len(tc.want) {
			t.Fatalf("%s: rooms = %v, want %v", tc.name, got, tc.want)
		}
		for i := range got {
			if got[i] != tc.want[i] {
				t.Fatalf("%s: rooms = %v, want %v", tc.name, got, tc.want)
			}
		}
	}
}

func TestRealtimeMessageMapping(t *testing.T) {
	now := time.Date(2026, 12, 6, 0, 0, 0, 0, time.UTC)
	clientID := "client-123"
	m := &domain.Message{
		ID: "m1", TenantID: tenant, ConversationID: "c1",
		Direction: domain.DirectionInbound, Body: "hi", Status: domain.StatusReceived,
		ClientMessageID: &clientID, CreatedAt: now,
	}
	rm := RealtimeMessageFrom(m)
	if rm.ClientMessageID == nil || *rm.ClientMessageID != "client-123" {
		t.Errorf("clientMessageId = %v, want client-123", rm.ClientMessageID)
	}
	if rm.MediaStatus != "ACTIVE" {
		t.Errorf("mediaStatus = %q, want ACTIVE default", rm.MediaStatus)
	}
	if rm.Quoted != nil {
		t.Errorf("quoted = %v, want nil without replyTo", rm.Quoted)
	}
	if rm.Attachment != nil || rm.Catalog != nil {
		t.Errorf("attachment/catalog should be nil, got %v / %v", rm.Attachment, rm.Catalog)
	}
	if rm.CreatedAt != "2026-12-06T00:00:00Z" {
		t.Errorf("createdAt = %q", rm.CreatedAt)
	}

	// Quoted message: replyTo + snapshot present.
	replyTo := "m0"
	qb, qd, ql := "original", domain.DirectionOutbound, "Staff"
	m2 := &domain.Message{
		ID: "m2", TenantID: tenant, ConversationID: "c1",
		Direction: domain.DirectionOutbound, Body: "reply", Status: domain.StatusSent,
		ReplyToMessageID: &replyTo, QuotedBody: &qb, QuotedDirection: &qd,
		QuotedSenderLabel: &ql, CreatedAt: now,
	}
	rm2 := RealtimeMessageFrom(m2)
	if rm2.Quoted == nil || rm2.Quoted.MessageID != "m0" || rm2.Quoted.Body != "original" {
		t.Fatalf("quoted = %+v, want m0/original", rm2.Quoted)
	}
}

func TestPublishMessageEmitsTwoEvents(t *testing.T) {
	now := time.Now().UTC()
	m := &domain.Message{
		ID: "m1", TenantID: tenant, ConversationID: "c1",
		Direction: domain.DirectionInbound, Body: "hi", Status: domain.StatusReceived,
		CreatedAt: now,
	}
	evs := PublishMessage(tenant, domain.ChannelMessenger, m)
	if len(evs) != 2 {
		t.Fatalf("got %d events, want 2", len(evs))
	}
	if evs[0].Type != TypeMessage || evs[0].Message == nil || evs[0].Message.Body != "hi" {
		t.Errorf("first event = %+v", evs[0])
	}
	if evs[1].Type != TypeUpdated || evs[1].TenantID != tenant {
		t.Errorf("second event = %+v", evs[1])
	}
	if evs[0].ID == evs[1].ID {
		t.Error("events share an id")
	}
	// The durable envelope carries version 1.
	env := Envelope{Version: EnvelopeVersion, Event: evs[0]}
	if env.Version != 1 || env.Event.Type != TypeMessage {
		t.Errorf("envelope = %+v", env)
	}
}
