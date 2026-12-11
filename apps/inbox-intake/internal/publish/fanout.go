package publish

import (
	"context"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/metrics"
)

// Fanout publishes each event to every wrapped publisher in order.
// The service wires Fanout{RedisPublisher|MemoryPublisher,
// realtime.LocalPublisher} so one publish reaches both the Node
// gateway (via the Redis emitter protocol) and sockets connected
// directly to this service.
type Fanout struct {
	Publishers []Publisher
}

// NewFanout builds a Fanout, skipping nil publishers.
func NewFanout(pubs ...Publisher) *Fanout {
	var kept []Publisher
	for _, p := range pubs {
		if p != nil {
			kept = append(kept, p)
		}
	}
	return &Fanout{Publishers: kept}
}

func (f *Fanout) Publish(ctx context.Context, ev events.Event) error {
	metrics.Default.Inc("inbox_events_published_total", map[string]string{"type": ev.Type})
	for _, p := range f.Publishers {
		if err := p.Publish(ctx, ev); err != nil {
			return err
		}
	}
	return nil
}
