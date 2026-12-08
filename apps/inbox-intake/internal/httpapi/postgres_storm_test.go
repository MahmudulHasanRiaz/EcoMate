package httpapi

import (
	"context"
	"net/http"
	"sync"
	"testing"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/pgtest"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/platform"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/store"
)

// Duplicate storm over real HTTP + Postgres: the same signed batch
// POSTed concurrently many times must store exactly one message and
// answer 200 to every delivery (duplicates are not errors).
func TestWebhookDuplicateStormPostgres(t *testing.T) {
	c := pgtest.Provision(t)
	st, err := store.OpenPostgres(context.Background(), c.AppDSN, 16, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	bindings := &countingBindings{m: map[string]platform.Binding{
		"MESSENGER|page-1": {TenantID: c.TenantA, ConnectionID: pgtest.ConnMessengerA},
	}}
	srv, pub := step1Server(bindings, st)

	raw := metaBatch(1, "page-1")
	const storm = 24
	codes := make([]int, storm)
	var wg sync.WaitGroup
	for i := 0; i < storm; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			rec := doReq(t, srv, "POST", "/api/webhooks/inbox/meta", raw,
				map[string]string{"X-Hub-Signature-256": metaSig(raw)})
			codes[i] = rec.Code
		}(i)
	}
	wg.Wait()
	for i, code := range codes {
		if code != http.StatusOK {
			t.Errorf("storm POST %d = %d, want 200", i, code)
		}
	}
	if n := countMessages(t, pub); n != 1 {
		t.Errorf("published messages = %d, want exactly 1", n)
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxMessage" WHERE tenant_id = $1::uuid`, c.TenantA); n != 1 {
		t.Errorf("message rows = %d, want 1", n)
	}
	if n := c.Count(t, `SELECT count(*) FROM "InboxWebhookEvent" WHERE tenant_id = $1::uuid`, c.TenantA); n != 1 {
		t.Errorf("ledger rows = %d, want 1", n)
	}
}
