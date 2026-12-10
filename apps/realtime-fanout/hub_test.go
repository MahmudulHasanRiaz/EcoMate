package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestTenantIsolation(t *testing.T) {
	hub := NewHub(100, 10, 4)
	chA, cancelA, err := hub.Subscribe("tenant-a")
	if err != nil {
		t.Fatal(err)
	}
	defer cancelA()
	chB, cancelB, err := hub.Subscribe("tenant-b")
	if err != nil {
		t.Fatal(err)
	}
	defer cancelB()

	if got := hub.Publish("tenant-a", Event{Type: "order.created", Data: []byte(`{"id":1}`)}); got != 1 {
		t.Fatalf("delivered = %d, want 1", got)
	}
	select {
	case ev := <-chA:
		if ev.Type != "order.created" {
			t.Fatalf("tenant-a got %q", ev.Type)
		}
	default:
		t.Fatal("tenant-a received nothing")
	}
	select {
	case ev := <-chB:
		t.Fatalf("CROSS-TENANT LEAK: tenant-b received %+v", ev)
	default:
	}
}

func TestSlowConsumerEvictedNotBlocking(t *testing.T) {
	hub := NewHub(100, 10, 2)
	slow, cancelSlow, _ := hub.Subscribe("t1")
	defer cancelSlow()
	fast, cancelFast, _ := hub.Subscribe("t1")
	defer cancelFast()

	for i := 0; i < 5; i++ {
		hub.Publish("t1", Event{Type: "x", Data: []byte(`{}`)})
		<-fast // fast consumer keeps up
	}
	// Slow consumer filled its buffer of 2 and must have been evicted:
	// draining yields 2 events then a closed channel.
	n := 0
	for range slow {
		n++
	}
	if n != 2 {
		t.Fatalf("slow drained %d events, want 2 then close", n)
	}
	if hub.Stats().DroppedSlow != 1 {
		t.Fatalf("droppedSlow = %d, want 1", hub.Stats().DroppedSlow)
	}
	if hub.Stats().Connections != 1 {
		t.Fatalf("connections = %d, want 1 (fast only)", hub.Stats().Connections)
	}
}

func TestConnectionCaps(t *testing.T) {
	hub := NewHub(2, 1, 1)
	_, c1, err := hub.Subscribe("a")
	if err != nil {
		t.Fatal(err)
	}
	defer c1()
	if _, _, err := hub.Subscribe("a"); err != ErrTooManyTenantConns {
		t.Fatalf("per-tenant cap err = %v", err)
	}
	_, c2, err := hub.Subscribe("b")
	if err != nil {
		t.Fatal(err)
	}
	defer c2()
	if _, _, err := hub.Subscribe("c"); err != ErrTooManyConns {
		t.Fatalf("global cap err = %v", err)
	}
	c1()
	c1() // idempotent
	if hub.Stats().Connections != 1 {
		t.Fatalf("connections after cancel = %d, want 1", hub.Stats().Connections)
	}
}

const testSecret = "test-secret-test-secret-test-secret-32"

func sign(secret, msg string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(msg))
	return hex.EncodeToString(mac.Sum(nil))
}

func TestPublishAuthAndStreamTenantBinding(t *testing.T) {
	hub := NewHub(100, 10, 4)
	srv := httptest.NewServer(NewServer(hub, testSecret, time.Hour).Handler())
	defer srv.Close()

	body := `{"tenantId":"tenant-a","type":"order.created","data":{"id":"o1"}}`
	ts := strconv.FormatInt(time.Now().Unix(), 10)

	// Unsigned publish is rejected.
	resp, err := http.Post(srv.URL+"/internal/publish", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unsigned publish = %d, want 401", resp.StatusCode)
	}

	// Subscribe as tenant-b with a valid tenant-b token.
	exp := strconv.FormatInt(time.Now().Add(5*time.Minute).Unix(), 10)
	streamURL := fmt.Sprintf("%s/stream?tenantId=tenant-b&userId=user-1&exp=%s&sig=%s",
		srv.URL, exp, sign(testSecret, "stream.tenant-b.user-1."+exp))
	streamResp, err := http.Get(streamURL)
	if err != nil {
		t.Fatal(err)
	}
	defer streamResp.Body.Close()
	if streamResp.StatusCode != http.StatusOK {
		t.Fatalf("stream = %d, want 200", streamResp.StatusCode)
	}

	// A tenant-b token cannot be replayed for tenant-a.
	forged := fmt.Sprintf("%s/stream?tenantId=tenant-a&userId=user-1&exp=%s&sig=%s",
		srv.URL, exp, sign(testSecret, "stream.tenant-b.user-1."+exp))
	forgedResp, err := http.Get(forged)
	if err != nil {
		t.Fatal(err)
	}
	forgedResp.Body.Close()
	if forgedResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("forged tenant stream = %d, want 401", forgedResp.StatusCode)
	}

	// Signed publish to tenant-a delivers to nobody (only tenant-b is
	// subscribed) and tenant-b's stream stays silent.
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/internal/publish", strings.NewReader(body))
	req.Header.Set("X-Fanout-Timestamp", ts)
	req.Header.Set("X-Fanout-Signature", sign(testSecret, ts+"."+body))
	pubResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	pubBody, _ := io.ReadAll(pubResp.Body)
	pubResp.Body.Close()
	if pubResp.StatusCode != http.StatusOK || !strings.Contains(string(pubBody), `"delivered":0`) {
		t.Fatalf("publish = %d %s, want 200 delivered:0", pubResp.StatusCode, pubBody)
	}
}

func TestStreamTokenExpiryTamperAndUserBinding(t *testing.T) {
	hub := NewHub(100, 10, 4)
	srv := httptest.NewServer(NewServer(hub, testSecret, time.Hour).Handler())
	defer srv.Close()
	exp := strconv.FormatInt(time.Now().Add(5*time.Minute).Unix(), 10)
	past := strconv.FormatInt(time.Now().Add(-time.Minute).Unix(), 10)
	cases := map[string]string{
		"expired": fmt.Sprintf("%s/stream?tenantId=t1&userId=u1&exp=%s&sig=%s",
			srv.URL, past, sign(testSecret, "stream.t1.u1."+past)),
		"tampered exp": fmt.Sprintf("%s/stream?tenantId=t1&userId=u1&exp=%s&sig=%s",
			srv.URL, exp, sign(testSecret, "stream.t1.u1."+past)),
		"other user replay": fmt.Sprintf("%s/stream?tenantId=t1&userId=u2&exp=%s&sig=%s",
			srv.URL, exp, sign(testSecret, "stream.t1.u1."+exp)),
		"wrong secret": fmt.Sprintf("%s/stream?tenantId=t1&userId=u1&exp=%s&sig=%s",
			srv.URL, exp, sign("wrong-secret-wrong-secret-wrong-32", "stream.t1.u1."+exp)),
		"missing user": fmt.Sprintf("%s/stream?tenantId=t1&exp=%s&sig=%s",
			srv.URL, exp, sign(testSecret, "stream.t1.."+exp)),
		"dotted tenant": fmt.Sprintf("%s/stream?tenantId=t1.u1&userId=u1&exp=%s&sig=%s",
			srv.URL, exp, sign(testSecret, "stream.t1.u1.u1."+exp)),
	}
	for name, url := range cases {
		resp, err := http.Get(url)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("%s = %d, want 401", name, resp.StatusCode)
		}
	}
	if hub.Stats().Connections != 0 {
		t.Fatalf("rejected tokens opened %d connections", hub.Stats().Connections)
	}
}
