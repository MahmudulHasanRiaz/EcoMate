// Package ingest normalises provider webhooks into inbox intake and
// implements the send path shared by the HTTP and realtime transports.
//
// It mirrors apps/backend/src/inbox/inbox-webhooks.controller.ts
// (signature checks, hub verification, Meta/WhatsApp/TikTok parsing)
// and the ingestInbound / ingestStatus / visitorSendByTicket /
// postMessage flows of inbox-channels.service.ts and inbox.service.ts.
//
// Security invariants (same as Node):
//   - Tenant resolves from the platform binding BEFORE any tenant
//     lookup; unknown account or bad signature = generic 401 / silent
//     drop, no oracle.
//   - Signatures are verified over the RAW body, never the re-encoded
//     JSON.
//   - Ingestion is idempotent on providerEventId (webhook ledger) and
//     on externalMessageId (unique index), atomically in one store
//     transaction; sends are idempotent on clientMessageId. A failed
//     ingest is never acked as received — it surfaces as an error so
//     the provider retries (no silent message loss).
//   - A public reply may never quote an INTERNAL_NOTE; internal notes
//     are never published to visitor rooms (enforced in events.RoomsFor
//     and in the store's publicOnly filter).
package ingest

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/platform"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/sendqueue"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/token"
)

// ---------------------------------------------------------------------------
// Signature verification (raw body, constant-time)
// ---------------------------------------------------------------------------

// VerifyMetaSignature checks X-Hub-Signature-256 ("sha256=<hex>").
// Mirrors InboxWebhooksController.assertMetaSignature.
func VerifyMetaSignature(rawBody []byte, appSecret, header string) bool {
	provided := strings.TrimPrefix(header, "sha256=")
	if provided == header {
		return false // missing sha256= prefix
	}
	return token.VerifyHMACSHA256Hex(rawBody, appSecret, provided)
}

// VerifyTikTokSignature checks the TikTok-Signature header
// ("t=<unix>,s=<hex>") where s = HMAC-SHA256(secret, "<t>.<raw>").
// Freshness window is 300s, mirroring Node.
func VerifyTikTokSignature(rawBody []byte, clientSecret, header string, now time.Time) bool {
	parts := map[string]string{}
	for _, p := range strings.Split(header, ",") {
		kv := strings.SplitN(strings.TrimSpace(p), "=", 2)
		if len(kv) == 2 {
			parts[kv[0]] = strings.TrimSpace(kv[1])
		}
	}
	t, s := parts["t"], parts["s"]
	if t == "" || s == "" || clientSecret == "" {
		return false
	}
	secs, err := strconv.ParseInt(t, 10, 64)
	if err != nil || abs64(now.Unix()-secs) >= 300 {
		return false
	}
	mac := hmac.New(sha256.New, []byte(clientSecret))
	mac.Write([]byte(t + "."))
	mac.Write(rawBody)
	expected := hex.EncodeToString(mac.Sum(nil))
	a := []byte(strings.ToLower(s))
	b := []byte(expected)
	return len(a) == len(b) && subtle.ConstantTimeCompare(a, b) == 1
}

func abs64(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}

// VerifyHubChallenge mirrors verifyHub: hub.mode=subscribe plus a
// constant-time verify_token match; returns the challenge to echo.
func VerifyHubChallenge(query map[string]string, verifyToken string) (challenge string, ok bool) {
	if query["hub.mode"] != "subscribe" || verifyToken == "" {
		return "", false
	}
	provided := query["hub.verify_token"]
	if len(provided) != len(verifyToken) ||
		subtle.ConstantTimeCompare([]byte(provided), []byte(verifyToken)) != 1 {
		return "", false
	}
	return query["hub.challenge"], true
}

// ---------------------------------------------------------------------------
// Provider payload parsing (pure functions over decoded JSON)
// ---------------------------------------------------------------------------

// MetaMessage is one normalised Messenger/Instagram webhook event.
// One event can carry several facets (message + reaction + read);
// the HTTP handler applies them in Node's order: edit/delete,
// message, postback, reaction, read/seen, delivery.
type MetaMessage struct {
	Channel           string // MESSENGER | INSTAGRAM
	AccountID         string // entry.id — the page/IG account the event is for
	SenderID          string
	RecipientID       string
	TimestampMS       int64
	Standby           bool
	MID               string
	Text              string
	IsEcho            bool
	IsDeleted         bool
	Attachment        *domain.Attachment
	ReplyToMID        string
	QuickReplyPayload string
	ExtraMetadata     map[string]any
	DeliveryMIDs      []string
	DeliveryWatermark *time.Time
	// Edit (message_edit): EditText nil = stamp only.
	EditMID  string
	EditText *string
	// Reaction: ReactionEmoji "" with ReactionMID set = unreact.
	ReactionMID   string
	ReactionEmoji string
	// Read: Messenger watermark and/or Instagram seen-mid.
	ReadWatermark *time.Time
	ReadMID       string
	// Postback (button tap).
	PostbackMID     string
	PostbackTitle   string
	PostbackPayload string
}

// ParseMetaPayload parses a Meta webhook body (object "page" or
// "instagram"), including standby-channel events. Echoes are flagged,
// not dropped — the caller ingests them as OUTBOUND like Node.
func ParseMetaPayload(body []byte) ([]MetaMessage, error) {
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, err
	}
	object, _ := payload["object"].(string)
	channel := domain.ChannelMessenger
	if object == "instagram" {
		channel = domain.ChannelInstagram
	}
	var out []MetaMessage
	for _, entry := range asSlice(payload["entry"]) {
		accountID, _ := entry["id"].(string)
		for _, ev := range asSlice(entry["messaging"]) {
			out = append(out, parseMetaEvent(channel, accountID, ev, false))
		}
		for _, ev := range asSlice(entry["standby"]) {
			out = append(out, parseMetaEvent(channel, accountID, ev, true))
		}
	}
	return out, nil
}

func parseMetaEvent(channel, accountID string, ev map[string]any, standby bool) MetaMessage {
	m := MetaMessage{Channel: channel, AccountID: accountID, Standby: standby}
	m.SenderID = strField(ev, "sender", "id")
	m.RecipientID = strField(ev, "recipient", "id")
	if ts, ok := ev["timestamp"].(float64); ok {
		m.TimestampMS = int64(ts)
	}
	meta := map[string]any{}
	if standby {
		meta["standby"] = true
	}
	if msg, ok := ev["message"].(map[string]any); ok {
		m.MID, _ = msg["mid"].(string)
		m.Text, _ = msg["text"].(string)
		m.IsEcho, _ = msg["is_echo"].(bool)
		m.IsDeleted, _ = msg["is_deleted"].(bool)
		if atts := asSlice(msg["attachments"]); len(atts) > 0 {
			m.Attachment = metaAttachment(atts[0])
			if len(atts) > 1 {
				all := make([]any, len(atts))
				for i, a := range atts {
					all[i] = metaAttachment(a)
				}
				meta["attachments"] = all
			}
		}
		m.ReplyToMID = strField(msg, "reply_to", "mid")
		if m.ReplyToMID != "" {
			meta["quoteExternalMessageId"] = m.ReplyToMID
		}
		m.QuickReplyPayload = strField(msg, "quick_reply", "payload")
		if m.QuickReplyPayload != "" {
			meta["quickReplyPayload"] = m.QuickReplyPayload
		}
		if stickerID, ok := msg["sticker_id"]; ok && stickerID != nil {
			meta["stickerId"] = fmt.Sprint(stickerID)
		}
		if m.IsEcho {
			meta["echo"] = true
			if appID, _ := msg["app_id"].(string); appID != "" {
				meta["appId"] = appID
			}
		}
	}
	if edit, ok := ev["message_edit"].(map[string]any); ok {
		m.EditMID, _ = edit["mid"].(string)
		if text, ok := edit["text"].(string); ok {
			m.EditText = &text
		}
		if deleted, _ := edit["is_deleted"].(bool); deleted {
			m.IsDeleted = true
			if m.MID == "" {
				m.MID = m.EditMID
			}
		}
	}
	if postback, ok := ev["postback"].(map[string]any); ok {
		m.PostbackMID, _ = postback["mid"].(string)
		m.PostbackTitle, _ = postback["title"].(string)
		m.PostbackPayload, _ = postback["payload"].(string)
	}
	if reaction, ok := ev["reaction"].(map[string]any); ok {
		m.ReactionMID, _ = reaction["mid"].(string)
		action, _ := reaction["action"].(string)
		raw, _ := reaction["emoji"].(string)
		if raw == "" {
			raw, _ = reaction["reaction"].(string)
		}
		// Instagram sends reaction:"love"; Messenger sends the emoji.
		if raw == "love" {
			raw = "❤️"
		}
		if action != "unreact" {
			m.ReactionEmoji = raw
		}
	}
	for _, key := range []string{"read", "seen"} {
		if read, ok := ev[key].(map[string]any); ok {
			if wm, ok := read["watermark"].(float64); ok && wm > 0 && m.ReadWatermark == nil {
				t := time.UnixMilli(int64(wm)).UTC()
				m.ReadWatermark = &t
			}
			if mid, _ := read["mid"].(string); mid != "" && m.ReadMID == "" {
				m.ReadMID = mid
			}
		}
	}
	if delivery, ok := ev["delivery"].(map[string]any); ok {
		m.DeliveryMIDs = asStrings(delivery["mids"])
		if wm, ok := delivery["watermark"].(float64); ok && wm > 0 {
			t := time.UnixMilli(int64(wm)).UTC()
			m.DeliveryWatermark = &t
		}
	}
	if m.TimestampMS > 0 {
		meta["providerTimestamp"] = time.UnixMilli(m.TimestampMS).UTC().Format(time.RFC3339Nano)
	}
	if len(meta) > 0 {
		m.ExtraMetadata = meta
	}
	return m
}

// metaAttachment mirrors Node's metaAttachment helper.
func metaAttachment(a map[string]any) *domain.Attachment {
	kind, _ := a["type"].(string)
	if kind == "" {
		kind = "file"
	}
	payload, _ := a["payload"].(map[string]any)
	att := &domain.Attachment{Kind: kind}
	att.URL, _ = payload["url"].(string)
	if title, _ := a["title"].(string); title != "" {
		att.Name = &title
	}
	if kind == "location" {
		coords, _ := payload["coordinates"].(map[string]any)
		lat, latOK := numField(coords, "lat")
		if !latOK {
			lat, latOK = numField(payload, "lat")
		}
		lng, lngOK := numField(coords, "long")
		if !lngOK {
			lng, lngOK = numField(payload, "long")
		}
		if latOK {
			att.Latitude = &lat
		}
		if lngOK {
			att.Longitude = &lng
		}
	}
	return att
}

func strField(m map[string]any, keys ...string) string {
	cur := m
	for i, k := range keys {
		if i == len(keys)-1 {
			s, _ := cur[k].(string)
			return s
		}
		next, _ := cur[k].(map[string]any)
		if next == nil {
			return ""
		}
		cur = next
	}
	return ""
}

func numField(m map[string]any, key string) (float64, bool) {
	if m == nil {
		return 0, false
	}
	v, ok := m[key].(float64)
	return v, ok
}

// WhatsAppMessage is one normalised WhatsApp inbound event. Text is
// the resolved display body (caption / location name / button title /
// "[type]" placeholder), mirroring Node's handleWhatsAppMessage.
type WhatsAppMessage struct {
	PhoneNumberID string
	From          string
	ProfileName   string
	ID            string
	Type          string
	Text          string
	Attachment    *domain.Attachment
	ContextID     string // quoted wamid (context.id)
	ExtraMetadata map[string]any
	// Reaction (type=reaction): empty emoji = removed.
	ReactionTarget string
	ReactionEmoji  string
	// Edit/revoke (type=edit|revoke, coexistence shapes): EditBody
	// nil = stamp editedAt only, never blank the stored body.
	EditTarget string
	EditBody   *string
	IsRevoke   bool
}

// WhatsAppStatus is one normalised WhatsApp status update.
type WhatsAppStatus struct {
	ID     string
	Status string // sent | delivered | read | played | failed
	Error  string
}

// WhatsAppChange is one entry.changes[] block: its messages and
// statuses share one phone_number_id, hence one tenant binding —
// the scoping Node relies on when applying statuses.
type WhatsAppChange struct {
	PhoneNumberID string
	Messages      []WhatsAppMessage
	Statuses      []WhatsAppStatus
}

// ParseWhatsAppPayload parses a WhatsApp webhook body into per-change
// blocks, preserving the message/status → binding scoping.
func ParseWhatsAppPayload(body []byte) ([]WhatsAppChange, error) {
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, err
	}
	var out []WhatsAppChange
	for _, entry := range asSlice(payload["entry"]) {
		for _, change := range asSlice(entry["changes"]) {
			value, _ := change["value"].(map[string]any)
			metadata, _ := value["metadata"].(map[string]any)
			phoneNumberID, _ := metadata["phone_number_id"].(string)
			profileName := ""
			if contacts := asSlice(value["contacts"]); len(contacts) > 0 {
				if profile, ok := contacts[0]["profile"].(map[string]any); ok {
					profileName, _ = profile["name"].(string)
				}
			}
			ch := WhatsAppChange{PhoneNumberID: phoneNumberID}
			for _, msg := range asSlice(value["messages"]) {
				ch.Messages = append(ch.Messages, parseWhatsAppMessage(phoneNumberID, profileName, msg))
			}
			for _, st := range asSlice(value["statuses"]) {
				s := WhatsAppStatus{}
				s.ID, _ = st["id"].(string)
				s.Status, _ = st["status"].(string)
				if errs := asSlice(st["errors"]); len(errs) > 0 {
					s.Error, _ = errs[0]["title"].(string)
					if s.Error == "" {
						s.Error, _ = errs[0]["message"].(string)
					}
				}
				ch.Statuses = append(ch.Statuses, s)
			}
			out = append(out, ch)
		}
	}
	return out, nil
}

func parseWhatsAppMessage(phoneNumberID, profileName string, msg map[string]any) WhatsAppMessage {
	m := WhatsAppMessage{PhoneNumberID: phoneNumberID, ProfileName: profileName}
	m.From, _ = msg["from"].(string)
	m.ID, _ = msg["id"].(string)
	m.Type, _ = msg["type"].(string)
	if m.Type == "" {
		m.Type = "text"
	}
	m.ContextID = strField(msg, "context", "id")
	meta := map[string]any{}
	if ts, ok := msg["timestamp"].(string); ok && ts != "" {
		if secs, err := strconv.ParseInt(ts, 10, 64); err == nil && secs > 0 {
			meta["providerTimestamp"] = time.Unix(secs, 0).UTC().Format(time.RFC3339Nano)
		}
	}
	if m.ContextID != "" {
		meta["quoteExternalMessageId"] = m.ContextID
	}

	switch m.Type {
	case "reaction":
		m.ReactionTarget = strField(msg, "reaction", "message_id")
		m.ReactionEmoji = strField(msg, "reaction", "emoji")
		return m
	case "edit", "revoke":
		inner, _ := msg[m.Type].(map[string]any)
		m.EditTarget, _ = inner["original_message_id"].(string)
		if m.EditTarget == "" {
			m.EditTarget, _ = msg["original_message_id"].(string)
		}
		if m.EditTarget == "" {
			m.EditTarget, _ = inner["message_id"].(string)
		}
		m.IsRevoke = m.Type == "revoke"
		edited, _ := inner["message"].(map[string]any)
		if text := strField(edited, "text", "body"); text != "" {
			m.EditBody = &text
		} else if text := strField(msg, "text", "body"); text != "" {
			m.EditBody = &text
		}
		return m
	case "text":
		m.Text = strField(msg, "text", "body")
	case "image", "video", "audio", "voice", "document", "sticker":
		media, _ := msg[m.Type].(map[string]any)
		kind := m.Type
		if kind == "audio" {
			if voice, _ := media["voice"].(bool); voice {
				kind = "voice"
			}
		}
		if kind == "document" {
			kind = "file"
		}
		att := &domain.Attachment{Kind: kind} // URL empty: provider media id only
		if id, _ := media["id"].(string); id != "" {
			att.ProviderMediaID = &id
		}
		if mime, _ := media["mime_type"].(string); mime != "" {
			att.MimeType = &mime
		}
		if caption, _ := media["caption"].(string); caption != "" {
			att.Caption = &caption
			m.Text = caption
		}
		if name, _ := media["filename"].(string); name != "" {
			att.Name = &name
		}
		m.Attachment = att
		if m.Text == "" {
			m.Text = "[" + m.Type + "]"
		}
	case "location":
		loc, _ := msg["location"].(map[string]any)
		att := &domain.Attachment{Kind: "location"}
		if lat, ok := numField(loc, "latitude"); ok {
			att.Latitude = &lat
		}
		if lng, ok := numField(loc, "longitude"); ok {
			att.Longitude = &lng
		}
		if name, _ := loc["name"].(string); name != "" {
			att.Name = &name
			m.Text = name
		}
		if address, _ := loc["address"].(string); address != "" {
			att.Address = &address
			if m.Text == "" {
				m.Text = address
			}
		}
		m.Attachment = att
		if m.Text == "" {
			m.Text = "[location]"
		}
	case "contacts":
		list := asSlice(msg["contacts"])
		meta["contacts"] = msg["contacts"]
		if len(list) > 0 {
			name := strField(list[0], "name", "formatted_name")
			phone := ""
			if phones := asSlice(list[0]["phones"]); len(phones) > 0 {
				phone, _ = phones[0]["phone"].(string)
				if phone == "" {
					phone, _ = phones[0]["wa_id"].(string)
				}
			}
			email := ""
			if emails := asSlice(list[0]["emails"]); len(emails) > 0 {
				email, _ = emails[0]["email"].(string)
			}
			org := strField(list[0], "org", "company")
			card := &domain.ContactCard{Name: name, Phone: phone}
			if email != "" {
				card.Email = &email
			}
			if org != "" {
				card.Organization = &org
			}
			m.Attachment = &domain.Attachment{Kind: "contact", Contact: card}
			m.Text = name
		}
		if m.Text == "" {
			m.Text = "[contact]"
		}
	case "interactive":
		interactive, _ := msg["interactive"].(map[string]any)
		reply, _ := interactive["button_reply"].(map[string]any)
		if reply == nil {
			reply, _ = interactive["list_reply"].(map[string]any)
		}
		title, _ := reply["title"].(string)
		m.Text = title
		meta["interactive"] = map[string]any{
			"type":        strField(msg, "interactive", "type"),
			"replyId":     strField(reply, "id"),
			"title":       title,
			"description": strField(reply, "description"),
		}
		if m.Text == "" {
			m.Text = "[interactive]"
		}
	case "button":
		m.Text = strField(msg, "button", "text")
		meta["button"] = map[string]any{
			"text":    m.Text,
			"payload": strField(msg, "button", "payload"),
		}
		if m.Text == "" {
			m.Text = "[button]"
		}
	case "order":
		m.Text = strField(msg, "order", "text")
		meta["order"] = msg["order"]
		if m.Text == "" {
			m.Text = "[order]"
		}
	default:
		m.Text = "[" + m.Type + "]"
		meta["providerType"] = m.Type
		if msg[m.Type] != nil {
			meta[m.Type] = msg[m.Type]
		}
	}
	if len(meta) > 0 {
		m.ExtraMetadata = meta
	}
	return m
}

// MapWhatsAppStatus maps a provider status string to the inbox status,
// mirroring Node's inline map (unknown values map to ""). "played"
// (voice listened) maps to READ, like Node's ingestStatus.
func MapWhatsAppStatus(s string) string {
	switch s {
	case "sent":
		return domain.StatusSent
	case "delivered":
		return domain.StatusDelivered
	case "read", "played":
		return domain.StatusRead
	case "failed":
		return domain.StatusFailed
	}
	return ""
}

// TikTokMessage is one normalised TikTok webhook event. Kind is
// "message" (im_receive_msg), "reaction" or "read" — the latter two
// are tolerant parses: TikTok's exact reaction/read webhook shapes
// are not in the official docs we could verify, so field aliases
// Node's controller accepts are mirrored here.
type TikTokMessage struct {
	BusinessID     string
	ConversationID string
	MessageID      string
	Body           string
	Kind           string
	Attachment     *domain.Attachment
	ReplyToID      string
	ExtraMetadata  map[string]any
	// Reaction: empty emoji = removed.
	ReactionTarget string
	ReactionEmoji  string
	ActorKey       string
	// Read: seen message id and/or watermark.
	ReadMessageID string
	ReadWatermark *time.Time
}

// ParseTikTokPayload parses a TikTok webhook body. ok=false when the
// event is none of message/reaction/read.
func ParseTikTokPayload(body []byte) (TikTokMessage, bool, error) {
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return TikTokMessage{}, false, err
	}
	eventType, _ := payload["event"].(string)
	if eventType == "" {
		eventType, _ = payload["event_type"].(string)
	}
	data, _ := payload["data"].(map[string]any)
	if len(data) == 0 {
		data, _ = payload["content"].(map[string]any)
	}
	m := TikTokMessage{}
	m.BusinessID, _ = data["business_id"].(string)
	if m.BusinessID == "" {
		m.BusinessID, _ = payload["business_id"].(string)
	}
	m.ConversationID, _ = data["conversation_id"].(string)
	m.MessageID, _ = data["message_id"].(string)

	if eventType == "im_mark_read_msg" || strings.Contains(eventType, "mark_read") ||
		strings.Contains(eventType, "read") || strings.Contains(eventType, "seen") {
		m.Kind = "read"
		m.ReadMessageID, _ = data["read_message_id"].(string)
		if m.ReadMessageID == "" {
			m.ReadMessageID = m.MessageID
		}
		if ts, ok := data["timestamp"].(float64); ok && ts > 0 {
			t := time.Unix(int64(ts), 0).UTC()
			m.ReadWatermark = &t
		}
		return m, true, nil
	}
	reaction, _ := data["reaction"].(map[string]any)
	if strings.Contains(eventType, "reaction") || reaction["message_id"] != nil || data["reaction_emoji"] != nil {
		m.Kind = "reaction"
		m.ReactionTarget, _ = reaction["message_id"].(string)
		if m.ReactionTarget == "" {
			m.ReactionTarget = m.MessageID
		}
		action, _ := reaction["action"].(string)
		if action != "unreact" && action != "remove" {
			m.ReactionEmoji, _ = reaction["emoji"].(string)
			if m.ReactionEmoji == "" {
				m.ReactionEmoji, _ = data["reaction_emoji"].(string)
			}
			if m.ReactionEmoji == "" {
				m.ReactionEmoji, _ = data["emoji"].(string)
			}
		}
		m.ActorKey, _ = data["sender_id"].(string)
		if m.ActorKey == "" {
			m.ActorKey, _ = data["from_user_id"].(string)
		}
		if m.ActorKey == "" {
			m.ActorKey = m.ConversationID
		}
		return m, true, nil
	}
	if eventType != "im_receive_msg" {
		return TikTokMessage{}, false, nil
	}
	m.Kind = "message"
	messageType := strings.ToUpper(strField(data, "message_type"))
	if messageType == "" {
		messageType = strings.ToUpper(strField(data, "type"))
	}
	if text, ok := data["text"].(map[string]any); ok {
		m.Body, _ = text["body"].(string)
	}
	if m.Body == "" {
		m.Body, _ = data["body"].(string)
	}
	meta := map[string]any{}
	for _, kind := range []string{"image", "video", "sticker", "audio", "file"} {
		media, _ := data[kind].(map[string]any)
		if messageType == strings.ToUpper(kind) || media["url"] != nil || media["media_id"] != nil || media["sticker_id"] != nil {
			att := &domain.Attachment{Kind: kind}
			att.URL, _ = media["url"].(string)
			if att.URL == "" {
				att.URL, _ = media["media_url"].(string)
			}
			if id, _ := media["media_id"].(string); id != "" {
				att.ProviderMediaID = &id
			} else if id, _ := media["sticker_id"].(string); id != "" {
				att.ProviderMediaID = &id
			}
			if mime, _ := media["mime_type"].(string); mime != "" {
				att.MimeType = &mime
			}
			if dur, ok := numField(media, "duration"); ok && dur > 0 {
				d := int(dur)
				att.DurationSeconds = &d
			}
			m.Attachment = att
			if m.Body == "" {
				m.Body = "[" + kind + "]"
			}
			break
		}
	}
	referenced, _ := data["referenced_message_info"].(map[string]any)
	if referenced == nil {
		referenced, _ = data["referenced_message"].(map[string]any)
	}
	m.ReplyToID, _ = referenced["referenced_message_id"].(string)
	if m.ReplyToID == "" {
		m.ReplyToID, _ = referenced["message_id"].(string)
	}
	if m.ReplyToID == "" {
		m.ReplyToID, _ = data["referenced_message_id"].(string)
	}
	if m.ReplyToID != "" {
		meta["quoteExternalMessageId"] = m.ReplyToID
	}
	if ts, ok := data["timestamp"].(float64); ok && ts > 0 {
		meta["providerTimestamp"] = time.Unix(int64(ts), 0).UTC().Format(time.RFC3339Nano)
	}
	if len(meta) > 0 {
		m.ExtraMetadata = meta
	}
	return m, true, nil
}

func asSlice(v any) []map[string]any {
	arr, _ := v.([]any)
	out := make([]map[string]any, 0, len(arr))
	for _, item := range arr {
		m, _ := item.(map[string]any)
		if m == nil {
			m = map[string]any{}
		}
		out = append(out, m)
	}
	return out
}

func asStrings(v any) []string {
	arr, _ := v.([]any)
	var out []string
	for _, item := range arr {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// ---------------------------------------------------------------------------
// Ingest service
// ---------------------------------------------------------------------------

// Service ingests normalised provider events into the store and
// publishes versioned inbox.message events.
type Service struct {
	store    store.Store
	pub      publish.Publisher
	bindings platform.BindingResolver
	apps     platform.AppsProvider
	log      *slog.Logger
	// sendQueue, when set (sender enabled), receives QUEUED
	// outbound messages for provider delivery (Step 4 handoff).
	// Nil = Node BullMQ path still owns sends; QUEUED rows are
	// picked up there exactly as today.
	sendQueue sendqueue.Queue
}

// storeTimeout bounds one store operation. Webhook handlers run
// under the server write timeout; a stuck store must surface as a
// 5xx (provider retry), never hang the POST.
const storeTimeout = 10 * time.Second

// NewService wires the service. bindings/apps may be nil only in
// tests that never resolve bindings or fetch app secrets.
func NewService(st store.Store, pub publish.Publisher, bindings platform.BindingResolver, apps platform.AppsProvider) *Service {
	return &Service{store: st, pub: pub, bindings: bindings, apps: apps, log: slog.Default()}
}

// SetLogger replaces the service logger (main wires the JSON logger).
func (s *Service) SetLogger(log *slog.Logger) {
	if log != nil {
		s.log = log
	}
}

// SetPublisher replaces the publisher (main wires the Fanout here so
// webhook events also reach sockets on this gateway).
func (s *Service) SetPublisher(pub publish.Publisher) {
	if pub != nil {
		s.pub = pub
	}
}

// SetSendQueue wires the Go sender handoff (Step 4). Only set when
// the sender is enabled for this deployment/tenant canary; the
// enqueue carries actor=staff, approvalState=approved (§2.5).
func (s *Service) SetSendQueue(q sendqueue.Queue) {
	s.sendQueue = q
}

// ResolveBinding resolves (channel, externalAccountID) to a tenant.
// Exposed for the HTTP handlers so tenant resolution stays in one place.
func (s *Service) ResolveBinding(ctx context.Context, channel, externalAccountID string) (*platform.Binding, error) {
	if s.bindings == nil {
		return nil, errors.New("binding resolver is not configured")
	}
	return s.bindings.ResolveBinding(ctx, channel, externalAccountID)
}

// Apps returns the current channel-app config (60s cached). An
// error means platform-api could not be reached at all — handlers
// answer 5xx so providers retry, never drop as bad signature.
func (s *Service) Apps(ctx context.Context) (platform.ChannelApps, error) {
	if s.apps == nil {
		return platform.ChannelApps{}, errors.New("channel-app config provider is not configured")
	}
	return s.apps.GetApps(ctx)
}

// IngestInboundInput mirrors Node's ingestInbound input.
type IngestInboundInput struct {
	Channel           string
	ConnectionID      string
	TenantID          string
	ExternalThreadID  string
	ExternalMessageID string
	Body              string
	CustomerName      *string
	CustomerPhone     *string
	ProviderEventID   string
	Attachment        *domain.Attachment
	ReplyToExternalID string
	Direction         string // "" = INBOUND; OUTBOUND for Meta echoes
	ExtraMetadata     map[string]any
}

// IngestInbound stores one inbound message atomically (ledger +
// conversation + message in one store transaction) and publishes it.
// Returns false for duplicates. Any failure is logged and returned —
// the HTTP handler answers 5xx so the provider retries; a verified
// webhook is never acked 200 after a failed ingest.
func (s *Service) IngestInbound(ctx context.Context, in IngestInboundInput) (bool, error) {
	storeCtx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	res, err := s.store.IngestInbound(storeCtx, store.IngestParams{
		TenantID:          in.TenantID,
		Channel:           in.Channel,
		ConnectionID:      in.ConnectionID,
		ExternalThreadID:  in.ExternalThreadID,
		ExternalMessageID: in.ExternalMessageID,
		Body:              in.Body,
		CustomerName:      in.CustomerName,
		CustomerPhone:     in.CustomerPhone,
		ProviderEventID:   in.ProviderEventID,
		Attachment:        in.Attachment,
		ReplyToExternalID: in.ReplyToExternalID,
		Direction:         in.Direction,
		ExtraMetadata:     in.ExtraMetadata,
	})
	if err != nil {
		s.log.Error("inbox ingest failed",
			"tenantId", in.TenantID, "channel", in.Channel,
			"providerEventId", in.ProviderEventID, "error", err)
		return false, err
	}
	if res.Duplicate {
		return false, nil
	}
	if err := publish.PublishAll(ctx, s.pub, events.PublishMessage(in.TenantID, in.Channel, res.Message)); err != nil {
		// The message is durably stored; only the realtime fan-out
		// failed. Still return the error (5xx): the provider retry
		// dedupes to 200, and the failure is visible instead of
		// silent. Clients recover the message via resume.
		s.log.Error("inbox ingest publish failed (message stored)",
			"tenantId", in.TenantID, "channel", in.Channel,
			"messageId", res.Message.ID, "error", err)
		return true, err
	}
	return true, nil
}

// IngestStatus applies a monotonic delivery/read status update by
// provider message id, mirroring Node's ingestStatus. Unknown message
// ids and stale updates are no-ops (never fabricated); store failures
// are logged and returned so the handler answers 5xx.
func (s *Service) IngestStatus(ctx context.Context, tenantID, externalMessageID, status string, lastError *string) error {
	storeCtx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	updated, applied, err := s.store.UpdateMessageStatus(storeCtx, tenantID, externalMessageID, status, lastError)
	if err != nil {
		s.log.Error("inbox status ingest failed",
			"tenantId", tenantID, "externalMessageId", externalMessageID,
			"status", status, "error", err)
		return err
	}
	if !applied || updated == nil {
		return nil
	}
	if err := publish.PublishAll(ctx, s.pub, events.PublishMessage(tenantID, "", updated)); err != nil {
		s.log.Error("inbox status publish failed (status stored)",
			"tenantId", tenantID, "messageId", updated.ID, "error", err)
		return err
	}
	return nil
}

// IngestReaction records a customer reaction and publishes
// inbox.reaction (full reaction list) + inbox.updated. Unknown
// target is a no-op success — a provider retry cannot make the
// message appear, so acking is correct (Node returns false).
func (s *Service) IngestReaction(ctx context.Context, in store.ReactionParams) error {
	storeCtx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	msg, applied, err := s.store.RecordReaction(storeCtx, in)
	if err != nil {
		s.log.Error("inbox reaction ingest failed",
			"tenantId", in.TenantID, "channel", in.Channel,
			"targetExternalId", in.TargetExternalID, "error", err)
		return err
	}
	if !applied || msg == nil {
		return nil
	}
	actorKey := in.ActorKey
	if actorKey == "" {
		actorKey = in.ExternalThreadID
	}
	wire := events.RealtimeMessageFrom(msg)
	ev := events.NewEvent(events.Event{
		Type:           events.TypeReaction,
		TenantID:       in.TenantID,
		ConversationID: msg.ConversationID,
		Channel:        in.Channel,
		Actor:          "visitor",
		MessageID:      msg.ID,
		Reaction: &events.Reaction{
			Emoji: in.Emoji, ActorType: "CUSTOMER", ActorKey: actorKey,
			Removed: in.Emoji == "",
		},
		Reactions: wire.Reactions,
	})
	updated := events.NewEvent(events.Event{
		Type:           events.TypeUpdated,
		TenantID:       in.TenantID,
		ConversationID: msg.ConversationID,
		Channel:        in.Channel,
	})
	if err := publish.PublishAll(ctx, s.pub, []events.Event{ev, updated}); err != nil {
		s.log.Error("inbox reaction publish failed (reaction stored)",
			"tenantId", in.TenantID, "messageId", msg.ID, "error", err)
		return err
	}
	return nil
}

// IngestMessageEdit applies a provider edit/delete and publishes
// inbox.message-updated with the full wire message + inbox.updated.
func (s *Service) IngestMessageEdit(ctx context.Context, tenantID, channel, externalMessageID string, body *string, deleted bool) error {
	storeCtx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	msg, applied, err := s.store.ApplyMessageEdit(storeCtx, tenantID, externalMessageID, body, deleted)
	if err != nil {
		s.log.Error("inbox edit ingest failed",
			"tenantId", tenantID, "channel", channel,
			"externalMessageId", externalMessageID, "error", err)
		return err
	}
	if !applied || msg == nil {
		return nil
	}
	ev := events.NewEvent(events.Event{
		Type:           events.TypeMessageUpdated,
		TenantID:       tenantID,
		ConversationID: msg.ConversationID,
		Channel:        channel,
		Actor:          "visitor",
		MessageID:      msg.ID,
		Message:        events.RealtimeMessageFrom(msg),
	})
	updated := events.NewEvent(events.Event{
		Type:           events.TypeUpdated,
		TenantID:       tenantID,
		ConversationID: msg.ConversationID,
		Channel:        channel,
	})
	if err := publish.PublishAll(ctx, s.pub, []events.Event{ev, updated}); err != nil {
		s.log.Error("inbox edit publish failed (edit stored)",
			"tenantId", tenantID, "messageId", msg.ID, "error", err)
		return err
	}
	return nil
}

// IngestReadWatermark stamps customerReadThroughAt + outbound READ
// and publishes inbox.read{actor:visitor, readThrough} (Node
// ingestReadWatermark). DeliveryOnly publishes inbox.updated only
// (Node ingestDeliveryWatermark).
func (s *Service) IngestReadWatermark(ctx context.Context, in store.ReadWatermarkParams) error {
	storeCtx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	res, err := s.store.MarkCustomerReadThrough(storeCtx, in)
	if err != nil {
		s.log.Error("inbox read watermark ingest failed",
			"tenantId", in.TenantID, "channel", in.Channel, "error", err)
		return err
	}
	if !res.Applied {
		return nil
	}
	var evs []events.Event
	if !in.DeliveryOnly {
		evs = append(evs, events.NewEvent(events.Event{
			Type:           events.TypeRead,
			TenantID:       in.TenantID,
			ConversationID: res.ConversationID,
			Channel:        in.Channel,
			Actor:          "visitor",
			ReadThrough:    res.ReadThrough.UTC().Format(time.RFC3339Nano),
		}))
	}
	evs = append(evs, events.NewEvent(events.Event{
		Type:           events.TypeUpdated,
		TenantID:       in.TenantID,
		ConversationID: res.ConversationID,
		Channel:        in.Channel,
	}))
	if err := publish.PublishAll(ctx, s.pub, evs); err != nil {
		s.log.Error("inbox read watermark publish failed (stored)",
			"tenantId", in.TenantID, "error", err)
		return err
	}
	return nil
}

// ---------------------------------------------------------------------------
// Sends (realtime message:send + visitor HTTP send share this path)
// ---------------------------------------------------------------------------

// SendInput is one staff/visitor send.
type SendInput struct {
	TenantID         string
	ConversationID   string
	Actor            string // admin | visitor
	UserID           string // admin only
	Permissions      []string
	Body             string
	Kind             string // "" | "note" — "note" means INTERNAL_NOTE (admin only)
	ClientMessageID  string
	ReplyToMessageID string
	// Attachment is the RAW client-supplied attachment object; Send
	// validates it with domain.ParseAttachment (Node parseAttachment
	// parity) — never republished unchecked.
	Attachment map[string]any
	// CatalogProductIDs (admin only, Node postMessage): resolved to
	// the metadata.catalog snapshot and stored on the message, so a
	// catalog-only send is accepted exactly like Node.
	CatalogProductIDs []string
	// QuickReplies are staff chips (metadata.quickReplies, Node
	// parseQuickReplies: trimmed, deduped, <=13, each <=80 chars).
	// Admin only — a visitor send carrying them drops them, like
	// Node's visitorSend which never reads the field.
	QuickReplies []string
}

// ErrForbidden / ErrNotFound-ish send errors (message text mirrors Node).
var (
	ErrForbidden            = errors.New("forbidden")
	ErrConversationRequired = errors.New("conversation_required")
	ErrEmptyMessage         = errors.New("empty_message")
	ErrMessageTooLong       = errors.New("Message too long") //nolint:staticcheck // ST1005: text mirrors Node's BadRequestException verbatim.
)

// Send validates, dedupes on clientMessageId, stores and publishes.
// Direction/status mirror Node's postMessage: INTERNAL_NOTE → RECORDED
// (text only), OUTBOUND website → SENT, other channels → QUEUED (the
// provider send worker picks QUEUED up; Go never sends to providers
// in scope 1).
func (s *Service) Send(ctx context.Context, in SendInput) (*domain.Message, error) {
	body := strings.TrimSpace(in.Body)
	quickReplies, err := parseQuickReplies(in.QuickReplies)
	if err != nil {
		return nil, err
	}
	if in.Actor != token.ActorAdmin {
		quickReplies = nil
	}
	attachment, err := domain.ParseAttachment(in.Attachment)
	if err != nil {
		return nil, err
	}
	hasCatalog := in.Actor == token.ActorAdmin && len(in.CatalogProductIDs) > 0
	if body == "" && attachment == nil && !hasCatalog {
		return nil, ErrEmptyMessage
	}
	maxLen := 10000
	if in.Actor == token.ActorVisitor {
		maxLen = 4000
	}
	if len([]rune(body)) > maxLen {
		return nil, ErrMessageTooLong
	}
	if in.ConversationID == "" {
		return nil, ErrConversationRequired
	}
	storeCtx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	conv, err := s.store.GetConversation(storeCtx, in.TenantID, in.ConversationID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil, fmt.Errorf("not_found: %w", err)
		}
		s.log.Error("inbox send conversation lookup failed",
			"tenantId", in.TenantID, "conversationId", in.ConversationID, "error", err)
		return nil, err
	}
	// Visitors only ever write to their own WEBSITE conversation
	// (Node's visitorSendByTicket looks the conversation up with
	// channel: 'WEBSITE'); a ticket for another channel is unusable.
	if in.Actor == token.ActorVisitor && conv.Channel != domain.ChannelWebsite {
		return nil, ErrForbidden
	}
	var catalog *domain.Catalog
	if hasCatalog {
		catalog, err = s.store.ResolveCatalog(storeCtx, in.TenantID, in.CatalogProductIDs)
		if err != nil {
			if errors.Is(err, domain.ErrCatalogEmpty) || errors.Is(err, domain.ErrCatalogNoProducts) {
				return nil, err
			}
			s.log.Error("inbox send catalog resolve failed",
				"tenantId", in.TenantID, "conversationId", in.ConversationID, "error", err)
			return nil, err
		}
	}
	direction := domain.DirectionOutbound
	if in.Actor == token.ActorVisitor {
		direction = domain.DirectionInbound
	}
	if in.Kind == "note" {
		if in.Actor != token.ActorAdmin {
			return nil, ErrForbidden
		}
		if attachment != nil || catalog != nil {
			//nolint:staticcheck // ST1005: text mirrors Node's BadRequestException verbatim.
			return nil, errors.New("Internal notes are text only")
		}
		direction = domain.DirectionInternalNote
	}
	if in.Actor == token.ActorAdmin && !hasPermission(in.Permissions, "create_inbox") {
		return nil, ErrForbidden
	}
	clientMessageID, err := domain.CleanClientMessageID(in.ClientMessageID)
	if err != nil {
		return nil, err
	}
	if clientMessageID != "" {
		existing, err := s.store.FindByClientMessageID(storeCtx, in.TenantID, in.ConversationID, clientMessageID)
		switch {
		case err == nil && existing != nil:
			// Idempotent resend, no re-publish (Node parity) — but a
			// QUEUED outbound whose first enqueue failed must be
			// re-enqueued here, or the retry that was supposed to
			// heal it returns success and the message never sends.
			// Enqueue is deduped by message id, so this is safe when
			// the job already exists.
			if err := s.enqueueIfQueued(ctx, in.TenantID, existing); err != nil {
				return existing, err
			}
			return existing, nil
		case err != nil && !errors.Is(err, store.ErrNotFound):
			s.log.Error("inbox send clientMessageId lookup failed",
				"tenantId", in.TenantID, "conversationId", in.ConversationID, "error", err)
			return nil, err
		}
	}
	// Quote rule: a public message (anything but an internal note) may
	// never quote an INTERNAL_NOTE (Node resolveQuote with
	// publicMessage=true).
	var replyTo *string
	var quotedBody, quotedDirection, quotedLabel *string
	if in.ReplyToMessageID != "" {
		q, err := s.resolveQuote(storeCtx, in.TenantID, conv, in.ReplyToMessageID, direction != domain.DirectionInternalNote)
		if err != nil {
			return nil, err
		}
		replyTo = &in.ReplyToMessageID
		quotedBody, quotedDirection, quotedLabel = q.Body, q.Direction, q.Label
	}
	status := domain.StatusQueued
	switch {
	case direction == domain.DirectionInternalNote:
		status = domain.StatusRecorded
	case direction == domain.DirectionInbound:
		status = domain.StatusReceived
	case conv.Channel == domain.ChannelWebsite:
		status = domain.StatusSent
	}
	var senderUserID *string
	if in.Actor == token.ActorAdmin && in.UserID != "" {
		senderUserID = &in.UserID
	}
	// Message + conversation side effects commit together; the
	// returned message already carries its resolved sender name.
	msg, created, err := s.store.CreateMessage(storeCtx, &domain.Message{
		TenantID:          in.TenantID,
		ConversationID:    in.ConversationID,
		Direction:         direction,
		Body:              body,
		SenderUserID:      senderUserID,
		ReplyToMessageID:  replyTo,
		QuotedBody:        quotedBody,
		QuotedDirection:   quotedDirection,
		QuotedSenderLabel: quotedLabel,
		Status:            status,
		ClientMessageID:   strPtrOrNil(clientMessageID),
		Attachment:        attachment,
		Catalog:           catalogOrNil(catalog),
		QuickReplies:      quickReplies,
	})
	if err != nil {
		s.log.Error("inbox send store failed",
			"tenantId", in.TenantID, "conversationId", in.ConversationID,
			"direction", direction, "error", err)
		return nil, err
	}
	if !created {
		// Lost an idempotent-resend race; original already published.
		// Still heal a possibly-failed first enqueue (dedupe-safe).
		if err := s.enqueueIfQueued(ctx, in.TenantID, msg); err != nil {
			return msg, err
		}
		return msg, nil
	}
	// Provider-send handoff (Step 4): QUEUED outbound goes to the Go
	// sender queue when wired; otherwise Node's BullMQ worker owns
	// it exactly as today. Enqueue failure surfaces (Node postMessage
	// parity: its BullMQ add failure also throws after create) — the
	// row stays QUEUED and re-enqueueable, never silently dropped.
	if err := s.enqueueIfQueued(ctx, in.TenantID, msg); err != nil {
		return msg, err
	}
	if err := publish.PublishAll(ctx, s.pub, events.PublishMessage(in.TenantID, conv.Channel, msg)); err != nil {
		s.log.Error("inbox send publish failed (message stored)",
			"tenantId", in.TenantID, "messageId", msg.ID, "error", err)
		return msg, err
	}
	return msg, nil
}

// enqueueIfQueued hands a QUEUED outbound message to the Go sender
// queue when wired (Step 4); otherwise Node's BullMQ worker owns it.
// Enqueue dedupes by message id, so calling it on an idempotent
// resend is safe and heals a failed first enqueue.
func (s *Service) enqueueIfQueued(ctx context.Context, tenantID string, msg *domain.Message) error {
	if s.sendQueue == nil || msg == nil || msg.Status != domain.StatusQueued ||
		msg.Direction != domain.DirectionOutbound {
		return nil
	}
	actor := domain.SendActor{Kind: domain.ActorStaff}
	if msg.SenderUserID != nil {
		actor.UserID = msg.SenderUserID
	}
	if _, err := s.sendQueue.Enqueue(ctx, sendqueue.NewJob(tenantID, msg.ID, actor)); err != nil {
		s.log.Error("inbox send enqueue failed (message stored QUEUED)",
			"tenantId", tenantID, "messageId", msg.ID, "error", err)
		return err
	}
	return nil
}

type quote struct {
	Body      *string
	Direction *string
	Label     *string
}

// resolveQuote mirrors Node's resolveQuote: direct tenant-scoped
// lookup (any age, not a recent-window scan), snapshot body capped
// at 2000 chars, label = customer name / staff name / "Store" for a
// senderless outbound.
func (s *Service) resolveQuote(ctx context.Context, tenantID string, conv *domain.Conversation, replyToID string, publicMessage bool) (quote, error) {
	if len(replyToID) > 100 {
		//nolint:staticcheck // ST1005: text mirrors Node's BadRequestException verbatim.
		return quote{}, errors.New("replyToMessageId is invalid")
	}
	target, err := s.store.GetMessage(ctx, tenantID, conv.ID, replyToID)
	if errors.Is(err, store.ErrNotFound) {
		//nolint:staticcheck // ST1005: text mirrors Node's BadRequestException verbatim.
		return quote{}, errors.New("Quoted message not found")
	}
	if err != nil {
		s.log.Error("inbox quote lookup failed",
			"tenantId", tenantID, "conversationId", conv.ID, "error", err)
		return quote{}, err
	}
	if publicMessage && target.Direction == domain.DirectionInternalNote {
		//nolint:staticcheck // ST1005: text mirrors Node's BadRequestException verbatim.
		return quote{}, errors.New("Internal notes cannot be quoted in a reply")
	}
	label := "Store"
	switch {
	case target.Direction == domain.DirectionInbound:
		label = "Customer"
		if conv.CustomerName != nil && *conv.CustomerName != "" {
			label = *conv.CustomerName
		}
	case target.SenderUserID != nil:
		name, err := s.store.StaffName(ctx, tenantID, *target.SenderUserID)
		if err != nil {
			s.log.Error("inbox quote staff-name lookup failed",
				"tenantId", tenantID, "error", err)
			return quote{}, err
		}
		label = name
	}
	body := target.Body
	if r := []rune(body); len(r) > 2000 {
		body = string(r[:2000])
	}
	return quote{Body: &body, Direction: &target.Direction, Label: &label}, nil
}

// PingStore checks the backing store (readiness probe).
func (s *Service) PingStore(ctx context.Context) error {
	storeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	return s.store.Ping(storeCtx)
}

// GetConversation returns a conversation, tenant-scoped (used by the
// realtime gateway to assert a conversation exists before joining).
func (s *Service) GetConversation(ctx context.Context, tenantID, conversationID string) (*domain.Conversation, error) {
	storeCtx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	return s.store.GetConversation(storeCtx, tenantID, conversationID)
}

// StaffName resolves a staff display name (viewer lock /
// viewer-request), falling back to "Staff" like Node. Lookup
// failures are logged and also fall back — a name must never block
// joining a conversation.
func (s *Service) StaffName(ctx context.Context, tenantID, userID string) string {
	storeCtx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	name, err := s.store.StaffName(storeCtx, tenantID, userID)
	if err != nil {
		s.log.Warn("inbox staff-name lookup failed", "tenantId", tenantID, "error", err)
		return "Staff"
	}
	return name
}

// MarkRead mirrors Node's two distinct read semantics:
//   - admin (updateConversation markRead): unreadCount = 0 and
//     staffReadThroughAt stamped, outbound statuses untouched,
//     inbox.read{actor:admin, channel, readThrough}; missing
//     conversation is an error.
//   - visitor (visitorMarkRead): WEBSITE conversation must exist,
//     outbound SENT/DELIVERED -> READ, inbox.read{actor:visitor,
//     channel:WEBSITE, readThrough} (readThrough omitted when no
//     outbound message exists yet).
//
// Both publish inbox.updated after inbox.read, like Node.
func (s *Service) MarkRead(ctx context.Context, tenantID, conversationID, actor string) error {
	storeCtx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	var channel, readThrough string
	if actor == token.ActorVisitor {
		conv, err := s.store.GetConversation(storeCtx, tenantID, conversationID)
		if err != nil {
			if !errors.Is(err, store.ErrNotFound) {
				s.log.Error("inbox mark-read conversation lookup failed",
					"tenantId", tenantID, "conversationId", conversationID, "error", err)
			}
			return err
		}
		if conv.Channel != domain.ChannelWebsite {
			return store.ErrNotFound
		}
		latest, err := s.store.MarkOutboundRead(storeCtx, tenantID, conversationID)
		if err != nil {
			s.log.Error("inbox mark-read failed",
				"tenantId", tenantID, "conversationId", conversationID, "error", err)
			return err
		}
		channel = domain.ChannelWebsite
		if latest != nil {
			readThrough = latest.CreatedAt.UTC().Format(time.RFC3339Nano) + "|" + latest.ID
		}
	} else {
		ch, err := s.store.MarkConversationRead(storeCtx, tenantID, conversationID)
		if err != nil {
			if !errors.Is(err, store.ErrNotFound) {
				s.log.Error("inbox mark-read failed",
					"tenantId", tenantID, "conversationId", conversationID, "error", err)
			}
			return err
		}
		channel = ch
		readThrough = time.Now().UTC().Format(time.RFC3339Nano)
	}
	ev := events.NewEvent(events.Event{
		Type:           events.TypeRead,
		TenantID:       tenantID,
		ConversationID: conversationID,
		Channel:        channel,
		Actor:          actor,
		ReadThrough:    readThrough,
	})
	if err := s.pub.Publish(ctx, ev); err != nil {
		s.log.Error("inbox mark-read publish failed", "tenantId", tenantID, "error", err)
		return err
	}
	updated := events.NewEvent(events.Event{
		Type:           events.TypeUpdated,
		TenantID:       tenantID,
		ConversationID: conversationID,
		Channel:        channel,
	})
	if err := s.pub.Publish(ctx, updated); err != nil {
		s.log.Error("inbox mark-read publish failed", "tenantId", tenantID, "error", err)
		return err
	}
	return nil
}

// MessagesAfter exposes the durable resume cursor (Node messagesAfter).
func (s *Service) MessagesAfter(ctx context.Context, tenantID, conversationID, cursor string, publicOnly bool, limit int) ([]*domain.Message, string, error) {
	storeCtx, cancel := context.WithTimeout(ctx, storeTimeout)
	defer cancel()
	msgs, next, err := s.store.MessagesAfter(storeCtx, tenantID, conversationID, cursor, publicOnly, limit)
	if err != nil {
		s.log.Error("inbox resume failed",
			"tenantId", tenantID, "conversationId", conversationID, "error", err)
	}
	return msgs, next, err
}

func hasPermission(perms []string, want string) bool {
	for _, p := range perms {
		if p == want {
			return true
		}
	}
	return false
}

func catalogOrNil(c *domain.Catalog) any {
	if c == nil {
		return nil
	}
	return c
}

func strPtrOrNil(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// parseQuickReplies mirrors Node's parseQuickReplies.
func parseQuickReplies(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	seen := map[string]bool{}
	var out []string
	for _, r := range raw {
		v := strings.TrimSpace(r)
		if v == "" || seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	if len(out) == 0 {
		return nil, nil
	}
	if len(out) > 13 {
		//nolint:staticcheck // ST1005: Node error text verbatim.
		return nil, errors.New("At most 13 quick replies")
	}
	for _, r := range out {
		if len([]rune(r)) > 80 {
			//nolint:staticcheck // ST1005: Node error text verbatim.
			return nil, errors.New("Each quick reply must be at most 80 characters")
		}
	}
	return out, nil
}
