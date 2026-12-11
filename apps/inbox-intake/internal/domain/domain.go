// Package domain holds the Unified Inbox types shared by the intake
// service. They mirror the Node backend's Prisma models
// (apps/backend/prisma/schema.prisma: InboxConversation, InboxMessage,
// InboxWebhookEvent) and the wire contract in
// apps/backend/src/inbox/inbox-events.service.ts (realtimeMessage,
// roomsFor). Field names and JSON tags match the Node payloads exactly
// so clients see no behaviour change when intake moves to Go.
package domain

import (
	"errors"
	"regexp"
	"strings"
	"time"
)

// Channels — exactly these five, no email (Node dto/inbox.dto.ts).
const (
	ChannelMessenger = "MESSENGER"
	ChannelInstagram = "INSTAGRAM"
	ChannelWhatsApp  = "WHATSAPP"
	ChannelTikTok    = "TIKTOK"
	ChannelWebsite   = "WEBSITE"
)

// Directions — InboxMessage.direction.
const (
	DirectionInbound      = "INBOUND"
	DirectionOutbound     = "OUTBOUND"
	DirectionInternalNote = "INTERNAL_NOTE"
)

// Delivery statuses — InboxMessage.status.
const (
	StatusReceived  = "RECEIVED"
	StatusSent      = "SENT"
	StatusDelivered = "DELIVERED"
	StatusRead      = "READ"
	StatusQueued    = "QUEUED"
	StatusRecorded  = "RECORDED"
	StatusFailed    = "FAILED"
)

// StatusRank is the monotonic delivery order used by ingestStatus
// (Node inbox-channels.service.ts). A lower-rank update never
// overwrites a higher-rank one, except FAILED which always lands.
var StatusRank = map[string]int{
	StatusQueued: 0, StatusReceived: 0, StatusRecorded: 0,
	StatusSent: 1, StatusDelivered: 2, StatusRead: 3, StatusFailed: 4,
}

// Conversation mirrors InboxConversation (subset intake needs).
type Conversation struct {
	ID                 string
	TenantID           string
	ConnectionID       string
	Channel            string
	ExternalThreadID   string
	CustomerID         *string
	CustomerName       *string
	CustomerPhone      *string
	Status             string // OPEN | PENDING | RESOLVED
	AssignedToUserID   *string
	UnreadCount        int
	LastMessageAt      *time.Time
	LastMessagePreview *string
	FirstResponseAt    *time.Time
	ResolvedAt         *time.Time
	// Read watermarks (schema slice): customer side stamped by
	// channel ingest / visitor read, staff side by markRead.
	// Nil = never read / unknown; never fabricated.
	CustomerReadThroughAt *time.Time
	StaffReadThroughAt    *time.Time
	CreatedAt             time.Time
	UpdatedAt             time.Time
}

// ContactCard is the structured contact attachment payload
// (Node InboxAttachment.contact).
type ContactCard struct {
	Name         string  `json:"name" msgpack:"name"`
	Phone        string  `json:"phone" msgpack:"phone"`
	Email        *string `json:"email,omitempty" msgpack:"email"`
	Organization *string `json:"organization,omitempty" msgpack:"organization"`
}

// Attachment mirrors the metadata.attachment shape clients render.
// Attachment carries both json and msgpack tags: the same struct is
// rendered as JSON for HTTP clients and as MessagePack for the Redis
// emitter, and both must use the wire names (msgpack defaults to Go
// field names, which would break clients).
type Attachment struct {
	Kind string `json:"kind" msgpack:"kind"` // image|video|voice|file|sticker|location|contact
	// URL is empty for location/contact and for provider media that
	// only carries a providerMediaId (bytes need an authenticated
	// fetch — never fabricate a link).
	URL             string       `json:"url" msgpack:"url"`
	MimeType        *string      `json:"mimeType,omitempty" msgpack:"mimeType"`
	SizeBytes       *int64       `json:"sizeBytes,omitempty" msgpack:"sizeBytes"`
	DurationSeconds *int         `json:"durationSeconds,omitempty" msgpack:"durationSeconds"`
	Name            *string      `json:"name,omitempty" msgpack:"name"`
	MediaID         *string      `json:"mediaId,omitempty" msgpack:"mediaId"`
	Status          *string      `json:"status,omitempty" msgpack:"status"` // ok | expired | blocked
	Latitude        *float64     `json:"latitude,omitempty" msgpack:"latitude"`
	Longitude       *float64     `json:"longitude,omitempty" msgpack:"longitude"`
	Address         *string      `json:"address,omitempty" msgpack:"address"`
	Contact         *ContactCard `json:"contact,omitempty" msgpack:"contact"`
	// ProviderMediaID is the provider's media handle (WhatsApp media
	// id, TikTok media/sticker id). Distinct from MediaID (internal
	// Media row) so expiry stamping never treats it as ours.
	ProviderMediaID *string `json:"providerMediaId,omitempty" msgpack:"providerMediaId"`
	Caption         *string `json:"caption,omitempty" msgpack:"caption"`
}

// Reaction mirrors one InboxMessageReaction row. ActorKey is stable
// per actor: the staff userId for staff (Node reactToMessage), the
// customer's provider id for channel ingest (Node webhook slice),
// "customer:visitor" for website visitors. Unique per
// (tenant, message, actorKey): reacting again replaces the emoji,
// empty emoji removes the row.
type Reaction struct {
	Emoji       string  `json:"emoji" msgpack:"emoji"`
	ActorType   string  `json:"actorType" msgpack:"actorType"` // STAFF | CUSTOMER
	ActorKey    string  `json:"actorKey" msgpack:"actorKey"`
	ActorUserID *string `json:"actorUserId,omitempty" msgpack:"actorUserId"`
}

// Message mirrors InboxMessage (subset intake needs).
type Message struct {
	ID                string
	TenantID          string
	ConversationID    string
	Direction         string
	Body              string
	SenderUserID      *string
	SenderName        *string // resolved display name (not stored)
	SenderRole        *string // staff role, or "customer" for inbound
	ReplyToMessageID  *string
	QuotedBody        *string
	QuotedDirection   *string
	QuotedSenderLabel *string
	ExternalMessageID *string
	Status            string
	Attempts          int
	LastError         *string
	ClientMessageID   *string // metadata.clientMessageId
	Attachment        *Attachment
	Catalog           any        // metadata.catalog passthrough (JSON)
	CatalogOrder      any        // metadata.catalogOrder passthrough (JSON)
	Send              *SendStamp // metadata.send (sender bookkeeping, Step 4)
	MediaStatus       string     // ACTIVE | EXPIRED
	MediaExpiredAt    *time.Time
	EditedAt          *time.Time // provider/visitor/staff edit stamp
	DeletedAt         *time.Time // soft delete: body cleared, row kept as tombstone
	Reactions         []Reaction // InboxMessageReaction rows, oldest first
	QuickReplies      []string   // metadata.quickReplies (staff chips)
	// ExtraMetadata preserves provider metadata keys Node stores
	// (quickReplyPayload, postback, interactive, button, order,
	// providerTimestamp, quoteExternalMessageId, ...). Known keys
	// above win on pack; unknown keys round-trip untouched.
	ExtraMetadata map[string]any
	CreatedAt     time.Time
	UpdatedAt     *time.Time
}

// WebhookEvent mirrors InboxWebhookEvent: the provider-event ledger
// that makes webhook ingestion idempotent.
type WebhookEvent struct {
	TenantID string
	Provider string // channel
	EventID  string // providerEventId, e.g. "MESSENGER:<mid>"
	// ExternalMessageID is payload.externalMessageId — the only field
	// Node stores in the NOT NULL payload jsonb
	// ({externalMessageId: input.externalMessageId}).
	ExternalMessageID string
	ProcessedAt       time.Time
}

// ErrDuplicate is returned when a create collides with an existing
// unique key (externalMessageId / provider event id).
var ErrDuplicate = errors.New("duplicate")

// clientMessageIDPattern is Node's cleanClientMessageId rule
// (inbox-channels.service.ts): 8-100 chars, [A-Za-z0-9._:-].
var clientMessageIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{8,100}$`)

// CleanClientMessageID validates a client-supplied idempotency key.
// Empty input returns "" with no error (key is optional); an invalid
// non-empty value is an error, mirroring Node's BadRequestException.
func CleanClientMessageID(raw string) (string, error) {
	v := strings.TrimSpace(raw)
	if v == "" {
		return "", nil
	}
	if !clientMessageIDPattern.MatchString(v) {
		//nolint:staticcheck // ST1005: text mirrors Node's BadRequestException verbatim.
		return "", errors.New("Invalid clientMessageId")
	}
	return v, nil
}

// Preview truncates a message body the way Node does for
// lastMessagePreview (first 200 chars).
func Preview(body string) string {
	r := []rune(body)
	if len(r) > 200 {
		return string(r[:200])
	}
	return body
}

// RichPreview mirrors Node's richPreview (inbox-message-content.ts):
// trimmed body preview, else Photo/Voice/Catalog placeholder.
func RichPreview(body string, attachment *Attachment, catalog any) string {
	if trimmed := strings.TrimSpace(body); trimmed != "" {
		return Preview(trimmed)
	}
	if attachment != nil {
		switch attachment.Kind {
		case "image":
			return "Photo"
		case "video":
			return "Video"
		default:
			return "Voice message"
		}
	}
	if catalog != nil {
		if c, ok := catalog.(*Catalog); ok && c != nil {
			return "Catalog · " + itoa(len(c.Products)) + " products"
		}
		if c, ok := catalog.(Catalog); ok {
			return "Catalog · " + itoa(len(c.Products)) + " products"
		}
		if m, ok := catalog.(map[string]any); ok {
			if products, ok := m["products"].([]any); ok {
				return "Catalog · " + itoa(len(products)) + " products"
			}
		}
		return "Catalog"
	}
	return ""
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}
