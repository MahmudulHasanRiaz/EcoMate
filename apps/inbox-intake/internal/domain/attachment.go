package domain

import (
	"errors"
	"math"
	"regexp"
	"strings"
)

// Attachment validation parity with Node's parseAttachment
// (apps/backend/src/inbox/inbox-message-content.ts) + the chat-media
// guardrails it enforces (chat-media.ts). This is a security
// boundary: a client-supplied attachment object is never republished
// unchecked — kind allow-list, URL cleaning (never javascript:/data:),
// per-kind MIME allow-list, size caps (image 5MB, video 10MB, voice
// 5MB) and duration caps (video 60s, voice 120s), with Node's exact
// error texts. JS string slicing counts UTF-16 units; Go slices by
// rune — identical for the ASCII/URL/mime values these caps apply to.

const (
	chatImageMaxBytes   = 5 * 1024 * 1024
	chatVideoMaxBytes   = 10 * 1024 * 1024
	chatVoiceMaxBytes   = 5 * 1024 * 1024
	chatVideoMaxSeconds = 60
	chatVoiceMaxSeconds = 120
	maxAttachmentURL    = 2000
)

var chatMIMETypes = map[string][]string{
	"image": {"image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"},
	"video": {"video/mp4", "video/webm", "video/quicktime"},
	"voice": {"audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/x-m4a"},
}

const chatUnsupportedTypeMessage = "Only photos (JPG, PNG, WebP, GIF, AVIF), short videos (MP4, WebM, up to 10 MB / 60 seconds) and voice messages are allowed in live chat."

var cleanURLPattern = regexp.MustCompile(`(?i)^(https?://|/)`)

// cleanURL mirrors Node's cleanUrl: trimmed, capped, and only
// same-origin / app-hosted media or https product links.
func cleanURL(value any) *string {
	s, ok := value.(string)
	if !ok {
		return nil
	}
	url := sliceRunes(strings.TrimSpace(s), maxAttachmentURL)
	if !cleanURLPattern.MatchString(url) {
		return nil
	}
	if url == "" {
		return nil
	}
	return &url
}

// jsTruthy mirrors JS truthiness for JSON-decoded values.
func jsTruthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case float64:
		return t != 0 && !math.IsNaN(t)
	default:
		return true
	}
}

func sliceRunes(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

func isAllowedChatMIME(kind, mimeType string) bool {
	if mimeType == "" {
		return true // legacy attachments without a MIME stay readable
	}
	mime := strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0]))
	for _, allowed := range chatMIMETypes[kind] {
		if mime == allowed {
			return true
		}
	}
	return false
}

func chatMediaMaxBytes(kind string) int64 {
	switch kind {
	case "video":
		return chatVideoMaxBytes
	case "voice":
		return chatVoiceMaxBytes
	default:
		return chatImageMaxBytes
	}
}

// ParseAttachment validates a client-supplied attachment object
// exactly like Node's parseAttachment. Returns (nil, nil) when absent
// (no kind and no url); an error with Node's message text when
// present but invalid. The returned attachment carries explicit nils
// for absent optional fields, matching Node's return shape.
func ParseAttachment(raw map[string]any) (*Attachment, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	kind, _ := raw["kind"].(string)
	// Node: `if (!v.kind && !v.url) return null` — JS truthiness, so
	// a non-string truthy kind/url is present-but-invalid, not absent.
	if !jsTruthy(raw["kind"]) && !jsTruthy(raw["url"]) {
		return nil, nil
	}
	if kind != "image" && kind != "video" && kind != "voice" {
		//nolint:staticcheck // ST1005: text mirrors Node's BadRequestException verbatim.
		return nil, errors.New("attachment.kind must be image, video or voice")
	}
	url := cleanURL(raw["url"])
	if url == nil {
		//nolint:staticcheck // ST1005: text mirrors Node's BadRequestException verbatim.
		return nil, errors.New("attachment.url is required")
	}
	var mimeType *string
	if s, ok := raw["mimeType"].(string); ok {
		v := sliceRunes(s, 120)
		mimeType = &v
	}
	if mimeType != nil && *mimeType != "" && !isAllowedChatMIME(kind, *mimeType) {
		return nil, errors.New(chatUnsupportedTypeMessage)
	}
	var sizeBytes *int64
	if n, ok := raw["sizeBytes"].(float64); ok && n > 0 {
		v := int64(math.Floor(n))
		sizeBytes = &v
	}
	if sizeBytes != nil && *sizeBytes > chatMediaMaxBytes(kind) {
		switch kind {
		case "video":
			return nil, errors.New("That video is too large for live chat (max 10 MB and 60 seconds). Please send a shorter clip, or message us on Messenger or WhatsApp instead.")
		case "voice":
			return nil, errors.New("That voice message is too large for live chat (max 5 MB). Please record a shorter message (up to 2 minutes).")
		default:
			return nil, errors.New("Photo is too large for live chat (max 5 MB)")
		}
	}
	maxSeconds := 0
	switch kind {
	case "video":
		maxSeconds = chatVideoMaxSeconds
	case "voice":
		maxSeconds = chatVoiceMaxSeconds
	}
	var durationSeconds *int
	if n, ok := raw["durationSeconds"].(float64); ok && n > 0 {
		v := int(math.Floor(n))
		durationSeconds = &v
	}
	if durationSeconds != nil && maxSeconds > 0 && *durationSeconds > maxSeconds {
		if kind == "video" {
			return nil, errors.New("Videos in live chat must be 60 seconds or shorter. Please send a shorter clip, or message us on Messenger or WhatsApp instead.")
		}
		return nil, errors.New("Voice messages in live chat must be 2 minutes or shorter. Please record a shorter message.")
	}
	var status *string
	if s, ok := raw["status"].(string); ok && (s == "expired" || s == "blocked" || s == "ok") {
		status = &s
	}
	var name *string
	if s, ok := raw["name"].(string); ok {
		v := sliceRunes(s, 160)
		name = &v
	}
	var mediaID *string
	if s, ok := raw["mediaId"].(string); ok && strings.TrimSpace(s) != "" {
		v := sliceRunes(strings.TrimSpace(s), 100)
		mediaID = &v
	}
	return &Attachment{
		Kind:            kind,
		URL:             *url,
		MimeType:        mimeType,
		SizeBytes:       sizeBytes,
		DurationSeconds: durationSeconds,
		Name:            name,
		MediaID:         mediaID,
		Status:          status,
	}, nil
}

// StampAttachmentStatus mirrors Node's withAttachmentStatus: an
// attachment referencing a Media row that no longer exists is marked
// expired so clients render the placeholder instead of a broken link.
// Blocked attachments and attachments without a mediaId are untouched.
func StampAttachmentStatus(a *Attachment, existingMediaIDs map[string]bool) *Attachment {
	if a == nil {
		return nil
	}
	if a.Status != nil && *a.Status == "blocked" {
		return a
	}
	if a.MediaID != nil && *a.MediaID != "" && !existingMediaIDs[*a.MediaID] {
		cp := *a
		expired := "expired"
		cp.Status = &expired
		return &cp
	}
	return a
}
