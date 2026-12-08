package store

import (
	"encoding/json"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
)

// metadataJSON packs a message's rich content into the metadata
// jsonb exactly like Node's contentMetadata (inbox-message-content.ts):
// only present keys are stored, and an empty result is SQL NULL
// (Node omits the field, Prisma stores null). The attachment object
// carries explicit nulls for absent fields, matching Node's
// parseAttachment return shape.
func metadataJSON(m *domain.Message) ([]byte, error) {
	meta := map[string]any{}
	if m.ClientMessageID != nil && *m.ClientMessageID != "" {
		meta["clientMessageId"] = *m.ClientMessageID
	}
	if m.Attachment != nil {
		a := m.Attachment
		meta["attachment"] = map[string]any{
			"kind":            a.Kind,
			"url":             a.URL,
			"mimeType":        a.MimeType,
			"sizeBytes":       a.SizeBytes,
			"durationSeconds": a.DurationSeconds,
			"name":            a.Name,
			"mediaId":         a.MediaID,
			"status":          a.Status,
		}
	}
	if m.Catalog != nil {
		meta["catalog"] = m.Catalog
	}
	if m.CatalogOrder != nil {
		meta["catalogOrder"] = m.CatalogOrder
	}
	if m.Send != nil {
		meta["send"] = m.Send
	}
	if len(meta) == 0 {
		return nil, nil
	}
	return json.Marshal(meta)
}

// applyMetadata unpacks the metadata jsonb onto a message (the
// inverse of metadataJSON). Unknown keys are ignored, like Node's
// realtimeMessage allow-list.
func applyMetadata(m *domain.Message, raw []byte) error {
	if len(raw) == 0 {
		return nil
	}
	var meta struct {
		ClientMessageID *string            `json:"clientMessageId"`
		Attachment      *domain.Attachment `json:"attachment"`
		Catalog         any                `json:"catalog"`
		CatalogOrder    any                `json:"catalogOrder"`
		Send            *domain.SendStamp  `json:"send"`
	}
	if err := json.Unmarshal(raw, &meta); err != nil {
		return err
	}
	m.ClientMessageID = meta.ClientMessageID
	m.Attachment = meta.Attachment
	m.Catalog = meta.Catalog
	m.CatalogOrder = meta.CatalogOrder
	m.Send = meta.Send
	return nil
}
