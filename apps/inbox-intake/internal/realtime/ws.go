package realtime

import (
	"context"
	"net/http"
	"time"

	"github.com/coder/websocket"
)

// wsConn is the transport boundary for one WebSocket connection
// (Round 2 Step 3: gorilla/websocket → coder/websocket, the
// maintained library; the gateway speaks only this interface, so
// the swap touched this file and the test dialer, nothing else).
type wsConn interface {
	// ReadText blocks for one text message or ctx expiry.
	ReadText(ctx context.Context) (string, error)
	WriteText(s string) error
	// Close sends a close frame with code+reason, then closes.
	Close(code int, reason string)
	CloseNow()
}

type coderConn struct {
	c *websocket.Conn
}

// acceptWS upgrades the request. Origin is checked manually with
// the same same-host rule as Node's gateway (coder's OriginPatterns
// cannot express "same host as the request"), hence
// InsecureSkipVerify — the manual check above it is the guard, and
// a valid 60s ticket is still required at CONNECT.
func acceptWS(w http.ResponseWriter, r *http.Request) (wsConn, error) {
	if !sameHostOrigin(r) {
		http.Error(w, "origin_not_allowed", http.StatusForbidden)
		return nil, errOriginNotAllowed
	}
	c, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // manual sameHostOrigin check above
	})
	if err != nil {
		return nil, err
	}
	c.SetReadLimit(maxMessageBytes)
	return &coderConn{c: c}, nil
}

func (c *coderConn) ReadText(ctx context.Context) (string, error) {
	_, raw, err := c.c.Read(ctx)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

func (c *coderConn) WriteText(s string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return c.c.Write(ctx, websocket.MessageText, []byte(s))
}

func (c *coderConn) Close(code int, reason string) {
	// coder's Close waits for the peer's close response; a slow or
	// stuck client must not stall shutdown, so bound the handshake
	// and fall back to CloseNow.
	done := make(chan struct{})
	go func() {
		_ = c.c.Close(websocket.StatusCode(code), reason)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		_ = c.c.CloseNow()
	}
}

func (c *coderConn) CloseNow() {
	_ = c.c.CloseNow()
}
