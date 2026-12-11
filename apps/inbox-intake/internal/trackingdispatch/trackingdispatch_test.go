package trackingdispatch

import (
	"context"
	"sync"
	"testing"
	"time"
)

type recorder struct {
	mu      sync.Mutex
	batches [][]Event
	keys    []string
}

func (r *recorder) send(_ context.Context, key string, batch []Event) []Result {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.keys = append(r.keys, key)
	r.batches = append(r.batches, batch)
	out := make([]Result, len(batch))
	for i, e := range batch {
		out[i] = Result{EventID: e.ID, OK: true}
	}
	return out
}
func (r *recorder) total() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := 0
	for _, b := range r.batches {
		n += len(b)
	}
	return n
}

func TestBatchBySizePerGroup(t *testing.T) {
	rec := &recorder{}
	b := NewBatcher(BatcherConfig{MaxBatch: 3, MaxWait: time.Hour}, rec.send)
	for i := 0; i < 3; i++ {
		b.Add(context.Background(), Event{ID: "e", GroupKey: "meta:a"})
	}
	b.Add(context.Background(), Event{ID: "x", GroupKey: "meta:b"})
	b.Close(context.Background())
	sizes := map[int]bool{}
	for _, b := range rec.batches {
		sizes[len(b)] = true
	}
	if len(rec.batches) != 2 || !sizes[3] || !sizes[1] || rec.total() != 4 {
		t.Fatalf("batches=%v", rec.batches)
	}
}

func TestBatchByAgeAndUrgent(t *testing.T) {
	rec := &recorder{}
	b := NewBatcher(BatcherConfig{MaxBatch: 100, MaxWait: 20 * time.Millisecond}, rec.send)
	b.Add(context.Background(), Event{ID: "a", GroupKey: "g"})
	deadline := time.Now().Add(2 * time.Second)
	for rec.total() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if rec.total() != 1 {
		t.Fatal("age flush did not fire")
	}
	b.Add(context.Background(), Event{ID: "b", GroupKey: "g"})
	b.AddUrgent(context.Background(), Event{ID: "purchase", GroupKey: "g"})
	b.Close(context.Background())
	if rec.total() != 3 {
		t.Fatalf("total=%d", rec.total())
	}
}

func TestGA4GroupKeySeparatesClients(t *testing.T) {
	if GA4GroupKey("G-1", "client-a") == GA4GroupKey("G-1", "client-b") {
		t.Fatal("GA4 batching must never merge client_ids")
	}
	first := GA4GroupKey("G-1", "client-a")
	second := GA4GroupKey("G-1", "client-a")
	if first != second {
		t.Fatal("stable key")
	}
}

func TestClassifyParity(t *testing.T) {
	cases := []struct {
		status    int
		ok, retry bool
	}{
		{200, true, false}, {400, false, false}, {401, false, false},
		{429, false, true}, {500, false, true}, {0, false, true},
	}
	for _, c := range cases {
		ok, retry := Classify(c.status)
		if ok != c.ok || retry != c.retry {
			t.Fatalf("%d -> %v,%v", c.status, ok, retry)
		}
	}
	if ok, retry := ClassifyTikTok(200, 40002, nil); ok || retry {
		t.Fatal("tiktok business code permanent")
	}
	if ok, retry := ClassifyTikTok(200, 40100, map[int]bool{40100: true}); ok || !retry {
		t.Fatal("tiktok transient")
	}
	if ok, _ := ClassifyTikTok(200, 0, nil); !ok {
		t.Fatal("tiktok code 0 ok")
	}
}
