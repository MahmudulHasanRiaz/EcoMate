package store

import (
	"bytes"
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
	for k, v := range m.ExtraMetadata {
		meta[k] = v
	}
	if m.ClientMessageID != nil && *m.ClientMessageID != "" {
		meta["clientMessageId"] = *m.ClientMessageID
	}
	if m.Attachment != nil {
		a := m.Attachment
		att := map[string]any{
			"kind":            a.Kind,
			"url":             a.URL,
			"mimeType":        a.MimeType,
			"sizeBytes":       a.SizeBytes,
			"durationSeconds": a.DurationSeconds,
			"name":            a.Name,
			"mediaId":         a.MediaID,
			"status":          a.Status,
		}
		if a.Latitude != nil {
			att["latitude"] = *a.Latitude
		}
		if a.Longitude != nil {
			att["longitude"] = *a.Longitude
		}
		if a.Address != nil {
			att["address"] = *a.Address
		}
		if a.Contact != nil {
			att["contact"] = a.Contact
		}
		if a.ProviderMediaID != nil {
			att["providerMediaId"] = *a.ProviderMediaID
		}
		if a.Caption != nil {
			att["caption"] = *a.Caption
		}
		meta["attachment"] = att
	}
	if len(m.QuickReplies) > 0 {
		meta["quickReplies"] = m.QuickReplies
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
	// Packet48-D: non-object metadata (array/scalar
	// corruption) is no metadata — Node asRecord parity;
	// strict decode wedged lockMessageTx/claim forever.
	if trimmed := bytes.TrimSpace(raw); len(trimmed) == 0 ||
		trimmed[0] != '{' {
		return nil
	}
	var meta struct {
		ClientMessageID *string            `json:"clientMessageId"`
		Attachment      *domain.Attachment `json:"attachment"`
		Catalog         any                `json:"catalog"`
		CatalogOrder    any                `json:"catalogOrder"`
		Send            *domain.SendStamp  `json:"send"`
		QuickReplies    []string           `json:"quickReplies"`
	}
	if err := json.Unmarshal(raw, &meta); err != nil {
		return err
	}
	var all map[string]any
	if err := json.Unmarshal(raw, &all); err == nil {
		for _, known := range []string{"clientMessageId", "attachment", "catalog", "catalogOrder", "send", "quickReplies"} {
			delete(all, known)
		}
		if len(all) > 0 {
			m.ExtraMetadata = all
		}
	}
	m.ClientMessageID = meta.ClientMessageID
	m.Attachment = meta.Attachment
	m.Catalog = meta.Catalog
	m.CatalogOrder = meta.CatalogOrder
	m.Send = meta.Send
	m.QuickReplies = meta.QuickReplies
	return nil
}
