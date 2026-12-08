package realtime

import (
	"context"
	"os"
	"runtime"
	"strconv"
	"testing"
	"time"
)

// Load smoke (plan Step 3 gate): connection count + memory,
// measured locally and reported honestly — loopback, memory store,
// one process, client sockets in the same process (so heap includes
// both ends; per-connection server cost is therefore an upper
// bound). Run explicitly:
//
//	INBOX_LOAD_SMOKE=1 go test ./internal/realtime/ -run TestLoadSmoke -v
//	INBOX_LOAD_SMOKE=2000 ... (connection count override)
func TestLoadSmoke(t *testing.T) {
	raw := os.Getenv("INBOX_LOAD_SMOKE")
	if raw == "" {
		t.Skip("set INBOX_LOAD_SMOKE=1 (or a connection count) to run the load smoke")
	}
	n := 500
	if v, err := strconv.Atoi(raw); err == nil && v > 1 {
		n = v
	}
	env := newTestEnv(t)
	// One conversation per visitor (realistic room size 1; a single
	// 1000-socket room would measure presence-broadcast fan-out,
	// not connection cost).
	tickets := make([]string, n)
	for i := 0; i < n; i++ {
		conv := env.st.SeedConversation(tenant, "conn-web", "WEBSITE", "visitor-load-"+strconv.Itoa(i), nil)
		tk, err := env.signer.SignSocketTicket(tenant, "visitor", "", nil, conv.ID)
		if err != nil {
			t.Fatal(err)
		}
		tickets[i] = tk
	}

	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)
	start := time.Now()

	sockets := make([]*testSocket, 0, n)
	for i := 0; i < n; i++ {
		s := dial(t, env.server)
		s.connect(tickets[i])
		sockets = append(sockets, s)
	}
	connectElapsed := time.Since(start)
	if got := env.gw.ConnectionCount(); got != n {
		t.Fatalf("gateway connections = %d, want %d", got, n)
	}
	runtime.GC()
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	heapDelta := int64(after.HeapAlloc) - int64(before.HeapAlloc)
	t.Logf("load smoke: %d visitor connections in %v (%.0f conn/s), heap delta %d bytes (%.1f KiB/conn, client+server same process)",
		n, connectElapsed, float64(n)/connectElapsed.Seconds(), heapDelta, float64(heapDelta)/float64(n)/1024)

	// A send under load round-trips; spot-check its broadcast.
	if ack := sockets[n-1].emit(1, "message:send", map[string]any{
		"body": "load smoke", "clientMessageId": "client-load-0001",
	}); ack["ok"] != true {
		t.Fatalf("send under load = %v", ack)
	}
	payload := sockets[n-1].eventNamed("inbox.message", 5*time.Second)
	if m, _ := payload["message"].(map[string]any); m["body"] != "load smoke" {
		t.Fatalf("broadcast under load = %v", payload)
	}

	// Graceful close-all drains every socket.
	closeStart := time.Now()
	env.gw.shutdownJitter = 500 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	env.gw.CloseAll(ctx)
	deadline := time.Now().Add(10 * time.Second)
	for env.gw.ConnectionCount() != 0 && time.Now().Before(deadline) {
		time.Sleep(25 * time.Millisecond)
	}
	t.Logf("load smoke: close-all of %d sockets in %v, remaining %d",
		n, time.Since(closeStart), env.gw.ConnectionCount())
	if env.gw.ConnectionCount() != 0 {
		t.Fatalf("connections after close-all = %d", env.gw.ConnectionCount())
	}
}
