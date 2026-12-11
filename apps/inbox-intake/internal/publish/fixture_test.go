package publish

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/vmihailenco/msgpack/v5"
)

// TestEmitterFrameNodeFixture pins the Redis emitter wire format
// against frames produced by Node's @socket.io/redis-emitter
// (notepack.io) — see ../../testdata/generate-fixtures.js. Go must
// decode the Node frame, and Go's own encoding of the same event
// must decode to the identical structure (msgpack map key order may
// differ between encoders; the decoded structure must not).
func TestEmitterFrameNodeFixture(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "emitter", "frame.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fx struct {
		Frames []struct {
			Name        string       `json:"name"`
			Channel     string       `json:"channel"`
			Rooms       []string     `json:"rooms"`
			Event       events.Event `json:"event"`
			FrameBase64 string       `json:"frameBase64"`
		} `json:"frames"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatalf("parse fixture: %v", err)
	}
	if len(fx.Frames) == 0 {
		t.Fatal("fixture has no frames")
	}

	for _, frame := range fx.Frames {
		nodeBytes, err := base64.StdEncoding.DecodeString(frame.FrameBase64)
		if err != nil {
			t.Fatalf("%s: decode frameBase64: %v", frame.Name, err)
		}
		nodeDecoded := decodeFrame(t, nodeBytes)

		// Rooms the fixture targets must match Go's routing rule —
		// this is what keeps INTERNAL_NOTE frames admin-only.
		if rooms := events.RoomsFor(frame.Event); !reflect.DeepEqual(rooms, frame.Rooms) {
			t.Errorf("event %s: RoomsFor = %v, fixture rooms %v", frame.Event.ID, rooms, frame.Rooms)
		}
		wantChannel := emitterChannel
		if len(frame.Rooms) == 1 {
			wantChannel += frame.Rooms[0] + "#"
		}
		if frame.Channel != wantChannel {
			t.Errorf("event %s: channel = %q, want %q", frame.Event.ID, frame.Channel, wantChannel)
		}

		goBytes, err := encodeEmitterPacket(frame.Event)
		if err != nil {
			t.Fatalf("encodeEmitterPacket: %v", err)
		}
		goDecoded := decodeFrame(t, goBytes)

		if !reflect.DeepEqual(normalise(t, nodeDecoded), normalise(t, goDecoded)) {
			t.Errorf("event %s: Go frame structure differs from Node frame\nnode: %s\ngo:   %s",
				frame.Event.ID, normalise(t, nodeDecoded), normalise(t, goDecoded))
		}
	}
}

func decodeFrame(t *testing.T, raw []byte) []any {
	t.Helper()
	var decoded []any
	if err := msgpack.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("frame is not msgpack: %v", err)
	}
	if len(decoded) != 3 || decoded[0] != "emitter" {
		t.Fatalf("frame = %#v, want [emitter packet opts]", decoded)
	}
	return decoded
}

// normalise renders a decoded frame as canonical JSON (map keys
// sorted by encoding/json, integer widths collapsed) for structural
// comparison across msgpack encoders.
func normalise(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("normalise: %v", err)
	}
	return string(raw)
}
