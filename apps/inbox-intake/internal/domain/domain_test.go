package domain

import "testing"

func TestCleanClientMessageID(t *testing.T) {
	ok, err := CleanClientMessageID("client-123_abc:1.2")
	if err != nil || ok != "client-123_abc:1.2" {
		t.Errorf("valid key rejected: %q %v", ok, err)
	}
	ok, err = CleanClientMessageID("   ")
	if err != nil || ok != "" {
		t.Errorf("blank key should be empty, got %q %v", ok, err)
	}
	for _, bad := range []string{"short", "has space", "bad!char", "ünicode-key-12345678"} {
		if _, err := CleanClientMessageID(bad); err == nil {
			t.Errorf("invalid key %q accepted", bad)
		}
	}
	long := ""
	for range 101 {
		long += "a"
	}
	if _, err := CleanClientMessageID(long); err == nil {
		t.Error("101-char key accepted")
	}
}

func TestPreview(t *testing.T) {
	if got := Preview("hi"); got != "hi" {
		t.Errorf("Preview(hi) = %q", got)
	}
	long := ""
	for range 250 {
		long += "x"
	}
	if got := Preview(long); len([]rune(got)) != 200 {
		t.Errorf("Preview length = %d runes, want 200", len([]rune(got)))
	}
}
