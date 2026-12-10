package provider

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/domain"
)

func sendParts(t *testing.T, client *Client, channel string, parts []Part) {
	t.Helper()
	if _, err := client.Send(context.Background(), SendRequest{
		Channel: channel, AccountID: "acct-1", RecipientID: "user-1", Token: "tok", Parts: parts,
	}); err != nil {
		t.Fatalf("Send(%s): %v", channel, err)
	}
}

func TestQuoteAndQuickReplyPayloads(t *testing.T) {
	fake := &fakeProvider{}
	srv := httptest.NewServer(fake.handler())
	defer srv.Close()
	client := &Client{GraphBase: srv.URL, TikTokBase: srv.URL, PublicBase: "https://shop.example.com"}
	opts := PlanOptions{QuoteExternalID: "quoted-1", QuickReplies: []string{"Yes", "No"}}

	// Instagram: reply_to inside message + quick_replies on text.
	parts, err := client.PlanWithOptions(domain.ChannelInstagram, "Pick one", nil, nil, opts)
	if err != nil {
		t.Fatal(err)
	}
	sendParts(t, client, domain.ChannelInstagram, parts)
	call := fake.snapshot()[0]
	msg, _ := call.Body["message"].(map[string]any)
	replyTo, _ := msg["reply_to"].(map[string]any)
	if replyTo["mid"] != "quoted-1" {
		t.Errorf("IG reply_to = %v", msg["reply_to"])
	}
	quick, _ := msg["quick_replies"].([]any)
	if len(quick) != 2 {
		t.Fatalf("IG quick_replies = %v", msg["quick_replies"])
	}
	first, _ := quick[0].(map[string]any)
	if first["content_type"] != "text" || first["title"] != "Yes" || first["payload"] != "Yes" {
		t.Errorf("IG quick reply = %v", first)
	}

	// Messenger: quick replies yes, quote never faked.
	parts, err = client.PlanWithOptions(domain.ChannelMessenger, "Pick one", nil, nil, opts)
	if err != nil {
		t.Fatal(err)
	}
	if parts[0].QuoteExternalID != "" {
		t.Errorf("Messenger quote stamped: %+v", parts[0])
	}
	sendParts(t, client, domain.ChannelMessenger, parts)
	call = fake.snapshot()[1]
	msg, _ = call.Body["message"].(map[string]any)
	if _, present := msg["reply_to"]; present {
		t.Errorf("Messenger reply_to present: %v", msg)
	}
	if _, present := msg["quick_replies"]; !present {
		t.Errorf("Messenger quick_replies missing: %v", msg)
	}

	// WhatsApp: context quote + interactive buttons (extras numbered).
	parts, err = client.PlanWithOptions(domain.ChannelWhatsApp, "Pick one", nil, nil,
		PlanOptions{QuoteExternalID: "wamid.0", QuickReplies: []string{"A", "B", "C", "D"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(parts) != 1 || parts[0].Kind != PartQuickReplies || len(parts[0].QuickReplies) != 3 ||
		!strings.Contains(parts[0].Text, "4. D") {
		t.Fatalf("WA parts = %+v", parts)
	}
	sendParts(t, client, domain.ChannelWhatsApp, parts)
	call = fake.snapshot()[2]
	if call.Body["type"] != "interactive" {
		t.Errorf("WA type = %v", call.Body["type"])
	}
	ctxObj, _ := call.Body["context"].(map[string]any)
	if ctxObj["message_id"] != "wamid.0" {
		t.Errorf("WA context = %v", call.Body["context"])
	}
	interactive, _ := call.Body["interactive"].(map[string]any)
	action, _ := interactive["action"].(map[string]any)
	buttons, _ := action["buttons"].([]any)
	if len(buttons) != 3 {
		t.Fatalf("WA buttons = %v", action["buttons"])
	}
	btn, _ := buttons[0].(map[string]any)
	reply, _ := btn["reply"].(map[string]any)
	if btn["type"] != "reply" || reply["id"] != "A" || reply["title"] != "A" {
		t.Errorf("WA button = %v", btn)
	}

	// TikTok: quoted text first, then official QA_BUTTON_CARD.
	parts, err = client.PlanWithOptions(domain.ChannelTikTok,
		"This is a longer question that exceeds forty characters for sure", nil, nil, opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(parts) != 2 || parts[0].Kind != PartText || parts[0].QuoteExternalID != "quoted-1" ||
		parts[1].Kind != PartQuickReplies {
		t.Fatalf("TikTok parts = %+v", parts)
	}
	sendParts(t, client, domain.ChannelTikTok, parts)
	calls := fake.snapshot()
	textCall, qaCall := calls[3], calls[4]
	ref, _ := textCall.Body["referenced_message_info"].(map[string]any)
	if ref["referenced_message_id"] != "quoted-1" || textCall.Body["message_type"] != "TEXT" {
		t.Errorf("TikTok quoted text = %v", textCall.Body)
	}
	if qaCall.Body["message_type"] != "TEMPLATE" {
		t.Errorf("TikTok QA message_type = %v", qaCall.Body["message_type"])
	}
	template, _ := qaCall.Body["template"].(map[string]any)
	if template["type"] != "QA_BUTTON_CARD" {
		t.Errorf("TikTok template = %v", template)
	}
	qaButtons, _ := template["buttons"].([]any)
	if len(qaButtons) != 2 {
		t.Fatalf("TikTok QA buttons = %v", template["buttons"])
	}
	qaBtn, _ := qaButtons[0].(map[string]any)
	if qaBtn["type"] != "REPLY" || qaBtn["title"] != "Yes" || qaBtn["id"] != "Yes" {
		t.Errorf("TikTok QA button = %v", qaBtn)
	}

	// TikTok short body becomes the QA card title; no quote on card.
	parts, err = client.PlanWithOptions(domain.ChannelTikTok, "Pick one", nil, nil,
		PlanOptions{QuickReplies: []string{"Yes", "No"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(parts) != 1 || parts[0].Kind != PartQuickReplies || parts[0].Text != "Pick one" {
		t.Errorf("TikTok short QA parts = %+v", parts)
	}

	// Quick replies with no body still send a prompt.
	parts, err = client.PlanWithOptions(domain.ChannelMessenger, "", nil, nil,
		PlanOptions{QuickReplies: []string{"Yes"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(parts) != 1 || parts[0].Text != "Please choose an option:" || len(parts[0].QuickReplies) != 1 {
		t.Errorf("prompt parts = %+v", parts)
	}
}
