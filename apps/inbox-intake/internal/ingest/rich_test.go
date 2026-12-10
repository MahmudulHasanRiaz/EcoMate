package ingest

import (
	"context"
	"testing"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
)

func TestParseMetaRichEvents(t *testing.T) {
	raw := []byte(`{"object":"instagram","entry":[{"id":"ig-1","messaging":[
		{"sender":{"id":"cust-1"},"recipient":{"id":"ig-1"},"timestamp":1765000000000,
		 "message":{"mid":"mid-1","text":"hi","reply_to":{"mid":"mid-0"},
		   "attachments":[{"type":"image","payload":{"url":"https://cdn.example.com/a.jpg"}}],
		   "quick_reply":{"payload":"YES"}}},
		{"sender":{"id":"cust-1"},"recipient":{"id":"ig-1"},
		 "reaction":{"mid":"mid-0","action":"react","reaction":"love"}},
		{"sender":{"id":"cust-1"},"recipient":{"id":"ig-1"},"read":{"mid":"mid-0"}},
		{"sender":{"id":"cust-1"},"recipient":{"id":"ig-1"},
		 "message_edit":{"mid":"mid-1","text":"hi (edited)","num_edit":1}},
		{"sender":{"id":"cust-1"},"recipient":{"id":"ig-1"},
		 "message":{"mid":"mid-2","is_deleted":true}},
		{"sender":{"id":"ig-1"},"recipient":{"id":"cust-1"},
		 "message":{"mid":"mid-echo","text":"from app","is_echo":true}}
	]}]}`)
	msgs, err := ParseMetaPayload(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 6 {
		t.Fatalf("events = %d, want 6", len(msgs))
	}
	m := msgs[0]
	if m.Channel != domain.ChannelInstagram || m.ReplyToMID != "mid-0" ||
		m.QuickReplyPayload != "YES" || m.Attachment == nil ||
		m.Attachment.Kind != "image" || m.Attachment.URL != "https://cdn.example.com/a.jpg" {
		t.Errorf("message parse = %+v att=%+v", m, m.Attachment)
	}
	if msgs[1].ReactionMID != "mid-0" || msgs[1].ReactionEmoji != "❤️" {
		t.Errorf("reaction parse = %+v", msgs[1])
	}
	if msgs[2].ReadMID != "mid-0" {
		t.Errorf("seen parse = %+v", msgs[2])
	}
	if msgs[3].EditMID != "mid-1" || msgs[3].EditText == nil || *msgs[3].EditText != "hi (edited)" {
		t.Errorf("edit parse = %+v", msgs[3])
	}
	if !msgs[4].IsDeleted || msgs[4].MID != "mid-2" {
		t.Errorf("delete parse = %+v", msgs[4])
	}
	if !msgs[5].IsEcho || msgs[5].RecipientID != "cust-1" {
		t.Errorf("echo parse = %+v", msgs[5])
	}

	// Messenger watermark + unreact + delivery watermark.
	raw = []byte(`{"object":"page","entry":[{"id":"page-1","messaging":[
		{"sender":{"id":"psid-1"},"read":{"watermark":1765000000000,"seq":3}},
		{"sender":{"id":"psid-1"},"reaction":{"mid":"m1","action":"unreact","emoji":"👍"}},
		{"sender":{"id":"psid-1"},"delivery":{"watermark":1765000001000}}
	]}]}`)
	msgs, err = ParseMetaPayload(raw)
	if err != nil {
		t.Fatal(err)
	}
	if msgs[0].ReadWatermark == nil || !msgs[0].ReadWatermark.Equal(time.UnixMilli(1765000000000).UTC()) {
		t.Errorf("watermark = %v", msgs[0].ReadWatermark)
	}
	if msgs[1].ReactionMID != "m1" || msgs[1].ReactionEmoji != "" {
		t.Errorf("unreact = %+v", msgs[1])
	}
	if msgs[2].DeliveryWatermark == nil {
		t.Errorf("delivery watermark missing: %+v", msgs[2])
	}
}

func TestParseWhatsAppRichEvents(t *testing.T) {
	raw := []byte(`{"entry":[{"changes":[{"value":{
		"metadata":{"phone_number_id":"pn-1"},
		"contacts":[{"profile":{"name":"Ayesha"},"wa_id":"8801712345678"}],
		"messages":[
			{"from":"8801712345678","id":"wamid.1","timestamp":"1765000000","type":"image",
			 "context":{"id":"wamid.0"},
			 "image":{"id":"media-1","mime_type":"image/jpeg","caption":"this one"}},
			{"from":"8801712345678","id":"wamid.2","type":"reaction",
			 "reaction":{"message_id":"wamid.0","emoji":"👍"}},
			{"from":"8801712345678","id":"wamid.3","type":"reaction",
			 "reaction":{"message_id":"wamid.0"}},
			{"from":"8801712345678","id":"wamid.4","type":"location",
			 "location":{"latitude":23.81,"longitude":90.41,"name":"Shop","address":"Dhaka"}},
			{"from":"8801712345678","id":"wamid.5","type":"interactive",
			 "interactive":{"type":"button_reply","button_reply":{"id":"YES","title":"Yes please"}}},
			{"from":"8801712345678","id":"wamid.6","type":"edit",
			 "edit":{"original_message_id":"wamid.1","message":{"type":"text","text":{"body":"edited caption"}}}},
			{"from":"8801712345678","id":"wamid.7","type":"revoke",
			 "revoke":{"original_message_id":"wamid.1"}}
		],
		"statuses":[{"id":"wamid.0","status":"played"}]
	}}]}]}`)
	changes, err := ParseWhatsAppPayload(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(changes) != 1 || len(changes[0].Messages) != 7 {
		t.Fatalf("changes = %+v", changes)
	}
	msgs := changes[0].Messages
	if msgs[0].ContextID != "wamid.0" || msgs[0].Text != "this one" ||
		msgs[0].Attachment == nil || msgs[0].Attachment.ProviderMediaID == nil ||
		*msgs[0].Attachment.ProviderMediaID != "media-1" || msgs[0].Attachment.URL != "" {
		t.Errorf("media parse = %+v att=%+v", msgs[0], msgs[0].Attachment)
	}
	if msgs[1].ReactionTarget != "wamid.0" || msgs[1].ReactionEmoji != "👍" {
		t.Errorf("reaction = %+v", msgs[1])
	}
	if msgs[2].ReactionTarget != "wamid.0" || msgs[2].ReactionEmoji != "" {
		t.Errorf("reaction removal = %+v", msgs[2])
	}
	if msgs[3].Attachment == nil || msgs[3].Attachment.Kind != "location" ||
		msgs[3].Attachment.Latitude == nil || *msgs[3].Attachment.Latitude != 23.81 ||
		msgs[3].Text != "Shop" {
		t.Errorf("location = %+v att=%+v", msgs[3], msgs[3].Attachment)
	}
	if msgs[4].Text != "Yes please" {
		t.Errorf("interactive = %+v", msgs[4])
	}
	if msgs[5].EditTarget != "wamid.1" || msgs[5].EditBody == nil || *msgs[5].EditBody != "edited caption" {
		t.Errorf("edit = %+v", msgs[5])
	}
	if !msgs[6].IsRevoke || msgs[6].EditTarget != "wamid.1" {
		t.Errorf("revoke = %+v", msgs[6])
	}
	if got := MapWhatsAppStatus(changes[0].Statuses[0].Status); got != domain.StatusRead {
		t.Errorf("played maps to %q, want READ", got)
	}
}

func TestParseTikTokReactionRead(t *testing.T) {
	msg, ok, err := ParseTikTokPayload([]byte(
		`{"event":"im_reaction_msg","data":{"business_id":"biz-1","conversation_id":"conv-tt","message_id":"tt-0","reaction_emoji":"❤️","sender_id":"user-9"}}`))
	if err != nil || !ok || msg.Kind != "reaction" || msg.ReactionTarget != "tt-0" ||
		msg.ReactionEmoji != "❤️" || msg.ActorKey != "user-9" {
		t.Errorf("tiktok reaction = %+v ok=%v err=%v", msg, ok, err)
	}
	msg, ok, err = ParseTikTokPayload([]byte(
		`{"event":"im_mark_read_msg","data":{"business_id":"biz-1","conversation_id":"conv-tt","message_id":"tt-0","timestamp":1765000000}}`))
	if err != nil || !ok || msg.Kind != "read" || msg.ReadMessageID != "tt-0" || msg.ReadWatermark == nil {
		t.Errorf("tiktok read = %+v ok=%v err=%v", msg, ok, err)
	}
	msg, ok, err = ParseTikTokPayload([]byte(
		`{"event":"im_receive_msg","data":{"business_id":"biz-1","conversation_id":"conv-tt","message_id":"tt-1","message_type":"TEXT","text":{"body":"hello"},"referenced_message_info":{"referenced_message_id":"tt-0"}}}`))
	if err != nil || !ok || msg.Kind != "message" || msg.ReplyToID != "tt-0" || msg.Body != "hello" {
		t.Errorf("tiktok message = %+v ok=%v err=%v", msg, ok, err)
	}
}

// Reaction/edit/delete/read service flow over the memory store,
// including published event shapes.
func TestRichIngestServiceFlow(t *testing.T) {
	svc, st, pub := testService()
	ctx := context.Background()
	conv := st.SeedConversation(tenant, "conn-msg", domain.ChannelMessenger, "cust-1", strPtr("Ayesha"))

	// Staff outbound (provider id mid-0) + customer inbound (mid-1).
	out, _, err := st.CreateMessage(ctx, &domain.Message{
		TenantID: tenant, ConversationID: conv.ID, Direction: domain.DirectionOutbound,
		Body: "hello", Status: domain.StatusSent, ExternalMessageID: strPtr("mid-0"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.IngestInbound(ctx, IngestInboundInput{
		Channel: domain.ChannelMessenger, ConnectionID: "conn-msg", TenantID: tenant,
		ExternalThreadID: "cust-1", ExternalMessageID: "mid-1", Body: "hi back",
		ProviderEventID: "MESSENGER:mid-1", ReplyToExternalID: "mid-0",
	}); err != nil {
		t.Fatal(err)
	}
	msgs, _, err := st.MessagesAfter(ctx, tenant, conv.ID, "", false, 10)
	if err != nil || len(msgs) != 2 {
		t.Fatalf("messages = %v err=%v", msgs, err)
	}
	inbound := msgs[0]
	for _, m := range msgs {
		if m.ExternalMessageID != nil && *m.ExternalMessageID == "mid-1" {
			inbound = m
		}
	}
	if inbound.ReplyToMessageID == nil || *inbound.ReplyToMessageID != out.ID ||
		inbound.QuotedBody == nil || *inbound.QuotedBody != "hello" {
		t.Errorf("quote snapshot = %+v", inbound)
	}

	pub.Reset()
	if err := svc.IngestReaction(ctx, store.ReactionParams{
		TenantID: tenant, Channel: domain.ChannelMessenger, ConnectionID: "conn-msg",
		ExternalThreadID: "cust-1", TargetExternalID: "mid-0", Emoji: "❤️", ActorKey: "cust-1",
	}); err != nil {
		t.Fatal(err)
	}
	evs, _, _ := pub.Snapshot()
	if len(evs) != 2 || evs[0].Type != events.TypeReaction ||
		evs[0].Reaction == nil || evs[0].Reaction.Emoji != "❤️" ||
		len(evs[0].Reactions) != 1 {
		t.Fatalf("reaction events = %+v", evs)
	}
	// Replace then remove.
	if err := svc.IngestReaction(ctx, store.ReactionParams{
		TenantID: tenant, Channel: domain.ChannelMessenger, ConnectionID: "conn-msg",
		ExternalThreadID: "cust-1", TargetExternalID: "mid-0", Emoji: "👍", ActorKey: "cust-1",
	}); err != nil {
		t.Fatal(err)
	}
	got, err := st.GetMessage(ctx, tenant, conv.ID, out.ID)
	if err != nil || len(got.Reactions) != 1 || got.Reactions[0].Emoji != "👍" {
		t.Errorf("replaced reaction = %+v err=%v", got, err)
	}
	if err := svc.IngestReaction(ctx, store.ReactionParams{
		TenantID: tenant, Channel: domain.ChannelMessenger, ConnectionID: "conn-msg",
		ExternalThreadID: "cust-1", TargetExternalID: "mid-0", Emoji: "", ActorKey: "cust-1",
	}); err != nil {
		t.Fatal(err)
	}
	got, _ = st.GetMessage(ctx, tenant, conv.ID, out.ID)
	if len(got.Reactions) != 0 {
		t.Errorf("reactions after removal = %+v", got.Reactions)
	}
	// Unknown target: no-op, no error, no event.
	pub.Reset()
	if err := svc.IngestReaction(ctx, store.ReactionParams{
		TenantID: tenant, Channel: domain.ChannelMessenger, ConnectionID: "conn-msg",
		ExternalThreadID: "cust-1", TargetExternalID: "mid-unknown", Emoji: "👍", ActorKey: "cust-1",
	}); err != nil {
		t.Fatal(err)
	}
	if evs, _, _ := pub.Snapshot(); len(evs) != 0 {
		t.Errorf("unknown-target reaction published %v", evs)
	}

	// Edit then delete the customer message.
	edited := "hi back (edited)"
	if err := svc.IngestMessageEdit(ctx, tenant, domain.ChannelMessenger, "mid-1", &edited, false); err != nil {
		t.Fatal(err)
	}
	msgs, _, _ = st.MessagesAfter(ctx, tenant, conv.ID, "", false, 10)
	for _, m := range msgs {
		if m.ExternalMessageID != nil && *m.ExternalMessageID == "mid-1" {
			inbound = m
		}
	}
	if inbound.Body != edited || inbound.EditedAt == nil {
		t.Errorf("edited message = %+v", inbound)
	}
	if err := svc.IngestMessageEdit(ctx, tenant, domain.ChannelMessenger, "mid-1", nil, true); err != nil {
		t.Fatal(err)
	}
	msgs, _, _ = st.MessagesAfter(ctx, tenant, conv.ID, "", false, 10)
	for _, m := range msgs {
		if m.ExternalMessageID != nil && *m.ExternalMessageID == "mid-1" {
			inbound = m
		}
	}
	if inbound.DeletedAt == nil || inbound.Body != "" {
		t.Errorf("deleted message = %+v", inbound)
	}
	// Staff message cannot be edited by a provider event.
	if err := svc.IngestMessageEdit(ctx, tenant, domain.ChannelMessenger, "mid-0", &edited, false); err != nil {
		t.Fatal(err)
	}
	got, _ = st.GetMessage(ctx, tenant, conv.ID, out.ID)
	if got.Body != "hello" || got.EditedAt != nil {
		t.Errorf("staff message mutated by provider edit: %+v", got)
	}

	// Read watermark: outbound SENT -> READ + customerReadThroughAt.
	pub.Reset()
	wm := time.Now().Add(time.Minute).UTC()
	if err := svc.IngestReadWatermark(ctx, store.ReadWatermarkParams{
		TenantID: tenant, Channel: domain.ChannelMessenger, ConnectionID: "conn-msg",
		ExternalThreadID: "cust-1", Watermark: &wm,
	}); err != nil {
		t.Fatal(err)
	}
	got, _ = st.GetMessage(ctx, tenant, conv.ID, out.ID)
	if got.Status != domain.StatusRead {
		t.Errorf("outbound status = %s, want READ", got.Status)
	}
	convAfter, _ := st.GetConversation(ctx, tenant, conv.ID)
	if convAfter.CustomerReadThroughAt == nil || !convAfter.CustomerReadThroughAt.Equal(wm) {
		t.Errorf("customerReadThroughAt = %v, want %v", convAfter.CustomerReadThroughAt, wm)
	}
	evs, _, _ = pub.Snapshot()
	if len(evs) != 2 || evs[0].Type != events.TypeRead || evs[0].Actor != "visitor" ||
		evs[0].ReadThrough == "" {
		t.Errorf("read events = %+v", evs)
	}
	// Monotonic: an older watermark never moves it back.
	older := wm.Add(-time.Hour)
	if err := svc.IngestReadWatermark(ctx, store.ReadWatermarkParams{
		TenantID: tenant, Channel: domain.ChannelMessenger, ConnectionID: "conn-msg",
		ExternalThreadID: "cust-1", Watermark: &older,
	}); err != nil {
		t.Fatal(err)
	}
	convAfter, _ = st.GetConversation(ctx, tenant, conv.ID)
	if !convAfter.CustomerReadThroughAt.Equal(wm) {
		t.Errorf("customerReadThroughAt moved back to %v", convAfter.CustomerReadThroughAt)
	}
}
