package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Auth model (shared secret, never leaves the private network):
//   - Publish: POST /internal/publish with
//     X-Fanout-Timestamp + X-Fanout-Signature = hex(HMAC-SHA256(secret,
//     timestamp + "." + body)). Timestamp must be within 5 minutes.
//   - Subscribe: GET /stream?tenantId=<id>&userId=<id>&exp=<unix>&sig=<hex>
//     where sig = hex(HMAC-SHA256(secret,
//     "stream." + tenantId + "." + userId + "." + exp)). The backend
//     mints this only after staff auth + tenant resolution
//     (GET /orders/stream/token), so a subscriber can never name
//     another tenant or user: both are inside the signed payload.
//     Short exp (backend uses 5 minutes; EventSource reconnect
//     re-mints via the admin client).

const maxPublishBytes = 256 << 10

type Server struct {
	hub       *Hub
	secret    []byte
	heartbeat time.Duration
	now       func() time.Time
}

func NewServer(hub *Hub, secret string, heartbeat time.Duration) *Server {
	if heartbeat <= 0 {
		heartbeat = 15 * time.Second
	}
	return &Server{hub: hub, secret: []byte(secret), heartbeat: heartbeat, now: time.Now}
}

func (s *Server) sign(msg string) string {
	mac := hmac.New(sha256.New, s.secret)
	mac.Write([]byte(msg))
	return hex.EncodeToString(mac.Sum(nil))
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /internal/publish", s.handlePublish)
	mux.HandleFunc("GET /stream", s.handleStream)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "stats": s.hub.Stats()})
	})
	return mux
}

type publishRequest struct {
	TenantID string          `json:"tenantId"`
	Type     string          `json:"type"`
	Data     json.RawMessage `json:"data"`
}

func (s *Server) handlePublish(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxPublishBytes+1))
	if err != nil || len(body) > maxPublishBytes {
		http.Error(w, "body too large", http.StatusRequestEntityTooLarge)
		return
	}
	ts := r.Header.Get("X-Fanout-Timestamp")
	sig := r.Header.Get("X-Fanout-Signature")
	tsUnix, err := strconv.ParseInt(ts, 10, 64)
	if err != nil || abs64(s.now().Unix()-tsUnix) > 300 {
		http.Error(w, "stale timestamp", http.StatusUnauthorized)
		return
	}
	if !hmac.Equal([]byte(sig), []byte(s.sign(ts+"."+string(body)))) {
		http.Error(w, "bad signature", http.StatusUnauthorized)
		return
	}
	var req publishRequest
	if err := json.Unmarshal(body, &req); err != nil || req.TenantID == "" || req.Type == "" {
		http.Error(w, "tenantId and type are required", http.StatusBadRequest)
		return
	}
	delivered := s.hub.Publish(req.TenantID, Event{Type: req.Type, Data: req.Data})
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]int{"delivered": delivered})
}

func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	tenantID, userID := q.Get("tenantId"), q.Get("userId")
	expStr, sig := q.Get("exp"), q.Get("sig")
	exp, err := strconv.ParseInt(expStr, 10, 64)
	// Dots separate signed fields: reject ids containing one (the
	// backend mint refuses to sign them; defence in depth here).
	if tenantID == "" || userID == "" || strings.ContainsAny(tenantID+userID, ".") ||
		err != nil || exp < s.now().Unix() {
		http.Error(w, "expired or malformed stream token", http.StatusUnauthorized)
		return
	}
	if !hmac.Equal([]byte(sig), []byte(s.sign("stream."+tenantID+"."+userID+"."+expStr))) {
		http.Error(w, "bad signature", http.StatusUnauthorized)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	ch, cancel, err := s.hub.Subscribe(tenantID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusTooManyRequests)
		return
	}
	defer cancel()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	fmt.Fprintf(w, ": connected\n\n")
	flusher.Flush()

	ticker := time.NewTicker(s.heartbeat)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			fmt.Fprintf(w, ": heartbeat %s\n\n", s.now().UTC().Format(time.RFC3339))
			flusher.Flush()
		case ev, open := <-ch:
			if !open {
				// Evicted as a slow consumer; client reconnects.
				return
			}
			data := ev.Data
			if len(data) == 0 {
				data = []byte("null")
			}
			// Event type is publisher-controlled; strip CR/LF so it
			// cannot inject extra SSE fields.
			evType := strings.NewReplacer("\r", "", "\n", "").Replace(ev.Type)
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", evType, data)
			flusher.Flush()
		}
	}
}

func abs64(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}
