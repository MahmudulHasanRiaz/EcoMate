// Package realtime is the Socket.IO-compatible realtime gateway for
// Unified Inbox, mirroring apps/backend/src/inbox/inbox-realtime.gateway.ts.
//
// Protocol: Engine.IO v4 + Socket.IO v5 over WebSocket, namespace
// /inbox, path /api/socket.io. WebSocket-only by Boss decision
// (Round 2 Step 3): both clients (admin, storefront widget) pin
// transports:['websocket'] — an audit proved polling was never
// attempted (no tryAllTransports) — and Engine.IO polling is a
// fast-follow, not a cutover blocker. A polling request gets a
// plain 400. Transport is coder/websocket behind the wsConn
// interface (ws.go); gorilla/websocket is gone.
//
// Auth: a 60s signed ticket (token package), verified at CONNECT
// from the auth payload — never from a URL. Rooms derive only from
// the ticket, never from client-supplied ids; a visitor is pinned
// to its ticket conversation for join/send/read/resume/typing.
// Sockets are force-closed after 15 minutes (inbox.reauth
// {reason:"session_refresh"}, Node's exact payload) so
// permission/feature changes cannot ride a forever connection.
// Sends are rate-limited to 60/min per socket; typing is throttled
// to one broadcast per 1200ms and acked {ok:true} like Node.
//
// Cross-delivery (both directions): events published here go
// through the Fanout (Redis emitter → Node-connected clients, plus
// local sockets); events Node publishes arrive via the Redis
// emitter subscriber (publish.Subscriber → DeliverRemote) and reach
// local sockets with the payload verbatim. Echoes of this replica's
// own publishes are deduped by event id, so every socket sees each
// event exactly once.
//
// Presence + viewer locks live in internal/presence: Redis-backed
// (Lua CAS, PX 45000) when Redis is configured — two replicas can
// never both hold a conversation's viewer lock — memory otherwise.
package realtime

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/events"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/ingest"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/metrics"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/presence"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/publish"
	"github.com/MahmudulHasanRiaz/EcoMate/apps/inbox-intake/internal/token"
	"github.com/google/uuid"
)

const (
	maxSessionDuration = 15 * time.Minute
	maxSendsPerMinute  = 60
	typingThrottle     = 1200 * time.Millisecond
	pingInterval       = 25 * time.Second
	pingTimeout        = 20 * time.Second
	maxMessageBytes    = 64 * 1024 // Node's maxHttpBufferSize
	// authTimeout bounds a socket that never sends CONNECT.
	authTimeout = 10 * time.Second
	// seenTTL bounds the echo-dedupe memory.
	seenTTL = 2 * time.Minute
)

var errOriginNotAllowed = errors.New("origin_not_allowed")

// Gateway is the realtime gateway.
type Gateway struct {
	signer *token.Signer
	svc    *ingest.Service
	pub    publish.Publisher
	// remote is the publisher without the local fan-out (Redis/memory):
	// typing events use it so the sender never receives its own typing
	// twice (once via BroadcastExcept, once via the local fan-out).
	remote   publish.Publisher
	hub      *Hub
	locks    presence.ViewerLocks
	presence presence.Presence
	metrics  *metrics.Registry
	log      *slog.Logger

	maxSession     time.Duration
	authTimeout    time.Duration
	shutdownJitter time.Duration
	closing        atomic.Bool
	closeOnce      sync.Once

	// seen dedupes emitter echoes by event id.
	seenMu sync.Mutex
	seen   map[string]time.Time

	// held tracks viewer locks this replica acquired, so the sweep
	// can broadcast viewer:null when one expires in Redis.
	heldMu sync.Mutex
	held   map[string]heldLock

	stopSweep chan struct{}
}

type heldLock struct {
	tenantID       string
	conversationID string
	userID         string
}

// New builds a Gateway with memory presence/locks; call SetPresence
// with the Redis implementations when Redis is configured. pub is
// the remote publisher (Redis/memory); call SetPublisher with the
// Fanout once the gateway's LocalPublisher exists.
func New(signer *token.Signer, svc *ingest.Service, pub publish.Publisher, log *slog.Logger) *Gateway {
	if log == nil {
		log = slog.Default()
	}
	g := &Gateway{
		signer: signer, svc: svc, pub: pub, remote: pub,
		hub:            NewHub(),
		locks:          presence.NewMemoryViewerLocks(),
		presence:       presence.NewMemoryPresence(),
		metrics:        metrics.Default,
		log:            log,
		maxSession:     maxSessionDuration,
		authTimeout:    authTimeout,
		shutdownJitter: 2 * time.Second,
		seen:           map[string]time.Time{},
		held:           map[string]heldLock{},
		stopSweep:      make(chan struct{}),
	}
	go g.sweepLoop()
	return g
}

// SetPublisher replaces the publisher used by emit() (the Fanout).
func (g *Gateway) SetPublisher(pub publish.Publisher) {
	if pub != nil {
		g.pub = pub
	}
}

// SetPresence installs the Redis-backed lock/presence registries.
func (g *Gateway) SetPresence(locks presence.ViewerLocks, pres presence.Presence) {
	if locks != nil {
		g.locks = locks
	}
	if pres != nil {
		g.presence = pres
	}
}

// SetMetrics replaces the metrics registry (tests).
func (g *Gateway) SetMetrics(r *metrics.Registry) {
	if r != nil {
		g.metrics = r
	}
}

// LocalPublisher delivers events to sockets connected to this
// gateway and marks their ids seen (emitter-echo dedupe).
type LocalPublisher struct{ g *Gateway }

// Local returns the publisher that delivers to this gateway's sockets.
func (g *Gateway) Local() *LocalPublisher { return &LocalPublisher{g: g} }

func (p *LocalPublisher) Publish(_ context.Context, ev events.Event) error {
	if ev.ID != "" && p.g.markSeen(ev.ID) {
		return nil // already delivered locally (duplicate publish)
	}
	p.g.hub.Broadcast(ev)
	return nil
}

// markSeen records an event id; true when it was already seen.
func (g *Gateway) markSeen(id string) bool {
	g.seenMu.Lock()
	defer g.seenMu.Unlock()
	if _, ok := g.seen[id]; ok {
		return true
	}
	g.seen[id] = time.Now()
	return false
}

// DeliverRemote delivers one emitter-subscriber event (published by
// Node or another replica) to local sockets, payload verbatim.
// Echoes of this replica's own publishes are dropped by id.
func (g *Gateway) DeliverRemote(ev publish.RemoteEvent) {
	if ev.EventID != "" && g.markSeen(ev.EventID) {
		return
	}
	g.hub.BroadcastRaw(ev.Rooms, ev.Except, ev.Name, ev.PayloadJSON)
}

func sameHostOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	host := r.Host
	if origin == "" || host == "" {
		return true // non-browser clients still need a ticket
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	return strings.EqualFold(u.Host, host)
}

func (g *Gateway) sweepLoop() {
	t := time.NewTicker(15 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-g.stopSweep:
			return
		case <-t.C:
			g.sweep()
		}
	}
}

func (g *Gateway) sweep() {
	// Memory locks expire by prune; Redis locks expire by TTL and
	// the held-lock reconciliation below broadcasts the null.
	if mem, ok := g.locks.(*presence.MemoryViewerLocks); ok {
		for _, pruned := range mem.Prune() {
			g.broadcastViewerNull(pruned.TenantID, pruned.ConversationID)
			g.untrackHeld(pruned.TenantID, pruned.ConversationID)
		}
	} else {
		g.heldMu.Lock()
		held := make([]heldLock, 0, len(g.held))
		for _, h := range g.held {
			held = append(held, h)
		}
		g.heldMu.Unlock()
		for _, h := range held {
			viewer, err := g.locks.ViewerFor(context.Background(), h.tenantID, h.conversationID)
			if err != nil {
				continue // Redis blip: never broadcast a false null
			}
			switch {
			case viewer == nil:
				g.broadcastViewerNull(h.tenantID, h.conversationID)
				g.untrackHeld(h.tenantID, h.conversationID)
			case viewer.UserID != h.userID:
				g.untrackHeld(h.tenantID, h.conversationID) // stolen; new viewer already broadcast
			}
		}
	}
	// Echo-dedupe memory bound.
	cutoff := time.Now().Add(-seenTTL)
	g.seenMu.Lock()
	for id, at := range g.seen {
		if at.Before(cutoff) {
			delete(g.seen, id)
		}
	}
	g.seenMu.Unlock()
}

func (g *Gateway) broadcastViewerNull(tenantID, conversationID string) {
	_ = g.emit(context.Background(), events.NewEvent(events.Event{
		Type:           events.TypeViewer,
		TenantID:       tenantID,
		ConversationID: conversationID,
		Viewer:         nil, // explicit viewer:null on the wire
	}))
}

func (g *Gateway) trackHeld(tenantID, conversationID, userID string) {
	g.heldMu.Lock()
	defer g.heldMu.Unlock()
	g.held[tenantID+":"+conversationID] = heldLock{tenantID, conversationID, userID}
}

func (g *Gateway) untrackHeld(tenantID, conversationID string) {
	g.heldMu.Lock()
	defer g.heldMu.Unlock()
	delete(g.held, tenantID+":"+conversationID)
}

// emit publishes an event (remote + local via the Fanout). When pub
// is a plain publisher (tests), deliver locally here as well.
func (g *Gateway) emit(ctx context.Context, ev events.Event) error {
	if err := g.pub.Publish(ctx, ev); err != nil {
		return err
	}
	if _, isFanout := g.pub.(*publish.Fanout); !isFanout {
		if ev.ID == "" || !g.markSeen(ev.ID) {
			g.hub.Broadcast(ev)
		}
	}
	return nil
}

// ServeHTTP handles /api/socket.io/ — WebSocket transport only.
func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if g.closing.Load() {
		http.Error(w, "server shutting down", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	if q.Get("EIO") != "4" || q.Get("transport") != "websocket" {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": "inbox-intake serves the Engine.IO v4 WebSocket transport only " +
				"(clients pin transports:['websocket']; polling is a fast-follow)",
		})
		return
	}
	ws, err := acceptWS(w, r)
	if err != nil {
		return
	}
	c := newConn(g, ws)
	c.serve()
}

// CloseAll gracefully closes every socket: a WebSocket going-away
// (1001) close frame whose reason carries a jittered reconnect
// hint, spread over shutdownJitter so reconnects do not thundering-
// herd the next replica. No Socket.IO DISCONNECT packet is sent —
// that would tell socket.io-client not to auto-reconnect; a
// transport close reconnects with the client's own jittered
// backoff. New connections are refused from the moment CloseAll
// starts. Returns when all sockets are closed or ctx expires.
func (g *Gateway) CloseAll(ctx context.Context) {
	g.closing.Store(true)
	g.closeOnce.Do(func() { close(g.stopSweep) })
	conns := g.hub.allConns()
	var wg sync.WaitGroup
	for _, c := range conns {
		wg.Add(1)
		go func(c *Conn) {
			defer wg.Done()
			delay := time.Duration(0)
			if g.shutdownJitter > 0 {
				delay = time.Duration(rand.Int64N(int64(g.shutdownJitter)))
			}
			if delay > 0 {
				select {
				case <-time.After(delay):
				case <-ctx.Done():
				}
			}
			c.closeGoingAway(delay)
		}(c)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

// ConnectionCount reports open sockets (load smoke / tests).
func (g *Gateway) ConnectionCount() int { return len(g.hub.allConns()) }

// ---------------------------------------------------------------------------
// Hub: in-memory room registry for this process's sockets
// ---------------------------------------------------------------------------

// Hub tracks connected sockets per room.
type Hub struct {
	mu    sync.Mutex
	rooms map[string]map[*Conn]struct{}
	conns map[*Conn]struct{}
}

func NewHub() *Hub {
	return &Hub{rooms: map[string]map[*Conn]struct{}{}, conns: map[*Conn]struct{}{}}
}

func (h *Hub) register(c *Conn) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.conns[c] = struct{}{}
}

func (h *Hub) unregister(c *Conn) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.conns, c)
}

func (h *Hub) allConns() []*Conn {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]*Conn, 0, len(h.conns))
	for c := range h.conns {
		out = append(out, c)
	}
	return out
}

func (h *Hub) Join(room string, c *Conn) {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.rooms[room]
	if m == nil {
		m = map[*Conn]struct{}{}
		h.rooms[room] = m
	}
	m[c] = struct{}{}
}

func (h *Hub) Leave(room string, c *Conn) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if m := h.rooms[room]; m != nil {
		delete(m, c)
		if len(m) == 0 {
			delete(h.rooms, room)
		}
	}
}

func (h *Hub) LeaveAll(c *Conn, rooms []string) {
	for _, room := range rooms {
		h.Leave(room, c)
	}
}

// Broadcast delivers an event to every socket in its rooms.
func (h *Hub) Broadcast(ev events.Event) {
	h.mu.Lock()
	members := map[*Conn]struct{}{}
	for _, room := range events.RoomsFor(ev) {
		for c := range h.rooms[room] {
			members[c] = struct{}{}
		}
	}
	h.mu.Unlock()
	for c := range members {
		c.sendEvent(ev)
	}
}

// BroadcastRaw delivers a verbatim payload (emitter subscriber) to
// the given rooms, skipping excepted socket ids. Empty rooms means
// every connected socket (adapter broadcast semantics).
func (h *Hub) BroadcastRaw(rooms, except []string, name string, payloadJSON []byte) {
	exceptSet := map[string]bool{}
	for _, id := range except {
		exceptSet[id] = true
	}
	h.mu.Lock()
	members := map[*Conn]struct{}{}
	if len(rooms) == 0 {
		for c := range h.conns {
			members[c] = struct{}{}
		}
	} else {
		for _, room := range rooms {
			for c := range h.rooms[room] {
				members[c] = struct{}{}
			}
		}
	}
	h.mu.Unlock()
	packet := `42/inbox,["` + name + `",` + string(payloadJSON) + `]`
	for c := range members {
		if exceptSet[c.sid] {
			continue
		}
		_ = c.writeText(packet)
	}
}

// BroadcastExcept delivers to a room except one socket (typing).
func (h *Hub) BroadcastExcept(room string, except *Conn, ev events.Event) {
	h.mu.Lock()
	var members []*Conn
	for c := range h.rooms[room] {
		if c != except {
			members = append(members, c)
		}
	}
	h.mu.Unlock()
	for _, c := range members {
		c.sendEvent(ev)
	}
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

type Conn struct {
	g       *Gateway
	ws      wsConn
	sid     string // Engine.IO session id
	writeMu sync.Mutex
	done    chan struct{}
	once    sync.Once

	// mu guards the session state below (read loop, session timer,
	// ping/presence refresh and shutdown touch it concurrently).
	mu                 sync.Mutex
	closed             bool
	ticket             *token.SocketTicket
	rooms              []string
	joinedConversation string
	sendWindow         []time.Time
	lastTypingAt       time.Time
	sessionTimer       *time.Timer
	authTimer          *time.Timer
}

func newConn(g *Gateway, ws wsConn) *Conn {
	return &Conn{g: g, ws: ws, sid: uuid.NewString(), done: make(chan struct{})}
}

func (c *Conn) serve() {
	c.g.hub.register(c)
	c.g.metrics.Inc("inbox_ws_connects_total", nil)
	c.g.metrics.GaugeAdd("inbox_ws_connections", 1)
	defer c.close()

	open, _ := json.Marshal(map[string]any{
		"sid": c.sid, "upgrades": []string{},
		"pingInterval": 25000, "pingTimeout": 20000, "maxPayload": 65536,
	})
	if err := c.writeText("0" + string(open)); err != nil {
		return
	}
	// A socket that never CONNECTs with a ticket is dropped.
	c.mu.Lock()
	c.authTimer = time.AfterFunc(c.g.authTimeout, func() { c.close() })
	c.mu.Unlock()

	pingTicker := time.NewTicker(pingInterval)
	defer pingTicker.Stop()
	go func() {
		for {
			select {
			case <-c.done:
				return
			case <-pingTicker.C:
				_ = c.writeText("2") // Engine.IO ping; client answers "3"
				c.refreshPresence()
			}
		}
	}()
	for {
		ctx, cancel := context.WithTimeout(context.Background(), pingInterval+pingTimeout)
		raw, err := c.ws.ReadText(ctx)
		cancel()
		if err != nil {
			return
		}
		c.handlePacket(raw)
		select {
		case <-c.done:
			return
		default:
		}
	}
}

// close is idempotent: session timer, DISCONNECT, shutdown and read
// failure may all race here; presence/lock release happens once.
func (c *Conn) close() {
	c.once.Do(func() {
		close(c.done)
		c.mu.Lock()
		c.closed = true
		ticket := c.ticket
		joined := c.joinedConversation
		rooms := c.rooms
		c.rooms = nil
		c.joinedConversation = ""
		if c.sessionTimer != nil {
			c.sessionTimer.Stop()
		}
		if c.authTimer != nil {
			c.authTimer.Stop()
		}
		c.mu.Unlock()

		c.g.hub.LeaveAll(c, rooms)
		c.g.hub.unregister(c)
		c.g.metrics.Inc("inbox_ws_disconnects_total", nil)
		c.g.metrics.GaugeAdd("inbox_ws_connections", -1)
		if ticket != nil && joined != "" {
			_ = c.g.presence.Leave(context.Background(), ticket.TenantID, joined, c.sid)
			c.releaseViewerLock(ticket, joined)
			c.emitPresence(ticket.TenantID, joined)
		}
		c.ws.CloseNow()
	})
}

// closeGoingAway sends the 1001 close frame with the reconnect
// hint, then runs the normal close path.
func (c *Conn) closeGoingAway(reconnectAfter time.Duration) {
	c.ws.Close(1001, "going_away reconnect_after_ms="+itoa64(reconnectAfter.Milliseconds()))
	c.close()
}

func itoa64(v int64) string {
	if v == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}

func (c *Conn) refreshPresence() {
	c.mu.Lock()
	ticket, joined := c.ticket, c.joinedConversation
	c.mu.Unlock()
	if ticket == nil || joined == "" {
		return
	}
	_ = c.g.presence.Refresh(context.Background(), ticket.TenantID, joined, c.sid, ticket.Actor)
}

// handlePacket routes one Engine.IO / Socket.IO packet.
func (c *Conn) handlePacket(raw string) {
	if raw == "" {
		return
	}
	switch raw[0] {
	case '2': // Engine.IO ping → pong
		_ = c.writeText("3")
	case '3': // pong — read deadline already extended
	case '4': // Socket.IO packet
		c.handleSocketPacket(raw[1:])
	}
}

func (c *Conn) handleSocketPacket(payload string) {
	if payload == "" {
		return
	}
	switch payload[0] {
	case '0': // CONNECT: 0/inbox[,{auth}]
		c.handleConnect(payload[1:])
	case '1': // DISCONNECT
		c.close()
	case '2': // EVENT: 2/inbox[,<ackId>][<data>]
		c.handleEvent(payload[1:])
	}
}

func (c *Conn) handleConnect(rest string) {
	c.mu.Lock()
	already := c.ticket != nil
	c.mu.Unlock()
	if already {
		return // one CONNECT per socket; a second never re-auths
	}
	nsp, data := splitNamespace(rest)
	if nsp != "/inbox" {
		c.sendConnectError("invalid_namespace")
		return
	}
	var auth struct {
		Ticket string `json:"ticket"`
	}
	if data != "" {
		_ = json.Unmarshal([]byte(data), &auth)
	}
	ticket := c.g.signer.VerifySocketTicket(auth.Ticket)
	if ticket == nil {
		c.sendConnectError("invalid_ticket")
		return
	}
	c.mu.Lock()
	c.ticket = ticket
	if c.authTimer != nil {
		c.authTimer.Stop()
	}
	c.mu.Unlock()
	// CONNECT ack first: clients consider the namespace connected
	// only after it (Node acks before handleConnection runs).
	_ = c.writeText(`40/inbox,{"sid":"` + c.sid + `"}`)
	if ticket.Actor == token.ActorAdmin {
		c.joinRoom(events.AdminRoom(ticket.TenantID))
	} else if ticket.ConversationID != "" {
		c.mu.Lock()
		c.joinedConversation = ticket.ConversationID
		c.mu.Unlock()
		c.joinRoom(events.ConversationRoom(ticket.TenantID, ticket.ConversationID))
		c.presenceJoin(ticket, ticket.ConversationID)
		c.emitPresence(ticket.TenantID, ticket.ConversationID)
	}
	timer := time.AfterFunc(c.g.maxSession, func() {
		// Node's exact payload: {reason:"session_refresh"} only.
		_ = c.writeText(`42/inbox,["inbox.reauth",{"reason":"session_refresh"}]`)
		c.close()
	})
	c.mu.Lock()
	c.sessionTimer = timer
	c.mu.Unlock()
	var convID any
	if ticket.ConversationID != "" {
		convID = ticket.ConversationID
	}
	ready, _ := json.Marshal(map[string]any{
		"actor": ticket.Actor, "conversationId": convID,
		"recovered": false, "serverTime": time.Now().UTC().Format(time.RFC3339Nano),
	})
	_ = c.writeText(`42/inbox,["inbox.ready",` + string(ready) + `]`)
}

func (c *Conn) sendConnectError(message string) {
	body, _ := json.Marshal(map[string]string{"message": message})
	_ = c.writeText("44/inbox," + string(body))
	time.AfterFunc(100*time.Millisecond, func() { c.close() })
}

// splitNamespace splits "/inbox[,{...}]" into namespace and data.
func splitNamespace(rest string) (nsp, data string) {
	if !strings.HasPrefix(rest, "/") {
		return "/", rest
	}
	if i := strings.Index(rest, ","); i >= 0 {
		return rest[:i], rest[i+1:]
	}
	return rest, ""
}

// handleEvent routes a Socket.IO EVENT packet.
func (c *Conn) handleEvent(rest string) {
	nsp, data := splitNamespace(rest)
	c.mu.Lock()
	ticket := c.ticket
	c.mu.Unlock()
	if nsp != "/inbox" || ticket == nil {
		return
	}
	ackID := ""
	if data != "" && data[0] >= '0' && data[0] <= '9' {
		i := 0
		for i < len(data) && data[i] >= '0' && data[i] <= '9' {
			i++
		}
		ackID, data = data[:i], data[i:]
	}
	var arr []json.RawMessage
	if err := json.Unmarshal([]byte(data), &arr); err != nil || len(arr) == 0 {
		return
	}
	var name string
	if err := json.Unmarshal(arr[0], &name); err != nil {
		return
	}
	var body json.RawMessage
	if len(arr) > 1 {
		body = arr[1]
	}
	reply := func(v any) {
		if ackID == "" {
			return
		}
		encoded, _ := json.Marshal(v)
		_ = c.writeText("43/inbox," + ackID + "[" + string(encoded) + "]")
	}
	ctx := context.Background()
	switch name {
	case "conversation:join":
		reply(c.onJoinConversation(ctx, ticket, body))
	case "conversation:leave":
		reply(c.onLeaveConversation(ctx, ticket))
	case "presence:heartbeat":
		reply(map[string]any{"ok": c.onHeartbeat(ctx, ticket)})
	case "presence:request":
		reply(map[string]any{"ok": c.onRequestViewer(ctx, ticket, body)})
	case "message:send":
		reply(c.onSend(ctx, ticket, body))
	case "typing":
		reply(map[string]any{"ok": c.onTyping(ctx, ticket, body)})
	case "read":
		reply(c.onRead(ctx, ticket, body))
	case "resume":
		reply(c.onResume(ctx, ticket, body))
	}
}

// joinRoom is a no-op once the conn is closing: close() snapshots
// c.rooms under mu, so joining after that snapshot would leak the
// conn in the hub room forever (broadcasts writing to a dead socket).
func (c *Conn) joinRoom(room string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	c.g.hub.Join(room, c)
	c.rooms = append(c.rooms, room)
}

func (c *Conn) isClosed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed
}

func (c *Conn) leaveRoom(room string) {
	c.g.hub.Leave(room, c)
	c.mu.Lock()
	kept := c.rooms[:0]
	for _, r := range c.rooms {
		if r != room {
			kept = append(kept, r)
		}
	}
	c.rooms = kept
	c.mu.Unlock()
}

func (c *Conn) joined() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.joinedConversation
}

func (c *Conn) presenceJoin(ticket *token.SocketTicket, conversationID string) {
	if err := c.g.presence.Join(context.Background(), ticket.TenantID, conversationID, c.sid, ticket.Actor); err != nil {
		c.g.log.Warn("inbox presence join failed", "tenantId", ticket.TenantID, "error", err)
		return
	}
	c.g.metrics.Inc("inbox_presence_joins_total", map[string]string{"actor": ticket.Actor})
}

func (c *Conn) onJoinConversation(ctx context.Context, t *token.SocketTicket, body json.RawMessage) map[string]any {
	if t.Actor != token.ActorAdmin {
		return map[string]any{"ok": false, "error": "forbidden"}
	}
	var in struct {
		ConversationID string `json:"conversationId"`
		Force          bool   `json:"force"`
	}
	_ = json.Unmarshal(body, &in)
	if in.ConversationID == "" {
		return map[string]any{"ok": false, "error": "conversation_required"}
	}
	if _, err := c.g.svc.GetConversation(ctx, t.TenantID, in.ConversationID); err != nil {
		return map[string]any{"ok": false, "error": "not_found"}
	}
	name := c.g.svc.StaffName(ctx, t.TenantID, t.UserID)
	ok, viewer, err := c.g.locks.TryAcquire(ctx, t.TenantID, in.ConversationID, t.UserID, name)
	if err != nil {
		// Fail closed: an unavailable registry must never silently
		// allow two staff viewers (Node's Map could not fail).
		c.g.log.Error("inbox viewer lock acquire failed", "tenantId", t.TenantID, "error", err)
		return map[string]any{"ok": false, "error": "presence_unavailable"}
	}
	if !ok {
		canForce := hasPermission(t.Permissions, "manage_channels_inbox")
		if !in.Force || !canForce {
			c.g.metrics.Inc("inbox_viewer_lock_total", map[string]string{"outcome": "refused"})
			return map[string]any{"ok": false, "error": "locked", "viewer": viewer}
		}
		evicted, err := c.g.locks.ForceAcquire(ctx, t.TenantID, in.ConversationID, t.UserID, name)
		if err != nil {
			c.g.log.Error("inbox viewer lock force failed", "tenantId", t.TenantID, "error", err)
			return map[string]any{"ok": false, "error": "presence_unavailable"}
		}
		c.g.metrics.Inc("inbox_viewer_lock_total", map[string]string{"outcome": "forced"})
		if evicted != nil {
			c.g.log.Warn("inbox presence lock force-open",
				"tenantId", t.TenantID, "conversationId", in.ConversationID,
				"by", t.UserID, "evicted", evicted.UserID)
		}
		// Through the emitter (not local-only) with the `by` field,
		// so the evicted viewer is told whichever gateway they are on.
		_ = c.g.emit(ctx, events.NewEvent(events.Event{
			Type:           events.TypeViewerEvicted,
			TenantID:       t.TenantID,
			ConversationID: in.ConversationID,
			By:             &events.ActorRef{UserID: t.UserID, Name: name},
		}))
	} else {
		c.g.metrics.Inc("inbox_viewer_lock_total", map[string]string{"outcome": "acquired"})
	}
	if c.isClosed() {
		// Socket died while acquiring: do not hold the viewer lock
		// (until TTL) or join rooms nobody will clean up.
		c.releaseViewerLock(t, in.ConversationID)
		return map[string]any{"ok": false, "error": "closed"}
	}
	c.g.trackHeld(t.TenantID, in.ConversationID, t.UserID)
	if prev := c.joined(); prev != "" && prev != in.ConversationID {
		_ = c.g.presence.Leave(ctx, t.TenantID, prev, c.sid)
		c.releaseViewerLock(t, prev)
		c.leaveRoom(events.ConversationRoom(t.TenantID, prev))
		c.emitPresence(t.TenantID, prev)
	}
	c.mu.Lock()
	c.joinedConversation = in.ConversationID
	c.mu.Unlock()
	c.joinRoom(events.ConversationRoom(t.TenantID, in.ConversationID))
	c.presenceJoin(t, in.ConversationID)
	c.emitPresence(t.TenantID, in.ConversationID)
	current, _ := c.g.locks.ViewerFor(ctx, t.TenantID, in.ConversationID)
	_ = c.g.emit(ctx, events.NewEvent(events.Event{
		Type:           events.TypeViewer,
		TenantID:       t.TenantID,
		ConversationID: in.ConversationID,
		Viewer:         current,
	}))
	return map[string]any{"ok": true}
}

func (c *Conn) onLeaveConversation(_ context.Context, t *token.SocketTicket) map[string]any {
	if conv := c.joined(); conv != "" {
		c.mu.Lock()
		c.joinedConversation = ""
		c.mu.Unlock()
		_ = c.g.presence.Leave(context.Background(), t.TenantID, conv, c.sid)
		c.releaseViewerLock(t, conv)
		c.leaveRoom(events.ConversationRoom(t.TenantID, conv))
		c.emitPresence(t.TenantID, conv)
	}
	return map[string]any{"ok": true}
}

func (c *Conn) onHeartbeat(ctx context.Context, t *token.SocketTicket) bool {
	joined := c.joined()
	if t.Actor != token.ActorAdmin || joined == "" {
		return false
	}
	ok := c.g.locks.Heartbeat(ctx, t.TenantID, joined, t.UserID)
	if !ok {
		c.g.metrics.Inc("inbox_viewer_lock_total", map[string]string{"outcome": "heartbeat_lost"})
	}
	return ok
}

func (c *Conn) onRequestViewer(ctx context.Context, t *token.SocketTicket, body json.RawMessage) bool {
	if t.Actor != token.ActorAdmin {
		return false
	}
	var in struct {
		ConversationID string `json:"conversationId"`
	}
	_ = json.Unmarshal(body, &in)
	if in.ConversationID == "" {
		return false
	}
	_ = c.g.emit(ctx, events.NewEvent(events.Event{
		Type:           events.TypeViewerRequest,
		TenantID:       t.TenantID,
		ConversationID: in.ConversationID,
		From:           &events.ActorRef{UserID: t.UserID, Name: c.g.svc.StaffName(ctx, t.TenantID, t.UserID)},
	}))
	return true
}

func (c *Conn) onSend(ctx context.Context, t *token.SocketTicket, body json.RawMessage) map[string]any {
	if !c.allowSend() {
		return map[string]any{"ok": false, "error": "rate_limited"}
	}
	var in struct {
		Body              string         `json:"body"`
		ClientMessageID   string         `json:"clientMessageId"`
		ReplyToMessageID  string         `json:"replyToMessageId"`
		ConversationID    string         `json:"conversationId"`
		Kind              string         `json:"kind"`
		Attachment        map[string]any `json:"attachment"`
		CatalogProductIDs []string       `json:"catalogProductIds"`
		QuickReplies      []string       `json:"quickReplies"`
	}
	_ = json.Unmarshal(body, &in)
	text := strings.TrimSpace(in.Body)
	// Catalog-only sends are accepted (Node postMessage); the raw
	// attachment object is validated in ingest (parseAttachment).
	if text == "" && len(in.Attachment) == 0 && len(in.CatalogProductIDs) == 0 {
		return map[string]any{"ok": false, "error": "empty_message"}
	}
	conversationID := in.ConversationID
	if t.Actor == token.ActorVisitor {
		conversationID = t.ConversationID // visitor pinned to its ticket
	} else if conversationID == "" {
		conversationID = c.joined()
	}
	msg, err := c.g.svc.Send(ctx, ingest.SendInput{
		TenantID:          t.TenantID,
		ConversationID:    conversationID,
		Actor:             t.Actor,
		UserID:            t.UserID,
		Permissions:       t.Permissions,
		Body:              text,
		Kind:              in.Kind,
		ClientMessageID:   in.ClientMessageID,
		ReplyToMessageID:  in.ReplyToMessageID,
		Attachment:        in.Attachment,
		CatalogProductIDs: in.CatalogProductIDs,
		QuickReplies:      in.QuickReplies,
	})
	if err != nil {
		return map[string]any{"ok": false, "error": truncateErr(err)}
	}
	return map[string]any{"ok": true, "message": events.RealtimeMessageFrom(msg)}
}

// onTyping mirrors Node's typing handler incl. its ack: no joined
// conversation → {ok:false}; throttled or broadcast → {ok:true}.
func (c *Conn) onTyping(ctx context.Context, t *token.SocketTicket, body json.RawMessage) bool {
	joined := c.joined()
	if joined == "" {
		return false
	}
	now := time.Now()
	c.mu.Lock()
	if !c.lastTypingAt.IsZero() && now.Sub(c.lastTypingAt) < typingThrottle {
		c.mu.Unlock()
		return true
	}
	c.lastTypingAt = now
	c.mu.Unlock()
	var in struct {
		Typing *bool `json:"typing"`
	}
	_ = json.Unmarshal(body, &in)
	typing := true
	if in.Typing != nil {
		typing = *in.Typing
	}
	ev := events.NewEvent(events.Event{
		Type:           events.TypeTyping,
		TenantID:       t.TenantID,
		ConversationID: joined,
		Actor:          t.Actor,
		Typing:         &typing,
	})
	ev.ID = c.sid + ":" + now.Format(time.RFC3339Nano)
	// Mark seen before the remote publish so the subscriber echo
	// never delivers our own typing back to this socket.
	c.g.markSeen(ev.ID)
	c.g.hub.BroadcastExcept(events.ConversationRoom(t.TenantID, joined), c, ev)
	if c.g.remote != nil {
		_ = c.g.remote.Publish(ctx, ev)
	}
	c.g.metrics.Inc("inbox_events_published_total", map[string]string{"type": ev.Type})
	return true
}

func (c *Conn) onRead(ctx context.Context, t *token.SocketTicket, body json.RawMessage) map[string]any {
	var conversationID string
	if t.Actor == token.ActorVisitor {
		conversationID = t.ConversationID
	} else {
		var in struct {
			ConversationID string `json:"conversationId"`
		}
		_ = json.Unmarshal(body, &in)
		conversationID = in.ConversationID
		if conversationID == "" {
			conversationID = c.joined()
		}
	}
	if conversationID == "" {
		return map[string]any{"ok": false, "error": "conversation_required"}
	}
	if err := c.g.svc.MarkRead(ctx, t.TenantID, conversationID, t.Actor); err != nil {
		return map[string]any{"ok": false, "error": "read_failed"}
	}
	return map[string]any{"ok": true}
}

func (c *Conn) onResume(ctx context.Context, t *token.SocketTicket, body json.RawMessage) map[string]any {
	var in struct {
		Cursor         string `json:"cursor"`
		ConversationID string `json:"conversationId"`
	}
	_ = json.Unmarshal(body, &in)
	conversationID := in.ConversationID
	if t.Actor == token.ActorVisitor {
		conversationID = t.ConversationID
	} else if conversationID == "" {
		conversationID = c.joined()
	}
	// Admin with no conversation = tenant-wide resume (Node
	// semantics, kept); limit 100 (Node gateway).
	msgs, nextCursor, err := c.g.svc.MessagesAfter(ctx, t.TenantID, conversationID, in.Cursor, t.Actor == token.ActorVisitor, 100)
	if err != nil {
		c.g.log.Warn("inbox resume failed", "error", err)
		return map[string]any{"ok": false, "messages": []any{}, "nextCursor": nil}
	}
	out := make([]*events.RealtimeMessage, 0, len(msgs))
	for _, m := range msgs {
		out = append(out, events.RealtimeMessageFrom(m))
	}
	var cursor any
	if nextCursor != "" {
		cursor = nextCursor
	}
	return map[string]any{"ok": true, "messages": out, "nextCursor": cursor}
}

func (c *Conn) allowSend() bool {
	now := time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	kept := c.sendWindow[:0]
	for _, t := range c.sendWindow {
		if now.Sub(t) < time.Minute {
			kept = append(kept, t)
		}
	}
	if len(kept) >= maxSendsPerMinute {
		c.sendWindow = kept
		return false
	}
	c.sendWindow = append(kept, now)
	return true
}

func (c *Conn) releaseViewerLock(t *token.SocketTicket, conversationID string) {
	if t.Actor != token.ActorAdmin {
		return
	}
	if c.g.locks.Release(context.Background(), t.TenantID, conversationID, t.UserID) {
		c.g.untrackHeld(t.TenantID, conversationID)
		if !c.g.closing.Load() {
			c.g.broadcastViewerNull(t.TenantID, conversationID)
		}
	}
}

// emitPresence publishes Redis/memory-reconciled counts. Best-effort
// like Node: a counts failure publishes nothing rather than wrong
// partial numbers.
func (c *Conn) emitPresence(tenantID, conversationID string) {
	if c.g.closing.Load() {
		return // shutdown: no presence storm; clients reconnect elsewhere
	}
	p, err := c.g.presence.Counts(context.Background(), tenantID, conversationID)
	if err != nil {
		c.g.log.Warn("inbox presence counts failed", "tenantId", tenantID, "error", err)
		return
	}
	_ = c.g.emit(context.Background(), events.NewEvent(events.Event{
		Type:           events.TypePresence,
		TenantID:       tenantID,
		ConversationID: conversationID,
		Presence:       &p,
	}))
}

func (c *Conn) sendEvent(ev events.Event) {
	c.sendRawEvent(ev.Type, eventPayload(ev))
}

func (c *Conn) sendRawEvent(name string, payload any) {
	data, _ := json.Marshal([]any{name, payload})
	_ = c.writeText("42/inbox," + string(data))
}

// eventPayload renders an Event as the JSON object clients parse.
// inbox.viewer always carries the viewer key (explicit null when
// released) so admin clients clear the badge — Node parity.
func eventPayload(ev events.Event) map[string]any {
	m := map[string]any{
		"id": ev.ID, "type": ev.Type, "tenantId": ev.TenantID, "at": ev.At,
	}
	if ev.ConversationID != "" {
		m["conversationId"] = ev.ConversationID
	}
	if ev.Channel != "" {
		m["channel"] = ev.Channel
	}
	if ev.Message != nil {
		m["message"] = ev.Message
	}
	if ev.Actor != "" {
		m["actor"] = ev.Actor
	}
	if ev.Typing != nil {
		m["typing"] = *ev.Typing
	}
	if ev.Presence != nil {
		m["presence"] = ev.Presence
	}
	if ev.ReadThrough != "" {
		m["readThrough"] = ev.ReadThrough
	}
	if ev.Internal {
		m["internal"] = true
	}
	if ev.MessageID != "" {
		m["messageId"] = ev.MessageID
	}
	if ev.Reaction != nil {
		m["reaction"] = ev.Reaction
	}
	if ev.Reactions != nil {
		m["reactions"] = ev.Reactions
	}
	if ev.Type == events.TypeViewer {
		if ev.Viewer != nil {
			m["viewer"] = ev.Viewer
		} else {
			m["viewer"] = nil
		}
	} else if ev.Viewer != nil {
		m["viewer"] = ev.Viewer
	}
	if ev.From != nil {
		m["from"] = ev.From
	}
	if ev.By != nil {
		m["by"] = ev.By
	}
	return m
}

func (c *Conn) writeText(s string) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.ws.WriteText(s)
}

func hasPermission(perms []string, want string) bool {
	for _, p := range perms {
		if p == want {
			return true
		}
	}
	return false
}

func truncateErr(err error) string {
	msg := err.Error()
	if len(msg) > 160 {
		return msg[:160]
	}
	return msg
}
