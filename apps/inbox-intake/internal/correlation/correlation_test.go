package correlation

import (
	"context"
	"testing"
)

func TestValid(t *testing.T) {
	for _, id := range []string{"corr-1", "550e8400-e29b-41d4-a716-446655440000", "a.b_c-1"} {
		if !Valid(id) {
			t.Errorf("Valid(%q) = false, want true", id)
		}
	}
	for _, id := range []string{"", "bad id", "bad\nid", string(make([]byte, 129))} {
		if Valid(id) {
			t.Errorf("Valid(%q) = true, want false", id)
		}
	}
}

func TestContextRoundTrip(t *testing.T) {
	ctx := WithID(context.Background(), "corr-xyz")
	if got := FromContext(ctx); got != "corr-xyz" {
		t.Errorf("FromContext = %q, want corr-xyz", got)
	}
	if got := FromContext(context.Background()); got != "" {
		t.Errorf("FromContext(empty) = %q, want empty", got)
	}
	if got := FromContext(WithID(context.Background(), "bad id")); got != "" {
		t.Errorf("invalid id stored: %q", got)
	}
}
