// Package events defines the versioned realtime event contract for
// Unified Inbox, mirroring apps/backend/src/inbox/inbox-events.service.ts.
//
// Wire contract (unchanged for clients):
//   - Namespace: /inbox, Socket.IO path /api/socket.io
//   - Rooms: tenant:{tenantId}:admin and tenant:{tenantId}:conversation:{id}
//   - Event names: inbox.message, inbox.updated, inbox.typing,
//     inbox.presence, inbox.viewer, inbox.viewer-request, inbox.read
//   - Payload: {id, type, tenantId, conversationId?, channel?, message?,
//     actor?, typing?, presence?, readThrough?, at} — the shape the admin
//     client (apps/admin/src/features/inbox/api.ts) already parses.
//     No field is removed or renamed; clients ignore unknown fields.
//
// Versioning: the Node event itself carries no version field, so Go
// does NOT add one to the Socket.IO payload (that would change the
// client-visible contract). Versioning lives on the durable boundary
// instead: every event is also published as Envelope{version: 1,
// event: ...} on Redis channel "inbox.events.v1", which is the
// consumer contract for the future AI service (V2 boundary) and the
// Node backend. Bumping the envelope version is a deliberate,
// documented migration — never a silent payload change.
package events

import (
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/google/uuid"
)

// Namespace is the Socket.IO namespace (INBOX_NAMESPACE).
const Namespace = "/inbox"

// Event types (InboxRealtimeType).
const (
	TypeUpdated        = "inbox.updated"
	TypeMessage        = "inbox.message"
	TypeTyping         = "inbox.typing"
	TypePresence       = "inbox.presence"
	TypeViewer         = "inbox.viewer"
	TypeViewerRequest  = "inbox.viewer-request"
	TypeViewerEvicted  = "inbox.viewer-evicted"
	TypeRead           = "inbox.read"
	TypeReaction       = "inbox.reaction"
	TypeMessageUpdated = "inbox.message-updated"
)

// Reaction is the wire reaction (Node InboxRealtimeReaction).
type Reaction struct {
	Emoji       string  `json:"emoji" msgpack:"emoji"`
	ActorType   string  `json:"actorType" msgpack:"actorType"`
	ActorKey    string  `json:"actorKey" msgpack:"actorKey"`
	ActorUserID *string `json:"actorUserId,omitempty" msgpack:"actorUserId"`
	Removed     bool    `json:"removed,omitempty" msgpack:"removed,omitempty"`
}

func reactionsFrom(in []domain.Reaction) []Reaction {
	if len(in) == 0 {
		return nil
	}
	out := make([]Reaction, len(in))
	for i, r := range in {
		out[i] = Reaction{Emoji: r.Emoji, ActorType: r.ActorType, ActorKey: r.ActorKey, ActorUserID: r.ActorUserID}
	}
	return out
}

// EnvelopeVersion is the current version of the durable event envelope.
const EnvelopeVersion = 1

// Envelope is the versioned durable form published on Redis channel
// "inbox.events.v1" (and recorded by the memory publisher in tests).
type Envelope struct {
	Version int   `json:"version" msgpack:"version"`
	Event   Event `json:"event" msgpack:"event"`
}

// EnvelopeChannel is the Redis channel for versioned durable events.
const EnvelopeChannel = "inbox.events.v1"

// AdminRoom mirrors inboxAdminRoom().
func AdminRoom(tenantID string) string { return "tenant:" + tenantID + ":admin" }

// ConversationRoom mirrors inboxConversationRoom().
func ConversationRoom(tenantID, conversationID string) string {
	return "tenant:" + tenantID + ":conversation:" + conversationID
}

// RealtimeMessage is the client-facing message shape produced by
// Node's realtimeMessage(). Only the allow-listed fields are emitted.
// updatedAt is the one field Node omits entirely when unset (the
// rest are present as null), hence omitempty on both tags — pinned
// by the Node emitter fixture in testdata/emitter/.
type RealtimeMessage struct {
	ID             string `json:"id" msgpack:"id"`
	ConversationID string `json:"conversationId" msgpack:"conversationId"`
	Direction      string `json:"direction" msgpack:"direction"`
	Body           string `json:"body" msgpack:"body"`
	Status         string `json:"status" msgpack:"status"`
	// LastError is the UI-visible failure reason for FAILED sends
	// (Step 4: window/provider reasons staff can act on). Additive
	// over Node's realtimeMessage allow-list, which drops lastError
	// today — absent when nil on BOTH encodings (msgpack omitempty,
	// like updatedAt) so the Node emitter fixture stays exact, and
	// clients that ignore unknown fields are unaffected.
	LastError        *string            `json:"lastError,omitempty" msgpack:"lastError,omitempty"`
	MediaStatus      string             `json:"mediaStatus,omitempty" msgpack:"mediaStatus"`
	MediaExpiredAt   *string            `json:"mediaExpiredAt,omitempty" msgpack:"mediaExpiredAt"`
	SenderUserID     *string            `json:"senderUserId,omitempty" msgpack:"senderUserId"`
	SenderName       *string            `json:"senderName,omitempty" msgpack:"senderName"`
	SenderRole       *string            `json:"senderRole,omitempty" msgpack:"senderRole"`
	ClientMessageID  *string            `json:"clientMessageId,omitempty" msgpack:"clientMessageId"`
	ReplyToMessageID *string            `json:"replyToMessageId,omitempty" msgpack:"replyToMessageId"`
	Quoted           *Quoted            `json:"quoted" msgpack:"quoted"`
	Attachment       *domain.Attachment `json:"attachment" msgpack:"attachment"`
	Catalog          any                `json:"catalog" msgpack:"catalog"`
	CatalogOrder     any                `json:"catalogOrder,omitempty" msgpack:"catalogOrder"`
	EditedAt         *string            `json:"editedAt,omitempty" msgpack:"editedAt,omitempty"`
	DeletedAt        *string            `json:"deletedAt,omitempty" msgpack:"deletedAt,omitempty"`
	Reactions        []Reaction         `json:"reactions,omitempty" msgpack:"reactions,omitempty"`
	QuickReplies     []string           `json:"quickReplies,omitempty" msgpack:"quickReplies,omitempty"`
	CreatedAt        string             `json:"createdAt" msgpack:"createdAt"`
	UpdatedAt        *string            `json:"updatedAt,omitempty" msgpack:"updatedAt,omitempty"`
}

// Quoted is the denormalised reply snapshot.
type Quoted struct {
	MessageID   string `json:"messageId" msgpack:"messageId"`
	Body        string `json:"body" msgpack:"body"`
	Direction   string `json:"direction" msgpack:"direction"`
	SenderLabel string `json:"senderLabel" msgpack:"senderLabel"`
}

// RealtimeMessageFrom maps a stored message to the wire shape,
// mirroring Node's realtimeMessage() exactly: mediaStatus defaults to
// ACTIVE, clientMessageId comes from metadata only, a quote is present
// only when replyTo + quoted body exist, updatedAt is omitted when unset.
func RealtimeMessageFrom(m *domain.Message) *RealtimeMessage {
	mediaStatus := m.MediaStatus
	if mediaStatus == "" {
		mediaStatus = "ACTIVE"
	}
	var mediaExpiredAt *string
	if m.MediaExpiredAt != nil {
		s := m.MediaExpiredAt.UTC().Format(time.RFC3339Nano)
		mediaExpiredAt = &s
	}
	var quoted *Quoted
	if m.ReplyToMessageID != nil && m.QuotedBody != nil {
		qd := ""
		if m.QuotedDirection != nil {
			qd = *m.QuotedDirection
		}
		ql := ""
		if m.QuotedSenderLabel != nil {
			ql = *m.QuotedSenderLabel
		}
		quoted = &Quoted{MessageID: *m.ReplyToMessageID, Body: *m.QuotedBody, Direction: qd, SenderLabel: ql}
	}
	var updatedAt *string
	if m.UpdatedAt != nil {
		s := m.UpdatedAt.UTC().Format(time.RFC3339Nano)
		updatedAt = &s
	}
	var editedAt, deletedAt *string
	if m.EditedAt != nil {
		s := m.EditedAt.UTC().Format(time.RFC3339Nano)
		editedAt = &s
	}
	if m.DeletedAt != nil {
		s := m.DeletedAt.UTC().Format(time.RFC3339Nano)
		deletedAt = &s
	}
	// Deleted tombstone (Node realtimeMessage): body blank, no
	// quote/attachment/catalog — the row only anchors the thread.
	body, attachment, catalog, catalogOrder := m.Body, m.Attachment, m.Catalog, m.CatalogOrder
	if m.DeletedAt != nil {
		body, quoted, attachment, catalog, catalogOrder = "", nil, nil, nil, nil
	}
	return &RealtimeMessage{
		ID:               m.ID,
		ConversationID:   m.ConversationID,
		Direction:        m.Direction,
		Body:             body,
		Status:           m.Status,
		LastError:        m.LastError,
		MediaStatus:      mediaStatus,
		MediaExpiredAt:   mediaExpiredAt,
		SenderUserID:     m.SenderUserID,
		SenderName:       m.SenderName,
		SenderRole:       m.SenderRole,
		ClientMessageID:  m.ClientMessageID,
		ReplyToMessageID: m.ReplyToMessageID,
		Quoted:           quoted,
		Attachment:       attachment,
		Catalog:          catalog,
		CatalogOrder:     catalogOrder,
		EditedAt:         editedAt,
		DeletedAt:        deletedAt,
		Reactions:        reactionsFrom(m.Reactions),
		QuickReplies:     m.QuickReplies,
		CreatedAt:        m.CreatedAt.UTC().Format(time.RFC3339Nano),
		UpdatedAt:        updatedAt,
	}
}

// Presence counts for inbox.presence.
type Presence struct {
	Admins   int `json:"admins" msgpack:"admins"`
	Visitors int `json:"visitors" msgpack:"visitors"`
}

// Viewer is a staff member holding a conversation's presence lock.
type Viewer struct {
	UserID string `json:"userId" msgpack:"userId"`
	Name   string `json:"name" msgpack:"name"`
	Since  string `json:"since" msgpack:"since"`
}

// ActorRef is a {userId, name} pair used by viewer-request (from)
// payloads.
type ActorRef struct {
	UserID string `json:"userId" msgpack:"userId"`
	Name   string `json:"name" msgpack:"name"`
}

// Event is the Socket.IO payload (InboxEvent). Optional fields are
// omitted when empty, matching Node's JSON output.
type Event struct {
	ID             string           `json:"id" msgpack:"id"`
	Type           string           `json:"type" msgpack:"type"`
	TenantID       string           `json:"tenantId" msgpack:"tenantId"`
	ConversationID string           `json:"conversationId,omitempty" msgpack:"conversationId"`
	Channel        string           `json:"channel,omitempty" msgpack:"channel"`
	Message        *RealtimeMessage `json:"message,omitempty" msgpack:"message"`
	Actor          string           `json:"actor,omitempty" msgpack:"actor"`
	Typing         *bool            `json:"typing,omitempty" msgpack:"typing"`
	Presence       *Presence        `json:"presence,omitempty" msgpack:"presence"`
	ReadThrough    string           `json:"readThrough,omitempty" msgpack:"readThrough"`
	// Internal-note events stay in the admin room (Node roomsFor).
	Internal  bool       `json:"internal,omitempty" msgpack:"internal"`
	MessageID string     `json:"messageId,omitempty" msgpack:"messageId"`
	Reaction  *Reaction  `json:"reaction,omitempty" msgpack:"reaction"`
	Reactions []Reaction `json:"reactions,omitempty" msgpack:"reactions,omitempty"`
	// Viewer is explicit null on inbox.viewer when the lock is
	// released/pruned (Node broadcastViewer(..., null)) — the wire
	// renderers (realtime eventPayload, publish eventToMap) always
	// emit the key for TypeViewer so admin clients clear the badge.
	Viewer *Viewer   `json:"viewer,omitempty" msgpack:"viewer"`
	From   *ActorRef `json:"from,omitempty" msgpack:"from"`
	// By is the staff member who force-took the lock
	// (inbox.viewer-evicted, Node gateway emit to the room).
	By *ActorRef `json:"by,omitempty" msgpack:"by"`
	At string    `json:"at" msgpack:"at"`
}

// NewEvent fills id/at defaults like Node's publish().
func NewEvent(e Event) Event {
	if e.ID == "" {
		e.ID = uuid.NewString()
	}
	if e.At == "" {
		e.At = time.Now().UTC().Format(time.RFC3339Nano)
	}
	return e
}

// RoomsFor mirrors InboxEventsService.roomsFor() — the rule that keeps
// internal notes out of visitor rooms. INTERNAL_NOTE messages (and
// messages without a conversation) go to the admin room ONLY; every
// other message goes to its conversation room; typing/presence/read go
// to the conversation room; everything else goes to the admin room.
func RoomsFor(ev Event) []string {
	if ev.TenantID == "" {
		return nil
	}
	switch ev.Type {
	case TypeMessage:
		if ev.ConversationID == "" || (ev.Message != nil && ev.Message.Direction == domain.DirectionInternalNote) {
			return []string{AdminRoom(ev.TenantID)}
		}
		return []string{ConversationRoom(ev.TenantID, ev.ConversationID)}
	case TypeTyping, TypePresence, TypeRead, TypeViewerRequest, TypeViewerEvicted, TypeReaction, TypeMessageUpdated:
		if ev.Internal {
			return []string{AdminRoom(ev.TenantID)}
		}
		if ev.ConversationID != "" {
			return []string{ConversationRoom(ev.TenantID, ev.ConversationID)}
		}
		return []string{AdminRoom(ev.TenantID)}
	default:
		return []string{AdminRoom(ev.TenantID)}
	}
}

// PublishMessage builds the two events Node's publishMessage emits for
// one stored message: inbox.message to its rooms, plus inbox.updated
// to the admin room.
func PublishMessage(tenantID, channel string, m *domain.Message) []Event {
	msg := NewEvent(Event{
		Type:           TypeMessage,
		TenantID:       tenantID,
		ConversationID: m.ConversationID,
		Channel:        channel,
		Message:        RealtimeMessageFrom(m),
	})
	updated := NewEvent(Event{
		Type:           TypeUpdated,
		TenantID:       tenantID,
		ConversationID: m.ConversationID,
		Channel:        channel,
	})
	return []Event{msg, updated}
}
