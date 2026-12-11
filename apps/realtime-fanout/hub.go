// Package main implements a dark, config-gated realtime fanout sidecar.
//
// Why Go, why a sidecar: the tenant-admin order stream is currently an
// in-process RxJS Subject in the NestJS API (orders-event.service.ts).
// That has two launch-scale defects: (1) no tenant filtering — every
// staff SSE subscriber receives every tenant's order events; (2) no
// cross-replica delivery — events emitted in the worker or another API
// replica never reach subscribers. Holding thousands of mostly-idle
// SSE connections (one per staff tab per tenant) is exactly the
// workload Go's goroutine-per-connection model is cheapest at, and it
// keeps idle-connection memory/fd pressure off the API process that
// also serves checkout traffic.
//
// This service is DARK: nothing routes to it until the backend is
// configured with REALTIME_FANOUT_URL + REALTIME_FANOUT_SECRET and the
// admin client is pointed at /stream. Stdlib only — no new supply
// chain. Tenant isolation is structural: subscribers are keyed by
// tenantId and Publish only ever touches that tenant's set.
package main

import (
	"errors"
	"sync"
	"sync/atomic"
)

var (
	ErrTooManyConns       = errors.New("connection cap reached")
	ErrTooManyTenantConns = errors.New("per-tenant connection cap reached")
)

// Event is one published message. Data is opaque JSON forwarded as-is.
type Event struct {
	Type string `json:"type"`
	Data []byte `json:"-"`
}

type subscriber struct {
	ch chan Event
}

// Hub is a tenant-scoped fanout registry. Publish never blocks: a
// subscriber whose bounded buffer is full is dropped (and counted)
// rather than stalling the publisher or other tenants.
type Hub struct {
	mu           sync.Mutex
	byTenant     map[string]map[*subscriber]struct{}
	total        int
	maxTotal     int
	maxPerTenant int
	bufferSize   int
	droppedSlow  atomic.Int64
	published    atomic.Int64
	delivered    atomic.Int64
}

func NewHub(maxTotal, maxPerTenant, bufferSize int) *Hub {
	if maxTotal <= 0 {
		maxTotal = 20000
	}
	if maxPerTenant <= 0 {
		maxPerTenant = 200
	}
	if bufferSize <= 0 {
		bufferSize = 64
	}
	return &Hub{
		byTenant:     make(map[string]map[*subscriber]struct{}),
		maxTotal:     maxTotal,
		maxPerTenant: maxPerTenant,
		bufferSize:   bufferSize,
	}
}

// Subscribe registers a subscriber for exactly one tenant. The returned
// cancel func is idempotent and must be called on disconnect.
func (h *Hub) Subscribe(tenantID string) (<-chan Event, func(), error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.total >= h.maxTotal {
		return nil, nil, ErrTooManyConns
	}
	set := h.byTenant[tenantID]
	if len(set) >= h.maxPerTenant {
		return nil, nil, ErrTooManyTenantConns
	}
	sub := &subscriber{ch: make(chan Event, h.bufferSize)}
	if set == nil {
		set = make(map[*subscriber]struct{})
		h.byTenant[tenantID] = set
	}
	set[sub] = struct{}{}
	h.total++
	var once sync.Once
	cancel := func() {
		once.Do(func() {
			h.mu.Lock()
			defer h.mu.Unlock()
			if s, ok := h.byTenant[tenantID]; ok {
				if _, present := s[sub]; present {
					delete(s, sub)
					h.total--
					if len(s) == 0 {
						delete(h.byTenant, tenantID)
					}
				}
			}
		})
	}
	return sub.ch, cancel, nil
}

// Publish delivers ev to tenantID's subscribers only. Returns the
// number of subscribers the event was queued to. Slow subscribers are
// evicted so one stuck tab cannot backpressure a tenant, let alone
// the platform.
func (h *Hub) Publish(tenantID string, ev Event) int {
	h.published.Add(1)
	h.mu.Lock()
	set := h.byTenant[tenantID]
	targets := make([]*subscriber, 0, len(set))
	for sub := range set {
		targets = append(targets, sub)
	}
	h.mu.Unlock()

	delivered := 0
	var evict []*subscriber
	for _, sub := range targets {
		select {
		case sub.ch <- ev:
			delivered++
		default:
			evict = append(evict, sub)
		}
	}
	if len(evict) > 0 {
		h.droppedSlow.Add(int64(len(evict)))
		h.mu.Lock()
		if s, ok := h.byTenant[tenantID]; ok {
			for _, sub := range evict {
				if _, present := s[sub]; present {
					delete(s, sub)
					h.total--
					close(sub.ch)
				}
			}
			if len(s) == 0 {
				delete(h.byTenant, tenantID)
			}
		}
		h.mu.Unlock()
	}
	h.delivered.Add(int64(delivered))
	return delivered
}

type Stats struct {
	Connections int   `json:"connections"`
	Tenants     int   `json:"tenants"`
	Published   int64 `json:"published"`
	Delivered   int64 `json:"delivered"`
	DroppedSlow int64 `json:"droppedSlow"`
}

func (h *Hub) Stats() Stats {
	h.mu.Lock()
	defer h.mu.Unlock()
	return Stats{
		Connections: h.total,
		Tenants:     len(h.byTenant),
		Published:   h.published.Load(),
		Delivered:   h.delivered.Load(),
		DroppedSlow: h.droppedSlow.Load(),
	}
}
