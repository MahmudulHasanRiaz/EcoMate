// Package metrics is a minimal Prometheus-text registry for
// inbox-intake (Round 2 Step 3): connection gauge, connect /
// disconnect counters, publish + subscriber event counters by type,
// and viewer-lock outcomes. Hand-rolled exposition — no
// client_golang dependency for a handful of series.
//
// The /metrics handler is served on a SEPARATE internal listener
// (INBOX_METRICS_ADDR, default loopback 127.0.0.1:4301), never on
// the public port and never behind a Caddy route: compose/Step 5
// may widen the bind to the stack network, but nothing public can
// reach it by construction.
package metrics

import (
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
)

// Registry holds counters/gauges keyed by name + label set.
type Registry struct {
	mu       sync.Mutex
	counters map[string]float64
	gauges   map[string]float64
}

func NewRegistry() *Registry {
	return &Registry{counters: map[string]float64{}, gauges: map[string]float64{}}
}

// Default is the process registry main wires into the gateway,
// publisher path and subscriber.
var Default = NewRegistry()

func key(name string, labels map[string]string) string {
	if len(labels) == 0 {
		return name
	}
	names := make([]string, 0, len(labels))
	for n := range labels {
		names = append(names, n)
	}
	sort.Strings(names)
	var b strings.Builder
	b.WriteString(name)
	b.WriteByte('{')
	for i, n := range names {
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, "%s=%q", n, labels[n])
	}
	b.WriteByte('}')
	return b.String()
}

// Inc adds 1 to a counter.
func (r *Registry) Inc(name string, labels map[string]string) { r.Add(name, labels, 1) }

// Add adds delta to a counter.
func (r *Registry) Add(name string, labels map[string]string, delta float64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.counters[key(name, labels)] += delta
}

// GaugeAdd adjusts a gauge by delta (connection count).
func (r *Registry) GaugeAdd(name string, delta float64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.gauges[name] += delta
}

// Value reads one counter (tests).
func (r *Registry) Value(name string, labels map[string]string) float64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.counters[key(name, labels)]
}

// Gauge reads one gauge (tests).
func (r *Registry) Gauge(name string) float64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.gauges[name]
}

var helpText = map[string][2]string{
	"inbox_ws_connections":                 {"gauge", "WebSocket connections currently open on this replica."},
	"inbox_ws_connects_total":              {"counter", "WebSocket connections accepted."},
	"inbox_ws_disconnects_total":           {"counter", "WebSocket connections closed."},
	"inbox_events_published_total":         {"counter", "Realtime events published by this replica, by type."},
	"inbox_events_received_total":          {"counter", "Realtime events received via the Redis emitter subscriber, by type."},
	"inbox_viewer_lock_total":              {"counter", "Viewer-lock outcomes: acquired, refused, forced, heartbeat_lost."},
	"inbox_presence_joins_total":           {"counter", "Presence joins by actor."},
	"courier_webhook_total":                {"counter", "Courier webhook deliveries by courier and outcome: accepted, duplicate, auth_failed, rate_limited, unconfigured, unknown_host, forwarded, error."},
	"courier_webhook_insert_seconds_sum":   {"counter", "Courier webhook ledger insert duration sum in seconds, by courier."},
	"courier_webhook_insert_seconds_count": {"counter", "Courier webhook ledger inserts timed, by courier."},
}

// Handler renders Prometheus text exposition.
func (r *Registry) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		r.mu.Lock()
		counters := make(map[string]float64, len(r.counters))
		for k, v := range r.counters {
			counters[k] = v
		}
		gauges := make(map[string]float64, len(r.gauges))
		for k, v := range r.gauges {
			gauges[k] = v
		}
		r.mu.Unlock()

		// Always expose the headline series, even at zero, so
		// dashboards/alerts see the metric before first traffic.
		for name := range helpText {
			if helpText[name][0] == "gauge" {
				if _, ok := gauges[name]; !ok {
					gauges[name] = 0
				}
			}
		}

		var b strings.Builder
		writeFamily := func(values map[string]float64) {
			families := map[string][]string{}
			for k := range values {
				name := k
				if i := strings.IndexByte(k, '{'); i >= 0 {
					name = k[:i]
				}
				families[name] = append(families[name], k)
			}
			names := make([]string, 0, len(families))
			for n := range families {
				names = append(names, n)
			}
			sort.Strings(names)
			for _, name := range names {
				if h, ok := helpText[name]; ok {
					fmt.Fprintf(&b, "# HELP %s %s\n# TYPE %s %s\n", name, h[1], name, h[0])
				}
				series := families[name]
				sort.Strings(series)
				for _, k := range series {
					fmt.Fprintf(&b, "%s %v\n", k, values[k])
				}
			}
		}
		writeFamily(gauges)
		writeFamily(counters)
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		_, _ = w.Write([]byte(b.String()))
	})
}
