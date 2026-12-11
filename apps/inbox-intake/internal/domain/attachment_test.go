package domain

import "testing"

// Node parseAttachment parity (inbox-message-content.ts +
// chat-media.ts caps). Error texts are Node's verbatim.
func TestParseAttachmentParity(t *testing.T) {
	cases := []struct {
		name    string
		raw     map[string]any
		wantErr string
	}{
		{"absent empty", map[string]any{}, ""},
		{"absent nil-ish", map[string]any{"kind": "", "url": ""}, ""},
		{"bad kind", map[string]any{"kind": "doc", "url": "/x"}, "attachment.kind must be image, video or voice"},
		{"javascript url", map[string]any{"kind": "image", "url": "javascript:alert(1)"}, "attachment.url is required"},
		{"data url", map[string]any{"kind": "image", "url": "data:image/png;base64,x"}, "attachment.url is required"},
		{"missing url", map[string]any{"kind": "image"}, "attachment.url is required"},
		{"svg mime", map[string]any{"kind": "image", "url": "/x.svg", "mimeType": "image/svg+xml"}, chatUnsupportedTypeMessage},
		{"image too large", map[string]any{"kind": "image", "url": "/x.jpg", "sizeBytes": float64(6 * 1024 * 1024)}, "Photo is too large for live chat (max 5 MB)"},
		{"video too large", map[string]any{"kind": "video", "url": "/x.mp4", "sizeBytes": float64(11 * 1024 * 1024)}, "That video is too large for live chat (max 10 MB and 60 seconds). Please send a shorter clip, or message us on Messenger or WhatsApp instead."},
		{"video too long", map[string]any{"kind": "video", "url": "/x.mp4", "durationSeconds": float64(61)}, "Videos in live chat must be 60 seconds or shorter. Please send a shorter clip, or message us on Messenger or WhatsApp instead."},
		{"voice too long", map[string]any{"kind": "voice", "url": "/x.ogg", "durationSeconds": float64(121)}, "Voice messages in live chat must be 2 minutes or shorter. Please record a shorter message."},
		{"voice wrong mime", map[string]any{"kind": "voice", "url": "/x", "mimeType": "image/png"}, chatUnsupportedTypeMessage},
	}
	for _, tc := range cases {
		att, err := ParseAttachment(tc.raw)
		if tc.wantErr == "" {
			if err != nil || att != nil {
				t.Errorf("%s: att=%+v err=%v, want absent", tc.name, att, err)
			}
			continue
		}
		if err == nil || err.Error() != tc.wantErr {
			t.Errorf("%s: err=%v, want %q", tc.name, err, tc.wantErr)
		}
	}

	// Valid: fields cleaned/capped, absent optionals explicit nil.
	att, err := ParseAttachment(map[string]any{
		"kind": "image", "url": "  /media/x.jpg  ", "mimeType": "image/jpeg",
		"sizeBytes": float64(1234.9), "name": "x.jpg", "mediaId": " m1 ",
		"status": "bogus", "evil": "dropped",
	})
	if err != nil {
		t.Fatal(err)
	}
	if att.URL != "/media/x.jpg" || *att.SizeBytes != 1234 || *att.MediaID != "m1" || att.Status != nil || att.DurationSeconds != nil {
		t.Errorf("cleaned attachment = %+v", att)
	}
	// https provider URL allowed; mime with parameters allowed.
	if _, err := ParseAttachment(map[string]any{
		"kind": "voice", "url": "https://cdn.example/v.ogg", "mimeType": "audio/ogg; codecs=opus",
	}); err != nil {
		t.Errorf("provider voice rejected: %v", err)
	}
}

func TestStampAttachmentStatus(t *testing.T) {
	mediaID := "m1"
	att := &Attachment{Kind: "image", URL: "/x.jpg", MediaID: &mediaID}
	if got := StampAttachmentStatus(att, map[string]bool{"m1": true}); got.Status != nil {
		t.Errorf("existing media stamped %+v", got.Status)
	}
	got := StampAttachmentStatus(att, map[string]bool{})
	if got.Status == nil || *got.Status != "expired" {
		t.Errorf("missing media not stamped expired: %+v", got)
	}
	blocked := "blocked"
	att.Status = &blocked
	if got := StampAttachmentStatus(att, map[string]bool{}); *got.Status != "blocked" {
		t.Error("blocked attachment must stay blocked")
	}
	if StampAttachmentStatus(nil, nil) != nil {
		t.Error("nil attachment must stay nil")
	}
}
